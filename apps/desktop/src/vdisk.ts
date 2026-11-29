// The disk in the system (Linux, FUSE): the agent's side. A Unix socket the ddn-fuse helper connects to;
// every answer comes from the AppCore (the tree from its index, bytes through readRange with a disk cache
// of decrypted fragments bounded per device, LRU). Read-only in this version.
//
// Protocol: request = u32 LE length + JSON; answer = u32 LE length + JSON + u32 LE length + bytes.
//   {op:"list", id}               -> {entries:[{id,name,kind,size,mtime}]}
//   {op:"stat", id}               -> {entry}
//   {op:"read", id, off, len}     -> {} + bytes
//   {op:"statfs"}                 -> {total, free}
// Errors: {err:"ENOENT"|"EIO"|"EAGAIN"}.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { planPins } from "./media-probe.js";
import { createServer, type Server, type Socket } from "node:net";
import { release as osRelease } from "node:os";
import { join } from "node:path";
import { Thumbnails, type ThumbCore } from "./vdisk-thumbs.js";

/** What the disk needs from the core (structural, so tests can give a fake). */
/** What the disk's pins need to know about a file (AppCore.vdiskInfo). */
export interface FileInfo {
  versionId: string;
  name: string;
  /** The folder it is in (an ID for `vdiskList`). */
  dir: string;
  size: number;
  chunkSize: number;
  chunkCount: number;
  head: Uint8Array | null;
}

export interface VdiskCore {
  /** The stored picture of a file (thumbnails for the file manager), null when it has none. */
  vdiskPreview?(id: string, kind: "t" | "p"): Promise<{ data: Uint8Array; mime: string } | null>;
  /** The path of a folder in the mount ("" for the root), for the thumbnails' URIs. */
  vdiskPath?(id: string): string | null;
  vdiskList(id: string): { id: string; name: string; kind: "file" | "folder"; size: number; mtime: number; thumbHidden?: boolean }[] | null;
  vdiskStat(id: string): { id: string; name: string; kind: "file" | "folder"; size: number; mtime: number } | null;
  vdiskRead(id: string, off: number, len: number, cache: Map<string, Uint8Array>): Promise<Uint8Array>;
  /** What the disk needs to know about a file to keep its start and index (pins): null when it is not a file with content. */
  vdiskInfo?(id: string): Promise<FileInfo | null>;
  /** Fetch these fragments of a file into `cache` (background priority) and wait until they are there. */
  vdiskFetch?(id: string, indices: number[], cache: Map<string, Uint8Array>): Promise<void>;
  /** Writing (when the disk is writable): a closed file's local copy uploaded, folders, renames, the trash. */
  vdiskUpload?(path: string, dirId: string, name: string, previews?: { kind: "t" | "p"; mime: string; width: number; height: number; data: Uint8Array }[] | null, onProgress?: (done: number, total: number) => void): Promise<{ id: string }>;
  vdiskMkdir?(dirId: string, name: string): Promise<{ id: string }>;
  vdiskRename?(dirId: string, name: string, toDirId: string, toName: string): Promise<void>;
  vdiskRemove?(dirId: string, name: string, folder: boolean): Promise<void>;
  vdiskTrash?(id: string): Promise<void>;
  /** Throws (EINVAL / EISDIR / ENOENT …) when `name` cannot be written into `dirId`. */
  vdiskCheckName?(dirId: string, name: string): void;
}

/**
 * Decrypted fragments on disk, at most `limit` bytes (LRU by last use). Keys are "<versionId>:<index>";
 * files are named by their SHA-256 (the key holds no secret, but it need not be readable either).
 * A Map, so readVersionRange uses it as its fragment cache.
 */
/**
 * Thumbnail and preview of a file written into the disk, made on this computer from its local copy before
 * the upload (as the web client does at upload): pictures decoded by the helper, a video's frame at 10 %
 * of its length taken by ffmpeg when it is installed. Null: not a picture or video, or it cannot be read.
 */
export async function makeLocalPreviews(helper: string, path: string, name: string): Promise<{ kind: "t" | "p"; mime: string; width: number; height: number; data: Uint8Array }[] | null> {
  const image = /\.(jpe?g|jfif|png|webp)$/i.test(name);
  const video = /\.(mp4|m4v|webm|mov|mkv|ogv)$/i.test(name);
  if (!image && !video) return null;
  let input: Buffer | null = null;
  if (image) {
    if (statSync(path).size > 60 * 1024 * 1024) return null;
    input = readFileSync(path);
  } else {
    const run = (args: string[]) =>
      new Promise<Buffer | null>((ok) => {
        const p = spawn(args[0]!, args.slice(1), { stdio: ["ignore", "pipe", "ignore"] });
        const out: Buffer[] = [];
        const t = setTimeout(() => p.kill("SIGKILL"), 20_000);
        p.stdout.on("data", (b: Buffer) => out.push(b));
        p.on("error", () => (clearTimeout(t), ok(null)));
        p.on("close", (c) => (clearTimeout(t), ok(c === 0 ? Buffer.concat(out) : null)));
      });
    const dur = Number((await run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]))?.toString().trim());
    const at = Number.isFinite(dur) && dur > 0 ? Math.min(dur * 0.1, Math.max(0, dur - 0.1)) : 0;
    input = await run(["ffmpeg", "-v", "error", "-ss", String(at), "-i", path, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "-"]);
    if (!input?.length) return null;
  }
  const out = await new Promise<Buffer | null>((ok) => {
    const p = spawn(helper, ["preview"], { stdio: ["pipe", "pipe", "ignore"] });
    const o: Buffer[] = [];
    p.stdout.on("data", (b: Buffer) => o.push(b));
    p.on("error", () => ok(null));
    p.on("close", (c) => ok(c === 0 ? Buffer.concat(o) : null));
    p.stdin.on("error", () => {});
    p.stdin.end(input);
  });
  if (!out) return null;
  const imgs: { kind: "t" | "p"; mime: string; width: number; height: number; data: Uint8Array }[] = [];
  let i = 0;
  for (const kind of ["t", "p"] as const) {
    if (i + 12 > out.length) break;
    const [w, h, n] = [out.readUInt32LE(i), out.readUInt32LE(i + 4), out.readUInt32LE(i + 8)];
    i += 12;
    if (n && w && h) imgs.push({ kind, mime: "image/jpeg", width: w, height: h, data: new Uint8Array(out.subarray(i, i + n)) });
    i += n;
  }
  return imgs.length ? imgs : null;
}

/**
 * The last few fragments in memory in front of the cache on disk: a player reads a fragment in thousands of
 * small pieces (4 KiB), each of which would otherwise read the whole fragment (10 MiB) from the disk.
 */
class MemFront extends Map<string, Uint8Array> {
  private readonly mem = new Map<string, Uint8Array>();
  constructor(
    private readonly back: Map<string, Uint8Array>,
    private readonly keep = 4,
  ) {
    super();
    // Freed on disk (the user freed the file, the sweeper): not served from memory any more either.
    if (back instanceof FragDiskCache) back.onDrop.add((vh) => this.forgetVersion(vh));
  }
  private forgetVersion(vh: string) {
    for (const k of [...this.mem.keys()]) if (FragDiskCache.versionHash(k.slice(0, k.lastIndexOf(":"))) === vh) this.mem.delete(k);
  }
  private hold(k: string, v: Uint8Array) {
    this.mem.delete(k);
    this.mem.set(k, v);
    while (this.mem.size > this.keep) this.mem.delete(this.mem.keys().next().value!);
  }
  override get(k: string): Uint8Array | undefined {
    const m = this.mem.get(k);
    if (m) return this.hold(k, m), m;
    const v = this.back.get(k);
    if (v) this.hold(k, v);
    return v;
  }
  override has(k: string): boolean {
    return this.mem.has(k) || this.back.has(k);
  }
  override set(k: string, v: Uint8Array): this {
    this.hold(k, v);
    this.back.set(k, v);
    return this;
  }
}

/** `<first 16 hex of sha256(versionId)>-<fragment index>.frag` (or `.pin`: kept past the LRU, see `pin`). */
const FRAG_FILE = /^([0-9a-f]{16})-(\d+)\.(frag|pin|sub)$/;
/** The file's last-use time is written to disk at most this often (it only has to survive a restart roughly). */
const TOUCH_EVERY_MS = 5 * 60_000;
/** Where "last played" is kept (next to the fragments; it is not a fragment file, so the cache's scan skips it). */
const PLAYED_FILE = "played.json";
/** A play is noted at most this often per version. */
const PLAYED_EVERY_MS = 10 * 60_000;

interface FragMeta {
  /** Hash of the version ID (names the files; `dropVersion` finds a version's files by it). */
  vh: string;
  size: number;
  /** Last use (memory); saved to the file's mtime at most every TOUCH_EVERY_MS. */
  at: number;
  saved: number;
  pinned: boolean;
  /** A pin of a subtitle file (own budget), not of a video's start / index. */
  sub?: boolean;
}

/**
 * Decrypted fragments on this computer: a Map "<versionId>:<index>" → bytes, so readVersionRange / the disk
 * reader use it as their fragment cache. Two kinds of file, both in `dir`:
 *   - `.frag`: the cache. At most `limit` bytes, the least recently used go first.
 *   - `.pin`: fragments kept on purpose (the start and the index of a file being played, see media-probe.ts):
 *     outside `limit`, at most `pinLimit` bytes together, the least recently used pin goes back to the cache when over.
 * The names carry the version (hash), so a version's files are found and dropped without a table in memory,
 * and the last-use times survive a restart (the files' mtimes). Files of the earlier naming are deleted at start
 * (it is a cache: they are fetched again).
 */
