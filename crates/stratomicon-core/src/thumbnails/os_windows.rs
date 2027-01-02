// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Windows Shell `IShellItemImageFactory` thumbnail backend using a lazy, persistent STA worker
//! over `stdin`/`stdout` JSON lines (`CREATE_NO_WINDOW`, zero new Cargo dependencies, zero `unsafe`).

#[cfg(target_os = "windows")]
use std::env;
#[cfg(target_os = "windows")]
use std::fs;
#[cfg(target_os = "windows")]
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
#[cfg(target_os = "windows")]
use std::path::PathBuf;
#[cfg(target_os = "windows")]
use std::process::{Child, ChildStdin, Command, Stdio};
#[cfg(target_os = "windows")]
use std::sync::{mpsc, Mutex};
#[cfg(target_os = "windows")]
use std::thread;
#[cfg(target_os = "windows")]
use std::time::{Duration, Instant};

use serde_json::{json, Value as JsonValue};
use stratomicon_library::sanitize_single_line_label;

use crate::error::CoreError;
#[cfg(target_os = "windows")]
use crate::fs_util::is_symlink_or_reparse_point;

#[cfg(target_os = "windows")]
use super::os_backend::OsThumbnailBackend;
use super::types::OsThumbnailOutcome;
#[cfg(target_os = "windows")]
use super::types::{
    OsThumbnailRequest, THUMBNAIL_JOB_TIMEOUT_SECS, THUMBNAIL_WINDOWS_COLD_TIMEOUT_SECS,
    VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS,
};

/// Maximum sanitized detail bytes retained from a Windows worker error reply.
const MAX_WINDOWS_ERROR_BYTES: usize = 160;

/// Maximum legacy Win32 `MAX_PATH` UTF-16 code-unit length for stripping `\\?\<drive>:\`.
const WINDOWS_LEGACY_MAX_PATH_CHARS: usize = 260;

/// Win32 `CREATE_NO_WINDOW` process creation flag preventing console flashes.
#[cfg(target_os = "windows")]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Maximum idle duration before the warm STA worker is recycled cleanly (`60 seconds`).
#[cfg(target_os = "windows")]
const WINDOWS_WORKER_IDLE_TTL: Duration = Duration::from_secs(60);

