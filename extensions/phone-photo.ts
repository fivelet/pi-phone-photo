/**
 * pi-phone-photo — get a phone photo (or any dropped image) into the current Pi session.
 *
 * Media lands in a per-machine inbox (~/PiInbox by default) and is attached on
 * demand. Nothing enters the conversation until you ask: the arrival watcher
 * only raises a UI notification, never a message.
 *
 * Sources (PI_PHOTO_SOURCE):
 *   termux (default) — SSH into the phone (Termux sshd) and scp the newest
 *                      photo/video. Works over LAN or WireGuard.
 *   adb               — any Android with USB/network adb: `adb pull` the newest
 *                      file from the DCIM dir. No Termux needed.
 *   folder            — copy the newest image from a local directory (a
 *                      sync folder: Syncthing, Nextcloud, Dropbox, …).
 *   none              — inbox-only: drop files in manually.
 *
 * /photo attaches the newest pending file as a real image block. Videos get
 * one extracted frame (ffmpeg). Text-only working model? A vision model
 * captions the photo in the background and the description is steered in, so
 * the session keeps working instead of silently dropping the pixels.
 *
 * Commands:
 *   /photo                newest pending file (pulls from the source if empty)
 *   /photo <text>         same, with the text as the instruction
 *   /photo pull           force a pull from the source, then attach
 *   /photo snap           phone takes a fresh photo (termux source only)
 *   /photo all            attach every pending file (capped by PI_PHOTO_MAX)
 *   /photo <path>         attach a specific file
 *   /photo list           pending / attached state
 *   /photo prune          delete attached files older than PI_PHOTO_PRUNE_DAYS
 *   /photo watch on|off   toggle the arrival notification (default on)
 *
 * Env: PI_PHOTO_SOURCE, PI_PHOTO_INBOX, PI_PHOTO_HOST, PI_PHOTO_PHONE_DIRS,
 * PI_PHOTO_VIDEO_DIRS, PI_PHOTO_ADB_DEVICE, PI_PHOTO_ADB_DIR,
 * PI_PHOTO_SOURCE_DIR, PI_PHOTO_MAX, PI_PHOTO_CAPTION_MODEL, PI_PHOTO_WATCH,
 * PI_PHOTO_CAPTION_REMOTE (cloud caption opt-in), PI_PHOTO_CAPTION_TIMEOUT,
 * PI_PHOTO_PRUNE_DAYS, PI_PHOTO_RETAIN_DAYS, PI_PHOTO_DEBUG.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFile } from "node:child_process";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const HOME = process.env.HOME || "";
const INBOX = process.env.PI_PHOTO_INBOX || path.join(HOME, "PiInbox");
const STATE = path.join(INBOX, ".attached.txt");
const HOST = process.env.PI_PHOTO_HOST || "phone";
/** Source adapter: termux | adb | folder | none */
const SOURCE = (process.env.PI_PHOTO_SOURCE || "termux").toLowerCase();
const ADB_DEVICE = process.env.PI_PHOTO_ADB_DEVICE || "";
const ADB_DIR = process.env.PI_PHOTO_ADB_DIR || "/sdcard/DCIM/Camera";
/** Local directory to pull newest media from (folder source). */
const SOURCE_DIR = process.env.PI_PHOTO_SOURCE_DIR || "";
const PHONE_DIRS = (
  process.env.PI_PHOTO_PHONE_DIRS ||
  "~/storage/DCIM/Camera,/storage/emulated/0/DCIM/Camera,~/storage/Movies"
)
  .split(",")
  .map((d) => d.trim())
  .filter(Boolean);
const MAX_ATTACH = Math.max(1, Number(process.env.PI_PHOTO_MAX || 4));
const CAPTION_MODEL = (process.env.PI_PHOTO_CAPTION_MODEL || "vllm-local/primary_model").split("/");
const WATCH_DEFAULT = process.env.PI_PHOTO_WATCH !== "off";
/** Off by default: captioning with a cloud model sends the photo off the LAN. Opt in with PI_PHOTO_CAPTION_REMOTE=on. */
const REMOTE_CAPTION = process.env.PI_PHOTO_CAPTION_REMOTE === "on" || process.env.PI_PHOTO_CAPTION_REMOTE === "1";
const DEBUG = process.env.PI_PHOTO_DEBUG === "1";
/** Delete files once they are this old AND already attached (0 = never delete). */
const PRUNE_DAYS = Number(process.env.PI_PHOTO_PRUNE_DAYS ?? 14);
/** Delete any inbox file older than this even if never attached (0 = keep forever). */
const AGE_DAYS = Number(process.env.PI_PHOTO_RETAIN_DAYS ?? 30);