export class FragDiskCache extends Map<string, Uint8Array> {
  private used = 0;
  private pinnedUsed = 0;
  private readonly meta = new Map<string, FragMeta>();
  /** Versions open in the system now (counted): their pins are not given back to the cache for another file's pin. */
  private readonly held = new Map<string, number>();
  /** Bytes of pins of videos (starts, indexes) at most (default 2 GiB). */
  pinLimit = 2 * 1024 ** 3;
  /** Bytes of subtitle files kept whole at most, a budget of their own (default 256 MiB). */
  subLimit = 256 * 1024 ** 2;
  private subUsed = 0;
  /** When each version (by hash) was last PLAYED (a reader went on past its start: a scan does not count). */
  private readonly played = new Map<string, number>();
  private playedDirty = false;
  private playedTimer: ReturnType<typeof setTimeout> | null = null;
  /** Called with the hash of a version whose fragments were all dropped (PinKeeper forgets what it did for it). */
  readonly onDrop = new Set<(versionHash: string) => void>();
  constructor(
    readonly dir: string,
    public limit: number,
  ) {
    super();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(dir)) {
      const m = FRAG_FILE.exec(f);
      if (!m) {
        // The earlier naming (a hash of the whole key): gone, fetched again when read.
        if (f.endsWith(".frag")) rmSync(join(dir, f), { force: true });
        continue;
      }
      try {
        const st = statSync(join(dir, f));
        const pinned = m[3] !== "frag";
        const isSub = m[3] === "sub";
        this.meta.set(`${m[1]}-${m[2]}`, { vh: m[1]!, size: st.size, at: st.mtimeMs, saved: st.mtimeMs, pinned, ...(isSub ? { sub: true } : {}) });
        this.used += st.size;
        if (pinned) this.pinnedUsed += st.size;
        if (isSub) this.subUsed += st.size;
      } catch {
        /* gone */
      }
    }
    try {
      const j = JSON.parse(readFileSync(join(dir, PLAYED_FILE), "utf8")) as Record<string, unknown>;
      for (const [k, t] of Object.entries(j)) if (/^[0-9a-f]{16}$/.test(k) && typeof t === "number" && Number.isFinite(t)) this.played.set(k, t);
    } catch {
      /* none yet */
    }
    this.enforcePins();
    this.trim();
  }
  /** Hash of a version ID as it appears in the file names. */
  static versionHash(versionId: string) {
    return FragDiskCache.vh(versionId);
  }
  private static vh(versionId: string) {
    return createHash("sha256").update(versionId).digest("hex").slice(0, 16);
  }
  private base(k: string) {
    const i = k.lastIndexOf(":");
    return `${FragDiskCache.vh(k.slice(0, i))}-${Number(k.slice(i + 1))}`;
  }
  private path(base: string, pinned: boolean, sub = false) {
    return join(this.dir, base + (sub ? ".sub" : pinned ? ".pin" : ".frag"));
  }
  private pathOf(n: string, m: FragMeta) {
    return this.path(n, m.pinned, m.sub === true);
  }
  override get(k: string): Uint8Array | undefined {
    const n = this.base(k);
    const m = this.meta.get(n);
    if (!m) return undefined;
    try {
      const b = new Uint8Array(readFileSync(this.pathOf(n, m)));
      m.at = Date.now();
      if (m.at - m.saved > TOUCH_EVERY_MS) {
        try {
          utimesSync(this.pathOf(n, m), m.at / 1000, m.at / 1000);
          m.saved = m.at;
        } catch {
          /* the next read tries again */
        }
      }
      return b;
    } catch {
      this.forget(n, m);
      return undefined;
    }
  }
  override has(k: string): boolean {
    return this.meta.has(this.base(k));
  }
  override set(k: string, v: Uint8Array): this {
    const n = this.base(k);
    if (this.meta.has(n)) return this;
    // A fragment bigger than the whole limit is not kept (it is still returned to the reader).
    if (v.byteLength > this.limit) return this;
    try {
      writeFileSync(this.path(n, false), v, { mode: 0o600 });
    } catch {
      return this;
    }
    const now = Date.now();
    this.meta.set(n, { vh: n.slice(0, 16), size: v.byteLength, at: now, saved: now, pinned: false });
    this.used += v.byteLength;
    this.trim();
    return this;
  }
  private forget(n: string, m: FragMeta) {
    this.meta.delete(n);
    this.used -= m.size;
    if (m.pinned) this.pinnedUsed -= m.size;
    if (m.sub) this.subUsed -= m.size;
  }
  /**
   * Keep this fragment past the LRU (false: it is not in the cache). Videos' starts and indexes (`"media"`) have
   * a budget (`pinLimit`), whole subtitle files (`"sub"`) another (`subLimit`): the least recently used pin of
   * the kind goes back to the cache when its budget is over.
   */
  pin(k: string, kind: "media" | "sub" = "media"): boolean {
    const n = this.base(k);
    const m = this.meta.get(n);
    if (!m) return false;
    const sub = kind === "sub";
    if (!m.pinned) {
      try {
        renameSync(this.path(n, false), this.path(n, true, sub));
      } catch {
        this.forget(n, m);
        return false;
      }
      m.pinned = true;
      if (sub) m.sub = true;
      this.pinnedUsed += m.size;
      if (sub) this.subUsed += m.size;
    }
    m.at = Date.now();
    this.enforcePins();
    return this.meta.get(n)?.pinned === true;
  }
  isPinned(k: string): boolean {
    return this.meta.get(this.base(k))?.pinned === true;
  }
  /** Give pins back to the cache (oldest first, not those of open files) until each kind is within its budget. */
  private enforcePins() {
    for (const sub of [false, true]) {
      const used = () => (sub ? this.subUsed : this.pinnedUsed - this.subUsed);
      const limit = sub ? this.subLimit : this.pinLimit;
      if (used() <= limit) continue;
      const order = [...this.meta].filter(([, m]) => m.pinned && (m.sub === true) === sub).sort((a, b) => a[1].at - b[1].at);
      for (const [n, m] of order) {
        if (used() <= limit) break;
        if (this.held.has(m.vh)) continue;
        try {
          renameSync(this.pathOf(n, m), this.path(n, false));
        } catch {
          this.forget(n, m);
          continue;
        }
        this.pinnedUsed -= m.size;
        if (m.sub) this.subUsed -= m.size;
        m.pinned = false;
        m.sub = false;
      }
    }
    this.trim();
  }
  /** A file of this version is open in the system (counted): its pins stay while it is. */
  hold(versionId: string) {
    const vh = FragDiskCache.vh(versionId);
    this.held.set(vh, (this.held.get(vh) ?? 0) + 1);
  }
  release(versionId: string) {
    const vh = FragDiskCache.vh(versionId);
    const n = (this.held.get(vh) ?? 0) - 1;
    if (n > 0) this.held.set(vh, n);
    else this.held.delete(vh);
  }
  isHeld(versionId: string): boolean {
    return this.held.has(FragDiskCache.vh(versionId));
  }
  /** Every fragment of this version, pins too (the version is gone, or the user frees it). Bytes freed. */
  dropVersion(versionId: string): number {
    return this.dropHash(FragDiskCache.vh(versionId));
  }
  private dropHash(vh: string): number {
    let freed = 0;
    for (const [n, m] of [...this.meta]) {
      if (m.vh !== vh) continue;
      rmSync(this.pathOf(n, m), { force: true });
      this.forget(n, m);
      freed += m.size;
    }
    if (this.played.delete(vh)) this.markPlayedDirty();
    for (const f of this.onDrop) f(vh);
    return freed;
  }
  /** Bytes of this version in the cache now (pins included). */
  versionBytes(versionId: string): number {
    const vh = FragDiskCache.vh(versionId);
    let b = 0;
    for (const m of this.meta.values()) if (m.vh === vh) b += m.size;
    return b;
  }
  /** A reader is playing this version (not scanning it): remembered, at most every 10 minutes, and kept across restarts. */
  markPlayed(versionId: string, now = Date.now()) {
    const vh = FragDiskCache.vh(versionId);
    const was = this.played.get(vh);
    if (was !== undefined && now - was < PLAYED_EVERY_MS) return;
    this.played.set(vh, now);
    this.markPlayedDirty();
  }
  /** When this version was last played (ms), or null. */
  playedAt(versionId: string): number | null {
    return this.played.get(FragDiskCache.vh(versionId)) ?? null;
  }
  private markPlayedDirty() {
    this.playedDirty = true;
    this.playedTimer ??= setTimeout(() => this.flush(), 5000);
    this.playedTimer.unref?.();
  }
  /** Write "last played" to disk now (it is written a few seconds after a change otherwise). */
  flush() {
    if (this.playedTimer) clearTimeout(this.playedTimer);
    this.playedTimer = null;
    if (!this.playedDirty) return;
    this.playedDirty = false;
    try {
      writeFileSync(join(this.dir, PLAYED_FILE), JSON.stringify(Object.fromEntries(this.played)), { mode: 0o600 });
    } catch {
      this.playedDirty = true;
    }
  }
  /**
   * Free the videos not played since `cutoff` (ms): every fragment of a version that has pins or a play on record,
   * not played since, and not open now. A version with pins from before plays were recorded gets `now` as its play
   * (a period of grace, not an instant release). Subtitle files go with their own version only. Returns what went.
   */
  releaseOlderThan(cutoff: number, now = Date.now()): { versions: number; bytes: number } {
    const candidates = new Set<string>(this.played.keys());
    for (const m of this.meta.values()) if (m.pinned && !m.sub) candidates.add(m.vh);
    let versions = 0;
    let bytes = 0;
    for (const vh of candidates) {
      if (this.held.has(vh)) continue;
      let at = this.played.get(vh);
      if (at === undefined) {
        this.played.set(vh, now);
        this.markPlayedDirty();
        at = now;
      }
      if (at >= cutoff) continue;
      const freed = this.dropHash(vh);
      versions++;
      bytes += freed;
    }
    return { versions, bytes };
  }
  /** Bytes in the cache now, pins included. */
  get bytes() {
    return this.used;
  }
  /** Bytes of pins (videos' and subtitles'). */
  get pinnedBytes() {
    return this.pinnedUsed;
  }
  /** Bytes of subtitle files kept. */
  get subBytes() {
    return this.subUsed;
  }
  /** Drop the least recently used (not pins) until the rest is within `limit`; fragments of open files go last. */
  trim() {
    if (this.used - this.pinnedUsed <= this.limit) return;
    const order = [...this.meta]
      .filter(([, m]) => !m.pinned)
      .sort((a, b) => Number(this.held.has(a[1].vh)) - Number(this.held.has(b[1].vh)) || a[1].at - b[1].at);
    for (const [n, m] of order) {
      if (this.used - this.pinnedUsed <= this.limit) break;
      rmSync(this.path(n, false), { force: true });
      this.forget(n, m);
    }
  }
  override clear() {
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.meta.clear();
    this.played.clear();
    this.used = 0;
    this.pinnedUsed = 0;
    this.subUsed = 0;
  }
}

