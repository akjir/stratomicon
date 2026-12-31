// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

package dev.stratomicon.app

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.view.PixelCopy
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream

@TauriPlugin
class ScreenshotPlugin(private val activity: Activity) : Plugin(activity) {
  companion object {
    private const val MAX_EDGE_PX = 8192
  }

  private val mainHandler = Handler(Looper.getMainLooper())

  @Command
  fun captureWindowScreenshot(invoke: Invoke) {
    activity.runOnUiThread {
      try {
        val targetView = findActiveWebView(activity.window?.decorView)
          ?: activity.window?.decorView
        if (targetView == null || targetView.width <= 0 || targetView.height <= 0) {
          resolveFailure(invoke, "No visible WebView available for capture.")
          return@runOnUiThread
        }
        val width = targetView.width.coerceAtMost(MAX_EDGE_PX)
        val height = targetView.height.coerceAtMost(MAX_EDGE_PX)
        val scaleFactor = activity.resources.displayMetrics.density.toDouble().coerceAtLeast(1.0)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val window = activity.window

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && window != null) {
          val location = IntArray(2)
          targetView.getLocationInWindow(location)
          val captureRect = Rect(
            location[0],
            location[1],
            location[0] + width,
            location[1] + height,
          )
          PixelCopy.request(
            window,
            captureRect,
            bitmap,
            { copyResult ->
              if (copyResult == PixelCopy.SUCCESS) {
                encodeAndResolve(invoke, bitmap, width, height, scaleFactor)
              } else {
                drawFallbackAndResolve(invoke, targetView, bitmap, width, height, scaleFactor)
              }
            },
            mainHandler,
          )
        } else {
          drawFallbackAndResolve(invoke, targetView, bitmap, width, height, scaleFactor)
        }
      } catch (error: OutOfMemoryError) {
        resolveFailure(invoke, "Android screenshot capture ran out of memory.")
      } catch (error: Exception) {
        resolveFailure(invoke, error.message ?: "Android screenshot capture failed.")
      }
    }
  }

  private fun drawFallbackAndResolve(
    invoke: Invoke,
    targetView: View,
    bitmap: Bitmap,
    width: Int,
    height: Int,
    scaleFactor: Double,
  ) {
    try {
      val canvas = Canvas(bitmap)
      targetView.draw(canvas)
      encodeAndResolve(invoke, bitmap, width, height, scaleFactor)
    } catch (error: Exception) {
      if (!bitmap.isRecycled) {
        bitmap.recycle()
      }
      resolveFailure(invoke, error.message ?: "Android WebView draw capture failed.")
    }
  }

  private fun encodeAndResolve(
    invoke: Invoke,
    bitmap: Bitmap,
    width: Int,
    height: Int,
    scaleFactor: Double,
  ) {
    try {
      val stream = ByteArrayOutputStream()
      val ok = bitmap.compress(Bitmap.CompressFormat.PNG, 100, stream)
      if (!ok) {
        resolveFailure(invoke, "Android PNG compression failed.")
        return
      }
      val encoded = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP)
      val result = JSObject()
      result.put("status", "ok")
      result.put("width", width)
      result.put("height", height)
      result.put("scaleFactor", scaleFactor)
      result.put("pngBase64", encoded)
      invoke.resolve(result)
    } catch (error: Exception) {
      resolveFailure(invoke, error.message ?: "Android PNG encoding failed.")
    } finally {
      if (!bitmap.isRecycled) {
        bitmap.recycle()
      }
    }
  }

  private fun findActiveWebView(root: View?): WebView? {
    if (root == null) {
      return null
    }
    val pending = ArrayDeque<View>()
    pending.addLast(root)
    while (pending.isNotEmpty()) {
      val current = pending.removeFirst()
      if (current is WebView && current.isAttachedToWindow && current.isShown) {
        return current
      }
      if (current is ViewGroup) {
        for (index in 0 until current.childCount) {
          current.getChildAt(index)?.let { child ->
            pending.addLast(child)
          }
        }
      }
    }
    return null
  }

  private fun resolveFailure(invoke: Invoke, detail: String) {
    val result = JSObject()
    result.put("status", "failed")
    result.put("detail", detail.replace('\n', ' ').replace('\r', ' ').take(160))
    invoke.resolve(result)
  }
}