/** Formats Pi encodes natively; anything else goes through ImageMagick first. */
const NATIVE = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp|tiff|heic|heif|avif)$/i;
/** Video extensions are pulled and tracked like photos but not attached — a frame is extracted instead. */
const VIDEO_RE = /\.(mp4|mov|m4v|mkv|webm|avi|3gp)$/i;
/** Phone-side video locations searched after the photo dirs. */
const VIDEO_DIRS = (
  process.env.PI_PHOTO_VIDEO_DIRS || "~/storage/DCIM/Camera,~/storage/Movies,~/storage/DCIM/Screen Records"
)
  .split(",")
  .map((d) => d.trim())
  .filter(Boolean);
const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  tiff: "image/tiff",
  heic: "image/heic",
  heif: "image/heif",
  avif: "image/avif",
};

function run(cmd: string, args: string[], timeoutMs = 20000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

function ensureDirs(): void {
  fs.mkdirSync(INBOX, { recursive: true });
}

function extOf(p: string): string {
  return path.extname(p).slice(1).toLowerCase();
}

/** Delete an inbox file (and forget its state entry). */
function deleteFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {}
}

function rewriteState(paths: string[]): void {
  fs.writeFileSync(STATE, paths.map((p) => `${p}\n`).join(""));
}

/**
 * Housekeeping after each attach. Attached photos older than PRUNE_DAYS go,
 * plus anything older than AGE_DAYS even if a session never used it.
 */
function housekeep(kept: string[]): { pruned: number; aged: number } {
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  const seen = attachedSet();
  let pruned = 0;
  let aged = 0;
  if (!fs.existsSync(INBOX)) return { pruned, aged };
  for (const name of fs.readdirSync(INBOX)) {
    if (name.startsWith(".")) continue;
    const file = path.join(INBOX, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      const ageDays = (now - st.mtimeMs) / day;
      if (PRUNE_DAYS > 0 && seen.has(file) && ageDays >= PRUNE_DAYS) {
        deleteFile(file);
        seen.delete(file);
        pruned++;
      } else if (AGE_DAYS > 0 && ageDays >= AGE_DAYS) {
        deleteFile(file);
        seen.delete(file);
        aged++;
      }
    } catch {}
  }
  rewriteState([...seen].filter((p) => fs.existsSync(p)));
  if (DEBUG) console.error(`phone-photo: housekeep pruned ${pruned}, aged ${aged}`);
  return { pruned, aged };
}