/** Serve the helper's requests on `socketPath` (0600 in a 0700 directory). */
/**
 * Files written into the disk, waiting for their upload (one at a time, in the background): each a local
 * copy `q-<n>` in the outbox and its target `q-<n>.json`, so the queue survives a restart of the app. Until
 * uploaded a file shows in its folder from the copy (id `out:<n>`), the file manager can open it again.
 */
/**
 * Short-lived files of editors and file managers (a save's temporary file, a backup, a lock): kept on this
 * computer only, never uploaded (they would end up in the account's trash after each save). Renamed to a
 * normal name (a save renaming its temporary file) they are uploaded.
 */
export function localOnlyName(name: string): boolean {
  return /^\.goutputstream-|^\.~lock\..*#$|~$|^\.#|^#.*#$|\.sw[px]$|^\.Trash|^~\$|^~WRL\d+\.tmp$|\.tmp$|^desktop\.ini$|^Thumbs\.db$/i.test(name);
}

export class Outbox {
  private items = new Map<string, { n: string; dir: string; name: string; size: number; mtime: number; trashed?: boolean; added?: number; fails?: number; notBefore?: number }>();
  /** A queued copy waits this long before its upload (a program setting its time right after the close). */
  settleMs = 1000;
  private seq = Date.now();
  private running: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  /**
   * The queue changed: files left, and the bytes of this burst of uploads (all queued since the queue was
   * last empty) done / in total. For the app's window and tray: the user sees when it is safe to switch off.
   */
  onProgress: (left: number, done: number, total: number) => void = () => {};
  private burst = { done: 0, total: 0 };
  /** Previews already made for a queued copy (at close, for the file manager): reused by its upload. */
  readonly made = new Map<string, Promise<Awaited<ReturnType<NonNullable<Outbox["previews"]>>>>>();
  /** Bytes of the file uploading now (counted into the burst until it ends). */
  private partial = 0;
  private lastReport = 0;
  private reported = 0;
  private report(force = true) {
    if (!this.items.size) this.burst = { done: 0, total: 0 };
    const t = Date.now();
    // At most twice a second while a file uploads (a fragment's post ends every few hundred ms), but the
    // first bytes of a file always (the window must not stay on 0).
    if (!force && t - this.lastReport < 500 && this.reported > 0) return;
    this.reported = this.partial;
    this.lastReport = t;
    this.onProgress(this.items.size, Math.min(this.burst.total, this.burst.done + this.partial), this.burst.total);
  }
  /** A closed file entered the queue (its copy at `path`, the mtime it shows). */
  onQueued: (dir: string, name: string, path: string, mtime: number) => void = () => {};
  /** Thumbnail and preview of a queued copy before its upload (pictures, videos); null: none. */
  previews: ((path: string, name: string) => Promise<{ kind: "t" | "p"; mime: string; width: number; height: number; data: Uint8Array }[] | null>) | null = null;
  /** After each upload (ok or not): the folder, the name, the pending id, an error. */
  onDone: (dir: string, name: string, id: string, err: string | null, nodeId?: string) => void = () => {};
  constructor(
    readonly dir: string,
    private readonly core: VdiskCore,
    private readonly log: (m: string) => void = () => {},
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(dir)) {
      const m = /^q-(\d+)\.json$/.exec(f);
      if (!m) {
        // A writer's copy left by a crash (w-*), not queued: nothing to keep.
        if (/^w-/.test(f)) rmSync(join(dir, f), { force: true });
        continue;
      }
      try {
        const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as { dir: string; name: string; mtime: number };
        j.mtime = Math.floor(j.mtime);
        // An editor's temporary file of an earlier run: not kept.
        if (localOnlyName(j.name)) throw new Error("temporary");
        const st = statSync(join(dir, `q-${m[1]}`));
        this.items.set(m[1]!, { n: m[1]!, dir: j.dir, name: j.name, size: st.size, mtime: j.mtime, trashed: false });
        this.burst.total += st.size;
      } catch {
        rmSync(join(dir, f), { force: true });
      }
    }
  }
  /** Take a closed file's copy (moved into the queue) for `dir`/`name`; the id it shows under until uploaded. */
  add(path: string, dir: string, name: string): string {
    const n = String(++this.seq);
    const st = statSync(path);
    renameSync(path, join(this.dir, `q-${n}`));
    // (On Windows the helper's copy is in this directory too: a rename within it.)
    writeFileSync(join(this.dir, `q-${n}.json`), JSON.stringify({ dir, name, mtime: st.mtimeMs }), { mode: 0o600 });
    // A newer copy of the same name replaces one not started yet (an editor saving often).
    for (const [k, it] of this.items) if (it.dir === dir && it.name === name && k !== this.current) this.drop(k);
    // The copy's own mtime (when it was written): the same the file shows once uploaded (its takenAt).
    this.items.set(n, { n, dir, name, size: st.size, mtime: Math.floor(st.mtimeMs), added: Date.now() });
    if (!localOnlyName(name)) this.burst.total += st.size;
    this.report();
    if (!localOnlyName(name)) this.onQueued(dir, name, join(this.dir, `q-${n}`), Math.floor(st.mtimeMs));
    this.kick();
    return `out:${n}`;
  }
  /**
   * A new modification time for a queued copy (`out:<n>`): set on the copy, which the upload reads as the
   * content date. False when it is not in the queue any more.
   */
  touch(id: string, mtime: number): boolean {
    const k = id.replace(/^out:/, "");
    const it = this.items.get(k);
    if (!it || !Number.isFinite(mtime) || mtime < 0) return false;
    const t = new Date(mtime);
    utimesSync(join(this.dir, `q-${k}`), t, t);
    it.mtime = Math.floor(mtime);
    writeFileSync(join(this.dir, `q-${k}.json`), JSON.stringify({ dir: it.dir, name: it.name, mtime: it.mtime }), { mode: 0o600 });
    return true;
  }
  private current: string | null = null;
  private drop(k: string) {
    const it = this.items.get(k);
    // Dropped before its upload (replaced by a newer copy, removed): no longer part of the burst.
    if (it && k !== this.current && !localOnlyName(it.name)) this.burst.total = Math.max(this.burst.done, this.burst.total - it.size);
    this.items.delete(k);
    rmSync(join(this.dir, `q-${k}`), { force: true });
    rmSync(join(this.dir, `q-${k}.json`), { force: true });
  }
  /** What a folder shows from the queue (the newest copy of each name). */
  entries(dir: string): { id: string; name: string; kind: "file"; size: number; mtime: number }[] {
    const by = new Map<string, { id: string; name: string; kind: "file"; size: number; mtime: number }>();
    for (const it of this.items.values()) if (it.dir === dir && !it.trashed) by.set(it.name, { id: `out:${it.n}`, name: it.name, kind: "file", size: it.size, mtime: it.mtime });
    return [...by.values()];
  }
  pathOf(id: string): string | null {
    const k = /^out:(\d+)$/.exec(id)?.[1];
    return k && this.items.has(k) ? join(this.dir, `q-${k}`) : null;
  }
  /** A queued file renamed / moved / removed on the disk before its upload. */
  renamePending(dir: string, name: string, toDir: string, toName: string): boolean {
    let hit = false;
    for (const [k, it] of this.items)
      if (it.dir === dir && it.name === name && !it.trashed) {
        it.dir = toDir;
        it.name = toName;
        writeFileSync(join(this.dir, `q-${k}.json`), JSON.stringify({ dir: toDir, name: toName, mtime: it.mtime }), { mode: 0o600 });
        hit = true;
      }
    // A temporary file renamed to a normal name (an editor's save): to be uploaded now.
    if (hit) this.kick();
    return hit;
  }
  removePending(dir: string, name: string): boolean {
    let hit = false;
    for (const [k, it] of this.items)
      if (it.dir === dir && it.name === name && !it.trashed) {
        hit = true;
        // The one uploading now goes to the trash once in the account; the others are just dropped.
        if (k === this.current) it.trashed = true;
        else this.drop(k);
      }
    return hit;
  }
  /** Resolves when the queue is empty (tests; quitting). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }
  get size() {
    return this.items.size;
  }
  kick() {
    this.wake?.();
    if (this.running) return;
    this.running = this.loop().finally(() => (this.running = null));
  }
  private async loop() {
    let delay = 2000;
    for (;;) {
      const waiting = [...this.items.values()].filter((x) => !localOnlyName(x.name)).sort((a, b) => Number(a.n) - Number(b.n));
      if (!waiting.length) return;
      // A file that failed waits its own time; the others go first (one file never holds the queue).
      const now = Date.now();
      const first = waiting.find((x) => (x.notBefore ?? 0) <= now);
      if (!first) {
        const soon = Math.min(...waiting.map((x) => x.notBefore ?? now));
        await new Promise<void>((r) => {
          const t = setTimeout(r, Math.max(50, soon - now));
          this.wake = () => (clearTimeout(t), r());
        });
        this.wake = null;
        continue;
      }
      // Just closed: a moment for the program to set its time (rsync -t, touch -d) before it is read.
      const wait = (first.added ?? 0) + this.settleMs - Date.now();
      if (wait > 0) {
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      const next = { ...first };
      this.current = next.n;
      const path = join(this.dir, `q-${next.n}`);
      try {
        const at = { dir: next.dir, name: next.name };
        const pv = (await this.made.get(next.n)?.catch(() => null)) ?? (await this.previews?.(path, at.name).catch(() => null));
        this.made.delete(next.n);
        this.partial = 0;
        this.reported = 0;
        const up = await this.core.vdiskUpload!(path, at.dir, at.name, pv, (done) => {
          this.partial = done;
          this.report(false);
        });
        this.partial = 0;
        const it = this.items.get(next.n);
        this.burst.done += next.size;
        this.drop(next.n);
        this.report();
        // Renamed, moved or removed on the disk while it was uploading: the same in the account now.
        if (it?.trashed) await this.core.vdiskRemove?.(at.dir, at.name, false).catch(() => {});
        else if (it && (it.dir !== at.dir || it.name !== at.name)) await this.core.vdiskRename?.(at.dir, at.name, it.dir, it.name).catch((e) => this.log(`vdisk: rename after upload: ${e}`));
        this.onDone(it?.dir ?? at.dir, it?.name ?? at.name, `out:${next.n}`, null, up.id);
        delay = 2000;
      } catch (e) {
        this.partial = 0;
        const m = String((e as Error)?.message ?? e);
        this.log(`vdisk: upload of ${next.name} failed: ${m}`);
        this.onDone(next.dir, next.name, `out:${next.n}`, m);
        // A name or folder the account refuses: never uploadable, dropped (the error is in the log).
        if (/^(EINVAL|EISDIR|ENOENT)\b/.test(m)) {
          this.burst.done += next.size;
          this.drop(next.n);
          this.report();
        }
        else {
          // No channel, no network, a post the storage refused: this file again later (2 s, doubling to 5 min);
          // the files queued after it go meanwhile.
          const it = this.items.get(next.n);
          if (it) {
            it.fails = (it.fails ?? 0) + 1;
            it.notBefore = Date.now() + Math.min(2000 * 2 ** (it.fails - 1), 5 * 60_000);
          }
          // Every file failing (no network): no busy loop either.
          if ([...this.items.values()].every((x) => localOnlyName(x.name) || (x.notBefore ?? 0) > Date.now())) {
            await new Promise<void>((r) => {
              const t = setTimeout(r, delay);
              this.wake = () => (clearTimeout(t), r());
            });
            this.wake = null;
            delay = Math.min(delay * 2, 5 * 60_000);
          }
        }
      } finally {
        this.current = null;
      }
    }
  }
}

/** The names ddn-cf shows for characters Windows does not allow (full-width look-alikes), back to the account's. */
const WIN_LOOKALIKE: Record<string, string> = { "＼": "\\", "：": ":", "＊": "*", "？": "?", "＂": '"', "＜": "<", "＞": ">", "｜": "|" };
/** The folder holding `path` (its node, "root" for the disk's root) and the account's name of the last part. */
function parentAtPath(core: VdiskCore, root: string, path: string): { dir: string; name: string } | null {
  const p = path.replace(/\//g, "\\").replace(/\\+$/, "");
  const i = p.lastIndexOf("\\");
  if (i < 0) return null;
  const parent = p.slice(0, i);
  const norm = (x: string) => x.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const dir = rootsOf(root).some((x) => norm(parent) === norm(x)) ? "root" : nodeAtPath(core, root, parent);
  if (!dir) return null;
  return { dir, name: [...p.slice(i + 1)].map((c) => WIN_LOOKALIKE[c] ?? c).join("") };
}
/** The node of a file at `path` under `root` (a path on this computer), or null. */
/**
 * The disk's root as the paths given to us may spell it: as configured and its long form (a root given with
 * an 8.3 short name, like C:\\Users\\RUNNER~1, comes back from Windows' callbacks spelled out).
 */
const rootForms = new Map<string, string[]>();
function rootsOf(root: string): string[] {
  let r = rootForms.get(root);
  if (!r) {
    r = [root];
    try {
      const long = realpathSync.native(root);
      if (long.toLowerCase() !== root.toLowerCase()) r.push(long);
    } catch {
      /* not there yet: asked again next time */
      return r;
    }
    rootForms.set(root, r);
  }
  return r;
}
function nodeAtPath(core: VdiskCore, root0: string, path: string): string | null {
  const norm = (x: string) => x.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const root = rootsOf(root0).find((x) => norm(path.replace(/\//g, "\\")).startsWith(norm(x) + "\\")) ?? root0;
  const r = norm(root);
  const p = path.replace(/\//g, "\\");
  if (!norm(p).startsWith(r + "\\")) return null;
  let id = "root";
  for (const part of p.slice(r.length + 1).split("\\").filter(Boolean)) {
    const want = [...part].map((c) => WIN_LOOKALIKE[c] ?? c).join("");
    const e = core.vdiskList(id)?.find((x) => x.name === want || x.name === part);
    if (!e) return null;
    id = e.id;
  }
  return id === "root" ? null : id;
}

/** Subtitle files a media server reads whole (and the sidecars of Blu-ray rips); bigger than SUB_MAX is not "a subtitle" here. */
const SUB_EXT = /\.(ass|ssa|srt|vtt|sub|idx|sup)$/i;
/** Video files whose neighbours are looked at when it is played. */
const VIDEO_EXT = /\.(mkv|mp4|m4v|mov|avi|webm|ts|m2ts|wmv|mpe?g|ogv|flv)$/i;
/** A subtitle file bigger than this is left to the cache (a PGS .sup of a film is tens of MB). */
export const SUB_MAX = 4 * 1024 * 1024;
/** Subtitle files fetched ahead for one video at most (a folder holding a whole series under one name stem). */
const SUB_SIBLINGS_MAX = 16;

/**
 * What the disk keeps on this computer beyond the cache's LRU (see FragDiskCache):
 *  - the start and the index of a video that is READ, not merely scanned (media-probe.ts): when a reader has gone
 *    past the first fragment (0 and 1 both read) the fragments planPins picks are fetched at read-ahead priority
 *    and pinned. A scan reads the first fragment only (ffprobe), so it pins nothing; a later play starts from the
 *    local disk: no wait for Discord for the header or for the index (an MP4's moov follows its media data).
 *  - whole subtitle files (up to SUB_MAX): fetched at the first read and kept in a budget of their own, so a
 *    media server that re-reads the sidecar of every episode at each start never waits for Discord for it. And
 *    when a video is first read, the subtitle files beside it whose names begin with the video's name (the
 *    convention of media servers: `Name.pl.srt`, `Name.eng.ass`) are fetched at once, before the player asks.
 */
export class PinKeeper {
  private readonly info = new Map<string, Promise<FileInfo | null>>();
  private readonly seen = new Map<string, Set<number>>();
  private readonly started = new Set<string>();
  private readonly subsDone = new Set<string>();
  private readonly siblingsDone = new Set<string>();
  /** Plans that were carried out (tests, the log). */
  readonly pinned = new Map<string, number[]>();
  constructor(
    private readonly core: VdiskCore,
    private readonly cache: FragDiskCache,
    private readonly log?: (m: string) => void,
  ) {
    // A version whose fragments were freed (by hand, by the sweeper): what was done for it is forgotten, so a later
    // play keeps its start again.
    cache.onDrop.add((vh) => {
      for (const set of [this.started, this.subsDone, this.siblingsDone]) for (const v of [...set]) if (FragDiskCache.versionHash(v) === vh) set.delete(v);
      for (const v of [...this.seen.keys()]) if (FragDiskCache.versionHash(v) === vh) this.seen.delete(v);
      this.pinned.forEach((_, v) => FragDiskCache.versionHash(v) === vh && this.pinned.delete(v));
    });
  }
  infoOf(id: string) {
    let p = this.info.get(id);
    if (!p) {
      p = (this.core.vdiskInfo?.(id) ?? Promise.resolve(null)).catch(() => null);
      this.info.set(id, p);
      while (this.info.size > 256) this.info.delete(this.info.keys().next().value!);
      // A failure is not remembered: the next read asks again.
      void p.then((r) => r === null && this.info.get(id) === p && this.info.delete(id));
    }
    return p;
  }
  /** A read of bytes [off, end] of the file `id` was answered. */
  async noteRead(id: string, off: number, end: number): Promise<void> {
    if (!this.core.vdiskInfo || !this.core.vdiskFetch) return;
    const i = await this.infoOf(id);
    if (!i || end < off) return;
    if (SUB_EXT.test(i.name)) return void (await this.keepSubtitle(id, i));
    if (VIDEO_EXT.test(i.name)) void this.fetchSiblings(i).catch(() => {});
    if (i.chunkCount < 2) return;
    const seen = this.seen.get(i.versionId) ?? new Set<number>();
    for (let k = Math.floor(off / i.chunkSize); k <= Math.floor(end / i.chunkSize); k++) seen.add(k);
    this.seen.delete(i.versionId);
    this.seen.set(i.versionId, seen);
    while (this.seen.size > 512) this.seen.delete(this.seen.keys().next().value!);
    // Played, not scanned: a scan reads the start and the end (two or three fragments at most), a play goes on
    // from the start (0 and 1) or, resumed in the middle, reads three or more different fragments.
    const played = (seen.has(0) && seen.has(1)) || seen.size >= 3;
    if (played && VIDEO_EXT.test(i.name)) this.cache.markPlayed(i.versionId);
    if (!(seen.has(0) && seen.has(1))) return;
    if (this.started.has(i.versionId)) return;
    this.started.add(i.versionId);
    const pp = planPins(i.head, i.size, i.chunkSize);
    // Only media a player starts (MP4 / MOV, Matroska / WebM): the start of an archive or a document is not worth
    // a place in the budget.
    if (pp.kind === "other") return;
    const plan = pp.fragments.filter((k) => k < i.chunkCount);
    try {
      // Straight into the disk cache (not the memory front): a pin is for later, not for this read.
      await this.core.vdiskFetch(id, plan, this.cache);
      const kept = plan.filter((k) => this.cache.pin(`${i.versionId}:${k}`));
      this.pinned.set(i.versionId, kept);
      this.log?.(`vdisk: kept ${kept.length} fragment(s) of a file for a quick start`);
    } catch (e) {
      // Tried again at a later read.
      this.started.delete(i.versionId);
      this.log?.(`vdisk: keeping the start failed: ${String((e as Error)?.message ?? e)}`);
    }
  }
  /** A subtitle file: all of its fragments fetched (the first read may have been answered from the manifest) and pinned. */
  private async keepSubtitle(id: string, i: FileInfo): Promise<void> {
    if (i.size > SUB_MAX || i.size === 0 || this.subsDone.has(i.versionId)) return;
    this.subsDone.add(i.versionId);
    try {
      const all = Array.from({ length: i.chunkCount }, (_, k) => k);
      await this.core.vdiskFetch!(id, all, this.cache);
      const kept = all.filter((k) => this.cache.pin(`${i.versionId}:${k}`, "sub")).length;
      if (kept) this.log?.(`vdisk: kept a subtitle file (${i.size} bytes) on this computer`);
    } catch (e) {
      this.subsDone.delete(i.versionId);
      this.log?.(`vdisk: keeping a subtitle file failed: ${String((e as Error)?.message ?? e)}`);
    }
  }
  /** A video was read: its subtitle files (same folder, a name that starts with the video's name) are kept now. */
  private async fetchSiblings(video: FileInfo): Promise<void> {
    if (this.siblingsDone.has(video.versionId)) return;
    this.siblingsDone.add(video.versionId);
    const stem = video.name.replace(/\.[^.]+$/, "").toLowerCase();
    if (!stem) return;
    const entries = this.core.vdiskList(video.dir) ?? [];
    const subs = entries.filter((e) => e.kind === "file" && SUB_EXT.test(e.name) && e.size > 0 && e.size <= SUB_MAX && e.name.toLowerCase().startsWith(stem + "."));
    for (const e of subs.slice(0, SUB_SIBLINGS_MAX)) {
      const si = await this.infoOf(e.id);
      if (si) await this.keepSubtitle(e.id, si);
    }
  }
}

export function serveVdisk(core: VdiskCore, socketPath: string, cache: FragDiskCache, hooks: Hooks = {}): Server & { conns: Set<Socket>; watchers: Set<Socket> } {
  // A Windows named pipe (\\.\pipe\…): any process of the user can open it, so the helper proves itself
  // with the secret it was started with (hooks.token, its first request "hello").
  const pipe = socketPath.startsWith("\\\\.\\pipe\\");
  if (!pipe) {
    const dir = join(socketPath, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(socketPath)) rmSync(socketPath, { force: true });
  }
  const conns = new Set<Socket>();
  const watchers = new Set<Socket>();
  // One in-memory front for every connection: the helper's reads come through several (a worker each), and a
  // fragment one of them fetched must be there for the next read whichever connection it arrives on.
  const front = new MemFront(cache, 8);
  const pins = new PinKeeper(core, cache, hooks.log);
  const srv = Object.assign(
    createServer((sock) => {
      conns.add(sock);
      sock.on("close", () => (conns.delete(sock), watchers.delete(sock)));
      connection(core, sock, front, cache, pins, { ...hooks, watch: () => watchers.add(sock) });
    }),
    { conns, watchers },
  );
  srv.listen(socketPath);
  // listen() creates the socket with the umask: owner only.
  if (!pipe) srv.on("listening", () => {
    try {
      spawnSync("chmod", ["600", socketPath]);
    } catch {
      /* best effort; the directory is 0700 anyway */
    }
  });
  return srv;
}

interface Hooks {
  /** The disk's root on this computer (Windows: the sync root), for requests by path. */
  root?: string;
  /** Required first request {op:"hello", token} (a named pipe on Windows); absent: none. */
  token?: string;
  /** A folder was listed (the file manager opened it). */
  listed?: (id: string, entries: ReturnType<VdiskCore["vdiskList"]> & object) => Promise<void> | void;
  /** The writable disk's queue of uploads (an upload's path must be inside its directory). */
  outbox?: Outbox;
  watch?: () => void;
  log?: (m: string) => void;
}

function connection(core: VdiskCore, sock: Socket, cache: Map<string, Uint8Array>, disk: FragDiskCache, pins: PinKeeper, hooks: Hooks) {
  // Files this connection (a helper) has open: the version of each is held (its pins stay) until it is released
  // or the connection ends. The version is looked up in the background; release waits for that lookup.
  const opens = new Map<string, Promise<string | null>[]>();
  const heldVersion = (id: string) =>
    pins.infoOf(id).then((i) => {
      if (i) disk.hold(i.versionId);
      return i?.versionId ?? null;
    });
  sock.on("close", () => {
    for (const l of opens.values()) for (const p of l) void p.then((v) => v && disk.release(v));
    opens.clear();
  });
  let buf = Buffer.alloc(0);
  let busy = Promise.resolve();
  let trusted = !hooks.token;
  const send = (j: unknown, data: Uint8Array = new Uint8Array(0)) => {
    const body = Buffer.from(JSON.stringify(j));
    const h1 = Buffer.alloc(4);
    h1.writeUInt32LE(body.length);
    const h2 = Buffer.alloc(4);
    h2.writeUInt32LE(data.byteLength);
    sock.write(Buffer.concat([h1, body, h2, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]));
  };
  const handle = async (q: { op?: string; id?: string; off?: number; len?: number; dir?: string; name?: string; toDir?: string; toName?: string; path?: string; folder?: boolean; kind?: string; target?: string; copy?: string }) => {
    try {
      if (!trusted) {
        if (q.op === "hello" && typeof (q as { token?: unknown }).token === "string" && (q as { token: string }).token === hooks.token) {
          trusted = true;
          return send({});
        }
        sock.destroy();
        return;
      }
      if (q.op === "hello") return send({});
      // Writing on the Windows disk, by paths under its root (the helper knows paths, the agent the tree).
      if (q.op?.startsWith("w-") && hooks.root && hooks.outbox) {
        const at = (p: unknown) => (typeof p === "string" ? parentAtPath(core, hooks.root!, p) : null);
        const t = at((q as { target?: unknown }).target ?? q.path);
        if (q.op === "w-upload") {
          const copy = String((q as { copy?: unknown }).copy ?? "");
          if (!t || !copy.startsWith(hooks.outbox.dir) || copy.includes("..")) return send({ err: "ENOENT" });
          core.vdiskCheckName?.(t.dir, t.name);
          return send({ id: hooks.outbox.add(copy, t.dir, t.name) });
        }
        if (q.op === "w-mkdir" && core.vdiskMkdir) {
          if (!t) return send({ err: "ENOENT" });
          return send(await core.vdiskMkdir(t.dir, t.name));
        }
        if (q.op === "w-rename" && core.vdiskRename) {
          const to = at(q.toName);
          if (!t || !to) return send({ err: "ENOENT" });
          if (hooks.outbox.renamePending(t.dir, t.name, to.dir, to.name) && !core.vdiskList(t.dir)?.some((e) => e.name === t.name)) return send({});
          await core.vdiskRename(t.dir, t.name, to.dir, to.name);
          return send({});
        }
        if (q.op === "w-unqueue") {
          if (t) hooks.outbox.removePending(t.dir, t.name);
          return send({});
        }
        if (q.op === "w-trash" && core.vdiskTrash) return (await core.vdiskTrash(String(q.id)), send({}));
        return send({ err: "EINVAL" });
      }
      // Windows' thumbnail provider: the stored preview of the file at this path under the disk's root.
      if (q.op === "preview" && hooks.root && typeof q.path === "string") {
        const id = nodeAtPath(core, hooks.root, q.path);
        const pv = id && core.vdiskPreview ? await core.vdiskPreview(id, q.kind === "t" ? "t" : "p").catch(() => null) : null;
        const t = !pv && id && core.vdiskPreview && q.kind !== "t" ? await core.vdiskPreview(id, "t").catch(() => null) : null;
        return send({}, (pv ?? t)?.data ?? new Uint8Array(0));
      }
      // The helper's second connection: invalidations go out on it, nothing is answered.
      if (q.op === "watch") return hooks.watch?.();
      if (q.op === "list") {
        let l = core.vdiskList(String(q.id));
        // Files still in the upload queue show in their folder (over an older version of the same name).
        const ob = l && hooks.outbox?.entries(String(q.id));
        if (l && ob?.length) l = [...l.filter((e) => !ob.some((o) => o.name === e.name)), ...ob];
        // The folder's thumbnails first (up to 2 s): the file manager asks for them right after the listing,
        // and finds them ready instead of starting its own thumbnailers.
        if (l) await Promise.race([hooks.listed?.(String(q.id), l), new Promise((r) => setTimeout(r, 2000))]);
        return l ? send({ entries: l }) : send({ err: "ENOENT" });
      }
      if (q.op === "stat") {
        if (String(q.id).startsWith("out:")) {
          const p = hooks.outbox?.pathOf(String(q.id));
          if (!p) return send({ err: "ENOENT" });
          const st = statSync(p);
          return send({ entry: { id: q.id, name: "", kind: "file", size: st.size, mtime: st.mtimeMs } });
        }
        const e = core.vdiskStat(String(q.id));
        return e ? send({ entry: e }) : send({ err: "ENOENT" });
      }
      if (q.op === "read") {
        if (!Number.isSafeInteger(q.off) || !Number.isSafeInteger(q.len) || q.len! < 0 || q.len! > 64 << 20) return send({ err: "EIO" });
        if (String(q.id).startsWith("out:")) {
          const p = hooks.outbox?.pathOf(String(q.id));
          if (!p) return send({ err: "ENOENT" });
          const fh = await openFile(p, "r");
          try {
            const b = Buffer.alloc(q.len!);
            const { bytesRead } = await fh.read(b, 0, q.len!, q.off!);
            return send({}, b.subarray(0, bytesRead));
          } finally {
            await fh.close();
          }
        }
        const data = await core.vdiskRead(String(q.id), q.off!, q.len!, cache);
        if (data.byteLength) void pins.noteRead(String(q.id), q.off!, q.off! + data.byteLength - 1).catch(() => {});
        return send({}, data);
      }
      // The helper opens / closes a file for reading (answered at once; the lookup runs in the background).
      if (q.op === "open" && typeof q.id === "string" && !q.id.startsWith("out:")) {
        const l = opens.get(q.id) ?? [];
        l.push(heldVersion(q.id));
        opens.set(q.id, l);
        return send({});
      }
      if (q.op === "release" && typeof q.id === "string") {
        const p = opens.get(q.id)?.shift();
        if (p) void p.then((v) => v && disk.release(v));
        return send({});
      }
      if (q.op === "statfs") return send({ total: disk.limit + disk.pinLimit + disk.subLimit, free: Math.max(0, disk.limit - (disk.bytes - disk.pinnedBytes)) + Math.max(0, disk.pinLimit - (disk.pinnedBytes - disk.subBytes)) + Math.max(0, disk.subLimit - disk.subBytes) });
      if (q.op === "upload" && core.vdiskUpload && typeof q.path === "string" && hooks.outbox && q.path.startsWith(hooks.outbox.dir + "/") && !q.path.includes("/../")) {
        const name = String(q.name);
        // The name checked now (the close fails at once), the upload queued (cp does not wait for Discord).
        core.vdiskCheckName?.(String(q.dir), name);
        return send({ id: hooks.outbox.add(q.path, String(q.dir), name) });
      }
      // The modification time of a queued file (rsync -t, touch -d after the close): its content date.
      if (q.op === "touch" && hooks.outbox && typeof q.id === "string") return send(hooks.outbox.touch(q.id, Number((q as { mtime?: unknown }).mtime)) ? {} : { err: "ENOENT" });
      if (q.op === "rename" && hooks.outbox?.renamePending(String(q.dir), String(q.name), String(q.toDir), String(q.toName))) {
        core.vdiskCheckName?.(String(q.toDir), String(q.toName));
        // Also in the account when an older version of it is there.
        if (!core.vdiskList(String(q.dir))?.some((e) => e.name === q.name)) return send({});
      }
      if (q.op === "remove" && q.folder && hooks.outbox) {
        const f = core.vdiskList(String(q.dir))?.find((e) => e.name === q.name && e.kind === "folder");
        if (f && hooks.outbox.entries(f.id).length) return send({ err: "ENOTEMPTY" });
      }
      if (q.op === "remove" && !q.folder && hooks.outbox?.removePending(String(q.dir), String(q.name))) {
        if (!core.vdiskList(String(q.dir))?.some((e) => e.name === q.name)) return send({});
      }
      if (q.op === "mkdir" && core.vdiskMkdir) return send(await core.vdiskMkdir(String(q.dir), String(q.name)));
      if (q.op === "rename" && core.vdiskRename) return (await core.vdiskRename(String(q.dir), String(q.name), String(q.toDir), String(q.toName)), send({}));
      if (q.op === "remove" && core.vdiskRemove) return (await core.vdiskRemove(String(q.dir), String(q.name), q.folder === true), send({}));
      send({ err: "EIO" });
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      const code = /^(ENOENT|EEXIST|EINVAL|EISDIR|ENOTDIR|ENOTEMPTY|ENOSPC|EACCES)\b/.exec(m)?.[1];
      send({ err: code ?? (/not a file|no such|gone/i.test(m) ? "ENOENT" : /need_channel|no channel/i.test(m) ? "ENOSPC" : "EIO") });
    }
  };
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4) {
      const n = buf.readUInt32LE(0);
      if (buf.length < 4 + n) break;
      const q = JSON.parse(buf.subarray(4, 4 + n).toString("utf8")) as Parameters<typeof handle>[0];
      buf = buf.subarray(4 + n);
      // One request at a time per connection (the helper waits for each answer).
      busy = busy.then(() => handle(q));
    }
  });
  sock.on("error", () => {});
}

let systemdUserOk: boolean | null = null;
/** The user's service manager answers (systemd-run --user can start units). Checked once. */
export function systemdUser(): boolean {
  if (systemdUserOk === null) {
    const r = spawnSync("systemd-run", ["--user", "--quiet", "--collect", "--wait", "true"], { timeout: 10_000 });
    systemdUserOk = !r.error && r.status === 0;
  }
  return systemdUserOk;
}

/** This process has no_new_privs (setuid programs it runs get no privileges). */
export function noNewPrivs(): boolean {
  try {
    return /^NoNewPrivs:\s*1$/m.test(readFileSync("/proc/self/status", "utf8"));
  } catch {
    return false;
  }
}

/**
 * The sharing setting of the disk ("" = off, "all", or a group's name or number) as the helper wants it:
 * "all" / "group:<gid>". A group that does not exist is an error in words (the disk is not mounted wide open
 * by a typo).
 */
export function resolveShare(spec: string | undefined): { share?: string; error?: string } {
  const v = (spec ?? "").trim();
  if (!v || v === "off") return {};
  if (v === "all") return { share: "all" };
  const name = v.replace(/^group:/, "");
  if (/^\d+$/.test(name)) return { share: `group:${name}` };
  if (!/^[a-z_][a-z0-9_.-]*[$]?$/i.test(name)) return { error: `no group "${v}"` };
  const r = spawnSync("getent", ["group", name], { encoding: "utf8" });
  const gid = r.status === 0 ? r.stdout.split(":")[2] : undefined;
  return gid && /^\d+$/.test(gid) ? { share: `group:${gid}` } : { error: `no group "${name}"` };
}

/** PIDs of ddn-fuse processes of this user serving `mountpoint` (from /proc: no pgrep needed). */
export function helpersFor(mountpoint: string, helper?: string): number[] {
  const out: number[] = [];
  const uid = process.getuid?.();
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (uid !== undefined && statSync(`/proc/${d}`).uid !== uid) continue;
      const argv = readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0");
      // The helper is the one we started (its path), or any file named ddn-fuse… (the release names it
      // ddn-fuse-linux-x64 / -arm64): it serves exactly this mount point.
      const a0 = argv[0] ?? "";
      if (argv[1] === mountpoint && (a0 === helper || /(^|\/)ddn-fuse[^/]*$/.test(a0))) out.push(Number(d));
    } catch {
      /* gone meanwhile */
    }
  }
  return out;
}

