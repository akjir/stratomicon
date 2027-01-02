# Core Media Plugin (`app-media`)

First-party optional Core plugin (`origin core`, `required false`) providing Stratomicon's multi-window `Media viewer` for images, videos, and audio files, collapsible XMP tag `Inspector`, embedded viewer fallback, and `.nom` `app-media::image` / `app-media::video` / `app-media::audio` embed blocks without WASM or external dependencies. Vault media gallery browsing and import live in the companion optional Core plugin `app-gallery` (`requires app-media`).

## Capabilities

- **Multi-window Media viewer (`app-media:viewer`, `window_mode multi`, `placement none`):** Opens supported vault and host-granted out-of-vault desktop images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`), videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`, `.wmv`, `.avi`, `.mpg`, `.mpeg`, `.3gp`, `.rm`), and audio files (`.mp3`, `.wav`, `.ogg`, `.opus`, `.flac`, `.m4a`, `.aac`) in dedicated Tile Windows routed by Shell `file_handler` (`window_slot viewer`) without registering a Ribbon icon. All three viewers include a destructive `Delete file` action at the bottom of the `More` overflow menu for vault files (hidden for read-only out-of-vault system grants), guarded by a confirmation dialog and advancing smoothly to the next sibling or empty state.
  - **Images:** Compact icon-first toolbar with overflow menu, zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`, cursor-anchored double-click zoom, two-finger touch pinch-to-zoom), drag-to-pan and arrow-key panning while zoomed, Copy Image (`Ctrl+C`), Fullscreen (`F`), 90-degree rotation, horizontal/vertical flip, four contrast backdrops (Theme, Checkerboard, Dark, Light), pixelated rendering toggle, and privacy-safe header probing (`media.image_load_info`, `media.image_load_error`, `media.image_container_issue`).
  - **Videos:** Custom upright auto-hiding playback HUD mounted outside the transformed `<video>` wrapper so controls stay upright under rotation and flips, seekable progress/buffered/A-B loop scrub bar, tabular timecode, skip `-10s`/`+10s`, Play/Pause, Mute + volume slider, playback speed (`0.25x`..`3x`), loop and A-B loop, companion `.vtt` WebVTT subtitles (`<stem>.vtt` / `<stem>.<lang>.vtt`) and single adjacent exact-stem `.srt` SubRip subtitles (`<stem>.srt`, converted in-memory to sanitized WebVTT for both vault and out-of-vault desktop videos), Picture-in-Picture, Fullscreen (`F`), frame stepping, timestamp copy, offscreen `<canvas>` PNG frame snapshot, Fit/Cover/Zoom/Pan, 90-degree rotation without clipping, Flip H/V, bounded playback position resume, optional auto-advance, direct streaming across `stratomicon-plugin://` / Linux loopback media stream / HTTP `/api/files/raw/` with bounded `<= 32 MiB` Blob fallback, dismissible copyable viewer warning/error banners for partial or silent/black playback failures, and privacy-safe container/codec debug telemetry and failure diagnostics (`media.video_playback_info`, `media.video_container_unsupported`, `media.video_container_issue`, `media.video_codec_unsupported`, `media.video_track_unavailable`, `media.video_decode_stalled`, `media.video_audio_codec_unsupported`, `media.video_audio_track_unavailable`, `media.video_audio_decode_stalled`, `media.video_no_playable_source`, `media.video_load_stalled`, `media.video_playback_stalled`, `media.video_playback_error`, `media.video_play_rejected`, `media.video_subtitle_load_failed`, `media.video_subtitle_too_large`, `media.video_subtitle_parse_failed`, `media.video_subtitle_read_failed`, `media.video_fallback_limit`).
  - **Audio:** Unified full-bleed stage and floating bottom transport HUD matching the Video player layout, displaying centered track info (or optional embedded cover artwork extracted safely from MP3/ID3v2, FLAC, Ogg/Opus, M4A, or WAV when `audio_show_embedded_artwork` is enabled, default `false`), seekable progress/buffered/A-B loop scrub bar, tabular timecode, skip `-10s`/`+10s`, Play/Pause, Mute + volume slider, playback speed (`0.25x`..`3x`), loop and A-B loop, Fullscreen (`F`), timestamp copy, bounded playback position resume, optional auto-advance, sibling navigation across images/videos/audio, direct streaming across `stratomicon-plugin://` / Linux loopback media stream / HTTP `/api/files/raw/` with bounded `<= 32 MiB` Blob fallback, dismissible copyable viewer warning/error banners, and privacy-safe container/codec debug telemetry and audio-codec failure diagnostics (`media.audio_playback_info`, `media.audio_container_unsupported`, `media.audio_container_issue`, `media.audio_audio_codec_unsupported`, `media.audio_audio_track_unavailable`, `media.audio_audio_decode_stalled`, `media.audio_no_playable_source`, `media.audio_load_stalled`, `media.audio_playback_stalled`, `media.audio_playback_error`, `media.audio_play_rejected`, `media.audio_fallback_limit`).
  - **Right `Inspector` drawer:** Persistent incremental panel showing dimensions (images/videos), duration and average bitrate (videos/audio), probed container, video/audio codec, subtitle track count, image technical details, container/codec diagnostics, modified timestamp, animated indicator, format, byte size, path, compact quick actions (`Copy path`, `Copy .nom block`, `Open externally`, `Reveal`), XMP tag source (`XMP sidecar`, `Embedded XMP`, `No tags`), and a live hierarchical `#tag/subtag` XMP tag editor for vault images, videos, and audio files (read-only for out-of-vault system files).
  - **Per-kind metadata bar persistence:** Toggling the bottom metadata bar (`I` or `[data-action="info"]`) persists separately for images (`image_show_metadata`), videos (`video_show_metadata`), and audio (`audio_show_metadata`) in `vault_shared` (`<vault>/.stratomicon/settings/plugins/app-media.nom`) with panel-toggle semantics: toggling updates only the active window immediately while newly opened windows and cross-kind switches inherit the latest saved state per kind, and per-window session/undo-close restores preserve each open window's own visibility.
