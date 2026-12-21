# pi-phone-photo

Take a photo on your phone — get it into your Pi coding-agent session.

```
phone (any Android/iPhone)          Pi session (TUI or Herdr pane)
─────────────────────────          ──────────────────────────────
camera app writes the photo   →    /photo   →  source pull  →  ~/PiInbox  →  image block
```

Nothing enters the conversation until you run `/photo`. Photos that arrive sit in a
per-machine inbox (`~/PiInbox`) at zero context cost; the watcher only raises a
notification. When your working model can't see images, a vision model captions the
photo in the background and the description is steered in — the session never blocks.

## Install

```bash
pi install git:github.com/fivelet/pi-phone-photo
```

Then in any Pi session:

```
/photo                attach the newest photo
/photo what is this?  same, with your instruction on that turn
```

No phone setup needed to try it: drop any image into `~/PiInbox` and run `/photo`.

## Sources

The pull mechanism is pluggable via `PI_PHOTO_SOURCE`:

| Source | Needs | Best for |
|---|---|---|
| `termux` (default) | Termux sshd on the phone, ssh key, storage permission | self-hosted setups; works over LAN **and WireGuard** when away from home |
| `adb` | USB or network adb, authorized device | any Android phone, zero phone-side daemons |
| `folder` | a sync folder (Syncthing, Nextcloud, Dropbox, …) | iPhone, or any device that syncs photos to a directory |
| `none` | nothing | inbox-only: drop files in manually |

### termux (Android, self-hosted)

1. Install Termux + `openssh` + `termux-api` on the phone.
2. `sshd` in Termux (default port 8022); put your machine's public key in the phone's
   `authorized_keys`.
3. Grant Termux storage permission so `~/storage/DCIM/Camera` exists.
4. Add an ssh alias on the machine running Pi:

   ```
   Host phone
       HostName 192.168.x.x      # or your WireGuard address
       Port 8022
       User termux
       IdentityFile ~/.ssh/id_ed25519
   ```

5. `/photo snap` additionally needs the Termux:API app + camera permission.

### adb (any Android)

```bash
export PI_PHOTO_SOURCE=adb
# optional: PI_PHOTO_ADB_DEVICE=<serial>, PI_PHOTO_ADB_DIR=/sdcard/DCIM/Camera
```

Connect the phone (USB or `adb connect <ip>:5555`), authorize, done.

### folder (iPhone / anything that syncs)

Point it at a directory your photos land in — e.g. a Syncthing folder from the
phone, or an iPhone via `ifuse`:

```bash
export PI_PHOTO_SOURCE=folder
export PI_PHOTO_SOURCE_DIR=~/synced-photos
```

## Commands

| Command | Does |
|---|---|
| `/photo` | newest pending file; pulls from the source if the inbox is empty |
| `/photo <text>` | same, with the text as the instruction |
| `/photo pull` | force a pull, then attach |
| `/photo snap` | phone takes a fresh photo (termux source) |
| `/photo all` | every pending file (capped by `PI_PHOTO_MAX`, default 4) |
| `/photo <path>` | attach a specific file |
| `/photo list` | pending / attached state |
| `/photo prune` | delete attached files older than `PI_PHOTO_PRUNE_DAYS` |
| `/photo watch on\|off` | toggle the arrival notification |

Videos are pulled like photos; **one frame** is extracted (ffmpeg) so the model
sees an image. Video audio is not analysed.

## Text-only models

If the active model has no image input, `/photo` sends the file path immediately
(~1 s) and a vision model captions the photo in the background. Configure the
caption route with `PI_PHOTO_CAPTION_MODEL` (any image-capable model in your
`models.json`; the shipped default `vllm-local/primary_model` is an example — if it
doesn't exist on your machine, available image-capable models are used instead,
LAN-first). Cloud captioning is opt-in only (`PI_PHOTO_CAPTION_REMOTE=on`);
the default keeps photos on machines you control.

## Env

| Var | Default | Meaning |
|---|---|---|
| `PI_PHOTO_SOURCE` | `termux` | `termux` \| `adb` \| `folder` \| `none` |
| `PI_PHOTO_INBOX` | `~/PiInbox` | inbox directory |
| `PI_PHOTO_HOST` | `phone` | ssh alias (termux source) |
| `PI_PHOTO_PHONE_DIRS` | Termux DCIM dirs | photo dirs searched on the phone |
| `PI_PHOTO_VIDEO_DIRS` | Termux DCIM/Movies dirs | video dirs searched on the phone |
| `PI_PHOTO_ADB_DEVICE` | — | adb serial (adb source) |
| `PI_PHOTO_ADB_DIR` | `/sdcard/DCIM/Camera` | DCIM dir on the device |
| `PI_PHOTO_SOURCE_DIR` | — | directory to pull from (folder source) |
| `PI_PHOTO_MAX` | `4` | max files per attach |
| `PI_PHOTO_CAPTION_MODEL` | `vllm-local/primary_model` | vision route for text-only models |
| `PI_PHOTO_CAPTION_REMOTE` | off | opt in to cloud captioning |
| `PI_PHOTO_CAPTION_TIMEOUT` | `60000` ms | cap on a caption call |
| `PI_PHOTO_PRUNE_DAYS` | `14` | delete attached files at this age (`0` = never) |
| `PI_PHOTO_RETAIN_DAYS` | `30` | delete any file at this age (`0` = never) |
| `PI_PHOTO_WATCH` | on | arrival notification |
| `PI_PHOTO_DEBUG` | — | `1` = debug notifications |

## Troubleshooting

When `/photo` reports "nothing pulled from source …", the warning includes the
actual cause: ssh could not reach the host (with ssh's own error text), no
matching media in the configured dirs, or a failed scp / `adb pull` / folder
copy with exit code and stderr. Set `PI_PHOTO_DEBUG=1` for per-step debug
notifications.

## CLI (no extension required)

`bin/pi-photo` mirrors the extension for shells, scripts, and other agent harnesses:

```bash
pi-photo pull     # newest media from the source -> inbox, prints path
pi-photo list     # inbox state
pi-photo prune    # same cleanup policy as the extension
```

## Cleanup

Automatic: after every attach, files that are **both attached and older than
`PI_PHOTO_PRUNE_DAYS`** (14 days) are deleted, plus anything older than
`PI_PHOTO_RETAIN_DAYS` (30 days) even if never attached. Set either to `0` to
disable that rule. `/photo prune` does the same on demand.

## Privacy

- Photos are copied, never moved: the phone keeps its copy.
- Nothing leaves your machines unless you opt in (`PI_PHOTO_CAPTION_REMOTE=on`
  or a cloud vision caption model).
- No credentials in this package; the termux source uses your existing ssh setup.

## License

MIT — see [LICENSE](LICENSE).