/** The mount: the helper process, cleaning a stale mount first (a killed helper leaves one). */
export class Vdisk {
  private child: ChildProcess | null = null;
  private srv: (Server & { conns: Set<Socket>; watchers: Set<Socket> }) | null = null;
  /** Thumbnails for the file manager (null without a helper that converts pictures, e.g. in tests). */
  thumbs: Thumbnails | null = null;
  /** Files written into the disk, until uploaded (writable disk only). */
  outbox: Outbox | null = null;
  /** What each folder listed (for the names an invalidation reports). */
  private readonly listedNow = new Map<string, { id: string; name: string }[]>();

  /**
   * Drop what the kernel cached (after a sync: changes from other devices show in the file manager). The
   * folders listed so far are compared with what they hold now: their added and removed names go along,
   * so the kernel tells inotify watchers and an open file manager window refreshes.
   */
  invalidate(ids: string[] | "all", alias: [string, string][] = []) {
    const names: { dir: string; added: string[]; removed: { id: string; name: string }[] }[] = [];
    for (const [dir, before] of this.listedNow) {
      const acc = this.opts.core.vdiskList(dir) ?? [];
      const ob = this.outbox?.entries(dir) ?? [];
      const now = [...acc.filter((e) => !ob.some((o) => o.name === e.name)), ...ob];
      const was = new Map(before.map((e) => [e.name, e.id]));
      const is = new Map(now.map((e) => [e.name, e.id]));
      const added = [...is.keys()].filter((n) => was.get(n) !== is.get(n));
      // Thumbnails of a listed folder follow the account (a thumbnail hidden or shown on any device).
      const path = this.thumbs ? this.opts.core.vdiskPath?.(dir) : null;
      if (path !== null && path !== undefined) void this.thumbs!.folder(acc.map((e) => ({ ...e, path: join(path, e.name) })));
      // Gone names only (a name whose node changed, a queued copy now uploaded, is just looked up again).
      const removed = [...was].filter(([n]) => !is.has(n)).map(([name, id]) => ({ id, name }));
      if (added.length || removed.length) names.push({ dir, added, removed });
      this.listedNow.set(dir, now.map((e) => ({ id: e.id, name: e.name })));
    }
    const body = Buffer.from(JSON.stringify({ alias, inval: ids, names }));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(body.length);
    for (const w of this.srv?.watchers ?? []) w.write(Buffer.concat([h, body]));
  }
  constructor(
    readonly opts: {
      helper: string;
      mountpoint: string;
      socket: string;
      cache: FragDiskCache;
      core: VdiskCore;
      log?: (m: string) => void;
      fusermount?: string;
      onState?: (s: string) => void;
      /** The upload queue of the writable disk: files left, bytes of this burst done / in total. */
      onQueue?: (left: number, done: number, total: number) => void;
      /** Writable: local copies of written files go here until uploaded (null / absent: read-only). */
      outbox?: string;
      /** Where the freedesktop thumbnail cache is (default ~/.cache/thumbnails). */
      thumbnailDir?: string;
      noThumbnails?: boolean;
      /** Read-only disk only: who besides the owner reads it (see `resolveShare`): "all" or "group:<gid>". */
      share?: string;
    },
  ) {}