function attachedSet(): Set<string> {
  try {
    return new Set(
      fs
        .readFileSync(STATE, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
    );
  } catch {
    return new Set();
  }
}

function markAttached(files: string[]): void {
  fs.appendFileSync(STATE, files.map((f) => `${f}\n`).join(""));
}

/** Photos in the inbox that have not been attached yet, newest first. */
function isImage(name: string): boolean {
  return IMAGE_RE.test(name) || VIDEO_RE.test(name);
}

/** Newest inbox file not yet attached, image or video, newest first. */
function pending(): string[] {
  if (!fs.existsSync(INBOX)) return [];
  const seen = attachedSet();
  return fs
    .readdirSync(INBOX)
    .filter((name) => !name.startsWith(".") && isImage(name))
    .map((name) => path.join(INBOX, name))
    .filter((p) => !seen.has(p) && fs.existsSync(p) && fs.statSync(p).isFile())
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
}

/** Read a photo as Pi's ImageContent, converting exotic formats via ImageMagick. */
async function encode(file: string): Promise<{ data: string; mimeType: string } | null> {
  const ext = extOf(file);
  if (!NATIVE.has(ext)) {
    // Temp copies live outside the inbox: housekeep() skips dotfiles, so a
    // crashed run would leave them in ~/PiInbox forever.
    const tmp = path.join(os.tmpdir(), `pi-photo-decode-${process.pid}-${Date.now()}-${path.basename(file)}.png`);
    const conv = await run("magick", ["-quiet", file, tmp], 30000);
    if (conv.code !== 0 || !fs.existsSync(tmp)) return null;
    const out = { data: fs.readFileSync(tmp).toString("base64"), mimeType: "image/png" };
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return out;
  }
  const buf = fs.readFileSync(file);
  if (buf.length === 0) return null;
  return { data: buf.toString("base64"), mimeType: MIME[ext] || "image/png" };
}

/**
 * Encode a photo for a *captioning* call: downscaled to keep the vision prefill
 * cheap (the shared vLLM endpoint is the engineer agent\'s daily driver, so a
 * full-resolution image costs seconds, not milliseconds).
 */
async function encodeScaled(file: string, maxPx = 1024): Promise<{ data: string; mimeType: string } | null> {
  const tmp = path.join(os.tmpdir(), `pi-photo-cap-${Date.now()}.jpg`);
  const conv = await run("magick", ["-quiet", file, "-resize", `${maxPx}x${maxPx}`, "-quality", "85", tmp], 30000);
  if (conv.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
    const out = { data: fs.readFileSync(tmp).toString("base64"), mimeType: "image/jpeg" };
    try {
      fs.unlinkSync(tmp);
    } catch {}
    return out;
  }
  return encode(file);
}

/** Ask the phone to take a fresh photo (Termux:API camera) and pull it into the inbox. */
async function snapFromPhone(): Promise<{ file: string; source: string } | null> {
  const remote = `/data/data/com.termux/files/home/pi-snap-${Date.now()}.jpg`;
  const shot = await run("ssh", ["-o", "ConnectTimeout=8", HOST, `termux-camera-photo ${remote} 2>&1`], 40000);
  if (shot.stdout.includes('"error"') || shot.stderr.includes('"error"')) {
    ctxlessError = shot.stdout.match(/permission[^)]\)|error[^}]{0,80}/i)?.[0] ?? "camera capture failed";
    return null;
  }
  const check = await run("ssh", ["-o", "ConnectTimeout=8", HOST, `test -s ${remote} && echo ok || echo empty`], 15000);
  if (!check.stdout.includes("ok")) {
    ctxlessError = "camera captured no data (Termux:API busy or camera permission missing?)";
    return null;
  }
  const dest = path.join(INBOX, `snap-${new Date().toISOString().slice(0, 16).replace(/[:T-]/g, "")}.jpg`);
  const copy = await run("scp", ["-o", "ConnectTimeout=8", `${HOST}:${remote}`, dest], 60000);
  if (copy.code !== 0 || !fs.existsSync(dest)) {
    ctxlessError = `scp of snapshot failed (exit ${copy.code})${copy.stderr.trim() ? `: ${copy.stderr.trim().slice(0, 120)}` : ""}`;
    return null;
  }
  run("ssh", [HOST, `rm -f ${remote}`], 10000).catch(() => {});
  return { file: dest, source: remote };
}

let ctxlessError = "";
let lastPullError = "";
let lastCaptionReason = "";
// Set by agent_start / agent_settled: true while a run is active.
let busy = false;

/** Newest photo on the phone, pulled into the inbox over SSH (WireGuard or LAN). */
/** Newest phone media (photo or video) under the configured dirs. */
async function pullFromPhone(notify?: (msg: string) => void): Promise<{ file: string; source: string; video: boolean } | null> {
  const home = "/data/data/com.termux/files/home";
  const expand = (d: string) => d.replace(/^~\//, `${home}/`);
  // shortcut: dirs containing a single quote are not escaped, upgrade to a real
  // shell-quoting helper if someone ever configures one.
  const quote = (d: string) => `'${d}'`;
  // Quoted for the remote shell: unquoted, a dir with a space ("DCIM/Screen
  // Records") reaches find as two args and is silently skipped by 2>/dev/null.
  const imgDirs = PHONE_DIRS.map(expand).map(quote).join(" ");
  const vidDirs = VIDEO_DIRS.map(expand).map(quote).join(" ");
  const imgExts = "-iname '*.jpg' -o -iname '*.jpeg' -o -iname '*.png' -o -iname '*.webp' -o -iname '*.heic'";
  const vidExts = "-iname '*.mp4' -o -iname '*.mov' -o -iname '*.m4v' -o -iname '*.mkv' -o -iname '*.webm' -o -iname '*.avi' -o -iname '*.3gp'";
  const remoteCmd = [
    `find ${imgDirs} ${vidDirs} -maxdepth 2 -type f`,
    // JS drops an unrecognized escape's backslash ("\(" === "(") and turns \n into
    // a real newline: double them so the phone's shell sees \( \) and find sees \n.
    `\\( ${imgExts} -o ${vidExts} \\)`,
    `-printf '%T@ %p\\n' 2>/dev/null`,
    "| sort -rn",
    "| head -1",
  ].join(" ");
  const probe = await run("ssh", ["-o", "ConnectTimeout=8", HOST, remoteCmd], 25000);
  if (DEBUG) notify?.(`phone-photo dbg: probe rc=${probe.code} out=${JSON.stringify(probe.stdout.trim().slice(0, 90))} err=${JSON.stringify(probe.stderr.trim().slice(0, 90))}`);
  const line = probe.stdout.trim().split("\n")[0];
  if (!line) {
    if (probe.code === 0) {
      lastPullError = "phone reachable, but no matching media in the configured dirs (PI_PHOTO_PHONE_DIRS / PI_PHOTO_VIDEO_DIRS)";
    } else if (probe.code === 255) {
      lastPullError = `ssh could not reach ${HOST} (offline, WG down, or auth failed)${probe.stderr.trim() ? `: ${probe.stderr.trim().slice(0, 120)}` : ""}`;
    } else {
      const detail = probe.stderr.trim() || probe.stdout.trim();
      lastPullError = `remote find failed (exit ${probe.code})${detail ? `: ${detail.slice(0, 120)}` : ""}`;
    }
    return null;
  }
  const remotePath = line.replace(/^\S+\s+/, "").trim();
  const video = VIDEO_RE.test(remotePath);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T-]/g, "");
  const safe = path.basename(remotePath).replace(/[^\w.\-]/g, "-");
  const dest = path.join(INBOX, `${video ? "video" : "phone"}-${stamp}-${safe}`);
  const copy = await run("scp", ["-o", "ConnectTimeout=8", `${HOST}:${remotePath}`, dest], 120000);
  if (copy.code !== 0 || !fs.existsSync(dest)) {
    lastPullError = `scp failed (exit ${copy.code})${copy.stderr.trim() ? `: ${copy.stderr.trim().slice(0, 120)}` : ""}`;
    return null;
  }
  return { file: dest, source: remotePath, video };
}

