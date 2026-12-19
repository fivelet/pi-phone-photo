# Changelog

## [0.1.0] - 2026-12-19

Initial release.

- `/photo` extension: pull newest media from a phone (Termux SSH), any Android
  (adb), or a local sync folder; attach as image blocks or caption in the
  background for text-only models.
- Inbox model with arrival notification (never auto-attaches), attached-state
  tracking, automatic cleanup (14d attached / 30d any).
- Video support: one frame extracted via ffmpeg.
- `bin/pi-photo` CLI for shells and harnesses without the extension.