- **Embedded viewer fallback (`<stratomicon-media-viewer>`):** Provides the inline `file_handler` custom element for images, videos, and audio files when hosted inside a `vault_file_host` surface, with an `Open in window` handoff to `app-media:viewer`.
- **`.nom` `app-media::image`, `app-media::video`, and `app-media::audio` blocks (`<stratomicon-image-block>`, `<stratomicon-video-block>`, `<stratomicon-audio-block>`, `rulesets/media.nom`):** Registered under strict external-plugin namespace parity (`namespace app-media`). `<stratomicon-video-block>` and `<stratomicon-audio-block>` render lightweight click-to-load facades (supporting optional `start` and `end` clip offsets, plus `poster` on video) with zero eager media preload on resting blocks, coordinate single active media playback per document across both video and audio blocks, observe tile visibility, and expose `trimMemory()`. All three blocks support `Ctrl/Meta+Click` new-window `Open`, double-click open in Display mode, and lossless `NOM-EXT-001` unknown-field preservation.
- **Settings (`Settings -> Media`):** Persists device-local image viewer preferences (`default_fit_mode`, `default_backdrop`, `pixelated_rendering`), video playback defaults (`video_autoplay`, `video_loop`, `video_muted`, `video_resume_position`, `video_auto_advance`, `video_exit_fullscreen_on_end`, `video_pause_on_background`), and audio playback defaults (`audio_autoplay`, `audio_loop`, `audio_muted`, `audio_resume_position`, `audio_auto_advance`, `audio_show_embedded_artwork`) in `device`, plus vault-synced metadata bar visibility defaults (`image_show_metadata`, `video_show_metadata`, `audio_show_metadata`) in `vault_shared` under the `app-media` plugin scope.

## Keyboard Shortcuts

### Image Viewer
| Key | Action |
| :--- | :--- |
| `+` / `-` | Zoom in / zoom out |
| `0` / `1` | Fit to window / Actual size (`100%`) |
| `R` / `Shift+R` | Rotate 90 degrees clockwise / counter-clockwise |
| `H` / `V` | Flip horizontal / flip vertical |
| `B` / `P` | Cycle backdrop / toggle pixelated rendering |
| `F` / `I` | Toggle fullscreen / toggle metadata bar |
| `Ctrl+C` | Copy image |
| `Arrow*` / `Shift+ArrowLeft`/`Right` | Pan while zoomed; navigate siblings in Fit mode or with `Shift` |

### Video Viewer
| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play or pause |
| `ArrowLeft` / `ArrowRight` | Seek backward / forward 5 seconds (`Shift` for sibling navigation) |
| `J` / `L` | Seek backward / forward 10 seconds (`Shift+L` toggles loop) |
| `0`-`9`, `Home`, `End` | Jump to 0%-90%, start, or end |
| `,` / `.` | Step backward / forward one frame when paused |
| `[` / `]` | Decrease / increase playback speed |
| `M`, `ArrowUp` / `ArrowDown` | Toggle mute; adjust volume by 5% |
| `A` / `B` / `Shift+A` | Set A-B loop start / end / clear |
| `C` / `P` / `F` | Toggle captions / Picture-in-Picture / Fullscreen |
| `T` / `S` | Copy timestamp / save frame snapshot |
| `R` / `Shift+R` / `H` / `V` / `Shift+B` / `I` | Rotate / flip / cycle backdrop / toggle metadata bar |

### Audio Player
| Key | Action |
| :--- | :--- |
| `Space` / `K` | Play or pause |
| `ArrowLeft` / `ArrowRight` | Seek backward / forward 5 seconds (`Shift` for sibling navigation) |
| `J` / `L` | Seek backward / forward 10 seconds (`Shift+L` toggles loop) |
| `0`-`9`, `Home`, `End` | Jump to 0%-90%, start, or end |
| `[` / `]` | Decrease / increase playback speed |
| `M`, `ArrowUp` / `ArrowDown` | Toggle mute; adjust volume by 5% |
| `A` / `B` / `Shift+A` | Set A-B loop start / end / clear |
| `F` | Toggle fullscreen |
| `T` / `I` | Copy timestamp / toggle metadata bar |
