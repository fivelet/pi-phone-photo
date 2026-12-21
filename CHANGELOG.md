# Changelog

## [0.1.2] - 2026-12-20

Four fixes in the pull/attach path.

- Fixed: termux dirs with spaces were never searched — `~/storage/DCIM/Screen
  Records` reached the phone's `find` as two arguments and the error was
  swallowed by `2>/dev/null`, so screen recordings silently reported "no
  matching media". Each dir is now single-quoted for the remote shell
  (`extensions/phone-photo.ts` and `bin/pi-photo`).
- Fixed: `/photo` sent two messages, and the custom one won the race, so the
  model's first reply was generated **without the image** (pixels arrived one
  steer later). Now a single `sendUserMessage(..., { deliverAs: "steer" })`
  carries header + image blocks and starts the turn itself.
- Fixed: files were marked attached before the message was sent. A send
  rejected during compaction left the photo marked and housekeep deleted it
  after `PI_PHOTO_PRUNE_DAYS` without the model ever seeing it. Marking now
  happens after a successful send; a failed send leaves the file pending and
  says so.
- Fixed: decode/frame temp copies were written into the inbox (`housekeep`
  skips dotfiles), so a crashed run left them there forever. They now go to
  the system temp dir.

## [0.1.1] - 2026-12-20

Fixed the termux pull path and made failures tell you why.

- Fixed: the remote `find` was built in JS template literals, which silently
  drop the backslash from `\(` / `\)` (shell grouping) and turn `\n` into a
  real newline — the phone's shell saw a syntax error on every pull.
- Fixed: the sort/head stages of the remote pipeline had no `|` pipes, so
  `find` received them as arguments and failed; its stderr was swallowed by
  `2>/dev/null`, making the pull fail with no diagnosable output.
- Fixed: `PI_PHOTO_DEBUG=1` crashed the pull with `ctx is not defined`.
- Diagnostics: pull failures now say why — unreachable host (with ssh's own
  error text), no matching media in the configured dirs, or a failed scp /
  `adb pull` / folder copy with exit code and stderr — instead of one generic
  "device offline" warning for every case. Applies to all sources (termux,
  adb, folder) and to `/photo snap`.

## [0.1.0] - 2026-12-19

Initial release.

- `/photo` extension: pull newest media from a phone (Termux SSH), any Android
  (adb), or a local sync folder; attach as image blocks or caption in the
  background for text-only models.
- Inbox model with arrival notification (never auto-attaches), attached-state
  tracking, automatic cleanup (14d attached / 30d any).
- Video support: one frame extracted via ffmpeg.
- `bin/pi-photo` CLI for shells and harnesses without the extension.
