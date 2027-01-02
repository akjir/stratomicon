// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Native Stratomicon window screenshot capture and validated PNG clipboard image encoding/decoding.
//!
//! Preserves `#![forbid(unsafe_code)]` across Linux (`webkit2gtk` + `cairo`), Windows (bounded
//! `PrintWindow` STA helper), and Android (`ScreenshotPlugin.kt`), rejecting oversized payloads
//! and decompression-bomb dimensions before allocating decoded pixel buffers.

#[cfg(not(target_os = "android"))]
use std::io::Cursor;
#[cfg(target_os = "windows")]
use std::io::Read;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use std::process::{Command, Stdio};
#[cfg(any(target_os = "linux", target_os = "windows"))]
use std::sync::mpsc;
#[cfg(target_os = "windows")]
use std::thread;
#[cfg(any(target_os = "linux", target_os = "windows"))]
use std::time::Duration;

#[cfg(any(target_os = "linux", test))]
use png::{BitDepth, Compression, Encoder, Filter};
#[cfg(not(target_os = "android"))]
use png::{ColorType, Decoder, Transformations};
#[cfg(not(target_os = "android"))]
use stratomicon_library::{
    decode_base64_strict, encode_base64, inspect_image_header, Base64DecodeError,
};
#[cfg(target_os = "android")]
use stratomicon_library::{decode_base64_strict, inspect_image_header, Base64DecodeError};
use tauri::WebviewWindow;
#[cfg(target_os = "linux")]
use webkit2gtk::{gio, SnapshotOptions, SnapshotRegion, WebViewExt};

use crate::dto::WindowScreenshotDto;
use crate::error::IpcError;
#[cfg(target_os = "android")]
use crate::screenshot_android;

/// Maximum raw PNG byte length accepted for clipboard image writes and window captures (`32 MiB`).
pub const MAX_CLIPBOARD_IMAGE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum RFC 4648 Base64 byte length corresponding to [`MAX_CLIPBOARD_IMAGE_BYTES`].
pub const MAX_CLIPBOARD_IMAGE_BASE64_BYTES: usize = MAX_CLIPBOARD_IMAGE_BYTES.div_ceil(3) * 4;

/// Maximum accepted image width or height in pixels (`16,384 px`).
pub const MAX_CLIPBOARD_IMAGE_EDGE_PX: u32 = 16_384;

/// Maximum decoded pixel count accepted for clipboard images (`64 MP`, capping RGBA RAM at `256 MiB`).
pub const MAX_CLIPBOARD_IMAGE_PIXELS: u64 = 64 * 1024 * 1024;

/// Canonical 8-byte PNG file signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Maximum wall-clock wait for a single native main-window screenshot capture (`10 seconds`).
#[cfg(any(target_os = "linux", target_os = "windows"))]
const SCREENSHOT_CAPTURE_TIMEOUT: Duration = Duration::from_secs(10);

/// Win32 `CREATE_NO_WINDOW` creation flag preventing console flashes on Windows.
#[cfg(target_os = "windows")]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// PowerShell STA helper capturing one visible Stratomicon window client area via `PrintWindow`
/// (`PW_RENDERFULLCONTENT = 2`) with zero `unsafe` Rust code and zero external binaries.
#[cfg(target_os = "windows")]
const WINDOWS_WINDOW_CAPTURE_SCRIPT: &str = r#"
param([string]$HwndDecimal)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$code = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class StratomiconWindowCapture {
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    public static byte[] CapturePng(IntPtr hWnd) {
        RECT rect;
        if (!GetClientRect(hWnd, out rect)) {
            throw new InvalidOperationException("GetClientRect failed.");
        }
        int width = rect.Right - rect.Left;
        int height = rect.Bottom - rect.Top;
        if (width <= 0 || height <= 0 || width > 16384 || height > 16384) {
            throw new InvalidOperationException("Invalid window dimensions.");
        }
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
            using (var graphics = Graphics.FromImage(bitmap)) {
                IntPtr hdc = graphics.GetHdc();
                try {
                    const uint PW_CLIENTONLY = 1;
                    const uint PW_RENDERFULLCONTENT = 2;
                    if (!PrintWindow(hWnd, hdc, PW_CLIENTONLY | PW_RENDERFULLCONTENT)) {
                        if (!PrintWindow(hWnd, hdc, PW_RENDERFULLCONTENT)) {
                            throw new InvalidOperationException("PrintWindow failed.");
                        }
                    }
                } finally {
                    graphics.ReleaseHdc(hdc);
                }
            }
            using (var stream = new MemoryStream()) {
                bitmap.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }
    }
}
'@
Add-Type -TypeDefinition $code -ReferencedAssemblies 'System.Drawing'
$ptr = [IntPtr]::new([Int64]::Parse($HwndDecimal))
$bytes = [StratomiconWindowCapture]::CapturePng($ptr)
[Console]::OpenStandardOutput().Write($bytes, 0, $bytes.Length)
"#;

