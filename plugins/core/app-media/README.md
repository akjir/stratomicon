# Core Media Plugin (`app-media`)

First-party optional Core plugin (`origin core`, `required false`) providing Stratomicon's multi-window `Media viewer` for images and videos, collapsible XMP tag `Inspector`, embedded viewer fallback, and `.nom` `app-media::image` / `app-media::video` embed blocks without WASM or external dependencies. Vault media gallery browsing and import live in the companion optional Core plugin `app-gallery` (`requires app-media`).

## Capabilities

- **Multi-window Media viewer (`app-media:viewer`, `window_mode multi`, `placement none`):** Opens supported vault and host-granted out-of-vault desktop images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.ico`, `.svg`) and videos (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mkv`) in dedicated Tile Windows routed by Shell `file_handler` (`window_slot viewer`) without registering a Ribbon icon.
  - **Images:** Compact icon-first toolbar with overflow menu, zoom (`10%` to `1600%`, fit, fit width, `100%`, cursor-anchored `Ctrl/Meta+Wheel`, cursor-anchored double-click zoom, two-finger touch pinch-to-zoom), drag-to-pan and arrow-key panning while zoomed, Copy Image (`Ctrl+C`), Fullscreen (`F`), 90-degree rotation, horizontal/vertical flip, four contrast backdrops (Theme, Checkerboard, Dark, Light), and pixelated rendering toggle.
  - **Videos:** Custom upright auto-hiding playback HUD mounted outside the transformed `<video>` wrapper so controls stay upright under rotation and flips, seekable progress/buffered/A-B loop scrub bar, tabular timecode, Play/Pause, Mute + volume slider, playback speed (`0.25×`..`3×`), loop and A-B loop, companion `.vtt` WebVTT subtitles (`<stem>.vtt` / `<stem>.<lang>.vtt`), Picture-in-Picture, Fullscreen, frame stepping, timestamp copy, offscreen `<canvas>` PNG frame snapshot, Fit/Cover/Zoom/Pan, 90-degree rotation without clipping, Flip H/V, bounded playback position resume, optional auto-advance, and codec/MIME error diagnostics.
  - **Right `Inspector` drawer:** Persistent incremental panel showing dimensions, video duration, average bitrate, modified timestamp, animated indicator, format, byte size, path, compact quick actions (`Copy path`, `Copy .nom block`, `Open externally`, `Reveal`), XMP tag source (`XMP sidecar`, `Embedded XMP`, `No tags`), and a live hierarchical `#tag/subtag` XMP tag editor for vault images and videos (read-only for out-of-vault system files).
- **Embedded viewer fallback (`<stratomicon-media-viewer>`):** Provides the inline `file_handler` custom element for both images and videos when hosted inside a `vault_file_host` surface, with an `Open in window` handoff to `app-media:viewer`.
- **`.nom` `app-media::image` and `app-media::video` blocks (`<stratomicon-image-block>`, `<stratomicon-video-block>`, `rulesets/media.nom`):** Registered under strict external-plugin namespace parity (`namespace app-media`). `<stratomicon-video-block>` renders a lightweight click-to-load poster facade (supporting optional `poster`, `start`, and `end` fields) with zero eager `video.load()` on resting blocks, coordinates single active playback per document, observes tile visibility, and exposes `trimMemory()`. Both blocks support `Ctrl/Meta+Click` new-window `Open`, double-click open in Display mode, and lossless `NOM-EXT-001` unknown-field preservation.
- **Settings (`Settings -> Media`):** Persists device-local image viewer preferences (`default_fit_mode`, `default_backdrop`, `pixelated_rendering`) and video playback defaults (`video_autoplay`, `video_loop`, `video_muted`, `video_resume_position`, `video_auto_advance`) under the `app-media` plugin scope.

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
| `0`–`9`, `Home`, `End` | Jump to 0%–90%, start, or end |
| `,` / `.` | Step backward / forward one frame when paused |
| `[` / `]` | Decrease / increase playback speed |
| `M`, `ArrowUp` / `ArrowDown` | Toggle mute; adjust volume by 5% |
| `A` / `B` / `Shift+A` | Set A-B loop start / end / clear |
| `C` / `P` / `F` | Toggle captions / Picture-in-Picture / Fullscreen |
| `T` / `S` | Copy timestamp / save frame snapshot |
| `R` / `Shift+R` / `H` / `V` / `Shift+B` / `I` | Rotate / flip / cycle backdrop / toggle metadata bar |