/** Newest media file from an Android device over adb (USB or network). */
async function pullFromAdb(): Promise<{ file: string; source: string; video: boolean } | null> {
  const adb = ADB_DEVICE ? ["-s", ADB_DEVICE] : [];
  const ls = await run("adb", [...adb, "shell", `ls -1t ${ADB_DIR} 2>/dev/null`], 15000);
  if (ls.code !== 0) {
    if (DEBUG) console.error(`phone-photo: adb ls failed (${ls.stderr.trim().slice(0, 120)})`);
    lastPullError = `adb ls failed on ${ADB_DEVICE || "device"} (exit ${ls.code})${ls.stderr.trim() ? `: ${ls.stderr.trim().slice(0, 120)}` : " — is the device connected and authorized?"}`;
    return null;
  }
  const names = ls.stdout
    .split("\n")
    .map((n) => n.trim())
    .filter((n) => n && !n.startsWith(".") && (IMAGE_RE.test(n) || VIDEO_RE.test(n)));
  if (names.length === 0) {
    lastPullError = `no matching media in ${ADB_DIR} on the device`;
    return null;
  }
  const remote = `${ADB_DIR}/${names[0]}`;
  const video = VIDEO_RE.test(remote);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T-]/g, "");
  const safe = path.basename(remote).replace(/[^\w.\-]/g, "-");
  const dest = path.join(INBOX, `${video ? "video" : "phone"}-${stamp}-${safe}`);
  const copy = await run("adb", [...adb, "pull", remote, dest], 120000);
  if (copy.code !== 0 || !fs.existsSync(dest)) {
    lastPullError = `adb pull failed (exit ${copy.code})${copy.stderr.trim() ? `: ${copy.stderr.trim().slice(0, 120)}` : ""}`;
    return null;
  }
  return { file: dest, source: remote, video };
}

/** Newest media file from a local directory (a sync folder), copied into the inbox. */
async function pullFromFolder(): Promise<{ file: string; source: string; video: boolean } | null> {
  if (!SOURCE_DIR) {
    lastPullError = "PI_PHOTO_SOURCE_DIR is not set — nothing to pull from";
    return null;
  }
  const root = path.resolve(SOURCE_DIR.replace(/^~\//, `${HOME}/`));
  if (!fs.existsSync(root)) {
    lastPullError = `source dir not found: ${root}`;
    return null;
  }
  let best: { file: string; mtime: number } | null = null;
  const walk = (dir: string, depth: number): void => {
    if (depth > 2) return;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile() && (IMAGE_RE.test(name) || VIDEO_RE.test(name))) {
        if (!best || st.mtimeMs > best.mtime) best = { file: full, mtime: st.mtimeMs };
      }
    }
  };
  walk(root, 0);
  if (!best) {
    lastPullError = `no media files found under ${root} (searched 2 levels deep)`;
    return null;
  }
  const video = VIDEO_RE.test(best.file);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T-]/g, "");
  const safe = path.basename(best.file).replace(/[^\w.\-]/g, "-");
  const dest = path.join(INBOX, `${video ? "video" : "phone"}-${stamp}-${safe}`);
  fs.copyFileSync(best.file, dest);
  if (!fs.existsSync(dest)) return null;
  return { file: dest, source: best.file, video };
}