/// Validated decoded RGBA8888 bitmap ready for OS clipboard writes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DecodedRgbaImage {
    /// Image height in pixels.
    pub height: usize,
    /// Tightly packed 8-bit straight RGBA pixel buffer (`width * height * 4` bytes).
    pub rgba: Vec<u8>,
    /// Image width in pixels.
    pub width: usize,
}

/// Raw Cairo ARGB32 (premultiplied native-endian BGRA) frame handed off from the GTK main thread.
#[cfg(target_os = "linux")]
struct RawLinuxCairoFrame {
    bytes: Vec<u8>,
    height: u32,
    stride: usize,
    width: u32,
}

/// Captures the visible Stratomicon main `WebView` frame as a lossless PNG DTO before any
/// client-side selection overlay mounts.
///
/// # Errors
///
/// Returns [`IpcError::ScreenshotUnavailable`] when capture is unsupported or
/// [`IpcError::ScreenshotCaptureFailed`] when native snapshotting or PNG encoding fails.
pub(crate) fn capture_main_window_screenshot(
    window: &WebviewWindow,
) -> Result<WindowScreenshotDto, IpcError> {
    #[cfg(target_os = "linux")]
    {
        capture_linux_webview_screenshot(window)
    }

    #[cfg(target_os = "windows")]
    {
        capture_windows_webview_screenshot(window)
    }

    #[cfg(target_os = "android")]
    {
        let raw = screenshot_android::capture_android_window_screenshot_raw(window)?;
        let decoded = validate_and_decode_png_base64(&raw.png_base64)
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
        let width = raw
            .width
            .or_else(|| u32::try_from(decoded.width).ok())
            .ok_or(IpcError::ScreenshotCaptureFailed)?;
        let height = raw
            .height
            .or_else(|| u32::try_from(decoded.height).ok())
            .ok_or(IpcError::ScreenshotCaptureFailed)?;
        let scale_factor = raw
            .scale_factor
            .filter(|value| value.is_finite() && *value > 0.0)
            .unwrap_or(1.0);
        Ok(WindowScreenshotDto {
            height,
            png_base64: raw.png_base64,
            scale_factor,
            width,
        })
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "android")))]
    {
        let _ = window;
        Err(IpcError::ScreenshotUnavailable)
    }
}

/// Encodes tightly packed 8-bit straight RGBA pixels into a lossless PNG buffer.
///
/// # Errors
///
/// Returns [`IpcError::ScreenshotCaptureFailed`] when dimensions exceed bounds, buffer length
/// does not match `width * height * 4`, or PNG encoding fails.
#[cfg(any(target_os = "linux", test))]
pub fn encode_rgba_to_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, IpcError> {
    validate_image_dimensions(width, height, IpcError::ScreenshotCaptureFailed)?;
    let expected_len = expected_rgba_byte_len(width, height, IpcError::ScreenshotCaptureFailed)?;
    if rgba.len() != expected_len {
        return Err(IpcError::ScreenshotCaptureFailed);
    }

    let mut output = Vec::with_capacity(expected_len.min(1024 * 1024));
    {
        let mut encoder = Encoder::new(&mut output, width, height);
        encoder.set_color(ColorType::Rgba);
        encoder.set_depth(BitDepth::Eight);
        encoder.set_compression(Compression::Fast);
        encoder.set_filter(Filter::Sub);
        let mut writer = encoder
            .write_header()
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
        writer
            .write_image_data(rgba)
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    }
    if output.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    Ok(output)
}

