# Image Viewer Core Plugin (`image`)

Optional Core (`origin core`, `required false`) file-handler plugin displaying common vault image formats (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.bmp`, `.avif`, `.svg`) directly inside Stratomicon.

## Capabilities and Security

- Requests read-only `file:read` permission; zero WASM and zero vendored third-party libraries.
- Loads images strictly via the host-scoped `stratomicon-plugin://vault/...` or `/api/files/raw/...` URL inside an HTML `<img>` element, preventing inline SVG script execution and external network loads.
- Provides zoom controls (`Fit`, `100%`, `-`, `+`), checkerboard transparency toggle, image pixel dimensions and file size readout, and external OS handoff.