  /** Can this computer mount it (FUSE device, fusermount3, the helper)? null = yes, else why not. */
  static unavailable(helper: string, fusermount = "fusermount3"): string | null {
    if (process.platform !== "linux") return "not linux";
    if (!existsSync("/dev/fuse")) return "no /dev/fuse";
    if (spawnSync(fusermount, ["-V"]).error) return "no fusermount3";
    if (!existsSync(helper)) return "no helper";
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      return "helper not executable";
    }
    return null;
  }

  /**
   * Clean what an earlier run left: a helper still running for this mount point (its agent died: it answers
   * EIO to everything) is stopped, and the mount is taken down lazily (a killed helper leaves "not
   * connected"; a file manager may hold the directory).
   */
  cleanStale() {
    const mp = this.opts.mountpoint;
    for (const pid of helpersFor(mp, this.opts.helper)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    this.unmount();
  }

  /**
   * fusermount3 -u -z on the mount point. With no_new_privs the setuid fusermount3 gets no privileges here:
   * then it runs from the user's service manager, as the helper does.
   */
  private unmount() {
    const fm = this.opts.fusermount ?? "fusermount3";
    const args = ["-u", "-z", "-q", this.opts.mountpoint];
    if (noNewPrivs() && systemdUser()) spawnSync("systemd-run", ["--user", "--quiet", "--collect", "--wait", fm, ...args]);
    else spawnSync(fm, args);
  }

  /** Mounted and served: in the mount table and a helper alive for it (a killed one leaves a stale entry). */
  serving(): boolean {
    return this.mounted() && helpersFor(this.opts.mountpoint, this.opts.helper).length > 0;
  }

  /** Why a helper that exited with this code will not work the next time either (null: a crash worth a retry). */
  private fatalWhy(code: number | null): string | null {
    if (code === 8) return "sharing needs user_allow_other in /etc/fuse.conf";
    if (code === 2 && this.opts.share) return "the disk could not share (bad sharing setting)";
    if (code === 4) return noNewPrivs() && !systemdUser() ? "restart the app to turn on the disk" : "the system refused the mount (fusermount3)";
    return null;
  }

  private helperGone(code: number | null, sig: string | null) {
    this.opts.log?.(`vdisk: helper exited ${code ?? sig}`);
    if (this.stopping) return;
    // A mount the helper cannot make will not work the next time either: say why, do not loop.
    const why = this.fatalWhy(code);
    if (why) {
      this.fatal = why;
      return this.opts.onState?.(`error: ${why}`);
    }
    // Killed or crashed while the disk should be there: clean up and mount again (a few tries).
    if (this.restarts >= 5) return this.opts.onState?.(`error: the disk stopped (helper exited ${code ?? sig})`);
    this.restarts++;
    this.opts.onState?.("restarting");
    setTimeout(() => {
      if (this.stopping) return;
      void this.remount().then(
        () => this.opts.onState?.("mounted"),
        (e) => this.opts.onState?.(`error: ${String((e as Error)?.message ?? e)}`),
      );
    }, 500);
  }

  private stopping = false;
  private viaSystemd = false;
  private restarts = 0;
  /** Set when the helper exited for a reason that will not go away by itself (start() then says it, not "did not mount"). */
  private fatal: string | null = null;

  private async remount(): Promise<void> {
    await new Promise<void>((r) => (this.srv ? this.srv.close(() => r()) : r()));
    this.srv = null;
    await this.start();
  }

  async start(): Promise<void> {
    this.stopping = false;
    const mp = this.opts.mountpoint;
    const nnp = noNewPrivs();
    // no_new_privs without the user's service manager: no way to mount from this process.
    if (nnp && !systemdUser()) throw new Error("restart the app to turn on the disk");
    this.fatal = null;
    this.cleanStale();
    for (let i = 0; i < 20 && this.mounted(); i++) await new Promise((r) => setTimeout(r, 50));
    try {
      mkdirSync(mp, { recursive: true });
      if (readdirSync(mp).length) throw new Error(`${mp} is not empty`);
    } catch (e) {
      // A mount left behind that could not be taken down: say so in words.
      if ((e as NodeJS.ErrnoException).code === "ENOTCONN") throw new Error(`${mp} is still mounted by an earlier run: run "fusermount3 -u -z ${mp}" or log out and in`);
      throw e;
    }
    const core = this.opts.core;
    if (core.vdiskPreview && !this.opts.noThumbnails)
      this.thumbs ??= new Thumbnails({ helper: this.opts.helper, mountpoint: mp, core: core as ThumbCore, cacheDir: this.opts.thumbnailDir });
    if (this.opts.outbox && !this.outbox) {
      this.outbox = new Outbox(this.opts.outbox, core, this.opts.log);
      this.outbox.onProgress = (left, done, total) => this.opts.onQueue?.(left, done, total);
      // Uploaded: the folder shows the account's file instead of the queued copy.
      // The uploaded node keeps the inode of its queued copy (editors compare it, and the mtime, to notice
      // a change by another program).
      this.outbox.previews = (path, name) => makeLocalPreviews(this.opts.helper, path, name);
      // The file manager asks for a thumbnail as soon as the copy shows in the folder: written now from the
      // local copy (same mtime as after the upload), so an open window never keeps a "none" for it.
      this.outbox.onQueued = (dir, name, path, mtime) => {
        const d = core.vdiskPath?.(dir);
        if (d === null || d === undefined || !this.thumbs || !this.outbox) return;
        const k = /q-(\d+)$/.exec(path)?.[1];
        const pv = makeLocalPreviews(this.opts.helper, path, name).catch(() => null);
        if (k) this.outbox.made.set(k, pv);
        void pv.then((imgs) => this.thumbs?.fromImages(join(d, name), mtime, imgs));
      };
      this.outbox.onDone = (dir, name, pending, err, nodeId) => {
        this.invalidate([dir], err || !nodeId ? [] : [[pending, nodeId]]);
        // Its thumbnail for the file manager now (a "none" marker written while it was queued is dropped:
        // the mtime stays the same after the upload, so the file manager would never ask again).
        const d = !err && nodeId ? core.vdiskPath?.(dir) : null;
        const e = d !== null && d !== undefined ? core.vdiskList(dir)?.find((x) => x.id === nodeId) : null;
        if (e && this.thumbs) void this.thumbs.again(e.id, join(d!, name), e.mtime);
      };
      this.outbox.kick();
    }
    this.srv = serveVdisk(core, this.opts.socket, this.opts.cache, {
      log: this.opts.log,
      outbox: this.outbox ?? undefined,
      listed: (id, entries) => {
        this.listedNow.set(id, entries.map((e) => ({ id: e.id, name: e.name })));
        const dir = core.vdiskPath?.(id);
        if (this.thumbs && dir !== null && dir !== undefined) return this.thumbs.folder(entries.map((e) => ({ id: e.id, kind: e.kind, mtime: e.mtime, thumbHidden: e.thumbHidden, path: join(dir, e.name) })));
      },
    });
    await new Promise<void>((r) => this.srv!.once("listening", () => r()));
    // A process with no_new_privs (Electron after app.relaunch, some sandboxes) cannot run the setuid
    // fusermount3 its helper mounts with. Then the helper starts from the user's service manager
    // (systemd-run --user: a fresh process tree without the flag); the helper exits when this agent goes.
    const viaSystemd = nnp;
    const share = this.opts.outbox ? undefined : this.opts.share;
    const env = { ...process.env, ...(this.opts.outbox ? { DDN_FUSE_OUTBOX: this.opts.outbox } : {}), ...(share ? { DDN_FUSE_SHARE: share } : {}) };
    this.child = viaSystemd
      ? spawn("systemd-run", ["--user", "--quiet", "--collect", "--pipe", "--wait", `--unit=discordrive-disk-${process.pid}-${Date.now()}`, ...(this.opts.outbox ? [`--setenv=DDN_FUSE_OUTBOX=${this.opts.outbox}`] : []), ...(share ? [`--setenv=DDN_FUSE_SHARE=${share}`] : []), this.opts.helper, mp, this.opts.socket], { stdio: ["ignore", "ignore", "pipe"] })
      : spawn(this.opts.helper, [mp, this.opts.socket], { stdio: ["ignore", "ignore", "pipe"], env });
    this.viaSystemd = viaSystemd;
    this.child.stderr?.on("data", (d) => this.opts.log?.(`vdisk: ${String(d).trim()}`));
    const me = this.child;
    me.on("exit", (code, sig) => {
      if (this.child !== me) return;
      this.child = null;
      this.helperGone(code, sig);
    });
    // Mounted when the helper serves it (the helper mounts in a few ms; through systemd-run a bit later).
    for (let i = 0; i < 100; i++) {
      if (this.serving()) {
        this.watch();
        return;
      }
      // The helper gave up for a reason that stays (no user_allow_other, a refused mount): that reason, at once.
      if (this.fatal) throw new Error(this.fatal);
      await new Promise((r) => setTimeout(r, 50));
    }
    if (this.fatal) throw new Error(this.fatal);
    // Not mounted in time: what was started is taken down (a helper that mounted late would leave a mount nobody serves).
    this.stopping = true;
    try {
      this.child?.kill("SIGKILL");
    } catch {
      /* gone */
    }
    this.child = null;
    for (const pid of helpersFor(mp, this.opts.helper)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone */
      }
    }
    this.unmount();
    throw new Error("the disk did not mount");
  }

  /**
   * While mounted: a helper that is gone (killed: its systemd unit may not report it to us the way a child
   * does) is noticed within a second and the disk is mounted again, the same as a child's exit.
   */
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watch() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = setInterval(() => {
      if (this.stopping || this.child === null) return;
      if (helpersFor(this.opts.mountpoint, this.opts.helper).length === 0) {
        const c = this.child;
        this.child = null;
        c.removeAllListeners("exit");
        try {
          c.kill();
        } catch {
          /* gone */
        }
        this.helperGone(null, "gone");
      }
    }, 1000);
    this.watchTimer.unref?.();
  }

  /** Tests: the agent "dies" (its connections to the helper close), the helper keeps running. */
  dropAgentForTest() {
    this.stopping = true;
    for (const c of this.srv?.conns ?? []) c.destroy();
    this.srv?.close();
    this.srv = null;
  }

  mounted(): boolean {
    try {
      return readFileSync("/proc/self/mounts", "utf8").split("\n").some((l) => l.split(" ")[1] === this.opts.mountpoint.replace(/ /g, "\\040") && l.includes("fuse"));
    } catch {
      return false;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    // A helper started through systemd-run is not our child: it exits on the unmount (and on its socket).
    for (const pid of this.viaSystemd ? helpersFor(this.opts.mountpoint, this.opts.helper) : []) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* gone */
      }
    }
    this.unmount();
    this.child?.kill();
    this.child = null;
    // The helper's own way out (it unmounts when its agent's connections close): needed where this
    // process cannot run fusermount3 itself (no_new_privs).
    for (const c of this.srv?.conns ?? []) c.destroy();
    await new Promise<void>((r) => (this.srv ? this.srv.close(() => r()) : r()));
    this.srv = null;
    for (let i = 0; i < 40 && this.mounted(); i++) await new Promise((r) => setTimeout(r, 50));
  }
}