/// Converts a Cairo `Format::ARgb32` buffer (little-endian premultiplied `B, G, R, A`) into
/// tightly packed straight `R, G, B, A` bytes.
///
/// # Errors
///
/// Returns [`IpcError::ScreenshotCaptureFailed`] when dimensions or stride are invalid or `bgra`
/// is shorter than `height * stride`.
#[cfg(test)]
pub fn unpremultiply_bgra_to_rgba(
    width: u32,
    height: u32,
    stride: usize,
    bgra: &[u8],
) -> Result<Vec<u8>, IpcError> {
    validate_image_dimensions(width, height, IpcError::ScreenshotCaptureFailed)?;
    let row_bytes = usize::try_from(width)
        .ok()
        .and_then(|value| value.checked_mul(4))
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    if stride < row_bytes {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let height_usize = usize::try_from(height).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let required_src = stride
        .checked_mul(height_usize)
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    if bgra.len() < required_src {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let total_rgba = expected_rgba_byte_len(width, height, IpcError::ScreenshotCaptureFailed)?;
    let mut rgba = vec![0_u8; total_rgba];

    for row in 0..height_usize {
        let src_start = row * stride;
        let dst_start = row * row_bytes;
        let src_row = &bgra[src_start..src_start + row_bytes];
        let dst_row = &mut rgba[dst_start..dst_start + row_bytes];
        let (src_pixels, _) = src_row.as_chunks::<4>();
        let (dst_pixels, _) = dst_row.as_chunks_mut::<4>();
        for (src_px, dst_px) in src_pixels.iter().zip(dst_pixels.iter_mut()) {
            *dst_px = convert_premultiplied_bgra_pixel(*src_px);
        }
    }
    Ok(rgba)
}

/// Converts a Cairo `Format::ARgb32` buffer (little-endian premultiplied `B, G, R, A`) into
/// tightly packed straight `R, G, B, A` pixels in place, eliminating the second full-frame buffer.
///
/// Since `row_bytes <= stride`, compacting each row downward (`row * row_bytes <= row * stride`)
/// never overwrites unread source rows.
///
/// # Errors
///
/// Returns [`IpcError::ScreenshotCaptureFailed`] when dimensions or stride are invalid or
/// `buffer` is shorter than `height * stride`.
#[cfg(any(target_os = "linux", test))]
pub fn unpremultiply_bgra_to_rgba_in_place(
    width: u32,
    height: u32,
    stride: usize,
    buffer: &mut Vec<u8>,
) -> Result<(), IpcError> {
    validate_image_dimensions(width, height, IpcError::ScreenshotCaptureFailed)?;
    let row_bytes = usize::try_from(width)
        .ok()
        .and_then(|value| value.checked_mul(4))
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    if stride < row_bytes {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let height_usize = usize::try_from(height).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let required_src = stride
        .checked_mul(height_usize)
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    if buffer.len() < required_src {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let total_rgba = expected_rgba_byte_len(width, height, IpcError::ScreenshotCaptureFailed)?;

    for row in 0..height_usize {
        let src_start = row * stride;
        let dst_start = row * row_bytes;
        if dst_start != src_start {
            buffer.copy_within(src_start..src_start + row_bytes, dst_start);
        }
        let (pixels, _) = buffer[dst_start..dst_start + row_bytes].as_chunks_mut::<4>();
        for pixel in pixels {
            *pixel = convert_premultiplied_bgra_pixel(*pixel);
        }
    }
    buffer.truncate(total_rgba);
    Ok(())
}

/// Validates and decodes an RFC 4648 Base64-encoded PNG image into bounded straight RGBA8888 bytes.
///
/// Enforces Base64 length, raw PNG byte cap (`32 MiB`), PNG signature, and pixel dimension caps
/// (`<= 16384x16384`, `<= 64 MP`) before allocating the decoded pixel buffer.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardImageTooLarge`] when payload size exceeds bounds or
/// [`IpcError::InvalidClipboardImage`] when Base64 or PNG decoding fails.
pub fn validate_and_decode_png_base64(raw_base64: &str) -> Result<DecodedRgbaImage, IpcError> {
    if raw_base64.is_empty() {
        return Err(IpcError::InvalidClipboardImage);
    }
    if raw_base64.len() > MAX_CLIPBOARD_IMAGE_BASE64_BYTES {
        return Err(IpcError::ClipboardImageTooLarge);
    }
    let png_bytes = decode_base64_strict(raw_base64, MAX_CLIPBOARD_IMAGE_BYTES).map_err(
        |error| match error {
            Base64DecodeError::OutputTooLarge => IpcError::ClipboardImageTooLarge,
            _ => IpcError::InvalidClipboardImage,
        },
    )?;
    validate_and_decode_png_bytes(&png_bytes)
}

/// Validates and decodes raw PNG bytes into bounded straight RGBA8888 pixels.
///
/// # Errors
///
/// Returns [`IpcError::ClipboardImageTooLarge`] when `png_bytes` exceeds
/// [`MAX_CLIPBOARD_IMAGE_BYTES`] or [`IpcError::InvalidClipboardImage`] when the PNG is malformed
/// or exceeds dimension bounds.
pub fn validate_and_decode_png_bytes(png_bytes: &[u8]) -> Result<DecodedRgbaImage, IpcError> {
    if png_bytes.is_empty() {
        return Err(IpcError::InvalidClipboardImage);
    }
    if png_bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(IpcError::ClipboardImageTooLarge);
    }
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..PNG_SIGNATURE.len()] != PNG_SIGNATURE {
        return Err(IpcError::InvalidClipboardImage);
    }
    let header = inspect_image_header(png_bytes).ok_or(IpcError::InvalidClipboardImage)?;
    validate_image_dimensions(header.width, header.height, IpcError::InvalidClipboardImage)?;

    #[cfg(not(target_os = "android"))]
    {
        decode_validated_png_desktop(png_bytes)
    }

    #[cfg(target_os = "android")]
    {
        let width = usize::try_from(header.width).map_err(|_| IpcError::InvalidClipboardImage)?;
        let height = usize::try_from(header.height).map_err(|_| IpcError::InvalidClipboardImage)?;
        Ok(DecodedRgbaImage {
            height,
            rgba: Vec::new(),
            width,
        })
    }
}

/// Captures the visible Linux `WebKitGTK` `WebView` frame off-lock using `WebViewExt::snapshot` and
/// `cairo::Surface::map_to_image`, keeping BGRA conversion and PNG encoding off the GTK UI thread.
#[cfg(target_os = "linux")]
fn capture_linux_webview_screenshot(
    window: &WebviewWindow,
) -> Result<WindowScreenshotDto, IpcError> {
    let scale_factor = window
        .scale_factor()
        .ok()
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(1.0);
    let (sender, receiver) = mpsc::sync_channel::<Result<RawLinuxCairoFrame, IpcError>>(1);
    window
        .with_webview(move |platform_webview| {
            let webkit_view = platform_webview.inner();
            webkit_view.snapshot(
                SnapshotRegion::Visible,
                SnapshotOptions::NONE,
                None::<&gio::Cancellable>,
                move |snapshot_result| {
                    let frame_result = snapshot_result
                        .map_err(|_| IpcError::ScreenshotCaptureFailed)
                        .and_then(|surface| extract_cairo_surface_frame(&surface));
                    let _ = sender.send(frame_result);
                },
            );
        })
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;

    let mut frame = receiver
        .recv_timeout(SCREENSHOT_CAPTURE_TIMEOUT)
        .map_err(|_| IpcError::ScreenshotCaptureFailed)??;
    let width = frame.width;
    let height = frame.height;
    unpremultiply_bgra_to_rgba_in_place(width, height, frame.stride, &mut frame.bytes)?;
    let png_bytes = encode_rgba_to_png(width, height, &frame.bytes)?;
    drop(frame);
    let png_base64 = encode_base64(&png_bytes);
    drop(png_bytes);
    Ok(WindowScreenshotDto {
        height,
        png_base64,
        scale_factor,
        width,
    })
}

/// Captures the visible Windows `WebView2` client area via `PrintWindow(..., PW_RENDERFULLCONTENT)`
/// in a bounded zero-`unsafe` `PowerShell` STA helper without flashing a console window.
#[cfg(target_os = "windows")]
fn capture_windows_webview_screenshot(
    window: &WebviewWindow,
) -> Result<WindowScreenshotDto, IpcError> {
    let scale_factor = window
        .scale_factor()
        .ok()
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or(1.0);
    let hwnd = window
        .hwnd()
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let hwnd_decimal = hwnd.0.addr().to_string();

    let mut child = Command::new("powershell.exe")
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-STA",
            "-Command",
            WINDOWS_WINDOW_CAPTURE_SCRIPT,
            "-HwndDecimal",
            &hwnd_decimal,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(WINDOWS_CREATE_NO_WINDOW)
        .spawn()
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;

    let mut stdout = child
        .stdout
        .take()
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    let (sender, receiver) = mpsc::sync_channel::<Result<Vec<u8>, IpcError>>(1);
    let read_cap = u64::try_from(MAX_CLIPBOARD_IMAGE_BYTES.saturating_add(1)).unwrap_or(u64::MAX);
    let _reader_thread = thread::Builder::new()
        .name("stratomicon-win-screenshot".to_owned())
        .spawn(move || {
            let mut buffer = Vec::new();
            let outcome = stdout
                .by_ref()
                .take(read_cap)
                .read_to_end(&mut buffer)
                .map_err(|_| IpcError::ScreenshotCaptureFailed)
                .map(|_| buffer);
            let _ = sender.send(outcome);
        });

    let png_bytes = if let Ok(result) = receiver.recv_timeout(SCREENSHOT_CAPTURE_TIMEOUT) {
        let status = child
            .wait()
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
        if !status.success() {
            return Err(IpcError::ScreenshotCaptureFailed);
        }
        result?
    } else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(IpcError::ScreenshotCaptureFailed);
    };

    if png_bytes.is_empty() || png_bytes.len() > MAX_CLIPBOARD_IMAGE_BYTES {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    if png_bytes.len() < PNG_SIGNATURE.len() || png_bytes[..PNG_SIGNATURE.len()] != PNG_SIGNATURE {
        return Err(IpcError::ScreenshotCaptureFailed);
    }
    let header = inspect_image_header(&png_bytes).ok_or(IpcError::ScreenshotCaptureFailed)?;
    validate_image_dimensions(
        header.width,
        header.height,
        IpcError::ScreenshotCaptureFailed,
    )?;

    Ok(WindowScreenshotDto {
        height: header.height,
        png_base64: encode_base64(&png_bytes),
        scale_factor,
        width: header.width,
    })
}

/// Decodes pre-verified PNG bytes to tightly packed straight RGBA8888 using `png::Decoder`.
#[cfg(not(target_os = "android"))]
fn decode_validated_png_desktop(png_bytes: &[u8]) -> Result<DecodedRgbaImage, IpcError> {
    let mut decoder = Decoder::new(Cursor::new(png_bytes));
    decoder.set_transformations(Transformations::EXPAND | Transformations::STRIP_16);
    let mut reader = decoder
        .read_info()
        .map_err(|_| IpcError::InvalidClipboardImage)?;
    let info = reader.info();
    let width = info.width;
    let height = info.height;
    validate_image_dimensions(width, height, IpcError::InvalidClipboardImage)?;
    let output_len = reader
        .output_buffer_size()
        .ok_or(IpcError::InvalidClipboardImage)?;
    let max_rgba_bytes = expected_rgba_byte_len(width, height, IpcError::InvalidClipboardImage)?;
    if output_len > max_rgba_bytes {
        return Err(IpcError::InvalidClipboardImage);
    }

    let mut raw = vec![0_u8; output_len];
    let frame_info = reader
        .next_frame(&mut raw)
        .map_err(|_| IpcError::InvalidClipboardImage)?;
    let frame_len = frame_info.buffer_size();
    if frame_len > raw.len() {
        return Err(IpcError::InvalidClipboardImage);
    }
    raw.truncate(frame_len);
    let rgba = expand_png_frame_to_rgba(frame_info.color_type, width, height, raw)?;
    let width_usize = usize::try_from(width).map_err(|_| IpcError::InvalidClipboardImage)?;
    let height_usize = usize::try_from(height).map_err(|_| IpcError::InvalidClipboardImage)?;
    Ok(DecodedRgbaImage {
        height: height_usize,
        rgba,
        width: width_usize,
    })
}

/// Expands decoded 8-bit PNG pixels (`Rgba`, `Rgb`, `GrayscaleAlpha`, `Grayscale`) to RGBA8888,
/// returning `ColorType::Rgba` buffers directly by value without a second full-frame allocation.
#[cfg(not(target_os = "android"))]
fn expand_png_frame_to_rgba(
    color_type: ColorType,
    width: u32,
    height: u32,
    bytes: Vec<u8>,
) -> Result<Vec<u8>, IpcError> {
    let pixel_count = usize::try_from(u64::from(width) * u64::from(height))
        .map_err(|_| IpcError::InvalidClipboardImage)?;
    let expected_rgba = expected_rgba_byte_len(width, height, IpcError::InvalidClipboardImage)?;
    match color_type {
        ColorType::Rgba => {
            if bytes.len() != expected_rgba {
                return Err(IpcError::InvalidClipboardImage);
            }
            Ok(bytes)
        }
        ColorType::Rgb => {
            let expected_rgb = pixel_count
                .checked_mul(3)
                .ok_or(IpcError::InvalidClipboardImage)?;
            if bytes.len() != expected_rgb {
                return Err(IpcError::InvalidClipboardImage);
            }
            let mut rgba = Vec::with_capacity(expected_rgba);
            let (rgb_pixels, _) = bytes.as_chunks::<3>();
            for pixel in rgb_pixels {
                rgba.extend_from_slice(&[pixel[0], pixel[1], pixel[2], 255]);
            }
            Ok(rgba)
        }
        ColorType::GrayscaleAlpha => {
            let expected_ga = pixel_count
                .checked_mul(2)
                .ok_or(IpcError::InvalidClipboardImage)?;
            if bytes.len() != expected_ga {
                return Err(IpcError::InvalidClipboardImage);
            }
            let mut rgba = Vec::with_capacity(expected_rgba);
            let (ga_pixels, _) = bytes.as_chunks::<2>();
            for pixel in ga_pixels {
                rgba.extend_from_slice(&[pixel[0], pixel[0], pixel[0], pixel[1]]);
            }
            Ok(rgba)
        }
        ColorType::Grayscale => {
            if bytes.len() != pixel_count {
                return Err(IpcError::InvalidClipboardImage);
            }
            let mut rgba = Vec::with_capacity(expected_rgba);
            for &gray in &bytes {
                rgba.extend_from_slice(&[gray, gray, gray, 255]);
            }
            Ok(rgba)
        }
        ColorType::Indexed => Err(IpcError::InvalidClipboardImage),
    }
}

/// Computes `width * height * 4` with overflow checks.
#[cfg(not(target_os = "android"))]
fn expected_rgba_byte_len(width: u32, height: u32, error: IpcError) -> Result<usize, IpcError> {
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or(error)?;
    let bytes = pixels
        .checked_mul(4)
        .ok_or(IpcError::ScreenshotCaptureFailed)?;
    usize::try_from(bytes).map_err(|_| IpcError::ScreenshotCaptureFailed)
}

/// Extracts bounded ARGB32 pixel bytes from any Cairo surface returned by `WebViewExt::snapshot`.
#[cfg(target_os = "linux")]
fn extract_cairo_surface_frame(surface: &cairo::Surface) -> Result<RawLinuxCairoFrame, IpcError> {
    let mapped = surface
        .map_to_image(None)
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let raw_width = mapped.width();
    let raw_height = mapped.height();
    let width = u32::try_from(raw_width).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let height = u32::try_from(raw_height).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    validate_image_dimensions(width, height, IpcError::ScreenshotCaptureFailed)?;

    let mut owned = cairo::ImageSurface::create(cairo::Format::ARgb32, raw_width, raw_height)
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    {
        let context = cairo::Context::new(&owned).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
        context.set_operator(cairo::Operator::Source);
        context
            .set_source_surface(&*mapped, 0.0, 0.0)
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
        context
            .paint()
            .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    }
    drop(mapped);

    let stride = usize::try_from(owned.stride()).map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    let data = owned
        .data()
        .map_err(|_| IpcError::ScreenshotCaptureFailed)?;
    Ok(RawLinuxCairoFrame {
        bytes: data.to_vec(),
        height,
        stride,
        width,
    })
}

/// Converts one premultiplied little-endian BGRA pixel into straight RGBA8888.
#[cfg(any(target_os = "linux", test))]
#[inline]
fn convert_premultiplied_bgra_pixel(pixel: [u8; 4]) -> [u8; 4] {
    let [blue, green, red, alpha] = pixel;
    match alpha {
        0 => [0, 0, 0, 0],
        255 => [red, green, blue, 255],
        _ => {
            let alpha_u32 = u32::from(alpha);
            let half = alpha_u32 / 2;
            [
                unpremultiply_channel(red, alpha_u32, half),
                unpremultiply_channel(green, alpha_u32, half),
                unpremultiply_channel(blue, alpha_u32, half),
                alpha,
            ]
        }
    }
}

/// Converts one premultiplied 8-bit color channel back to straight alpha using rounded integer math.
#[cfg(any(target_os = "linux", test))]
#[inline]
fn unpremultiply_channel(premultiplied: u8, alpha: u32, half_alpha: u32) -> u8 {
    let unpremultiplied = (u32::from(premultiplied) * 255 + half_alpha) / alpha;
    u8::try_from(unpremultiplied.min(255)).unwrap_or(255)
}

/// Verifies `width` and `height` are positive, within [`MAX_CLIPBOARD_IMAGE_EDGE_PX`], and within
/// [`MAX_CLIPBOARD_IMAGE_PIXELS`].
fn validate_image_dimensions(width: u32, height: u32, error: IpcError) -> Result<(), IpcError> {
    if width == 0
        || height == 0
        || width > MAX_CLIPBOARD_IMAGE_EDGE_PX
        || height > MAX_CLIPBOARD_IMAGE_EDGE_PX
    {
        return Err(error);
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > MAX_CLIPBOARD_IMAGE_PIXELS {
        return Err(error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_and_decode_png_base64_round_trips_rgba_pixels() {
        let rgba = vec![
            255, 0, 0, 255, 0, 255, 0, 255, // row 0
            0, 0, 255, 128, 255, 255, 255, 0, // row 1
        ];
        let encoded = encode_rgba_to_png(2, 2, &rgba).expect("encode 2x2 RGBA PNG");
        assert_eq!(&encoded[..8], &PNG_SIGNATURE);

        let base64 = encode_base64(&encoded);
        let decoded = validate_and_decode_png_base64(&base64).expect("decode PNG base64");
        assert_eq!(decoded.width, 2);
        assert_eq!(decoded.height, 2);
        assert_eq!(decoded.rgba, rgba);
    }

    #[test]
    fn validate_and_decode_png_base64_rejects_empty_non_png_and_oversized_payloads() {
        assert!(matches!(
            validate_and_decode_png_base64(""),
            Err(IpcError::InvalidClipboardImage)
        ));
        assert!(matches!(
            validate_and_decode_png_base64("not-valid-base64!!!"),
            Err(IpcError::InvalidClipboardImage)
        ));
        let plain_text_b64 = encode_base64(b"hello world");
        assert!(matches!(
            validate_and_decode_png_base64(&plain_text_b64),
            Err(IpcError::InvalidClipboardImage)
        ));
        let oversized = "A".repeat(MAX_CLIPBOARD_IMAGE_BASE64_BYTES + 4);
        assert!(matches!(
            validate_and_decode_png_base64(&oversized),
            Err(IpcError::ClipboardImageTooLarge)
        ));
    }

    #[test]
    fn validate_and_decode_png_bytes_rejects_decompression_bomb_dimensions() {
        // Minimal PNG header claiming 20000 x 20000 (> MAX_CLIPBOARD_IMAGE_EDGE_PX).
        let mut crafted = Vec::from(PNG_SIGNATURE);
        crafted.extend_from_slice(&13_u32.to_be_bytes());
        crafted.extend_from_slice(b"IHDR");
        crafted.extend_from_slice(&20_000_u32.to_be_bytes());
        crafted.extend_from_slice(&20_000_u32.to_be_bytes());
        crafted.extend_from_slice(&[8, 6, 0, 0, 0]);
        crafted.extend_from_slice(&0_u32.to_be_bytes());

        assert!(matches!(
            validate_and_decode_png_bytes(&crafted),
            Err(IpcError::InvalidClipboardImage)
        ));
    }

    #[test]
    fn unpremultiply_bgra_to_rgba_converts_opaque_transparent_and_semi_transparent_pixels() {
        // Row stride has 4 trailing padding bytes (16 bytes stride for 3-pixel row).
        let bgra = vec![
            // px0: opaque red (B=0, G=0, R=255, A=255)
            0, 0, 255, 255, // px1: fully transparent (should zero RGB)
            10, 20, 30, 0, // px2: 50% green (B=0, G=64, R=0, A=128 -> G~=128)
            0, 64, 0, 128, // stride padding
            0xFF, 0xFF, 0xFF, 0xFF,
        ];
        let rgba = unpremultiply_bgra_to_rgba(3, 1, 16, &bgra).expect("convert BGRA row");
        assert_eq!(rgba.len(), 12);
        assert_eq!(&rgba[0..4], &[255, 0, 0, 255]);
        assert_eq!(&rgba[4..8], &[0, 0, 0, 0]);
        assert_eq!(rgba[8], 0);
        assert_eq!(rgba[9], 128);
        assert_eq!(rgba[10], 0);
        assert_eq!(rgba[11], 128);
    }

    #[test]
    fn unpremultiply_bgra_to_rgba_rejects_short_stride_or_buffer() {
        assert!(matches!(
            unpremultiply_bgra_to_rgba(2, 1, 4, &[0; 8]),
            Err(IpcError::ScreenshotCaptureFailed)
        ));
        assert!(matches!(
            unpremultiply_bgra_to_rgba(2, 2, 8, &[0; 8]),
            Err(IpcError::ScreenshotCaptureFailed)
        ));
    }

    #[test]
    fn decode_rgb_png_expands_cleanly_to_opaque_rgba() {
        let mut png_buffer = Vec::new();
        {
            let mut encoder = Encoder::new(&mut png_buffer, 2, 1);
            encoder.set_color(ColorType::Rgb);
            encoder.set_depth(BitDepth::Eight);
            let mut writer = encoder.write_header().expect("write RGB PNG header");
            writer
                .write_image_data(&[10, 20, 30, 40, 50, 60])
                .expect("write RGB PNG body");
        }
        let decoded = validate_and_decode_png_bytes(&png_buffer).expect("decode RGB PNG");
        assert_eq!(decoded.width, 2);
        assert_eq!(decoded.height, 1);
        assert_eq!(decoded.rgba, vec![10, 20, 30, 255, 40, 50, 60, 255]);
    }

    #[test]
    fn unpremultiply_bgra_to_rgba_in_place_matches_allocating_conversion_across_strides() {
        // Multi-row 3x2 image with tight stride (12) and padded strides (16 and 20).
        let row0 = [
            0_u8, 0, 255, 255, // opaque red
            10, 20, 30, 0, // fully transparent
            0, 64, 0, 128, // 50% green
        ];
        let row1 = [
            128_u8, 0, 0, 128, // 50% blue
            32, 64, 96, 192, // mixed semi-transparent
            12, 34, 56, 255, // opaque arbitrary
        ];
        for stride in [12_usize, 16, 20] {
            let pad = stride - 12;
            let mut input = Vec::with_capacity(stride * 2);
            input.extend_from_slice(&row0);
            input.extend(std::iter::repeat_n(0xEE_u8, pad));
            input.extend_from_slice(&row1);
            input.extend(std::iter::repeat_n(0xDD_u8, pad));

            let expected =
                unpremultiply_bgra_to_rgba(3, 2, stride, &input).expect("allocating conversion");
            let mut in_place = input.clone();
            unpremultiply_bgra_to_rgba_in_place(3, 2, stride, &mut in_place)
                .expect("in-place conversion");
            assert_eq!(
                in_place, expected,
                "in-place BGRA->RGBA must be bit-exact for stride={stride}"
            );
        }

        let mut short_stride = vec![0_u8; 8];
        assert!(matches!(
            unpremultiply_bgra_to_rgba_in_place(2, 1, 4, &mut short_stride),
            Err(IpcError::ScreenshotCaptureFailed)
        ));
        let mut short_buf = vec![0_u8; 8];
        assert!(matches!(
            unpremultiply_bgra_to_rgba_in_place(2, 2, 8, &mut short_buf),
            Err(IpcError::ScreenshotCaptureFailed)
        ));
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn expand_png_frame_to_rgba_moves_rgba_buffer_without_copying() {
        let input = vec![10_u8, 20, 30, 255, 40, 50, 60, 128];
        let input_ptr = input.as_ptr();
        let output =
            expand_png_frame_to_rgba(ColorType::Rgba, 2, 1, input).expect("move RGBA frame");
        assert_eq!(
            output.as_ptr(),
            input_ptr,
            "ColorType::Rgba must return owned Vec<u8> directly without reallocating"
        );
    }
}
