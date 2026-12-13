# Project Media

The current local Bot must be explicitly associated with both the project and its directories. All browsing, preview and export actions require approval in the app. No native path or media bytes are returned to the worker.

## Browse and preview

- `projects` lists available projects. `browse` scans authorized local directories, including files that have not yet been indexed. Results carry the source name and relative folder. Files under `exports/` and `references/` are grouped separately.
- Use `kind`, `folder`, `query` and `offset` to narrow the view or continue with `nextOffset`. A scan stops at 10,000 directory entries. Check `scanTruncated` and `skipped` before treating counts as complete. Hidden directories, links, empty files, dependency trees and workbench output are skipped.
- Use `preview` with the project ID and temporary asset ID from `browse`. The host checks the Bot, plugin generation, project revision, directory identity and file metadata before handing the file to macOS Quick Look. Browse again after five minutes, after changes, or if a reference was evicted. A handoff receipt cannot guarantee a decoder for that format.
- The separate `inventory` tool filters indexed FileRef metadata. It returns totals and up to 100 matches without scanning files.

## Save a copy

- `export` creates a WebP poster or H.264 MP4 video with optional AAC audio. Choose a new filename in the native save dialog. The source stays intact. The host uses the displayed local FFmpeg binary with a dedicated input file descriptor and a single video thread. Unsupported encodings, missing FFmpeg descriptor support, cancellation, timeouts and results over 64 MiB fail without publishing an incomplete file.
- `workbench` takes 1–12 selected items. Save a self-contained HTML snapshot or explicitly confirm registration of a static HarvisBar extension. A snapshot contains labels, sizes, folders and available WebP posters. Some formats and audio have no poster. The snapshot has no live access to originals. No shell action, HTTP server or automatic registration is installed.
- The host verifies the packaged page template, rechecks the authorized files, and refuses to overwrite an existing output. The result includes the output size and SHA-256. Keep exported copies private. Revoking a directory or disabling this plugin does not erase copies already saved or registered.