/**
 * The disk in the system on Windows: %USERPROFILE%\discordrive as a sync root of the Cloud Files API (like
 * OneDrive), served by the helper ddn-cf (native/cf) through a named pipe; the agent side is the one of Linux
 * (serveVdisk: tree, ranges, cache, thumbnails' pictures). Read-only for now.
 */
export class VdiskWin {
  private child: ChildProcess | null = null;
  private srv: (Server & { conns: Set<Socket>; watchers: Set<Socket> }) | null = null;
  private readonly token = createHash("sha256").update(String(Math.random()) + process.pid + Date.now()).digest("hex");
  private readonly listedNow = new Map<string, true>();
  private stopping = false;
  private restarts = 0;
  ready = false;
  outbox: Outbox | null = null;
  private tell(j: unknown) {
    const body = Buffer.from(JSON.stringify(j));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(body.length);
    for (const w of this.srv?.watchers ?? []) w.write(Buffer.concat([h, body]));
  }
  constructor(
    readonly opts: {
      helper: string;
      mountpoint: string;
      /** Pipe name (\\.\pipe\…). */
      socket: string;
      cache: FragDiskCache;
      core: VdiskCore;
      icon: string;
      version: string;
      /** Bytes of unpinned files kept on this computer at most (least recently read freed first). */
      limit?: number;
      /** Where the thumbnail provider finds the pipe and its secret (%LOCALAPPDATA%\discordrive\cf-thumb.json). */
      thumbConfig?: string;
      /** The thumbnail provider DLL (registered for this user by the helper). */
      thumbDll?: string;
      /** Writable: files put into the folder are uploaded through this queue (absent: read only). */
      outbox?: string;
      onQueue?: (left: number, done: number, total: number) => void;
      log?: (m: string) => void;
      onState?: (s: string) => void;
    },
  ) {}