/** Dispatch to the configured source adapter. */
async function pullFromSource(notify?: (msg: string) => void): Promise<{ file: string; source: string; video: boolean } | null> {
  if (SOURCE === "adb") return pullFromAdb();
  if (SOURCE === "folder") return pullFromFolder();
  if (SOURCE === "termux") return pullFromPhone(notify);
  lastPullError = `PI_PHOTO_SOURCE="${SOURCE}" is inbox-only — nothing to pull (valid: termux | adb | folder | none)`;
  return null;
}

/**
 * Grab one frame from a phone video so the model sees something. A frame at 1s
 * first, then the first frame. Video audio is not analysed — Pi is text+image.
 */
async function extractFrame(video: string): Promise<{ data: string; mimeType: string } | null> {
  const tmp = path.join(os.tmpdir(), `pi-photo-frame-${process.pid}-${Date.now()}-${path.basename(video)}.png`);
  const attempts = [
    ["ffmpeg", "-y", "-ss", "1", "-i", video, "-frames:v", "1", tmp],
    ["ffmpeg", "-y", "-i", video, "-frames:v", "1", tmp],
  ];
  for (const args of attempts) {
    const res = await run(args[0], args.slice(1), 60000);
    if (res.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) {
      const out = { data: fs.readFileSync(tmp).toString("base64"), mimeType: "image/png" };
      try {
        fs.unlinkSync(tmp);
      } catch {}
      return out;
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {}
  return null;
}

/** Vision models worth captioning with: configured local route first, then any image-capable model. */
function captionCandidates(ctx: any): any[] {
  const out: any[] = [];
  const [provider, modelId] = CAPTION_MODEL;
  const configured = ctx?.modelRegistry?.find?.(provider, modelId);
  if (configured) out.push(configured);
  const current = ctx?.model;
  for (const m of ctx?.modelRegistry?.getAvailable?.() ?? []) {
    if (!Array.isArray(m?.input) || !m.input.includes("image")) continue;
    if (current && m.id === current.id && m.provider === current.provider) continue;
    if (!out.some((c) => c.id === m.id && c.provider === m.provider)) out.push(m);
  }
  // LAN endpoints first: a personal photo should stay inside the box when possible.
  const isLocal = (m: any) => /localhost|127\.|192\.168\.|10\.|172\.|\.local/i.test(m?.baseUrl ?? "");
  if (!REMOTE_CAPTION) return out.filter(isLocal).slice(0, 4);
  out.sort((a, b) => Number(isLocal(b)) - Number(isLocal(a)));
  return out.slice(0, 4);
}

/** Caption calls can queue behind a busy shared endpoint — never block the session. */
const CAPTION_TIMEOUT_MS = Number(process.env.PI_PHOTO_CAPTION_TIMEOUT ?? 60000);

function abortAfter(ms: number): AbortController {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c;
}

/**
 * Bound a caption call. The signal alone is not enough: a request queued behind
 * a busy endpoint can sit forever, so race the result against a timer too.
 */
async function timed<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`caption timeout after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Describe a photo with a vision-capable model, for text-only working models. */
async function caption(file: string, ctx: any): Promise<{ text: string; model: any } | null> {
  if (DEBUG) ctx.ui.notify("photo-photo dbg: encoding scaled copy", "info");
  // A video gets a frame, like the attach path.
  const enc = VIDEO_RE.test(file) ? await extractFrame(file) : await encodeScaled(file);
  if (!enc) return null;
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "Describe this photo factually in 2-4 sentences: subject, any visible text, layout, condition. No preamble." },
        { type: "image", data: enc.data, mimeType: enc.mimeType },
      ],
    },
  ];
  for (const model of captionCandidates(ctx)) {
    const ctrl = abortAfter(CAPTION_TIMEOUT_MS);
    if (DEBUG) ctx.ui.notify(`photo-photo dbg: captioning with ${model.provider}/${model.id} ...`, "info");
    try {
      // reasoning off: a caption is a transcription, not a reasoning task, and
      // this endpoint auto-budgets thousands of thinking tokens when it is on.
      const res = await timed(
        ctx.modelRegistry.streamSimple(model, { messages }, { reasoning: "off", signal: ctrl.signal }).result(),
        CAPTION_TIMEOUT_MS,
      );
      const text = (res?.content ?? [])
        .filter((b: any) => b.type === "text")
        .map((b: any) => b.text)
        .join("\n")
        .trim();
      if (text) return { text, model };
      // Endpoint answered but produced nothing - worth saying out loud.
      lastCaptionReason = `${model.provider}/${model.id} returned no text`;
      if (DEBUG) ctx.ui.notify(`photo-photo dbg: ${lastCaptionReason}`, "info");
      continue;
    } catch (e) {
      const msg = (e as Error)?.message ?? "unknown";
      if (DEBUG) ctx.ui.notify(`photo-photo dbg: caption failed (${msg})`, "info");
      // A locked vault surfaces here as an unresolved key - name that cause
      // rather than blaming a busy endpoint.
      if (/resolve api key|auth failed|no api key/i.test(msg)) {
        lastCaptionReason = `${model.provider} key did not resolve (vault locked? run rbw unlock)`;
      } else if (ctrl.signal.aborted || /timeout/i.test(msg)) {
        lastCaptionReason = `${model.provider}/${model.id} did not answer within ${Math.round(CAPTION_TIMEOUT_MS / 1000)}s (endpoint busy)`;
      } else {
        lastCaptionReason = msg;
      }
      // A timeout/abort must not double the wait; only retry a rejected call.
      if (ctrl.signal.aborted || /timeout|abort/i.test(msg)) continue;
      try {
        const res = await timed(ctx.modelRegistry.complete(model, { messages }), CAPTION_TIMEOUT_MS);
        const text = (res?.content ?? [])
          .filter((b: any) => b.type === "text")
          .map((b: any) => b.text)
          .join("\n")
          .trim();
        if (text) return { text, model };
      } catch (e2) {
        if (DEBUG) ctx.ui.notify(`photo-photo dbg: caption fallback failed (${(e2 as Error)?.message ?? "unknown"})`, "info");
      }
    }
  }
  return null;
}

/** Send the photo(s) as a user message: image blocks when the model can see them. */
/**
 * Videos carry audio; Pi is text+image, so extract it and let the model read it
 * through a vision model's transcription path rather than dropping it silently.
 */
async function extractAudio(video: string): Promise<{ file: string } | null> {
  const tmp = path.join(os.tmpdir(), `pi-photo-${Date.now()}-${path.basename(video)}.wav`);
  const res = await run("ffmpeg", ["-y", "-i", video, "-vn", "-ac", "1", "-ar", "16000", tmp], 60000);
  if (res.code !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) return null;
  return { file: tmp };
}

async function attach(pi: any, files: string[], ctx: any, note: string): Promise<{ pruned: number; aged: number } | null> {
  if (DEBUG) ctx.ui.notify(`photo-photo dbg: attach start (${files.length} file(s), model image=${Array.isArray(ctx?.model?.input) && ctx.model.input.includes("image")})`, "info");
  const blocks: any[] = [];
  const paths: string[] = [];
  const videoNotes: string[] = [];
  for (const file of files.slice(0, MAX_ATTACH)) {
    // Videos are pulled and tracked like photos, but a frame stands in for the
    // pixels: Pi carries images, not video.
    if (VIDEO_RE.test(file)) {
      const frame = await extractFrame(file);
      if (frame) {
        blocks.push({ type: "image", data: frame.data, mimeType: frame.mimeType });
        paths.push(file);
        if (DEBUG) ctx.ui.notify(`photo-photo dbg: frame extracted from ${path.basename(file)}`, "info");
        videoNotes.push(file);
        continue;
      }
      ctx.ui.notify(
        `phone-photo: ${path.basename(file)} is a video and ffmpeg could not extract a frame — install ffmpeg or pull a still instead`,
        "warning",
      );
      continue;
    }
    const enc = await encode(file);
    if (!enc) {
      ctx.ui.notify(`phone-photo: could not encode ${path.basename(file)} (ImageMagick missing?)`, "warning");
      continue;
    }
    blocks.push({ type: "image", data: enc.data, mimeType: enc.mimeType });
    paths.push(file);
  }
  if (paths.length === 0) return null;

  let header = `${note}\nFile(s): ${paths.join(" ")}`;
  if (videoNotes.length) {
    header += `\n(${videoNotes.map((v) => path.basename(v)).join(", ")} is a video — one frame is attached; audio is not analysed.)`;
  }
  const modelHasImages = Array.isArray(ctx?.model?.input) && ctx.model.input.includes("image");

  // Always steer: an idle session starts a turn that carries the image blocks
  // in its first request, a mid-run session gets them as a steer.
  // Marked only once the message actually landed — a send rejected during
  // compaction must leave the file pending, not queued for housekeep's delete.
  let marked = false;
  const send = async (content: any[]): Promise<boolean> => {
    try {
      await pi.sendUserMessage(content, { deliverAs: "steer" });
    } catch (e) {
      ctx.ui.notify(`phone-photo: send failed (${(e as Error).message}) — file left pending, /photo again`, "error");
      return false;
    }
    if (!marked) {
      markAttached(paths);
      marked = true;
    }
    return true;
  };

  if (modelHasImages) {
    if (!(await send([{ type: "text", text: header }, ...blocks]))) return null;
    ctx.ui.notify(`phone-photo: attached ${paths.length} photo(s) to ${ctx.model?.name ?? ctx.model?.id}`, "info");
    return housekeep(paths);
  }

  // Text-only working model: give the session the path immediately, then let a
  // vision endpoint describe the photo in the background. A busy shared
  // endpoint must never block the session.
  const first = captionCandidates(ctx)[0];
  const suggestion = first ? `${first.provider}/${first.id}` : CAPTION_MODEL.join("/");
  if (!(await send([
    {
      type: "text",
      text: `${header}\n(The active model is text-only — a description follows when the vision endpoint answers. /model ${suggestion} sees the pixels directly.)`,
    },
  ]))) return null;
  ctx.ui.notify(
    first
      ? `phone-photo: attached ${paths.length} photo(s) as paths — describing with ${first.provider}/${first.id} in the background`
      : `phone-photo: active model is text-only and no LAN vision model is configured — switch with /model (or set PI_PHOTO_CAPTION_REMOTE=on)`,
    first ? "info" : "warning",
  );
  if (!first) return housekeep(paths);

  for (const [i, p] of paths.entries()) {
    const cap = await caption(p, ctx);
    if (cap) {
      await send([{ type: "text", text: `Photo ${i + 1} at ${p}: ${cap.text}` }]);
      ctx.ui.notify(`phone-photo: caption added (${cap.model.provider}/${cap.model.id})`, "info");
    } else {
      ctx.ui.notify(
        `phone-photo: no caption for ${path.basename(p)} — ${lastCaptionReason || "LAN vision endpoint busy; /photo again later or /model for pixels"}`,
        "warning",
      );
    }
  }
  return housekeep(paths);
}

/** Report housekeeping counts (callers show them after attach). */
function reportCleanup(ctx: any, kept: { pruned: number; aged: number } | null): void {
  if (!kept || (!kept.pruned && !kept.aged)) return;
  ctx.ui.notify(
    `phone-photo: cleanup — ${kept.pruned} attached photo(s) older than ${PRUNE_DAYS}d${kept.aged ? `, ${kept.aged} file(s) older than ${AGE_DAYS}d` : ""}`,
    "info",
  );
}

export default function (pi: ExtensionAPI) {
  let watcher: fs.FSWatcher | null = null;
  let lastCount = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  function startWatch(ctx: any): void {
    if (watcher) return;
    ensureDirs();
    try {
      watcher = fs.watch(INBOX, () => {
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          const count = pending().length;
          if (count > lastCount) {
            ctx.ui.notify(`phone-photo: ${count} photo(s) waiting in ${INBOX} — /photo to attach`, "info");
          }
          lastCount = count;
        }, 400);
      });
      ctx.ui.notify(`phone-photo: watching ${INBOX} (notification only — nothing is auto-attached)`, "info");
    } catch (err: any) {
      ctx.ui.notify(`phone-photo: cannot watch ${INBOX}: ${err.message}`, "warning");
    }
  }

  function stopWatch(): void {
    if (watcher) watcher.close();
    watcher = null;
    if (debounce) clearTimeout(debounce);
    debounce = null;
  }

  pi.on("session_start", async (_event, ctx) => {
    ensureDirs();
    lastCount = pending().length;
    if (lastCount > 0) {
      ctx.ui.notify(`phone-photo: ${lastCount} photo(s) waiting — /photo`, "info");
    }
    if (WATCH_DEFAULT && ctx.hasUI) startWatch(ctx);
  });

  pi.on("agent_start", async () => { busy = true; });
  pi.on("agent_settled", async () => { busy = false; });

  pi.on("session_shutdown", async () => stopWatch());

  pi.on("model_select", async (event: any, ctx: any) => {
    const next = event.model ?? ctx.model;
    if (next && Array.isArray(next.input) && !next.input.includes("image")) {
      ctx.ui.notify(`phone-photo: ${next.name ?? next.id} is text-only — /photo will caption instead of attaching pixels`, "info");
    }
  });

  pi.registerCommand("photo", {
    description: "Attach a phone photo to this session (pull over SSH, or grab from ~/PiInbox)",
    getArgumentCompletions: (prefix: string) => {
      const verbs = ["list", "all", "pull", "snap", "prune", "watch on", "watch off"].filter((v) => v.startsWith(prefix));
      const files = pending().map((p) => path.basename(p)).filter((v) => v.startsWith(prefix));
      const items = [...verbs, ...files].map((value) => ({ value, label: value }));
      return items.length > 0 ? items.slice(0, 20) : null;
    },
    handler: async (args: string, ctx: any) => {
      const arg = args.trim();
      ensureDirs();

      if (arg === "list") {
        const p = pending();
        ctx.ui.notify(
          `phone-photo: ${p.length} pending in ${INBOX}${p.length ? ` (newest ${path.basename(p[0])})` : ""}; ${attachedSet().size} already attached to some session`,
          "info",
        );
        return;
      }
      if (arg === "watch on") {
        startWatch(ctx);
        return;
      }
      if (arg === "watch off") {
        stopWatch();
        ctx.ui.notify("phone-photo: arrival notification off", "info");
        return;
      }
      if (arg === "prune") {
        const cutoff = Date.now() - PRUNE_DAYS * 24 * 3600 * 1000;
        const seen = attachedSet();
        let removed = 0;
        for (const name of fs.readdirSync(INBOX)) {
          if (name.startsWith(".")) continue;
          const p = path.join(INBOX, name);
          try {
            if (seen.has(p) && fs.statSync(p).mtimeMs < cutoff) {
              fs.unlinkSync(p);
              removed++;
            }
          } catch {}
        }
        markAttached([]);
        const kept = [...seen].filter((p) => fs.existsSync(p));
        fs.writeFileSync(STATE, kept.map((p) => `${p}\n`).join(""));
        lastCount = pending().length;
        ctx.ui.notify(`phone-photo: deleted ${removed} attached photo(s) older than ${PRUNE_DAYS} days`, "info");
        return;
      }

      if (arg === "snap") {
        if (SOURCE !== "termux") {
          ctx.ui.notify(`phone-photo: /photo snap needs PI_PHOTO_SOURCE=termux (currently "${SOURCE}")`, "warning");
          return;
        }
        const snap = await snapFromPhone();
        if (!snap) {
          ctx.ui.notify(
            `phone-photo: phone did not take a photo${ctxlessError ? ` (${ctxlessError})` : ""} — Termux:API app installed and camera permission granted on the phone?`,
            "warning",
          );
          return;
        }
        reportCleanup(ctx, await attach(pi, [snap.file], ctx, `Fresh photo taken on the phone (${HOST}:${snap.source}).`));
        lastCount = pending().length;
        return;
      }

      // An existing file (inbox-relative or absolute), or free text used as the
      // instruction for the newest pending photo — so `/photo what is this?` works.
      let files: string[] | null = null;
      let note = "Photo from the inbox.";
      if (arg && arg !== "pull" && arg !== "all") {
        const p = path.resolve(arg.startsWith("/") ? arg : path.join(INBOX, arg));
        if (fs.existsSync(p)) {
          files = [p];
          note = `Photo ${p}.`;
        } else if (arg.includes(" ")) {
          note = arg;
        } else {
          ctx.ui.notify(`phone-photo: no such file: ${p}`, "error");
          return;
        }
      }

      if (!files) {
        let pulled: { file: string; source: string; video: boolean } | null = null;
        if (arg === "pull" || pending().length === 0) {
          pulled = await pullFromSource((m) => ctx.ui.notify(m, "info"));
          if (!pulled) {
            ctx.ui.notify(`phone-photo: nothing pulled from source "${SOURCE}" — ${lastPullError || "unknown failure (PI_PHOTO_DEBUG=1 for detail)"}`, "warning");
          }
        }
        files = pending();
        if (arg !== "all") files = files.slice(0, 1);
        if (files.length === 0) {
          ctx.ui.notify("phone-photo: nothing to attach — take a photo on the phone, or drop a file in the inbox", "info");
          return;
        }
        note = pulled && files[0] === pulled.file ? `Phone photo pulled from ${HOST}:${pulled.source}.` : "Photo from the inbox.";
        if (note === arg) note = `${arg}`;
      }

      reportCleanup(ctx, await attach(pi, files, ctx, note));
    },
  });
}
