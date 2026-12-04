//! Windows and Linux executable entry point for the Stratomicon Tauri v2 shell.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#![forbid(unsafe_code)]

/// Starts the Stratomicon Tauri v2 Windows and Linux shell.
fn main() {
    stratomicon_app::run();
}