/// Static PowerShell STA worker bootstrap compiling an `IShellItemImageFactory` interop helper
/// once and reading newline-delimited JSON requests from `stdin` without touching command-line args.
#[cfg(target_os = "windows")]
const WINDOWS_THUMBNAIL_WORKER_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$code = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public static class StratomiconThumbHost {
    [StructLayout(LayoutKind.Sequential)]
    private struct SIZE { public int cx; public int cy; }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAP {
        public int bmType; public int bmWidth; public int bmHeight;
        public int bmWidthBytes; public ushort bmPlanes; public ushort bmBitsPixel;
        public IntPtr bmBits;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER {
        public uint biSize; public int biWidth; public int biHeight;
        public ushort biPlanes; public ushort biBitCount; public uint biCompression;
        public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter;
        public uint biClrUsed; public uint biClrImportant;
    }

    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b")]
    private interface IShellItemImageFactory {
        [PreserveSig]
        int GetImage(SIZE size, uint flags, out IntPtr phbm);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int SHCreateItemFromParsingName(
        string pszPath, IntPtr pbc, ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll")]
    private static extern int GetObject(IntPtr hObject, int cbBuffer, out BITMAP lpvObject);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern int GetDIBits(
        IntPtr hdc, IntPtr hbm, uint start, uint cLines,
        IntPtr lpvBits, ref BITMAPINFOHEADER lpbmi, uint usage);

    public static int ExtractPng(string inputPath, string outputPath, int sizePx, out int outWidth, out int outHeight) {
        outWidth = 0; outHeight = 0;
        Guid iid = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");
        IShellItemImageFactory factory = null;
        IntPtr hBitmap = IntPtr.Zero;
        try {
            int hrCreate = SHCreateItemFromParsingName(inputPath, IntPtr.Zero, ref iid, out factory);
            if (hrCreate != 0 || factory == null) { return hrCreate != 0 ? hrCreate : unchecked((int)0x80004005); }
            SIZE sz = new SIZE { cx = sizePx, cy = sizePx };
            // SIIGBF_RESIZETOFIT (0x00) | SIIGBF_THUMBNAILONLY (0x08)
            int hrImg = factory.GetImage(sz, 0x08u, out hBitmap);
            if (hrImg != 0 || hBitmap == IntPtr.Zero) { return hrImg != 0 ? hrImg : unchecked((int)0x8004B200); }

            BITMAP bm;
            if (GetObject(hBitmap, Marshal.SizeOf(typeof(BITMAP)), out bm) == 0 || bm.bmWidth <= 0 || bm.bmHeight <= 0) {
                return unchecked((int)0x80004005);
            }
            if (bm.bmWidth > 2048 || bm.bmHeight > 2048) {
                return unchecked((int)0x80070057);
            }
            outWidth = bm.bmWidth;
            outHeight = bm.bmHeight;

            if (bm.bmBitsPixel == 32) {
                IntPtr hdc = CreateCompatibleDC(IntPtr.Zero);
                try {
                    BITMAPINFOHEADER bi = new BITMAPINFOHEADER {
                        biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER)),
                        biWidth = bm.bmWidth,
                        biHeight = -bm.bmHeight,
                        biPlanes = 1,
                        biBitCount = 32,
                        biCompression = 0
                    };
                    using (Bitmap bmp = new Bitmap(bm.bmWidth, bm.bmHeight, PixelFormat.Format32bppArgb)) {
                        BitmapData data = bmp.LockBits(new Rectangle(0, 0, bm.bmWidth, bm.bmHeight), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                        try {
                            GetDIBits(hdc, hBitmap, 0, (uint)bm.bmHeight, data.Scan0, ref bi, 0);
                        } finally {
                            bmp.UnlockBits(data);
                        }
                        bmp.Save(outputPath, ImageFormat.Png);
                    }
                } finally {
                    if (hdc != IntPtr.Zero) { DeleteDC(hdc); }
                }
            } else {
                using (Bitmap bmp = Image.FromHbitmap(hBitmap)) {
                    bmp.Save(outputPath, ImageFormat.Png);
                }
            }
            return 0;
        } finally {
            if (hBitmap != IntPtr.Zero) { DeleteObject(hBitmap); }
            if (factory != null) { Marshal.ReleaseComObject(factory); }
        }
    }
}
'@
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing
[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
        $req = $line | ConvertFrom-Json
        $w = 0; $h = 0
        $hr = [StratomiconThumbHost]::ExtractPng([string]$req.path, [string]$req.output, [int]$req.size, [ref]$w, [ref]$h)
        if ($hr -eq 0) {
            $resp = @{ id = [int64]$req.id; ok = $true; width = $w; height = $h } | ConvertTo-Json -Compress
        } else {
            $hex = ('0x{0:X8}' -f ($hr -band 0xFFFFFFFF))
            $resp = @{ id = [int64]$req.id; ok = $false; hresult = $hex } | ConvertTo-Json -Compress
        }
    } catch {
        $resp = @{ id = 0; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    }
    [Console]::Out.WriteLine($resp)
    [Console]::Out.Flush()
}
"#;

/// Parsed response line emitted by the Windows STA thumbnail worker.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum WindowsWorkerReply {
    /// Worker reported an operational COM or runtime error.
    Failed { detail: String, id: u64 },
    /// Worker extracted and saved a PNG thumbnail.
    Ok {
        height: Option<u32>,
        id: u64,
        width: Option<u32>,
    },
    /// Windows Shell reported no thumbnail handler exists for this file type (`WTS_E_*`).
    Unsupported { id: u64 },
}

/// State transition decision returned after validating a raw Windows STA worker reply line.
#[derive(Debug)]
pub(crate) enum WindowsWorkerReplyAction {
    /// Keep the warm worker alive and return this outcome.
    KeepWorker(Result<OsThumbnailOutcome, CoreError>),
    /// Terminate and discard the warm worker before returning this error.
    ResetWorker(CoreError),
}

/// Active warm Windows PowerShell STA child process with dedicated stdout reader channel.
#[cfg(target_os = "windows")]
struct WarmWindowsWorker {
    child: Child,
    last_used: Instant,
    next_request_id: u64,
    stdin: ChildStdin,
    stdout_rx: mpsc::Receiver<String>,
}

#[cfg(target_os = "windows")]
impl WarmWindowsWorker {
    /// Terminates and reaps the child worker process.
    fn terminate(mut self) {
        drop(self.stdin);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// Windows OS thumbnail backend docking onto `IShellItemImageFactory` via a warm STA helper.
#[cfg(target_os = "windows")]
pub struct WindowsOsThumbnailBackend {
    worker: Mutex<Option<WarmWindowsWorker>>,
}

#[cfg(target_os = "windows")]
impl WindowsOsThumbnailBackend {
    /// Creates an idle Windows OS thumbnail backend (spawning lazily on first thumbnail request).
    #[must_use]
    pub const fn new() -> Self {
        Self {
            worker: Mutex::new(None),
        }
    }
}

#[cfg(target_os = "windows")]
impl Default for WindowsOsThumbnailBackend {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsOsThumbnailBackend {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(target_os = "windows")]
impl OsThumbnailBackend for WindowsOsThumbnailBackend {
    fn backend_name(&self) -> &'static str {
        "os:windows:shell"
    }

    fn generate_thumbnail(
        &self,
        request: &OsThumbnailRequest,
    ) -> Result<OsThumbnailOutcome, CoreError> {
        let mut guard = self
            .worker
            .lock()
            .map_err(|_| CoreError::ThumbnailOsBackendFailed {
                detail: "Windows thumbnail worker lock poisoned".into(),
            })?;

        if let Some(existing) = guard.as_ref() {
            if existing.last_used.elapsed() >= WINDOWS_WORKER_IDLE_TTL {
                if let Some(stale) = guard.take() {
                    stale.terminate();
                }
            }
        }

        if guard.is_none() {
            *guard = Some(spawn_warm_windows_worker()?);
        }

        let Some(active) = guard.as_mut() else {
            return Err(CoreError::ThumbnailOsBackendUnavailable {
                detail: "Windows thumbnail worker could not initialize".into(),
            });
        };
        active.next_request_id = active.next_request_id.wrapping_add(1).max(1);
        let request_id = active.next_request_id;
        let payload_line = format_windows_worker_request(
            request_id,
            &request.canonical_path.to_string_lossy(),
            &request.output_path.to_string_lossy(),
            request.bucket.max_edge_px(),
        );

        let write_result = active
            .stdin
            .write_all(payload_line.as_bytes())
            .and_then(|()| active.stdin.write_all(b"\n"))
            .and_then(|()| active.stdin.flush());
        if let Err(error) = write_result {
            if let Some(broken) = guard.take() {
                broken.terminate();
            }
            return Err(CoreError::ThumbnailOsBackendFailed {
                detail: sanitize_single_line_label(
                    &format!("failed writing to Windows thumbnail worker: {error}"),
                    MAX_WINDOWS_ERROR_BYTES,
                ),
            });
        }

        let job_timeout_secs = if request
            .mime_type
            .trim()
            .to_ascii_lowercase()
            .starts_with("video/")
        {
            VIDEO_THUMBNAIL_JOB_TIMEOUT_SECS
        } else {
            THUMBNAIL_JOB_TIMEOUT_SECS
        };
        let raw_line = match active
            .stdout_rx
            .recv_timeout(Duration::from_secs(job_timeout_secs))
        {
            Ok(line) => {
                active.last_used = Instant::now();
                line
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Some(hung) = guard.take() {
                    hung.terminate();
                }
                return Err(CoreError::ThumbnailTimeout);
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(crashed) = guard.take() {
                    crashed.terminate();
                }
                return Err(CoreError::ThumbnailOsBackendFailed {
                    detail: "Windows thumbnail worker exited unexpectedly".into(),
                });
            }
        };

        let output_exists = fs::symlink_metadata(&request.output_path)
            .is_ok_and(|meta| !is_symlink_or_reparse_point(&meta) && meta.file_type().is_file());
        apply_windows_worker_reply(
            &mut guard,
            &raw_line,
            request_id,
            output_exists,
            WarmWindowsWorker::terminate,
        )
    }

    fn shutdown(&self) {
        if let Ok(mut guard) = self.worker.lock() {
            if let Some(worker) = guard.take() {
                worker.terminate();
            }
        }
    }
}

/// Applies reply validation to a warm worker slot, terminating and clearing it on any parse
/// error or `id != request_id` mismatch across every reply variant.
pub(crate) fn apply_windows_worker_reply<W>(
    slot: &mut Option<W>,
    raw_line: &str,
    request_id: u64,
    output_exists: bool,
    terminate: impl FnOnce(W),
) -> Result<OsThumbnailOutcome, CoreError> {
    match evaluate_windows_worker_reply(raw_line, request_id, output_exists) {
        WindowsWorkerReplyAction::KeepWorker(result) => result,
        WindowsWorkerReplyAction::ResetWorker(error) => {
            if let Some(broken) = slot.take() {
                terminate(broken);
            }
            Err(error)
        }
    }
}

/// Validates one raw stdout line from the warm Windows STA worker against `request_id` and
/// `output_exists`, deciding whether the worker stays warm or must be terminated and cleared.
#[must_use]
pub(crate) fn evaluate_windows_worker_reply(
    raw_line: &str,
    request_id: u64,
    output_exists: bool,
) -> WindowsWorkerReplyAction {
    let reply = match parse_windows_worker_reply(raw_line) {
        Ok(parsed) => parsed,
        Err(error) => return WindowsWorkerReplyAction::ResetWorker(error),
    };
    match reply {
        WindowsWorkerReply::Ok { id, .. } if id == request_id => {
            if !output_exists {
                return WindowsWorkerReplyAction::KeepWorker(Err(
                    CoreError::ThumbnailInvalidOutput,
                ));
            }
            WindowsWorkerReplyAction::KeepWorker(Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:windows:shell".to_owned(),
                source_height: None,
                source_width: None,
            }))
        }
        WindowsWorkerReply::Ok { .. } => {
            WindowsWorkerReplyAction::ResetWorker(CoreError::ThumbnailOsBackendFailed {
                detail: "Windows thumbnail worker returned mismatched request ID".into(),
            })
        }
        WindowsWorkerReply::Unsupported { id } if id == request_id => {
            WindowsWorkerReplyAction::KeepWorker(Ok(OsThumbnailOutcome::Unsupported))
        }
        WindowsWorkerReply::Unsupported { .. } => {
            WindowsWorkerReplyAction::ResetWorker(CoreError::ThumbnailOsBackendFailed {
                detail: "Windows thumbnail worker returned mismatched unsupported ID".into(),
            })
        }
        WindowsWorkerReply::Failed { detail, id } if id == request_id => {
            WindowsWorkerReplyAction::KeepWorker(Err(CoreError::ThumbnailOsBackendFailed {
                detail,
            }))
        }
        WindowsWorkerReply::Failed { detail, .. } => {
            WindowsWorkerReplyAction::ResetWorker(CoreError::ThumbnailOsBackendFailed { detail })
        }
    }
}

/// Formats a single JSON request line for the Windows STA thumbnail worker, stripping
/// `\\?\<drive>:\` verbatim prefixes on paths shorter than 260 UTF-16 code units so
/// `SHCreateItemFromParsingName` and `System.Drawing` handlers accept canonical paths cleanly.
#[must_use]
pub(crate) fn format_windows_worker_request(
    id: u64,
    input_path: &str,
    output_path: &str,
    size_px: u32,
) -> String {
    json!({
        "id": id,
        "output": normalize_windows_shell_path(output_path),
        "path": normalize_windows_shell_path(input_path),
        "size": size_px,
    })
    .to_string()
}

/// Strips Windows verbatim drive prefixes (`\\?\<drive>:\`) when the stripped path fits below
/// legacy `MAX_PATH` (`260` UTF-16 code units), preserving long paths and `\\?\UNC\` paths intact.
#[must_use]
pub(crate) fn normalize_windows_shell_path(raw_path: &str) -> &str {
    let Some(stripped) = raw_path.strip_prefix(r"\\?\") else {
        return raw_path;
    };
    let bytes = stripped.as_bytes();
    let is_drive_rooted =
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    if is_drive_rooted && stripped.encode_utf16().count() < WINDOWS_LEGACY_MAX_PATH_CHARS {
        stripped
    } else {
        raw_path
    }
}

/// Returns true when a Windows `HRESULT` string indicates an unsupported file type rather than a
/// backend failure (`WTS_E_EXTRACTIONFAILED`, `WTS_E_NO_THUMBNAIL`, `E_NOINTERFACE`, `E_FAIL`).
#[must_use]
pub(crate) fn is_windows_unsupported_hresult(raw_hresult: &str) -> bool {
    matches!(
        raw_hresult.trim().to_ascii_uppercase().as_str(),
        "0X8004B200" | "0X8004B203" | "0X80004002" | "0X80004005"
    )
}

/// Parses one JSON response line from the Windows STA thumbnail worker.
///
/// # Errors
///
/// Returns [`CoreError::ThumbnailOsBackendFailed`] when JSON parsing fails.
pub(crate) fn parse_windows_worker_reply(raw_line: &str) -> Result<WindowsWorkerReply, CoreError> {
    let value: JsonValue =
        serde_json::from_str(raw_line.trim()).map_err(|_| CoreError::ThumbnailOsBackendFailed {
            detail: "Windows thumbnail worker emitted malformed JSON reply".into(),
        })?;
    let id = value.get("id").and_then(JsonValue::as_u64).unwrap_or(0);
    if value.get("ok").and_then(JsonValue::as_bool) == Some(true) {
        let width = value
            .get("width")
            .and_then(JsonValue::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let height = value
            .get("height")
            .and_then(JsonValue::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        return Ok(WindowsWorkerReply::Ok { height, id, width });
    }
    if let Some(hresult) = value.get("hresult").and_then(JsonValue::as_str) {
        if is_windows_unsupported_hresult(hresult) {
            return Ok(WindowsWorkerReply::Unsupported { id });
        }
        return Ok(WindowsWorkerReply::Failed {
            detail: sanitize_single_line_label(
                &format!("IShellItemImageFactory failed with HRESULT {hresult}"),
                MAX_WINDOWS_ERROR_BYTES,
            ),
            id,
        });
    }
    let raw_error = value
        .get("error")
        .and_then(JsonValue::as_str)
        .unwrap_or("unknown Windows thumbnail worker error");
    Ok(WindowsWorkerReply::Failed {
        detail: sanitize_single_line_label(raw_error, MAX_WINDOWS_ERROR_BYTES),
        id,
    })
}

/// Resolves the canonical built-in Windows PowerShell 5.1 binary under `%SystemRoot%`.
#[cfg(target_os = "windows")]
fn resolve_windows_powershell_path() -> PathBuf {
    let system_root = env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    system_root
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Spawns and warms up the persistent STA PowerShell `IShellItemImageFactory` worker.
#[cfg(target_os = "windows")]
fn spawn_warm_windows_worker() -> Result<WarmWindowsWorker, CoreError> {
    let powershell = resolve_windows_powershell_path();
    if !powershell.is_file() {
        return Err(CoreError::ThumbnailOsBackendUnavailable {
            detail: "built-in Windows PowerShell binary was not found under SystemRoot".into(),
        });
    }

    let mut child = Command::new(&powershell)
        .args(["-NoProfile", "-NonInteractive", "-STA", "-Command", "-"])
        .creation_flags(WINDOWS_CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| CoreError::ThumbnailOsBackendUnavailable {
            detail: sanitize_single_line_label(
                &format!("failed to start Windows thumbnail worker: {error}"),
                MAX_WINDOWS_ERROR_BYTES,
            ),
        })?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| CoreError::ThumbnailOsBackendUnavailable {
            detail: "Windows thumbnail worker stdin pipe unavailable".into(),
        })?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| CoreError::ThumbnailOsBackendUnavailable {
            detail: "Windows thumbnail worker stdout pipe unavailable".into(),
        })?;

    let (sender, receiver) = mpsc::channel::<String>();
    let _ = thread::Builder::new()
        .name("stratomicon-win-thumb-io".to_owned())
        .spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(text) => {
                        if sender.send(text).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

    if let Err(error) = stdin
        .write_all(WINDOWS_THUMBNAIL_WORKER_SCRIPT.as_bytes())
        .and_then(|()| stdin.write_all(b"\n"))
        .and_then(|()| stdin.flush())
    {
        drop(stdin);
        let _ = child.kill();
        let _ = child.wait();
        return Err(CoreError::ThumbnailOsBackendFailed {
            detail: sanitize_single_line_label(
                &format!("failed to bootstrap Windows thumbnail worker: {error}"),
                MAX_WINDOWS_ERROR_BYTES,
            ),
        });
    }

    match receiver.recv_timeout(Duration::from_secs(THUMBNAIL_WINDOWS_COLD_TIMEOUT_SECS)) {
        Ok(ready_line) if ready_line.contains("\"ready\":true") => Ok(WarmWindowsWorker {
            child,
            last_used: Instant::now(),
            next_request_id: 0,
            stdin,
            stdout_rx: receiver,
        }),
        Ok(unexpected) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            Err(CoreError::ThumbnailOsBackendFailed {
                detail: sanitize_single_line_label(
                    &format!("unexpected Windows thumbnail worker startup output: {unexpected}"),
                    MAX_WINDOWS_ERROR_BYTES,
                ),
            })
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            Err(CoreError::ThumbnailTimeout)
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            Err(CoreError::ThumbnailOsBackendUnavailable {
                detail: "Windows thumbnail worker terminated during startup".into(),
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_worker_protocol_parses_ok_unsupported_and_strict_failure() {
        let req = format_windows_worker_request(7, r"C:\Users\Alice\pic.png", r"C:\tmp\o.png", 256);
        assert!(req.contains("\"id\":7"));
        assert!(req.contains("\"size\":256"));

        assert_eq!(
            parse_windows_worker_reply(r#"{"id":7,"ok":true,"width":256,"height":192}"#)
                .expect("ok reply"),
            WindowsWorkerReply::Ok {
                height: Some(192),
                id: 7,
                width: Some(256),
            }
        );
        assert_eq!(
            parse_windows_worker_reply(r#"{"id":7,"ok":false,"hresult":"0x8004B200"}"#)
                .expect("unsupported reply"),
            WindowsWorkerReply::Unsupported { id: 7 }
        );
        assert!(matches!(
            parse_windows_worker_reply(r#"{"id":7,"ok":false,"hresult":"0x80070005"}"#)
                .expect("access denied failure"),
            WindowsWorkerReply::Failed { id: 7, .. }
        ));
        assert!(parse_windows_worker_reply("not-json").is_err());
    }

    #[test]
    fn windows_worker_reply_transition_terminates_worker_on_parse_error_and_any_id_mismatch() {
        let mut slot = Some("warm-worker");
        let mut terminated = false;
        let ok_result = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":5,"ok":true,"width":64,"height":64}"#,
            5,
            true,
            |_| terminated = true,
        );
        assert!(matches!(
            ok_result,
            Ok(OsThumbnailOutcome::Generated { .. })
        ));
        assert!(slot.is_some());
        assert!(!terminated);

        let missing_output = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":5,"ok":true,"width":64,"height":64}"#,
            5,
            false,
            |_| terminated = true,
        );
        assert!(matches!(
            missing_output,
            Err(CoreError::ThumbnailInvalidOutput)
        ));
        assert!(slot.is_some());
        assert!(!terminated);

        let matching_unsupported = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":6,"ok":false,"hresult":"0x8004B200"}"#,
            6,
            false,
            |_| terminated = true,
        );
        assert!(matches!(
            matching_unsupported,
            Ok(OsThumbnailOutcome::Unsupported)
        ));
        assert!(slot.is_some());
        assert!(!terminated);

        let matching_failed = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":7,"ok":false,"hresult":"0x80070005"}"#,
            7,
            false,
            |_| terminated = true,
        );
        assert!(matches!(
            matching_failed,
            Err(CoreError::ThumbnailOsBackendFailed { .. })
        ));
        assert!(slot.is_some());
        assert!(!terminated);

        // Malformed JSON must terminate and clear the warm worker.
        let parse_err = apply_windows_worker_reply(&mut slot, "not-json", 8, true, |_| {
            terminated = true;
        });
        assert!(matches!(
            parse_err,
            Err(CoreError::ThumbnailOsBackendFailed { .. })
        ));
        assert!(slot.is_none());
        assert!(terminated);

        // Mismatched Ok ID must terminate and clear.
        slot = Some("warm-worker");
        terminated = false;
        let ok_mismatch = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":8,"ok":true,"width":64,"height":64}"#,
            9,
            true,
            |_| terminated = true,
        );
        assert!(matches!(
            ok_mismatch,
            Err(CoreError::ThumbnailOsBackendFailed { .. })
        ));
        assert!(slot.is_none());
        assert!(terminated);

        // Mismatched Unsupported ID must terminate and clear.
        slot = Some("warm-worker");
        terminated = false;
        let unsupported_mismatch = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":8,"ok":false,"hresult":"0x8004B200"}"#,
            9,
            false,
            |_| terminated = true,
        );
        assert!(matches!(
            unsupported_mismatch,
            Err(CoreError::ThumbnailOsBackendFailed { .. })
        ));
        assert!(slot.is_none());
        assert!(terminated);

        // Mismatched Failed ID (including id=0 uncaught worker exception) must terminate and clear.
        slot = Some("warm-worker");
        terminated = false;
        let failed_mismatch = apply_windows_worker_reply(
            &mut slot,
            r#"{"id":0,"ok":false,"error":"unexpected script exception"}"#,
            9,
            false,
            |_| terminated = true,
        );
        assert!(matches!(
            failed_mismatch,
            Err(CoreError::ThumbnailOsBackendFailed { .. })
        ));
        assert!(slot.is_none());
        assert!(terminated);
    }

    #[test]
    fn normalize_windows_shell_path_strips_short_drive_verbatim_and_preserves_long_and_unc() {
        assert_eq!(
            normalize_windows_shell_path(r"\\?\C:\Vault\photo.png"),
            r"C:\Vault\photo.png"
        );
        assert_eq!(
            normalize_windows_shell_path(r"C:\Vault\photo.png"),
            r"C:\Vault\photo.png"
        );
        assert_eq!(
            normalize_windows_shell_path(r"\\?\UNC\server\share\photo.png"),
            r"\\?\UNC\server\share\photo.png"
        );
        let long_path = format!(r"\\?\C:\{}\photo.png", "a".repeat(260));
        assert_eq!(
            normalize_windows_shell_path(&long_path),
            long_path.as_str(),
            "long paths >= 260 UTF-16 code units must preserve \\\\?\\ prefix"
        );

        let request = format_windows_worker_request(
            12,
            r"\\?\D:\Media\clip.mp4",
            r"\\?\C:\Temp\out.png",
            256,
        );
        let parsed: JsonValue = serde_json::from_str(&request).expect("parse request json");
        assert_eq!(parsed["path"], r"D:\Media\clip.mp4");
        assert_eq!(parsed["output"], r"C:\Temp\out.png");
    }
}