  /** The cache limit changed (Settings): the helper frees up space when over it. */
  setLimit(bytes: number) {
    this.opts.limit = bytes;
    const body = Buffer.from(JSON.stringify({ limit: bytes }));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(body.length);
    for (const w of this.srv?.watchers ?? []) w.write(Buffer.concat([h, body]));
  }

  /** What a file of the disk is on this computer (tests, support): pinned, bytes here, size. */
  state(path: string): { attrs: number; pinned: boolean; onDisk: number; size: number } | null {
    const r = spawnSync(this.opts.helper, ["state", path], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
    try {
      return JSON.parse(r.stdout.trim()) as { attrs: number; pinned: boolean; onDisk: number; size: number };
    } catch {
      return null;
    }
  }

  static unavailable(helper: string): string | null {
    if (process.platform !== "win32") return "not windows";
    // Cloud Files: Windows 10 1809 (build 17763) and later.
    const build = Number(/\d+\.\d+\.(\d+)/.exec(osRelease())?.[1] ?? 0);
    if (build && build < 17763) return "Windows 10 1809 or later needed";
    if (!existsSync(helper)) return "no helper";
    return null;
  }

  /** After a sync: the helper compares the folders Explorer opened with the account. */
  invalidate(_ids: string[] | "all") {
    const body = Buffer.from(JSON.stringify({ names: [], inval: "all" }));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(body.length);
    for (const w of this.srv?.watchers ?? []) w.write(Buffer.concat([h, body]));
  }

  mounted(): boolean {
    return this.ready && this.child !== null;
  }

  async start(): Promise<void> {
    this.stopping = false;
    const core = this.opts.core;
    if (this.opts.outbox && !this.outbox) {
      this.outbox = new Outbox(this.opts.outbox, core, this.opts.log);
      this.outbox.onProgress = (left, done, total) => this.opts.onQueue?.(left, done, total);
      this.outbox.previews = (path, name) => makeLocalPreviews(this.opts.helper, path, name);
      // Uploaded: the helper makes the local file a placeholder of that node (in sync).
      this.outbox.onDone = (_dir, _name, pending, err, nodeId) => this.tell({ uploaded: { pending, id: nodeId ?? null, err } });
      this.outbox.kick();
    }
    this.srv = serveVdisk(core, this.opts.socket, this.opts.cache, { log: this.opts.log, token: this.token, root: this.opts.mountpoint, outbox: this.outbox ?? undefined, listed: (id) => void this.listedNow.set(id, true) });
    // The thumbnail provider (a DLL Explorer loads) reaches the agent with this (its own user's file).
    if (this.opts.thumbConfig) {
      mkdirSync(join(this.opts.thumbConfig, ".."), { recursive: true });
      writeFileSync(this.opts.thumbConfig, JSON.stringify({ pipe: this.opts.socket, token: this.token }), { mode: 0o600 });
    }
    await new Promise<void>((r, j) => (this.srv!.once("listening", () => r()), this.srv!.once("error", j)));
    const child = spawn(this.opts.helper, ["serve", this.opts.mountpoint, this.opts.socket, this.opts.icon, this.opts.version, ...(this.opts.thumbDll && existsSync(this.opts.thumbDll) ? [this.opts.thumbDll] : [])], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DDN_CF_TOKEN: this.token, ...(this.opts.limit ? { DDN_CF_LIMIT: String(this.opts.limit) } : {}), ...(this.opts.outbox ? { DDN_CF_OUTBOX: this.opts.outbox } : {}) },
      windowsHide: true,
    });
    this.child = child;
    child.stderr?.on("data", (d) => this.opts.log?.(`vdisk: ${String(d).trim()}`));
    const up = new Promise<void>((ok, fail) => {
      let out = "";
      child.stdout?.on("data", (d) => {
        out += String(d);
        if (out.includes("ready")) ok();
      });
      child.once("exit", (code) => fail(new Error(code === 4 ? "Windows refused the sync root (Cloud Files)" : `the disk helper exited (${code})`)));
      setTimeout(() => fail(new Error("the disk did not start")), 30_000).unref?.();
    });
    child.on("exit", (code, sig) => {
      if (this.child !== child) return;
      this.child = null;
      this.ready = false;
      this.opts.log?.(`vdisk: helper exited ${code ?? sig}`);
      if (this.stopping) return;
      if (code === 4 || this.restarts >= 5) return this.opts.onState?.(`error: the disk stopped (helper exited ${code ?? sig})`);
      this.restarts++;
      this.opts.onState?.("restarting");
      setTimeout(() => {
        if (this.stopping) return;
        void (async () => {
          await new Promise<void>((r) => (this.srv ? this.srv.close(() => r()) : r()));
          this.srv = null;
          await this.start();
        })().then(
          () => this.opts.onState?.("mounted"),
          (e) => this.opts.onState?.(`error: ${String((e as Error)?.message ?? e)}`),
        );
      }, 500);
    });
    await up;
    this.ready = true;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    // The helper disconnects the sync root when its pipe closes (the placeholders stay for the next start).
    for (const c of this.srv?.conns ?? []) c.destroy();
    await new Promise<void>((r) => (this.srv ? this.srv.close(() => r()) : r()));
    this.srv = null;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) await new Promise<void>((r) => (c.once("exit", () => r()), setTimeout(() => (c.kill(), r()), 3000).unref?.()));
  }

  /** Option off / uninstall: the sync root and its placeholders taken down (files the user put there stay). */
  unregister(): void {
    if (existsSync(this.opts.helper)) spawnSync(this.opts.helper, ["unregister", this.opts.mountpoint], { stdio: "ignore", windowsHide: true, timeout: 60_000 });
  }

  /** Tests: the agent "dies" (its pipe closes), the helper notices and ends. */
  dropAgentForTest() {
    this.stopping = true;
    for (const c of this.srv?.conns ?? []) c.destroy();
    this.srv?.close();
    this.srv = null;
  }
}
