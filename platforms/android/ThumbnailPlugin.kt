// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

package dev.stratomicon.app

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.pdf.PdfRenderer
import android.media.MediaMetadataRetriever
import android.os.Build
import android.os.ParcelFileDescriptor
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

@InvokeArg
class GenerateThumbnailArgs {
  lateinit var sourcePath: String
  lateinit var outputPath: String
  var maxEdgePx: Int = 256
  var mimeType: String = "application/octet-stream"
}

@TauriPlugin
class ThumbnailPlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val MAX_DECODE_PIXELS = 64L * 1024L * 1024L
    private const val MIN_EDGE_PX = 32
    private const val MAX_EDGE_PX = 2048
  }

  private data class DecodedThumbnail(
    val bitmap: Bitmap,
    val providerId: String,
    val sourceWidth: Int?,
    val sourceHeight: Int?,
  )

  @Command
  fun generateThumbnail(invoke: Invoke) {
    val args = try {
      invoke.parseArgs(GenerateThumbnailArgs::class.java)
    } catch (error: Exception) {
      resolveFailure(invoke, "Invalid thumbnail request arguments.")
      return
    }

    val maxEdge = args.maxEdgePx.coerceIn(MIN_EDGE_PX, MAX_EDGE_PX)
    val sourceFile = File(args.sourcePath)
    if (!sourceFile.exists() || !sourceFile.isFile) {
      resolveFailure(invoke, "Source file is missing or not a regular file.")
      return
    }
    val outputFile = File(args.outputPath)
    val mime = args.mimeType.trim().lowercase()

    try {
      val decoded = when {
        isSupportedRasterMime(mime) -> decodeRasterThumbnail(sourceFile, maxEdge)
        mime == "application/pdf" -> decodePdfThumbnail(sourceFile, maxEdge)
        mime.startsWith("video/") -> decodeVideoThumbnail(sourceFile, maxEdge)
        mime.startsWith("audio/") -> decodeAudioCoverThumbnail(sourceFile, maxEdge)
        else -> {
          resolveUnsupported(invoke)
          return
        }
      }

      if (decoded == null) {
        resolveUnsupported(invoke)
        return
      }

      try {
        writePngFile(decoded.bitmap, outputFile)
        val result = JSObject()
        result.put("status", "ok")
        result.put("providerId", decoded.providerId)
        if (decoded.sourceWidth != null) {
          result.put("sourceWidth", decoded.sourceWidth)
        }
        if (decoded.sourceHeight != null) {
          result.put("sourceHeight", decoded.sourceHeight)
        }
        invoke.resolve(result)
      } finally {
        if (!decoded.bitmap.isRecycled) {
          decoded.bitmap.recycle()
        }
      }
    } catch (error: OutOfMemoryError) {
      resolveFailure(invoke, "Android thumbnail decoder ran out of memory.")
    } catch (error: Exception) {
      resolveFailure(invoke, error.message ?: "Android thumbnail decoding failed.")
    }
  }

  private fun isSupportedRasterMime(mime: String): Boolean = when (mime) {
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "image/bmp",
    "image/heif",
    "image/heic",
    "image/avif",
    -> true
    else -> false
  }

  private fun computeTargetDimensions(sourceWidth: Int, sourceHeight: Int, maxEdge: Int): Pair<Int, Int> {
    if (sourceWidth <= 0 || sourceHeight <= 0) {
      return Pair(maxEdge, maxEdge)
    }
    val longest = max(sourceWidth, sourceHeight)
    if (longest <= maxEdge) {
      return Pair(sourceWidth, sourceHeight)
    }
    val scale = maxEdge.toDouble() / longest.toDouble()
    val targetWidth = max(1, (sourceWidth * scale).roundToInt())
    val targetHeight = max(1, (sourceHeight * scale).roundToInt())
    return Pair(targetWidth, targetHeight)
  }

  private fun decodeRasterThumbnail(sourceFile: File, maxEdge: Int): DecodedThumbnail {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      var naturalWidth: Int? = null
      var naturalHeight: Int? = null
      val source = ImageDecoder.createSource(sourceFile)
      val bitmap = ImageDecoder.decodeBitmap(source) { decoder, info, _ ->
        val size = info.size
        val pixels = size.width.toLong() * size.height.toLong()
        if (pixels > MAX_DECODE_PIXELS) {
          throw IllegalStateException("Source image dimensions exceed 64 MP safety limit.")
        }
        naturalWidth = size.width
        naturalHeight = size.height
        val (targetWidth, targetHeight) = computeTargetDimensions(size.width, size.height, maxEdge)
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
        decoder.setTargetSize(targetWidth, targetHeight)
      }
      return DecodedThumbnail(bitmap, "os:android:image_decoder", naturalWidth, naturalHeight)
    }

    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(sourceFile.absolutePath, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      throw IllegalStateException("Could not decode source image dimensions.")
    }
    val pixels = bounds.outWidth.toLong() * bounds.outHeight.toLong()
    if (pixels > MAX_DECODE_PIXELS) {
      throw IllegalStateException("Source image dimensions exceed 64 MP safety limit.")
    }

    var sampleSize = 1
    while (max(bounds.outWidth / sampleSize, bounds.outHeight / sampleSize) > maxEdge * 2) {
      sampleSize *= 2
    }
    val decodeOptions = BitmapFactory.Options().apply {
      inSampleSize = sampleSize
      inPreferredConfig = Bitmap.Config.ARGB_8888
    }
    val decoded = BitmapFactory.decodeFile(sourceFile.absolutePath, decodeOptions)
      ?: throw IllegalStateException("BitmapFactory failed to decode source image.")
    val scaled = scaleBitmapDown(decoded, maxEdge)
    return DecodedThumbnail(scaled, "os:android:bitmap_factory", bounds.outWidth, bounds.outHeight)
  }

  private fun decodePdfThumbnail(sourceFile: File, maxEdge: Int): DecodedThumbnail {
    val descriptor = ParcelFileDescriptor.open(sourceFile, ParcelFileDescriptor.MODE_READ_ONLY)
    return descriptor.use { pfd ->
      val renderer = PdfRenderer(pfd)
      renderer.use { pdf ->
        if (pdf.pageCount <= 0) {
          throw IllegalStateException("PDF document contains no pages.")
        }
        val page = pdf.openPage(0)
        page.use { firstPage ->
          val pageWidth = max(1, firstPage.width)
          val pageHeight = max(1, firstPage.height)
          val (targetWidth, targetHeight) = computeTargetDimensions(pageWidth, pageHeight, maxEdge)
          val bitmap = Bitmap.createBitmap(targetWidth, targetHeight, Bitmap.Config.ARGB_8888)
          val canvas = Canvas(bitmap)
          canvas.drawColor(Color.WHITE)
          firstPage.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
          DecodedThumbnail(bitmap, "os:android:pdf_renderer", pageWidth, pageHeight)
        }
      }
    }
  }

  private fun decodeVideoThumbnail(sourceFile: File, maxEdge: Int): DecodedThumbnail {
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(sourceFile.absolutePath)
      val sourceWidth = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull()
      val sourceHeight = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull()
      val frame = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        retriever.getScaledFrameAtTime(
          -1L,
          MediaMetadataRetriever.OPTION_CLOSEST_SYNC,
          maxEdge,
          maxEdge,
        )
      } else {
        retriever.getFrameAtTime(-1L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
      } ?: throw IllegalStateException("Could not extract video preview frame.")
      val scaled = scaleBitmapDown(frame, maxEdge)
      return DecodedThumbnail(scaled, "os:android:media_retriever", sourceWidth, sourceHeight)
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun decodeAudioCoverThumbnail(sourceFile: File, maxEdge: Int): DecodedThumbnail? {
    val retriever = MediaMetadataRetriever()
    try {
      retriever.setDataSource(sourceFile.absolutePath)
      val embedded = retriever.embeddedPicture ?: return null
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(embedded, 0, embedded.size, bounds)
      if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
        return null
      }
      val pixels = bounds.outWidth.toLong() * bounds.outHeight.toLong()
      if (pixels > MAX_DECODE_PIXELS) {
        throw IllegalStateException("Embedded audio cover dimensions exceed 64 MP safety limit.")
      }
      var sampleSize = 1
      while (max(bounds.outWidth / sampleSize, bounds.outHeight / sampleSize) > maxEdge * 2) {
        sampleSize *= 2
      }
      val decodeOptions = BitmapFactory.Options().apply {
        inSampleSize = sampleSize
        inPreferredConfig = Bitmap.Config.ARGB_8888
      }
      val decoded = BitmapFactory.decodeByteArray(embedded, 0, embedded.size, decodeOptions) ?: return null
      val scaled = scaleBitmapDown(decoded, maxEdge)
      return DecodedThumbnail(scaled, "os:android:audio_cover", bounds.outWidth, bounds.outHeight)
    } finally {
      try {
        retriever.release()
      } catch (_: Exception) {
      }
    }
  }

  private fun scaleBitmapDown(source: Bitmap, maxEdge: Int): Bitmap {
    val longest = max(source.width, source.height)
    if (longest <= maxEdge) {
      return source
    }
    val (targetWidth, targetHeight) = computeTargetDimensions(source.width, source.height, maxEdge)
    val scaled = Bitmap.createScaledBitmap(source, min(targetWidth, maxEdge), min(targetHeight, maxEdge), true)
    if (scaled !== source && !source.isRecycled) {
      source.recycle()
    }
    return scaled
  }

  private fun writePngFile(bitmap: Bitmap, outputFile: File) {
    outputFile.parentFile?.mkdirs()
    FileOutputStream(outputFile).use { stream ->
      val encoded = bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
      stream.flush()
      if (!encoded) {
        throw IllegalStateException("Android Bitmap PNG compression failed.")
      }
    }
  }

  private fun resolveUnsupported(invoke: Invoke) {
    val result = JSObject()
    result.put("status", "unsupported")
    invoke.resolve(result)
  }

  private fun resolveFailure(invoke: Invoke, detail: String) {
    val result = JSObject()
    result.put("status", "failed")
    result.put("detail", detail.replace('\n', ' ').replace('\r', ' ').take(160))
    invoke.resolve(result)
  }
}
