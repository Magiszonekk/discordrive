// Application core of the metadata-only browser client, running in a
// dedicated Worker: the tree lives in SQLite on OPFS (only a
// worker may open it), the UI thread only renders what it asks for, page by page.
// Only the main tab (Web Locks) owns OPFS and writes snapshots; other tabs run
// on an in-memory replica of the same server log (they read, the server
// arbitrates writes, so they stay correct, only slower to start).

import {
  MemoryIndexStore,
  RECOVERED_ID,
  ROOT_ID,
  TRASH_RETENTION_MS,
  inTrash,
  nameKey,
  normalizeName,
  pathOf,
  validateName,
  type ApplyResult,
  type IndexStore,
  type LogEntry,
  type NoticeCode,
  type Operation,
  type Outcome,
  GALLERY_ID,
  NODE_ATTRS,
  canWriteAttr,
  minRulesForAttr,
  spaceOf,
  type NodeAttr,
  type Space,
  UnsupportedRulesVersionError,
} from "@ddv4/sync-core";
import {
  HttpApi,
  HttpPairingMailbox,
  OpFailedError,
  SqlIndexStore,
  parseCursor,
  accountKeyFromB64,
  acceptPairing,
  createAccountHttp,
  deviceKeyFromCryptoKey,
  generateDeviceKey,
  getChallenge,
  getHealth,
  newAccountKey,
  openDeviceInfo,
  createApiKey,
  decodeApiKey,
  privateKeyFromSeed,
  unb64u,
  openShare,
  passwordStrength,
  protectAccountKey,
  signInWithPassword,
  prepareShareWith,
  rescueRegisterDevice,
  sealDeviceName,
  sealJson,
  shareLink,
  startPairing,
  trashCleanupOp,
  unsealJson,
  type AccountKey,
  type ArbiterApi,
  type ByteSource,
  type ChildRow,
  type GalleryView,
  rowAttrs,
  type DriveClient,
  type FolderStats,
  type ListSort,
  type OpenedShare,
  type PendingPairing,
  TransferLog,
  type UploadStages,
  type PreviewImage,
  type PreviewKind,
  SafeStore,
  SafeTree,
  SafeBadPasswordError,
  SafeDamagedError,
  SafeFileGoneError,
  SafeMissingError,
  SafeTooLargeError,
  safeUsage,
  safeChildren,
  safeTreeOf,
  type SafePieces,
  type SafeTreeState,
} from "@ddv4/metadata-client";
import { searchItems, takenFromExif, EXIF_HEAD_BYTES, PREVIEW_NONE_RECHECK_MS, type DescriptionRecord } from "@ddv4/metadata-client";
import { AccountSettingsStore } from "@ddv4/metadata-client";
import { NetControl, cleanupLeftovers, discordSpeed, lineSpeed, speedHints, type BaselineData, type LaneFetch, type NetUiState, type SpeedTestProgress, type SpeedTestResult } from "@ddv4/metadata-client";
import { fromBase64, toBase64 } from "@ddv4/processing";
// Resolved at build time to ONE mode (build.ts): the other modes are not in the bundle.
import { mode } from "ddn:mode";

/** How long an upload waits for the page's previews when the manifest goes out (none by then: without). */
const PREVIEW_WAIT_MS = 20_000;
/**
 * Album cover candidates per album (newest photos first, those this device knows have no thumbnail left
 * out); the card shows the first with a thumbnail.
 */
const ALBUM_COVER_TRIES = 6;
/** Names the thumbnail backfill looks at (what the page can make previews from). */
const PREVIEW_NAMES = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|mp4|m4v|webm|mov|mkv|ogv)$/i;

/** Build of this app (build.ts define: version + source hash + commit); "dev" when run unbuilt. */
declare const __DDN_BUILD__: string | undefined;
export const BUILD = typeof __DDN_BUILD__ === "string" ? __DDN_BUILD__ : "dev";
import type { ChannelsView, ModeCleanup, ModeCtx, MoveStatus, RemovalImpact, StorageRun, StorageStatus, StorageTotals } from "./modes/types.js";
import type { StoredAccount } from "./keystore.js";
import type { CorePlatform, DiskFiles, PlatformResumeStore, TransferLogStore } from "./platform.js";

export interface CoreConfig {
  /** Test hook: send discord.com API calls to a local fake. Never set in production. */
  discordApiOrigin?: string;
  /** Test hook: the line test's server instead of speed.cloudflare.com. Never set in production. */
  lineTestOrigin?: string;
  /** Who writes the transfer log (`src`): default the browser ("web") or the desktop agent ("agent"). */
  logSrc?: "cli" | "serve";
  wasmUrl?: string;
}

/** A rule notice for the UI (sync-core Notice, with names instead of IDs). */
export interface UiNotice {
  code: NoticeCode;
  /** Name of the node the notice is about (null when it is gone). */
  name: string | null;
  /** Second name: the wanted name (rule 2), the overwritten one (rule 1), the folder (Q1, rule 5). */
  other: string | null;
  /** Q3: nodes kept in the trash. */
  count: number;
}
export interface OpOutcome {
  outcome: Outcome;
  notices: UiNotice[];
}
export interface TrashRow {
  id: string;
  name: string;
  kind: "file" | "folder";
  size: number | null;
  /** Server time of the trash operation (the 30-day clock, restarted by a partial purge, Q3). */
  trashedAt: number;
  purgeAt: number;
  /** Folder path it was in (names from the root), null when unknown. */
  from: string[] | null;
  fromRecovered: boolean;
  /** In the Gallery (its root or an album) rather than the Drive. */
  space: Space;
}

/** Events pushed from the worker to the UI (not request/response). */
export type CoreEvent =
  | { type: "upload-progress"; token: string; done: number; total: number; stages?: UploadStages; name?: string }
  | { type: "download-progress"; token: string; done: number; total: number; name?: string }
  /** Network state for the transfer panels: ok / weak (slowing down) / offline (waiting) / resumed. */
  | { type: "net"; state: NetUiState }
  /** The reference speed changed (the UI keeps it in localStorage for the next session). */
  | { type: "net-baseline"; data: BaselineData }
  | { type: "net-tune"; data: { up: number; down: number } }
  | { type: "share-progress"; done: number; total: number }
  /** "Make thumbnails for existing photos": the UI makes them (it has the decoder), the core stores them. */
  | { type: "backfill"; state: BackfillState }
  | { type: "descriptions"; state: { described: number; left: number }; space?: "gallery" }
  | { type: "changed" }
  | { type: "cleanup"; running: boolean }
  /** Moving a channel: progress of the job (this tab in metadata only, the instance in e2ee/plain). */
  | { type: "channel-move"; status: MoveStatus }
  /** Rule notices about changes of OTHER devices addressed to this one (Q1: your file went to the trash with a folder). */
  | { type: "notices"; notices: UiNotice[] }
  /** The server no longer accepts this device: the account was blocked or deleted, or the device revoked. */
  | { type: "auth-lost"; code: AuthLost }
  /** Settings → Network → Speed test: the stage and its speed while it runs. */
  | { type: "speed-progress"; p: SpeedTestProgress }
  /** Joining this device (password, rescue kit, pairing) and opening the account: the step in progress. */
  | { type: "auth-stage"; stage: AuthStage };

/**
 * Steps of joining a device that take noticeable time: "password" = checking the password (key derivation,
 * about a second), "device" = registering this device, "files" = fetching the file list (first sync).
 */
export type AuthStage = "password" | "device" | "files";

/** Thumbnails for files uploaded without them: progress (kept across restarts by `after`). */
export interface BackfillState {
  running: boolean;
  done: number;
  made: number;
  failed: number;
  /** Files left, as far as the index knows (image and video names without known previews). */
  left: number;
  /** Stopped because the link is metered (it continues only when started by hand). */
  metered?: boolean;
}

export interface AdminAccount {
  accountId: string;
  createdAt: number;
  lastSeenAt: number | null;
  devices: number;
  serverBytes: number;
  poolBytes: number | null;
  state: "active" | "blocked";
  blockedAt: number | null;
  blockedReason: string | null;
  inviteNote: string | null;
  admin: boolean;
}
export interface AdminDeletion {
  accountId: string;
  state: "pending" | "running" | "done" | "failed";
  total: number;
  done: number;
  error: string | null;
}
export interface AdminInvite {
  id: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  usedBy: string | null;
  revokedAt: number | null;
  note: string;
  createdBy: string;
  state: "active" | "used" | "expired" | "revoked";
}
export interface AdminLogRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  target: string;
  detail: Record<string, unknown>;
}
export interface AdminInstance {
  health: { version: string; mode: string; signup: string; uptimeS: number; rulesVersion: number; shares: boolean };
  accounts: number;
  admins: number;
  deletions: AdminDeletion[];
  pool?: { id: string; channelId: string; label: string; alive: boolean; retired: boolean; files: number; bytes: number; accounts: { accountId: string; bytes: number }[] }[];
}

/** Resume point of a download to disk (desktop), under `dl:<versionId>:<folder>` in the resume store. */
interface DiskDownloadJournal {
  v: 1;
  nodeId: string;
  versionId: string;
  dir: string;
  name: string;
  size: number;
  /** Plaintext bytes of one fragment (set once the first one is written). */
  chunk?: number;
  /** Fragments written and covered by `hash`. */
  next: number;
  /** Whole-file SHA-256 state after `next` fragments (base64). */
  hash: string;
  at: number;
}

/** Resume key of an upload from disk: the same file (path, size, modification time) into the same folder. */
const diskResumeKey = (folder: string, path: string, size: number, mtimeMs: number) => `disk|${folder}|${size}|${Math.floor(mtimeMs)}|${path}`;

/** Why the server stopped accepting this device. */
export type AuthLost = "blocked" | "gone";

function blobSource(b: Blob): ByteSource {
  return { size: b.size, read: async (o, l) => new Uint8Array(await b.slice(o, o + l).arrayBuffer()) };
}

/**
 * When the content of a picked / dropped file was made: the camera's date in a JPEG's EXIF, else `fallback`
 * (the file's modification time: for a photo copied today that is today, not when it was taken).
 */
async function takenOf(src: ByteSource, name: string, fallback: number | undefined): Promise<number | undefined> {
  if (!/\.(jpe?g|jfif)$/i.test(name) || src.size < 4) return fallback;
  const head = await src.read(0, Math.min(src.size, EXIF_HEAD_BYTES)).catch(() => null);
  return (head && takenFromExif(head)) || fallback;
}

const MIME: Record<string, string> = {
  webm: "video/webm", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", txt: "text/plain", mp3: "audio/mpeg", zip: "application/zip",
};
const mimeOf = (name: string) => MIME[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

const SNAPSHOT_TICK_MS = 15_000;
/** The Safe closes by itself after this long without a use (its master is dropped from memory). */
export const SAFE_IDLE_MS = 5 * 60_000;

/** A row of the open Safe (names exist only while it is open, only in this worker). */
export interface SafeRow {
  id: string;
  name: string;
  kind: "file" | "folder";
  size: number | null;
}
/**
 * `running`: files still going into / out of the Safe (Close cancels them). `usage`: how full the Safe's state is
 * (0..1 of the most one slot holds: names and keys of every file and folder).
 */
export type SafeState =
  | { exists: false; running: number }
  | { exists: true; open: false; running: number }
  | { exists: true; open: true; closesAt: number; running: number; usage: number };
/** What a move into the Safe takes (the UI says it first). */
export interface SafeMovePlan {
  bytes: number;
  files: number;
  /** Files in the account's trash inside the moved folders: not moved, deleted for good with the folder. */
  trashedInside: number;
}
/** Automatic cleanup (Q4) in the main tab: first check shortly after opening, then hourly. */
const CLEANUP_FIRST_MS = 60_000;
const CLEANUP_EVERY_MS = 60 * 60_000;

type NavConn = { userAgent?: string; onLine?: boolean; connection?: { type?: string; saveData?: boolean; effectiveType?: string } };
const nav = () => (globalThis as unknown as { navigator?: NavConn }).navigator;
/** Settings → "Save data" (this browser's choice, sent by the UI). */
let saveDataOn = false;
/** Phone or metered link (no snapshot bases, no automatic cleanup), or "Save data" on. */
function meteredLink(): boolean {
  return leanWhy() !== null;
}
/**
 * Why data is being saved right now (the panels say it): the switch in Settings, the browser reporting a
 * metered link (Save-Data / cellular), or a phone; null = not saving.
 */
function leanWhy(): "setting" | "metered" | "phone" | null {
  const n = nav();
  if (saveDataOn) return "setting";
  if (n?.connection?.type === "cellular" || n?.connection?.saveData) return "metered";
  if (/Android|iPhone|iPad|Mobile/i.test(n?.userAgent ?? "")) return "phone";
  return null;
}
/** Network type when the browser tells it (Chromium: wifi / ethernet / cellular …); "" elsewhere. */
const netType = () => nav()?.connection?.type ?? "";

type PendingPair = {
  p: PendingPairing;
  serverUrl: string;
  deviceName: string;
  dk: Awaited<ReturnType<typeof generateDeviceKey>>;
  result?: StoredAccount & { sas: string };
};

export class AppCore {
  private acct: StoredAccount | null = null;
  private key: AccountKey | null = null;
  private http: HttpApi | null = null;
  private client: DriveClient | null = null;
  private store: IndexStore | null = null;
  /** The open Safe: its master and state live only here (the worker), dropped on close / idle / sign-out. */
  private safe: { tree: SafeTree; u: import("@ddv4/metadata-client").UnlockedSafe<SafeTreeState>; timer: ReturnType<typeof setTimeout> | null; closesAt: number } | null = null;
  /** Transfers into / out of the open Safe: Close cancels them (the Safe's key must not stay for them). */
  private safeRunning = new Set<AbortController>();
  private ctx: ModeCtx | null = null;
  private sub: { close(): void } | null = null;
  private uploads = new Map<string, AbortController>();
  private downloads = new Map<string, AbortController>();
  /** Transfer logs (Settings → Diagnostics): the OPFS writer and the logger handed to the client. */
  private tlogStore: TransferLogStore | null = null;
  private tlog: TransferLog | null = null;
  /** Settings → Diagnostics → fragments in flight (null = automatic / default); kept by the UI, applied to every client. */
  private conc: { upload: number | null; download: number | null } = { upload: null, download: null };
  /**
   * Network state of this tab, shared by every client it builds:
   * the no-network gate, adaptive windows, the stuck-connection guard and its reference speed.
   */
  readonly net = new NetControl({ metered: () => meteredLink(), netType });
  private lanes: LaneFetch[] = [];
  private resume: PlatformResumeStore | null = null;
  private snapTimer: ReturnType<typeof setInterval> | null = null;
  private gcTimer: ReturnType<typeof setTimeout> | null = null;
  private gc: ModeCleanup | null = null;
  /** Last cleanup run of this tab (automatic or manual), for Settings → Storage. */
  lastCleanup: (StorageRun & { at: number; manual: boolean }) | null = null;
  cleaning = false;
  private readonly serverTimes = new Map<number, number>();
  private pending: PendingPair | null = null;
  private shared: { opened: OpenedShare } | null = null;
  /** Set when the server refused this device (blocked account, deleted account, revoked device). */
  authLost: AuthLost | null = null;
  leader = false;
  persistent = false;
  /** Bumped on every applied batch; the UI polls it to refresh. */
  version = 0;
  /**
   * The account's log has an entry written by a newer app (newer rules version): this build cannot apply it,
   * so the list stays at the entry before it until the app is updated. The status line says so.
   */
  needsUpdate = false;
  /** Settings: show files that cannot be read now (default off: hidden from lists, search, counters, preview, sharing). */
  showUnavailable = false;
  private unavailTimer: ReturnType<typeof setInterval> | null = null;
  private unavailSeen = "";
  /** Last snapshot outcome, for the status line. */
  lastSnapshot: { at: number; kind: string; written: string } | null = null;
  /** `src` of this device's transfer log lines: the browser, or the desktop app's agent. */
  private get logSrc(): "web" | "agent" | "cli" | "serve" {
    return this.cfg.logSrc ?? (this.platform.kind === "desktop" ? "agent" : "web");
  }
  /** Set by the worker host: push events to the UI. */
  onEvent: (e: CoreEvent) => void = () => {};

  constructor(
    private readonly cfg: CoreConfig,
    private readonly platform: CorePlatform,
  ) {
    this.net.onState = (state) => this.onEvent({ type: "net", state });
    if (platform.cdnLanes?.length) {
      this.lanes = [...platform.cdnLanes];
      this.net.laneCount = 1 + this.lanes.length;
    }
    this.net.baseline.onSave = (data) => this.onEvent({ type: "net-baseline", data });
    // The automatic pieces in flight a check settled on: remembered by the UI, the next session starts there.
    const tuned = () => this.onEvent({ type: "net-tune", data: { up: this.net.tune.up.accepted, down: this.net.tune.down.accepted } });
    this.net.tune.up.onAccept = tuned;
    this.net.tune.down.onAccept = tuned;
    // The worker sees the browser's online/offline events too (dedicated workers get them in Chromium/Firefox).
    const g = globalThis as unknown as { addEventListener?: (t: string, f: () => void) => void };
    g.addEventListener?.("online", () => this.net.gate.setOnline(true));
    g.addEventListener?.("offline", () => this.net.gate.setOnline(false));
    if (nav()?.onLine === false) this.net.gate.setOnline(false);
  }

  /** Uploads a reload or a lost network left unfinished (the UI asks to pick the files again). */
  async unfinishedUploads(): Promise<{ key: string; name: string; size: number; have: number; n: number; folder: string }[]> {
    const list = (await this.resume?.uploads().catch(() => [])) ?? [];
    const out = [];
    for (const { key, j, have } of list) {
      // Only uploads still open in the index can continue; the rest is forgotten here.
      if (this.store?.getUpload(j.uploadId)?.status !== "open") {
        await this.resume!.forget(key).catch(() => {});
        continue;
      }
      out.push({ key, name: j.name, size: j.size, have, n: Math.max(1, Math.ceil(j.size / j.chunk)), folder: j.parentId });
    }
    return out;
  }

  /** "Forget": the unfinished upload is dropped (its pieces are cleaned up with the expired lease). */
  async forgetUnfinished(key: string) {
    await this.resume?.forget(key);
  }

  // ── network ──

  /** Settings: "Save data" and the stuck-connection guard; the reference speed kept by the UI. */
  setNetPrefs(p: { saveData?: boolean; guard?: boolean; baseline?: unknown; tune?: { up?: number; down?: number } | null }) {
    if (p.saveData !== undefined) saveDataOn = !!p.saveData;
    if (p.guard !== undefined) this.net.guardOn = !!p.guard;
    if (p.baseline !== undefined) this.net.baseline.load(p.baseline);
    if (p.tune) {
      if (typeof p.tune.up === "number") this.net.tune.up.seed(p.tune.up);
      if (typeof p.tune.down === "number") this.net.tune.down.seed(p.tune.down);
    }
    this.net.saveData = saveDataOn;
    this.client?.syncWindows();
    return this.netStatus();
  }

  /** Diagnostics/tests: send new downloads over connection `lane` (0 = own, 1 = the iframe) as if the guard had switched. */
  netUseLane(lane: number) {
    this.net.guard.lane = Math.max(0, Math.min(this.net.laneCount - 1, lane));
    return this.net.guard.lane;
  }

  /** The UI's online/offline events (the page always gets them; a worker may not). */
  setOnline(on: boolean) {
    this.net.gate.setOnline(on);
  }

  netStatus() {
    const now = Date.now();
    return {
      state: this.net.uiState(),
      metered: meteredLink(),
      saveData: saveDataOn,
      browserMetered: meteredLink() && !saveDataOn,
      /** Why data is saved (panels: "Saving data: at most 2 at once" + the reason); null = not saving. */
      leanWhy: leanWhy(),
      guard: this.net.guardOn,
      lanes: this.net.laneCount,
      window: { up: this.net.win.up.limit, upMax: this.net.win.up.max, down: this.net.win.down.limit, downMax: this.net.win.down.max },
      baseline: { up: this.net.baseline.value("up", now, netType()), down: this.net.baseline.value("down", now, netType()) },
      guardStats: { ...this.net.guard.stats },
    };
  }

  /**
   * A second connection to the CDN (lane.ts in a sandboxed iframe, handed over by the UI as a MessagePort):
   * the stuck-connection guard may move NEW downloads there. Several ports = several lanes.
   */
  attachLane(port: MessagePort) {
    let seq = 0;
    const wait = new Map<number, { ok: (r: Response) => void; err: (e: unknown) => void }>();
    port.onmessage = (e: MessageEvent<{ id: number; st?: number; ttfb?: number; buf?: ArrayBuffer; err?: string; aborted?: boolean }>) => {
      const w = wait.get(e.data?.id);
      if (!w) return;
      wait.delete(e.data.id);
      if (e.data.err !== undefined) {
        const x = e.data.aborted ? Object.assign(new Error("aborted"), { name: "AbortError" }) : new TypeError(`lane: ${e.data.err}`);
        return w.err(x);
      }
      w.ok(new Response(e.data.buf ?? null, { status: e.data.st ?? 0, headers: { "x-ddn-ttfb": String(e.data.ttfb ?? 0) } }));
    };
    const lf: LaneFetch = (url, init) =>
      new Promise<Response>((ok, err) => {
        const id = ++seq;
        if (init?.signal?.aborted) return err(Object.assign(new Error("aborted"), { name: "AbortError" }));
        wait.set(id, { ok, err });
        init?.signal?.addEventListener("abort", () => {
          if (!wait.has(id)) return;
          wait.delete(id);
          port.postMessage({ id, abort: true });
          err(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
        port.postMessage({ id, url });
      });
    this.lanes = [...this.lanes, lf];
    this.client?.blobs.setCdnLanes?.(this.lanes);
    this.net.laneCount = 1 + this.lanes.length;
    return { lanes: this.net.laneCount };
  }

  async status() {
    // Keys on this device that cannot be opened now (desktop: a locked keyring, its unlock cancelled): the
    // UI shows why and offers a retry or the rescue kit, instead of nothing (an exception here left the
    // window empty).
    let keysLocked: string | null = null;
    const a =
      this.acct ??
      (await this.platform.keys.load().catch((e: unknown) => {
        if ((e as { code?: string })?.code !== "keystore_locked") throw e;
        keysLocked = String((e as Error).message);
        return null;
      })) ??
      null;
    return {
      keysLocked,
      /** Build-time mode of this app (the instance runs the same one). */
      mode: mode.mode,
      signedIn: !!this.client,
      hasAccount: !!a,
      accountId: a?.accountId ?? null,
      deviceId: a?.deviceId ?? null,
      deviceName: a?.deviceName ?? null,
      leader: this.leader,
      persistent: this.persistent,
      headSeq: this.client?.replica.headSeq ?? 0,
      needsUpdate: this.needsUpdate,
      version: this.version,
      /** Rescue kit confirmed on this device (forced once after the first channel). */
      kitSaved: !!a?.kitSavedAt,
      lastSnapshot: this.lastSnapshot,
      /** Who writes snapshots: this browser (metadata only) or the instance (e2ee/plain). */
      snapshotsBy: mode.clientSnapshots ? "client" : "server",
      authLost: this.authLost,
    };
  }

  /** Instance info (signup policy, sharing) for the sign-up screen. */
  async instance(serverUrl: string) {
    return getHealth(serverUrl);
  }

  /** New account on a server (decision #13: device key + rescue key registered). */
  async createAccount(serverUrl: string, deviceName: string, invite?: string): Promise<void> {
    const key = newAccountKey();
    const dk = await generateDeviceKey(this.platform.extractableDeviceKey);
    const r = await createAccountHttp(serverUrl, dk, key, undefined, invite?.trim() || undefined);
    await this.platform.keys.save({
      serverUrl,
      instanceId: r.instanceId,
      accountId: r.accountId,
      deviceId: r.deviceId,
      deviceName,
      accountKey: key.rawB64,
      devicePublicKey: dk.publicKey,
      devicePrivateKey: dk.privateKey,
    });
  }

  /**
   * This program becomes the device an API key names (command line, local service): the key's account,
   * device and signing key are stored like those of any device here. Nothing is registered: the key's device
   * already exists on the server (made by the device that created the key).
   */
  async useApiKey(text: string): Promise<{ accountId: string; deviceId: string; server: string }> {
    const k = await decodeApiKey(text);
    const seed = unb64u(k.seed);
    const dk = await privateKeyFromSeed(seed, this.platform.extractableDeviceKey);
    seed.fill(0);
    await this.platform.keys.save({
      serverUrl: k.server,
      instanceId: k.instanceId,
      accountId: k.accountId,
      deviceId: k.deviceId,
      deviceName: "api",
      accountKey: k.accountKey,
      devicePublicKey: dk.publicKey,
      devicePrivateKey: dk.privateKey,
      // The account's kit was confirmed on the device that made the key; a key does not show one.
      kitSavedAt: Date.now(),
      kitFormat: mode.kitVersion,
    });
    return { accountId: k.accountId, deviceId: k.deviceId, server: k.server };
  }

  /** Open the stored account: sign in, open the tree (OPFS if main tab), catch up, subscribe. */
  async open(): Promise<void> {
    const a = await this.platform.keys.load();
    if (!a) throw new Error("no account on this device");
    this.acct = a;
    const lead = this.platform.leadership(a.accountId, (l) => {
      this.leader = l;
      this.onEvent({ type: "changed" });
    });
    await Promise.race([lead.ready, new Promise((r) => setTimeout(r, 200))]);
    if (this.leader) {
      const ix = await this.platform.openIndex(a.accountId);
      this.persistent = ix.persistent;
      this.store = ix.store;
    } else {
      this.store = new MemoryIndexStore();
    }
    this.key = accountKeyFromB64(a.accountKey);
    const dk = await deviceKeyFromCryptoKey(a.devicePrivateKey, a.devicePublicKey);
    this.http = new HttpApi({ baseUrl: a.serverUrl, accountId: a.accountId, deviceId: a.deviceId, key: dk, instanceId: a.instanceId });
    this.ctx = {
      acct: a,
      key: this.key,
      http: this.http,
      store: this.store,
      timed: (x) => this.timedArbiter(x),
      leader: () => this.leader,
      discordApiOrigin: this.cfg.discordApiOrigin,
      discordFetch: this.platform.discordFetch,
      serverTimeOf: (seq) => this.serverTimes.get(seq),
      net: this.net,
      resume: (this.resume = this.platform.resume(a.accountId)),
    };
    this.authLost = null;
    this.onEvent({ type: "auth-stage", stage: "files" });
    try {
      await this.rebuildClient();
    } catch (e) {
      // Blocked or deleted account / revoked device: keep the keys, show why (the UI asks what to do).
      this.noteAuthError(e);
      if (this.authLost) return;
      throw e;
    }
    this.version++;
    // A speed test cut short last time (window closed, app quit): its test messages go now.
    if (mode.clientSnapshots && this.resume) void cleanupLeftovers(this.client!, this.resume).catch(() => 0);
    this.sub = this.http.subscribe(
      () =>
        void this.pullLog()
          .then((rs) => {
            this.version++;
            this.onEvent({ type: "changed" });
            const mine = this.uiNotices(rs, false);
            if (mine.length) this.onEvent({ type: "notices", notices: mine });
          })
          // Closed meanwhile (a command line that finished, an agent quitting): the index is gone, nothing to do.
          .catch((e: unknown) => {
            if (!this.closed) throw e;
          }),
      { onAuthLost: (code) => this.lostAuth(code === "account_blocked" ? "blocked" : "gone") },
    );
    void this.ensureOwnName().catch(() => {});
    this.startSnapshots();
    this.scheduleCleanup(CLEANUP_FIRST_MS);
    this.startUpkeep();
  }

  /** The server refused this device: stop background work and tell the UI (the keys stay in this browser). */
  private lostAuth(why: AuthLost) {
    if (this.authLost) return;
    this.safeClose();
    this.authLost = why;
    this.sub?.close();
    if (this.snapTimer) clearInterval(this.snapTimer);
    if (this.gcTimer) clearTimeout(this.gcTimer);
    this.onEvent({ type: "auth-lost", code: why });
  }

  /** Try again after "blocked" (the admin may have unblocked the account): sign in afresh. */
  async retryAuth(): Promise<boolean> {
    try {
      await this.http!.session(true);
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      if (/account_blocked/.test(m)) return false;
      if (/bad_signature/.test(m)) return (this.authLost = "gone"), false;
      throw e;
    }
    this.close();
    this.client = null;
    await this.open();
    return true;
  }

  /** Remove the account from this browser (after it was deleted on the server). */
  async forgetThisBrowser(): Promise<void> {
    this.close();
    this.client = null;
    this.http = null;
    this.acct = null;
    this.authLost = null;
    await this.platform.keys.clear();
  }

  // ── instance administration (only for accounts with the admin flag; the server checks it on every call)

  /** What this account may do on the instance. */
  async accountInfo(): Promise<{ admin: boolean }> {
    try {
      return (await this.http!.json<{ admin: boolean }>("GET", "/v1/account")).body;
    } catch (e) {
      this.noteAuthError(e);
      return { admin: false };
    }
  }

  /**
   * Ask the server now whether it still accepts this device (one small signed-in request). A revoked key or a
   * blocked account is noted as with any other refusal; returns why it was refused, or null.
   */
  async checkAuth(): Promise<AuthLost | null> {
    if (this.authLost) return this.authLost;
    try {
      await this.http!.json("GET", "/v1/account");
    } catch (e) {
      this.noteAuthError(e);
      if (!this.authLost) throw e;
    }
    return this.authLost;
  }

  /** A call failed: was it because the server no longer accepts this device? (Then the UI shows why.) */
  async authProblem(message: string): Promise<boolean> {
    this.noteAuthError(message);
    return !!this.authLost;
  }

  private noteAuthError(e: unknown) {
    const m = String((e as Error)?.message ?? e);
    if (/account_blocked/.test(m)) this.lostAuth("blocked");
    else if (/HTTP 401 bad_signature/.test(m)) this.lostAuth("gone");
  }

  private async adm<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.http!.json<T>(method, path, body)).body;
  }

  adminAccounts() {
    return this.adm<{ accounts: AdminAccount[]; deletions: AdminDeletion[] }>("GET", "/v1/admin/accounts");
  }
  adminAccount(id: string) {
    return this.adm<{ account: AdminAccount; devices: { deviceId: string; createdAt: number; lastSeenAt: number | null; addedBy: string }[]; deletion: AdminDeletion | null }>("GET", `/v1/admin/accounts/${id}`);
  }
  adminBlock(id: string, reason: string) {
    return this.adm("POST", `/v1/admin/accounts/${id}/block`, { reason });
  }
  adminUnblock(id: string) {
    return this.adm("POST", `/v1/admin/accounts/${id}/unblock`, {});
  }
  /** Signed again by this device (not only the session). */
  adminSetAdmin(id: string, on: boolean) {
    return this.http!.adminSigned("POST", `/v1/admin/accounts/${id}/admin`, on ? "admin-on" : "admin-off", id, { on });
  }
  adminDelete(id: string) {
    return this.http!.adminSigned<{ deletion: AdminDeletion }>("DELETE", `/v1/admin/accounts/${id}`, "delete-account", id);
  }
  adminRevokeDevice(id: string, deviceId: string) {
    return this.http!.adminSigned("POST", `/v1/admin/accounts/${id}/devices/${deviceId}/revoke`, "revoke-device", `${id}/${deviceId}`);
  }
  adminInvites() {
    return this.adm<{ invites: AdminInvite[] }>("GET", "/v1/admin/invites");
  }
  adminCreateInvite(days: number, note: string) {
    return this.adm<{ code: string; expiresAt: number; id: string }>("POST", "/v1/admin/invites", { days, note });
  }
  adminRevokeInvite(ref: string) {
    return this.adm<{ invite: AdminInvite }>("POST", "/v1/admin/invites/revoke", { ref });
  }
  adminInstance() {
    return this.adm<AdminInstance>("GET", "/v1/admin/instance");
  }
  adminDoctor() {
    return this.adm<{ checks: { level: "ok" | "warn" | "fail"; what: string; detail: string }[] | null }>("GET", "/v1/admin/doctor");
  }
  adminSetSignup(policy: "invite" | "open" | "closed") {
    return this.adm<{ signup: string }>("PUT", "/v1/admin/signup", { policy });
  }
  adminLog(action = "", before = 0) {
    const q = new URLSearchParams({ limit: "100" });
    if (action) q.set("action", action);
    if (before) q.set("before", String(before));
    return this.adm<{ entries: AdminLogRow[] }>("GET", `/v1/admin/log?${q}`);
  }

  // ── cleanup (Q4) ────────────────────

  /** Automatic run in the main tab (the Q4 gates decide inside; other tabs only when nobody cleaned for 7 days). */
  private scheduleCleanup(ms: number) {
    if (this.gcTimer) clearTimeout(this.gcTimer);
    this.gcTimer = setTimeout(() => {
      void this.cleanup(false)
        .catch(() => null)
        .finally(() => this.scheduleCleanup(CLEANUP_EVERY_MS));
    }, ms);
  }

  async storageStatus(): Promise<StorageStatus & { last: AppCore["lastCleanup"]; running: boolean; metered: boolean }> {
    const st = await this.gc!.status();
    return { ...st, last: this.lastCleanup, running: this.cleaning, metered: meteredLink() };
  }

  /** One cleanup run; manual = "Clean up now". Pushes "cleanup" events (start/end) for the progress. */
  async cleanup(manual = true): Promise<StorageRun> {
    if (!this.gc) throw new Error("not signed in");
    this.cleaning = true;
    this.onEvent({ type: "cleanup", running: true });
    try {
      const r = await this.gc.run(manual);
      this.lastCleanup = { ...r, at: Date.now(), manual };
      if (r.purged) this.version++;
      return r;
    } finally {
      this.cleaning = false;
      this.onEvent({ type: "cleanup", running: false });
    }
  }

  /** Arbiter that remembers server times of entries (snapshot timing). */
  private timedArbiter(inner: ArbiterApi): ArbiterApi {
    const remember = (e: LogEntry) => {
      this.serverTimes.set(e.seq, e.serverTime);
      if (this.serverTimes.size > 20_000) this.serverTimes.delete(this.serverTimes.keys().next().value!);
    };
    return {
      submit: async (env) => {
        const r = await inner.submit(env);
        if ("entry" in r && r.entry) remember(r.entry as LogEntry);
        return r;
      },
      read: async (after, limit) => {
        const es = await inner.read(after, limit);
        es.forEach(remember);
        return es;
      },
      renewLease: (u, d) => inner.renewLease(u, d),
      releaseLease: (u, d) => inner.releaseLease(u, d),
    };
  }

  /** (Re)build the client around the same store and log position (channels changed). */
  private async rebuildClient() {
    this.client = await mode.client(this.ctx!);
    if (Object.keys(this.diskTune).length) this.client.diskReader.setLimits(this.diskTune);
    this.client.setTransferLog(this.tlog);
    this.client.setConcurrency(this.conc);
    this.client.blobs.setCdnLanes?.(this.lanes);
    this.gc = mode.cleanup(this.ctx!, this.client, { primary: () => this.leader, metered: meteredLink });
    await this.pullLog();
  }

  /**
   * Catch up with the log. An entry from a newer app stops it there: instead of an error nobody sees (the
   * live pull runs in the background), needsUpdate turns on and the UI shows it in the status line at once.
   */
  private async pullLog(): Promise<ApplyResult[]> {
    try {
      const rs = await this.c().pull();
      if (this.needsUpdate) this.setNeedsUpdate(false);
      return rs;
    } catch (e) {
      if (!(e instanceof UnsupportedRulesVersionError) && (e as Error)?.name !== "UnsupportedRulesVersionError") throw e;
      console.warn("ddn:", (e as Error).message);
      if (!this.needsUpdate) this.setNeedsUpdate(true);
      return [];
    }
  }

  private setNeedsUpdate(on: boolean) {
    this.needsUpdate = on;
    this.version++;
    this.onEvent({ type: "changed" });
  }

  /**
   * Background upkeep of the derived tables (main tab): versions written without piece locations get
   * them from their manifests (metadata only, a few per minute), unavailability is recomputed (e2ee/plain:
   * the instance may have removed or got back a channel), an interrupted channel move resumes.
   */
  private startUpkeep() {
    if (this.unavailTimer) return;
    const tick = async () => {
      if (!this.client) return;
      // A channel added on another device: uploads spread onto it and its files read here without a restart.
      if (mode.refreshChannels && (await mode.refreshChannels(this.ctx!, this.client).catch(() => false))) {
        this.version++;
        this.onEvent({ type: "changed" });
      }
      if (this.leader && mode.upkeep) {
        await mode.upkeep(this.ctx!, this.client).catch(() => null);
        const st = await mode.moveStatus(this.ctx!, this.client).catch(() => null);
        // metadata only: a move this tab started and an interruption stopped continues here.
        if (mode.clientSnapshots && st && (st.state === "paused" || st.state === "running")) void this.moveWebhook(st.webhookId).catch(() => {});
      }
      await this.refreshUnavailable().catch(() => {});
    };
    void tick();
    this.unavailTimer = setInterval(() => void tick(), 60_000);
  }

  private c(): DriveClient {
    if (!this.client) throw new Error("not signed in");
    return this.client;
  }

  async addWebhook(url: string) {
    await mode.addChannel(this.ctx!, url);
    await this.rebuildClient();
    this.startSnapshots();
    // Pasting a removed webhook again makes its files readable at once.
    await this.refreshUnavailable().catch(() => {});
    return (await mode.channels(this.ctx!, this.client ?? undefined)).advice;
  }

  /** Channels of this account: own webhooks (vault or instance) + the instance pool (e2ee/plain), with stats and flags. */
  async webhooks(stats = false): Promise<ChannelsView> {
    // Stats and the critical flag (local SQL, a pointer read) only for Settings, not on every render.
    return mode.channels(this.ctx!, stats ? (this.client ?? undefined) : undefined);
  }

  // ── removing a channel ─────────

  /** The remove dialog: what lies on the channel, whether it is critical, whether a move is possible. */
  async channelImpact(id: string): Promise<RemovalImpact> {
    await this.c().pull();
    return mode.removalImpact(this.ctx!, this.c(), id);
  }

  /**
   * Every file with a piece on the channel (name with its folder path, size, trash), for the full list before
   * "Remove anyway" (owner, #31). From the local index: metadata only by piece locations, e2ee/plain by the
   * instance's upload IDs mapped to names here.
   */
  async channelFiles(id: string): Promise<{ path: string; size: number; trashed: boolean }[]> {
    const ids = await mode.channelFileIds(this.ctx!, this.c(), id);
    const s = this.c().store;
    const out: { path: string; size: number; trashed: boolean }[] = [];
    for (const nodeId of ids) {
      const n = s.getNode(nodeId);
      if (!n || n.kind !== "file") continue;
      const dir = n.parentId ? pathOf(s, n.parentId) : null;
      out.push({ path: [...(dir ?? []), n.name].join("/"), size: n.content?.sizeBytes ?? 0, trashed: inTrash(s, n.id) });
    }
    return out.sort((a, b) => Number(a.trashed) - Number(b.trashed) || a.path.localeCompare(b.path));
  }

  /** Option 1 and its undo. */
  async retireWebhook(id: string, retired = true) {
    await mode.retireChannel(this.ctx!, id, retired);
    await this.rebuildClient();
  }

  /** Option 2: move everything off it, then remove it. Progress as "channel-move" events. */
  async moveWebhook(id: string): Promise<MoveStatus> {
    const push = (status: MoveStatus) => this.onEvent({ type: "channel-move", status });
    const r = await mode.moveChannel(this.ctx!, this.c(), id, push);
    if (r.state === "done") {
      await this.rebuildClient();
      this.startSnapshots();
    }
    // e2ee/plain: the instance runs it; poll until it ends (the UI also asks moveStatus()).
    if (!mode.clientSnapshots && r.state === "running") void this.pollMove();
    this.version++;
    return r;
  }

  private polling = false;
  private async pollMove() {
    if (this.polling) return;
    this.polling = true;
    try {
      for (;;) {
        await new Promise((r) => setTimeout(r, 1500));
        const st = await mode.moveStatus(this.ctx!, this.c()).catch(() => null);
        if (!st) return;
        this.onEvent({ type: "channel-move", status: st });
        if (st.state !== "running") {
          await this.refreshUnavailable().catch(() => {});
          this.version++;
          return;
        }
      }
    } finally {
      this.polling = false;
    }
  }

  async moveStatus(): Promise<MoveStatus | null> {
    return mode.moveStatus(this.ctx!, this.c());
  }

  /** Option 3: remove anyway (refused for a critical channel and for the last one). */
  async removeWebhook(id: string) {
    await mode.removeChannel(this.ctx!, id, this.c());
    await this.rebuildClient();
    await this.refreshUnavailable().catch(() => {});
    this.version++;
  }

  /** e2ee/plain with an instance bot: read the files of a removed channel with the bot and move them to active channels. */
  async recoverWebhook(id: string): Promise<MoveStatus> {
    if (!mode.recoverWithBot) throw new Error("not supported in this mode");
    const r = await mode.recoverWithBot(this.ctx!, this.c(), id);
    void this.pollMove();
    return r;
  }

  /**
   * Recompute which files cannot be read now and store it in the local index (lists hide them by
   * default). metadata only: from the vault and the piece locations (local, instant); e2ee/plain:
   * asks the instance. Never written to the log.
   */
  async refreshUnavailable(): Promise<number> {
    const rows = await mode.unavailable(this.ctx!, this.c());
    const s = this.store;
    if (s instanceof SqlIndexStore) s.setUnavailable(rows.map((r) => ({ uploadId: r.uploadId, locs: r.webhookIds })));
    const key = rows.map((r) => r.uploadId).sort().join(",");
    if (key !== this.unavailSeen) {
      this.unavailSeen = key;
      this.version++;
      this.onEvent({ type: "changed" });
    }
    return rows.length;
  }

  /** Settings switch "Show unavailable files" (kept in the browser by the UI). */
  setShowUnavailable(on: boolean) {
    this.showUnavailable = !!on;
    this.version++;
  }

  /** Unavailable files with the channel(s) they wait for (the explanation in the list and the preview). */
  unavailableInfo(nodeId: string): { webhookIds: string[]; labels: string[] } | null {
    const s = this.store;
    const ids = s instanceof SqlIndexStore ? s.isUnavailable(nodeId) : null;
    return ids ? { webhookIds: ids, labels: ids.map((x) => `#…${x.slice(-6)}`) } : null;
  }

  /** Settings → Storage: totals from the local index (SQL; measured on 50 000 files / 2 M pieces in storage-stats.test.ts). */
  async storageTotals(): Promise<StorageTotals> {
    const t0 = performance.now();
    const s = this.store;
    if (!(s instanceof SqlIndexStore)) {
      // Secondary tab (in memory): a plain pass over the tree.
      const st: StorageTotals = { files: 0, bytes: 0, trashFiles: 0, trashBytes: 0, unavailableFiles: 0, unavailableBytes: 0, discordBytes: null, tookMs: 0 };
      for (const n of this.c().store.allNodes()) {
        if (n.kind !== "file" || !n.content) continue;
        if (inTrash(this.c().store, n.id)) ((st.trashFiles++), (st.trashBytes += n.content.sizeBytes));
        else ((st.files++), (st.bytes += n.content.sizeBytes));
      }
      const g = this.galleryTotals();
      st.galleryFiles = g.files;
      st.galleryBytes = g.bytes;
      st.tookMs = Math.round(performance.now() - t0);
      return st;
    }
    const t = s.storageTotals();
    const g = s.subtreeTotals(GALLERY_ID);
    const discord = mode.discordUsage ? await mode.discordUsage(this.ctx!, this.c()).catch(() => null) : null;
    return { files: t.files, bytes: t.bytes, galleryFiles: g.files, galleryBytes: g.bytes, trashFiles: t.trashFiles, trashBytes: t.trashBytes, unavailableFiles: t.unavailableFiles, unavailableBytes: t.unavailableBytes, discordBytes: discord, tookMs: Math.round(performance.now() - t0) };
  }

  /**
   * One page of a folder (only what is visible is in RAM): folders first, then files, each by
   * the sort (name / size / date, either direction). Keyset paging with the same cursor
   * ([fo, key, nameKey, id]) in both stores: OPFS (main tab, an index per sort) and the in-memory
   * replica (secondary tab), so paging behaves the same in every tab.
   */
  list(parentId = ROOT_ID, after?: string, limit = 200, sort?: ListSort): { rows: ChildRow[]; total: number } {
    if (parentId === GALLERY_ID) return this.galleryList(GALLERY_ID, after, limit, false, sort?.view);
    // An album sorted by date: by the date taken, like the timeline (not when the version was written).
    if (sort?.by === "date" && this.c().store.getNode(parentId) && spaceOf(this.c().store, parentId) === "gallery") return this.galleryList(parentId, after, limit, !sort.desc);
    const s = this.store;
    const hide = !this.showUnavailable;
    if (s instanceof SqlIndexStore) return { rows: s.listChildren(parentId, { after, limit, hideUnavailable: hide, sort }), total: s.countChildren(parentId, hide) };
    type K = [number, number | null, string, string];
    const by = sort?.by ?? "name";
    const sign = sort?.desc ? -1 : 1;
    const all: (ChildRow & { k: K })[] = [];
    for (const id of this.c().store.childIds(parentId)) {
      const n = this.c().store.getNode(id);
      if (!n || n.trashed) continue;
      const fo = n.kind === "folder" ? 0 : 1;
      const k: K = [fo, by === "size" ? (n.content?.sizeBytes ?? 0) : by === "date" ? (n.content?.createdAt ?? 0) : null, nameKey(n.name), id];
      all.push({ id, name: n.name, kind: n.kind as "file" | "folder", size: n.content?.sizeBytes ?? null, modifiedAt: n.content?.createdAt ?? null, trashed: false, cursor: JSON.stringify(k), k, ...rowAttrs(n.attrs) });
    }
    const c1 = (a: number | string | null, b: number | string | null) => (a === b ? 0 : (a ?? 0) < (b ?? 0) ? -1 : 1);
    // Folders first in either direction; the rest of the key follows the direction.
    const cmp = (x: K, y: K) => (x[0] !== y[0] ? x[0] - y[0] : sign * (c1(x[1], y[1]) || c1(x[2], y[2]) || c1(x[3], y[3])));
    all.sort((x, y) => cmp(x.k, y.k));
    const c = parseCursor(after);
    const from: K | null = c ? [c.fo, c.key, c.nameKey, c.id] : null;
    const rows = (from ? all.filter((r) => cmp(r.k, from) > 0) : all).slice(0, limit).map(({ k: _k, ...r }) => r);
    return { rows, total: all.length };
  }

  /**
   * The Gallery's root: its albums (folders, by name), then every photo of the Gallery, in albums too, newest
   * first by the date taken (the timeline). Same keyset cursor shape as list().
   */
  private galleryList(root: string, after: string | undefined, limit: number, asc = false, view?: GalleryView): { rows: ChildRow[]; total: number } {
    // The Gallery's root: the whole space's timeline; an album: only its own photos (sub-folders by name first).
    const direct = root !== GALLERY_ID;
    // The date taken is in each file's manifest, known here only once looked at (the uploading device knows
    // it at once): photos synced from another device get theirs in the background, the view then re-sorts.
    void this.descSync(200, "gallery");
    const s = this.store;
    const tree = this.c().store;
    const hide = !this.showUnavailable;
    const cur = parseCursor(after);
    const rows: ChildRow[] = [];
    // A view (favourites, the archive) lists photos only, no albums. The timeline (the Gallery's root) leaves
    // archived photos out; an album keeps all of its own (rules 6).
    const albums = view ? [] : this.subfolders(root);
    const skipArchived = !direct && !view;
    if (!cur || cur.fo === 0) {
      const from = cur ? albums.findIndex((a) => a.id === cur.id) + 1 : 0;
      for (const a of albums.slice(from, from + limit)) rows.push({ id: a.id, name: a.name, kind: "folder", size: null, modifiedAt: null, trashed: false, cursor: JSON.stringify([0, null, nameKey(a.name), a.id]) });
    }
    let photos = 0;
    if (s instanceof SqlIndexStore) {
      photos = direct ? s.folderStats(root, hide).files : s.subtreeTotals(GALLERY_ID, { view, skipArchived }).files;
      if (rows.length < limit) rows.push(...s.listTimeline(root, { after: cur?.fo === 1 ? after : undefined, limit: limit - rows.length, hideUnavailable: hide, direct, asc, view, skipArchived }));
    } else if (tree.getNode(GALLERY_ID)) {
      const all: ChildRow[] = [];
      const pool = direct ? [...tree.childIds(root)].map((id) => tree.getNode(id)!).filter(Boolean) : [...tree.allNodes()];
      for (const n of pool) {
        if (n.kind !== "file" || !n.content || inTrash(tree, n.id) || spaceOf(tree, n.id) !== "gallery") continue;
        if (hide && this.unavailableInfo(n.id)) continue;
        if (view ? !n.attrs?.[view === "favorites" ? "favorite" : "archived"] : skipArchived && n.attrs?.archived) continue;
        const at = this.descMem.get(n.content.manifestRef)?.taken || n.content.createdAt;
        all.push({ id: n.id, name: n.name, kind: "file", size: n.content.sizeBytes, modifiedAt: at, trashed: false, cursor: JSON.stringify([1, at, "", n.id]), ...rowAttrs(n.attrs) });
      }
      const key = (r: ChildRow) => JSON.parse(r.cursor) as [number, number, string, string];
      const sg = asc ? -1 : 1;
      all.sort((a, b) => sg * (key(b)[1] - key(a)[1]) || sg * (key(b)[3] < key(a)[3] ? -1 : 1));
      photos = all.length;
      const past = (r: ChildRow) => (asc ? key(r)[1] > (cur!.key ?? 0) || (key(r)[1] === cur!.key && key(r)[3] > cur!.id) : key(r)[1] < (cur!.key ?? 0) || (key(r)[1] === cur!.key && key(r)[3] < cur!.id));
      const from = cur?.fo === 1 ? all.findIndex(past) : 0;
      if (rows.length < limit && from >= 0) rows.push(...all.slice(from, from + limit - rows.length));
    }
    return { rows, total: albums.length + photos };
  }

  /**
   * Album cards of the Gallery's root in one call: per album its photo count and the newest pictures (by the
   * date taken) as cover candidates, newest first: the card shows the first one that has a thumbnail (the
   * newest photo may have none, e.g. uploaded by an app that made none). One round trip for the whole page.
   */
  albumCovers(ids: string[]): Record<string, { n: number; covers: { id: string; at: number }[] }> {
    const media = /\.(webm|mp4|m4v|mov|mkv|ogv|avi|jpe?g|png|gif|webp|avif|heic|bmp|svg)$/i;
    const out: Record<string, { n: number; covers: { id: string; at: number }[] }> = {};
    for (const id of ids.slice(0, 500)) {
      const n = this.c().store.getNode(id);
      if (!n || n.kind !== "folder" || spaceOf(this.c().store, id) !== "gallery") continue;
      const st = this.folderStats(id);
      const pg = this.list(id, undefined, 24, { by: "date", desc: true });
      // A photo whose thumbnail is hidden is not a cover: the next one is (none: the album icon). Photos this
      // device already knows have no previews are skipped (no network), so older ones with a thumbnail get
      // a turn when the newest have none.
      const fs = pg.rows.filter((x) => x.kind === "file" && media.test(x.name) && !x.unavailable?.length && !x.thumbHidden && !this.knownWithoutPreviews(x.id)).slice(0, ALBUM_COVER_TRIES);
      out[id] = { n: st.files, covers: fs.map((f) => ({ id: f.id, at: f.modifiedAt ?? 0 })) };
    }
    return out;
  }

  /** Counters for the folder heading ("3 folders · 8 files · 72 GB"); the Gallery's root counts every photo of the space. */
  folderStats(parentId = ROOT_ID, view?: GalleryView): FolderStats {
    const s = this.store;
    if (parentId === GALLERY_ID) {
      // The Gallery's own count is its timeline (archived photos out); a view counts its photos.
      const o = { view, skipArchived: !view };
      const g = s instanceof SqlIndexStore ? s.subtreeTotals(GALLERY_ID, o) : this.galleryTotals(o);
      return { folders: view ? 0 : this.subfolders(GALLERY_ID).length, files: g.files, bytes: g.bytes };
    }
    if (s instanceof SqlIndexStore) return s.folderStats(parentId, !this.showUnavailable);
    const st: FolderStats = { folders: 0, files: 0, bytes: 0 };
    for (const id of this.c().store.childIds(parentId)) {
      const n = this.c().store.getNode(id);
      if (!n || n.trashed) continue;
      if (n.kind === "folder") st.folders++;
      else ((st.files++), (st.bytes += n.content?.sizeBytes ?? 0));
    }
    return st;
  }

  /**
   * Path from the root to a folder (breadcrumb after a reload of /folder/<id>). A path under
   * „Recovered” (rule 4) starts with { id: "recovered" }, one in the Gallery with { id: "gallery" }. null when the folder no longer exists
   * or is in the trash (another device removed it).
   */
  folderPath(nodeId: string): { id: string; name: string }[] | null {
    // The Gallery is there to open before anything is in it (its root is made by the first rules-4 entry).
    if (nodeId === GALLERY_ID && !this.c().store.getNode(GALLERY_ID)) return [{ id: GALLERY_ID, name: "" }];
    const out: { id: string; name: string }[] = [];
    let id: string | null = nodeId;
    for (let i = 0; id && id !== ROOT_ID && i < 256; i++) {
      const n = this.c().store.getNode(id);
      if (!n || n.kind !== "folder" || n.trashed) return null;
      out.unshift({ id: n.id, name: n.name });
      if (n.id === RECOVERED_ID || n.id === GALLERY_ID) return out;
      id = n.parentId;
    }
    return id === ROOT_ID ? out : null;
  }

  /** Files in the Gallery (not in the trash), counted over the tree (a tab without the SQL index). */
  private galleryTotals(o: { view?: GalleryView; skipArchived?: boolean } = {}): { files: number; bytes: number } {
    const tree = this.c().store;
    let files = 0;
    let bytes = 0;
    if (!tree.getNode(GALLERY_ID)) return { files, bytes };
    for (const n of tree.allNodes()) {
      if (n.kind !== "file" || !n.content || inTrash(tree, n.id) || spaceOf(tree, n.id) !== "gallery") continue;
      if (o.view ? !n.attrs?.[o.view === "favorites" ? "favorite" : "archived"] : o.skipArchived && n.attrs?.archived) continue;
      ((files++), (bytes += n.content.sizeBytes));
    }
    return { files, bytes };
  }

  /**
   * The Gallery is offered once the instance replays rules 4 (its health says so): an older instance
   * would refuse the ops. Asked once per session.
   */
  private galleryKnown: Promise<boolean> | null = null;
  galleryAvailable(): Promise<boolean> {
    this.galleryKnown ??= getHealth(this.http?.baseUrl ?? this.platform.homeOrigin() ?? "")
      .then((h) => Number(h.rulesVersion) >= 4)
      .catch(() => {
        this.galleryKnown = null;
        return false;
      });
    return this.galleryKnown;
  }

  async mkdir(name: string, parentId = ROOT_ID) {
    const id = crypto.randomUUID().replace(/-/g, "");
    await this.c().commitOp({ type: "create", kind: "folder", nodeId: id, parentId, name: name.normalize("NFC") }, "mkdir");
    this.version++;
    return id;
  }

  /**
   * Thumbnail / preview of an upload in progress (`token`), handed over by the UI that makes them from the
   * file (the core has no image decoder in the desktop agent). Waited for when the manifest goes out.
   */
  private readonly previewWaits = new Map<string, { promise: Promise<PreviewImage[] | null>; resolve: (v: PreviewImage[] | null) => void }>();
  private previewsFor(token: string): Promise<PreviewImage[] | null> | undefined {
    if (!token) return undefined;
    let w = this.previewWaits.get(token);
    if (!w) {
      let resolve!: (v: PreviewImage[] | null) => void;
      const promise = new Promise<PreviewImage[] | null>((r) => (resolve = r));
      this.previewWaits.set(token, (w = { promise, resolve }));
    }
    // Never waits long: a UI that makes none (old page, a type without previews) says so, or this ends it.
    setTimeout(() => w!.resolve(null), PREVIEW_WAIT_MS);
    return w.promise;
  }
  /** The UI's pictures for the upload `token` (null: none). Before or after the upload asked for them. */
  uploadPreviews(token: string, imgs: PreviewImage[] | null): void {
    const ok = Array.isArray(imgs) ? imgs.filter((x) => x && (x.kind === "t" || x.kind === "p") && x.data instanceof Uint8Array && typeof x.mime === "string") : null;
    let w = this.previewWaits.get(token);
    if (!w) {
      this.previewWaits.set(token, (w = { promise: Promise.resolve(ok), resolve: () => {} }));
      setTimeout(() => this.previewWaits.delete(token), PREVIEW_WAIT_MS * 2);
    } else w.resolve(ok);
  }

  /** Upload with byte progress pushed as "upload-progress" events tagged with `token`. Cancel: cancelUpload(token). */
  async upload(file: Blob, name: string, parentId = ROOT_ID, token = "", resumeKey?: string, previews = false) {
    let last = 0;
    const ac = new AbortController();
    if (token) this.uploads.set(token, ac);
    // A picked file's modification time: for a photo usually when it was taken (search by date).
    const source = blobSource(file);
    const taken = await takenOf(source, name, (file as File).lastModified || undefined);
    const r = await this.c().upload(source, name, parentId, {
      signal: ac.signal,
      resumeKey,
      takenAt: taken,
      previews: previews ? this.previewsFor(token) : undefined,
      onProgress: (done, total, stages) => {
        const t = Date.now();
        if (done > 0 && done < total && t - last < 100) return;
        last = t;
        this.onEvent({ type: "upload-progress", token, done, total, stages });
      },
    }).finally(() => (this.uploads.delete(token), this.previewWaits.delete(token)));
    this.rememberTaken(r.version.manifestRef, taken);
    this.version++;
    void this.snapshotSoon();
    return { nodeId: r.nodeId, chunks: r.chunks, sha256: r.version.plaintextSha256, resumed: r.resumed };
  }

  /**
   * The content date of a version this device just uploaded, known in the index at once: a search by date
   * finds the new file right away (else only after the background look at its manifest), and the disk shows
   * it as the file's mtime.
   */
  private rememberTaken(manifestRef: string, taken: number | undefined) {
    if (!taken) return;
    const s = this.store;
    if (s instanceof SqlIndexStore) {
      const had = s.descInfo(manifestRef);
      s.setDescInfo(manifestRef, had?.v ?? null, taken, had?.at ?? Date.now());
    } else this.descMem.set(manifestRef, { v: this.descMem.get(manifestRef)?.v ?? null, taken });
  }

  // ── thumbnails and previews (made by the client at upload; see metadata-client/previews.ts) ──────────

  /** Thumbnail ("t") or preview ("p") of a file: the encrypted one stored with it, else (plain) the server's. */
  async preview(nodeId: string, kind: PreviewKind = "t"): Promise<Blob | null> {
    const n = this.c().store.getNode(nodeId);
    const ref = n?.content?.manifestRef;
    if (ref) {
      const img = await this.c().readPreview(ref, kind).catch(() => null);
      if (img) return new Blob([img.data as BlobPart], { type: img.mime });
    }
    return kind === "t" && mode.thumbnail ? mode.thumbnail(this.ctx!, nodeId).catch(() => null) : null;
  }

  /** This device looked at the file's previews and found none (no network; "{}" or "-" in the local index). */
  private knownWithoutPreviews(nodeId: string): boolean {
    const s = this.store as unknown as { previewInfo?(r: string): { v: string; at: number } | undefined };
    const ref = this.c().store.getNode(nodeId)?.content?.manifestRef;
    const k = ref ? s.previewInfo?.(ref) : undefined;
    // plain: the server makes its own thumbnails (not in this index). at 0: previews being added right now.
    // A "none" older than PREVIEW_NONE_RECHECK_MS is looked at again (another device may have added them).
    if (mode.serverFeatures?.thumbnails) return false;
    return !!k && k.at > 0 && (k.v === "{}" || k.v === "-") && Date.now() - k.at < PREVIEW_NONE_RECHECK_MS;
  }

  /** Previews of these files as far as this device already knows them (no network): which have one. */
  knownPreviews(nodeIds: string[]): string[] {
    const s = this.store as unknown as { previewInfo?(r: string): { v: string } | undefined };
    return nodeIds.filter((id) => {
      const ref = this.c().store.getNode(id)?.content?.manifestRef;
      const k = ref ? s.previewInfo?.(ref) : undefined;
      return !!k && k.v !== "{}";
    });
  }

  private backfill: BackfillState = { running: false, done: 0, made: 0, failed: 0, left: 0 };
  /** Within one run: where the walk over the files is (upload ID order). Files done are marked in the index. */
  private backfillCursor = "";
  private filesWithoutPreviews(after: string, limit: number) {
    const s = this.store as unknown as { filesWithoutPreviews?: SqlIndexStore["filesWithoutPreviews"] };
    return s.filesWithoutPreviews?.(PREVIEW_NAMES, after, limit) ?? [];
  }
  backfillState(): BackfillState {
    return { ...this.backfill, left: this.backfill.running ? this.backfill.left : this.filesWithoutPreviews("", 1000).length };
  }
  /**
   * Next files for "Make thumbnails for existing photos": the page downloads each, makes the pictures and
   * gives them back (backfillAdd). Resumable: a file done (or found impossible) is marked in the index.
   * Metered link: only when started by hand (`manual`).
   */
  backfillNext(limit = 5, manual = false): { nodeId: string; name: string; size: number }[] {
    if (meteredLink() && !manual) {
      this.backfill = { ...this.backfill, running: false, metered: true };
      this.onEvent({ type: "backfill", state: this.backfill });
      return [];
    }
    if (!this.backfill.running) {
      this.backfillCursor = "";
      this.backfill = { running: true, done: 0, made: 0, failed: 0, left: this.filesWithoutPreviews("", 1000).length };
    }
    const list = this.filesWithoutPreviews(this.backfillCursor, Math.max(1, Math.min(50, limit)));
    if (list.length) this.backfillCursor = list.at(-1)!.uploadId;
    return list.map((x) => ({ nodeId: x.nodeId, name: x.name, size: x.size }));
  }
  /** Pictures made for an existing file (null = the page could not make any: marked, not tried again). */
  async backfillAdd(nodeId: string, imgs: PreviewImage[] | null): Promise<boolean> {
    const c = this.c().store.getNode(nodeId)?.content;
    const ok = Array.isArray(imgs) ? imgs.filter((x) => x && (x.kind === "t" || x.kind === "p") && x.data instanceof Uint8Array) : [];
    let made = false;
    if (c && ok.length) made = (await this.c().addPreviews(c.manifestRef, ok, c.uploadId).catch(() => [])).length > 0;
    if (c && !made) (this.store as unknown as { setPreviewInfo?(r: string, v: string, at: number): void }).setPreviewInfo?.(c.manifestRef, "-", Date.now());
    this.backfill = { ...this.backfill, done: this.backfill.done + 1, made: this.backfill.made + (made ? 1 : 0), failed: this.backfill.failed + (made ? 0 : 1), left: Math.max(0, this.backfill.left - 1) };
    this.onEvent({ type: "backfill", state: this.backfill });
    return made;
  }
  backfillEnd(): void {
    this.backfill = { ...this.backfill, running: false };
    this.onEvent({ type: "backfill", state: this.backfillState() });
  }

  // ── desktop: files on this computer (platform.files; the browser has none) ─────────────────────────

  private disk(): DiskFiles {
    const f = this.platform.files;
    if (!f) throw new Error("not available here");
    return f;
  }

  /** What this core can do beyond the browser (the UI shows the desktop actions only when set). */
  capabilities(): { disk: boolean; platform: "web" | "desktop"; downloadsDir: string | null; keyProtection: "os" | "file" | null } {
    return { disk: !!this.platform.files, platform: this.platform.kind, downloadsDir: this.platform.files?.downloadsDir() ?? null, keyProtection: this.platform.keyProtection ?? null };
  }

  /**
   * Desktop: what dropping (or picking) these paths would upload: every regular file, with the folders it
   * goes into (a dropped folder is recreated under the target, its subfolders too). Nothing is read yet.
   */
  async listPaths(paths: string[]): Promise<{ path: string; name: string; size: number; folder: string[] }[]> {
    if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p)) throw new Error("bad paths");
    const disk = this.disk();
    const out: { path: string; name: string; size: number; folder: string[] }[] = [];
    for (const p of paths) {
      if (await disk.isDir(p)) {
        const base = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "folder";
        for (const f of await disk.walk(p)) out.push({ path: f.path, name: f.rel.at(-1)!, size: f.size, folder: [base, ...f.rel.slice(0, -1)] });
      } else {
        const st = await disk.stat(p);
        out.push({ path: p, name: p.split(/[\\/]/).pop() ?? p, size: st.size, folder: [] });
      }
    }
    return out;
  }

  /** The folder `names` under `parentId`, made where missing (an existing one of the same name is reused). */
  private async folderPathOf(parentId: string, names: string[]): Promise<string> {
    let id = parentId;
    for (const name of names) {
      const nfc = name.normalize("NFC");
      const existing = this.c().store.childByKey(id, nameKey(nfc));
      const n = existing ? this.c().store.getNode(existing) : undefined;
      id = n && n.kind === "folder" && !n.trashed ? n.id : await this.mkdir(nfc, id);
    }
    return id;
  }

  /**
   * Desktop: upload one file from disk into `folder` (names under `parentId`, made where missing), with
   * "upload-progress" events tagged with `token` (cancel: cancelUpload(token)). The file is read piece by
   * piece as it is sent, never whole into memory; an interrupted upload of the same file into the same
   * folder continues where it stopped (also after the app restarted).
   */
  async uploadPath(path: string, folder: string[] = [], parentId = ROOT_ID, token = "", previews = false): Promise<{ nodeId: string; resumed: number; size: number }> {
    if (typeof path !== "string" || !path || !Array.isArray(folder) || folder.some((x) => typeof x !== "string")) throw new Error("bad arguments");
    const src = await this.disk().openSource(path);
    const ac = new AbortController();
    if (token) this.uploads.set(token, ac);
    try {
      const into = await this.folderPathOf(parentId, folder);
      let last = 0;
      const taken = await takenOf(src, src.name, Math.floor(src.mtimeMs) || undefined);
      const r = await this.c().upload(src, src.name, into, {
        signal: ac.signal,
        resumeKey: diskResumeKey(into, path, src.size, src.mtimeMs),
        takenAt: taken,
        previews: previews ? this.previewsFor(token) : undefined,
        onProgress: (done, total, stages) => {
          const t = Date.now();
          if (done > 0 && done < total && t - last < 100) return;
          last = t;
          this.onEvent({ type: "upload-progress", token, done, total, stages, name: src.name });
        },
      });
      this.rememberTaken(r.version.manifestRef, taken);
      this.version++;
      void this.snapshotSoon();
      return { nodeId: r.nodeId, resumed: r.resumed, size: src.size };
    } finally {
      this.uploads.delete(token);
      this.previewWaits.delete(token);
      await src.close();
    }
  }

  /** Upload files and folders from disk one after another (tests, scripts); the window uses listPaths + uploadPath. */
  async uploadPaths(paths: string[], parentId = ROOT_ID, token = ""): Promise<{ files: number; bytes: number; failed: { path: string; error: string }[] }> {
    let files = 0;
    let bytes = 0;
    const failed: { path: string; error: string }[] = [];
    for (const [i, f] of (await this.listPaths(paths)).entries()) {
      try {
        await this.uploadPath(f.path, f.folder, parentId, token ? `${token}:${i}` : "");
        files++;
        bytes += f.size;
      } catch (e) {
        failed.push({ path: f.path, error: String((e as Error)?.message ?? e) });
      }
    }
    return { files, bytes, failed };
  }

  /**
   * Download a file straight to disk (desktop): fragments are written at their offsets into
   * `<dir>/<name>.ddnpart`, renamed to a free name when the whole-file SHA-256 matched. After every
   * fragment a resume point is stored (next fragment + hash state); a download cut short (app closed,
   * crash, no network) continues from there with `resumeDownloads()`, the partial file cut back to it.
   */
  async downloadToDisk(nodeId: string, dir?: string, token = ""): Promise<{ path: string; bytes: number; resumed: number }> {
    const disk = this.disk();
    const n = this.c().store.getNode(nodeId);
    if (!n || n.kind !== "file" || !n.content) throw new Error("not a file");
    const target = typeof dir === "string" && dir ? dir : disk.downloadsDir();
    const key = `dl:${n.content.versionId}:${target}`;
    const prev = (await this.resume?.get(key)) as DiskDownloadJournal | undefined;
    const j: DiskDownloadJournal = prev?.v === 1 ? prev : { v: 1, nodeId, versionId: n.content.versionId, dir: target, name: n.name, size: n.content.sizeBytes, next: 0, hash: "", at: Date.now() };
    const out = await disk.openTarget(target, j.name, key);
    const ac = new AbortController();
    if (token) this.downloads.set(token, ac);
    let resumed = 0;
    try {
      // What the journal vouches for; anything past it in the partial file is cut off.
      let resume: { versionId: string; from: number; hash: Uint8Array } | undefined;
      const chunk = j.chunk ?? 0;
      if (j.next > 0 && j.hash && chunk > 0 && out.size >= Math.min(j.size, j.next * chunk)) {
        resume = { versionId: j.versionId, from: j.next, hash: fromBase64(j.hash) };
        resumed = j.next;
        await out.truncate(Math.min(j.size, j.next * chunk));
      } else await out.truncate(0);
      let offset = resume ? Math.min(j.size, j.next * chunk) : 0;
      let last = 0;
      let saving: Promise<unknown> = Promise.resolve();
      await this.resume?.put(key, j);
      await this.c().download(
        nodeId,
        {
          write: async (d) => {
            await out.writeAt(offset, d);
            offset += d.byteLength;
          },
        },
        {
          signal: ac.signal,
          resume,
          onWritten: (p) => {
            // The size of a fragment: the first one written tells it (all but the last are equal).
            if (!j.chunk) j.chunk = offset;
            // A resume point after every fragment (a small JSON file per ~10 MiB written): a crash loses at
            // most the fragments in flight. Saved in order, never two at once.
            j.next = p.next;
            j.hash = toBase64(p.hash());
            j.at = Date.now();
            const snap = { ...j };
            saving = saving.then(() => this.resume?.put(key, snap)).catch(() => {});
          },
          onProgress: (done, total) => {
            const t = Date.now();
            if (done > 0 && done < total && t - last < 100) return;
            last = t;
            this.onEvent({ type: "download-progress", token, done, total, name: j.name });
          },
        },
      );
      await saving;
      const { finalPath } = await out.finish();
      await this.resume?.del(key);
      return { path: finalPath, bytes: j.size, resumed };
    } catch (e) {
      await out.close().catch(() => {});
      throw e;
    } finally {
      this.downloads.delete(token);
    }
  }

  /** Downloads to disk that did not finish (the agent continues them by itself after a restart). */
  async unfinishedDownloads(): Promise<{ key: string; nodeId: string; name: string; dir: string; size: number; next: number }[]> {
    const out = [];
    for (const [key, v] of (await this.resume?.entries("dl:")) ?? []) {
      const j = v as DiskDownloadJournal;
      if (j?.v !== 1) continue;
      const n = this.client?.store.getNode(j.nodeId);
      // The file changed or is gone: the partial file stays where it is, the journal goes.
      if (!n || n.kind !== "file" || n.content?.versionId !== j.versionId) {
        await this.resume?.del(key);
        continue;
      }
      out.push({ key, nodeId: j.nodeId, name: j.name, dir: j.dir, size: j.size, next: j.next });
    }
    return out;
  }

  /** Continue every unfinished download to disk (one after another); returns how many finished. */
  async resumeDownloads(): Promise<number> {
    let done = 0;
    for (const d of await this.unfinishedDownloads()) {
      try {
        await this.downloadToDisk(d.nodeId, d.dir, `resume:${d.key}`);
        done++;
      } catch {
        /* stays in the journal; tried again at the next start */
      }
    }
    return done;
  }

  /** What the instance does with plaintext (plain mode): the UI shows thumbnails/search only then. */
  features() {
    return mode.serverFeatures ?? { thumbnails: false, search: false, streaming: false };
  }

  /** plain: thumbnail of a file (JPEG), null when there is none (yet) or the mode has none. */
  async thumbnail(nodeId: string): Promise<Blob | null> {
    return mode.thumbnail ? mode.thumbnail(this.ctx!, nodeId) : null;
  }

  /**
   * Search in the account (every mode): names, the content's date ("2024", "2024-05", "2024-05-17") and the
   * AI descriptions stored with the files (made on a phone or another device). From the local index; what is
   * not known yet (description, date) is fetched in the background (descSync) and the next search sees it.
   * plain: the server's name search is added for files the local index does not have.
   */
  /** Search in one space: the Drive (Files, „Recovered”) or the Gallery. */
  async search(q: string, space: Space = "drive") {
    const s = this.store;
    const tree = this.c().store;
    const descs = new Map<string, { v: string | null; taken: number | null }>();
    const files: { id: string; manifestRef: string; name: string; createdAt: number }[] = [];
    if (s instanceof SqlIndexStore) {
      for (const r of s.searchRows()) {
        const n = tree.getNode(r.nodeId);
        if (!n?.content) continue;
        files.push({ id: n.id, manifestRef: r.manifestRef, name: n.name, createdAt: n.content.createdAt });
        if (r.at !== null) descs.set(r.manifestRef, { v: r.v, taken: r.taken });
      }
    } else {
      for (const n of tree.allNodes()) if (n.kind === "file" && n.content && !inTrash(tree, n.id)) files.push({ id: n.id, manifestRef: n.content.manifestRef, name: n.name, createdAt: n.content.createdAt });
      for (const [k, v] of this.descMem) descs.set(k, v);
    }
    const items = files.map((f) => {
      const d = descs.get(f.manifestRef);
      const record = d?.v ? (JSON.parse(d.v) as DescriptionRecord) : null;
      return { id: f.id, name: f.name, date: d?.taken || f.createdAt, record };
    });
    void this.descSync();
    const found = searchItems(items, q).slice(0, 500);
    const byId = new Set(found.map((x) => x.id));
    let hits: { id: string; name: string; kind: "file" | "folder"; parentId: string | null; size: number | null; thumbHidden?: true; favorite?: true; archived?: true }[] = found.map((x) => {
      const n = tree.getNode(x.id)!;
      return { id: n.id, name: n.name, kind: "file" as const, parentId: n.parentId, size: n.content?.sizeBytes ?? null, ...rowAttrs(n.attrs) };
    });
    if (mode.search) for (const h of await mode.search(this.ctx!, q).catch(() => [])) if (!byId.has(h.id)) hits.push(h);
    hits = hits.filter((h) => tree.getNode(h.id) && spaceOf(tree, h.id) === space);
    // Unavailable files are hidden from search too unless the Settings switch is on.
    if (this.showUnavailable) return hits.map((h) => ({ ...h, unavailable: this.unavailableInfo(h.id)?.webhookIds }));
    return hits.filter((h) => h.kind !== "file" || !this.unavailableInfo(h.id));
  }

  /** Descriptions / dates known in a secondary tab (no SQL index): manifestRef → what was read. */
  private readonly descMem = new Map<string, { v: string | null; taken: number | null }>();
  private descRunning = false;
  /** Search: how many files have a description known here, how many are still to look at. */
  descState(): { described: number; left: number } {
    const s = this.store;
    if (s instanceof SqlIndexStore) {
      const rows = s.searchRows();
      return { described: rows.filter((r) => r.v).length, left: rows.filter((r) => r.at === null).length };
    }
    return { described: [...this.descMem.values()].filter((x) => x.v).length, left: 0 };
  }
  /**
   * Fill the local index with the descriptions and content dates of files not looked at yet (one read of the
   * manifest and its message each, a few at a time; "none" is looked at again after a day). Emits
   * "descriptions" when something new is known.
   */
  async descSync(budget = 200, first?: "gallery"): Promise<number> {
    if (this.descRunning || !this.ctx) return 0;
    this.descRunning = true;
    let found = 0;
    // Something a search can use (a description or a content date): the open search is redone.
    let learned = 0;
    try {
      const s = this.store;
      const now = Date.now();
      const tree = this.c().store;
      const todo =
        first === "gallery"
          ? s instanceof SqlIndexStore
            ? s.subtreeWithoutDate(GALLERY_ID, budget)
            : [...tree.allNodes()].filter((n) => n.kind === "file" && n.content && !this.descMem.has(n.content.manifestRef) && spaceOf(tree, n.id) === "gallery").map((n) => ({ nodeId: n.id, manifestRef: n.content!.manifestRef }))
          : s instanceof SqlIndexStore
            ? s.searchRows().filter((r) => r.at === null || (!r.v && now - r.at > 24 * 3600_000))
            : [...tree.allNodes()].filter((n) => n.kind === "file" && n.content && !this.descMem.has(n.content.manifestRef)).map((n) => ({ nodeId: n.id, manifestRef: n.content!.manifestRef }));
      if (!todo.length) return 0;
      for (const r of todo.slice(0, budget)) {
        if (this.unavailableInfo(r.nodeId)) continue;
        const [d, t] = await Promise.all([this.c().readDescription(r.manifestRef).catch(() => undefined), this.c().takenAt(r.manifestRef).catch(() => null)]);
        if (d === undefined) continue;
        const v = d ? JSON.stringify(d) : null;
        if (d) found++;
        if (d || t) learned++;
        if (s instanceof SqlIndexStore) s.setDescInfo(r.manifestRef, v, t, now);
        else this.descMem.set(r.manifestRef, { v, taken: t });
      }
    } finally {
      this.descRunning = false;
    }
    if (learned) this.onEvent({ type: "descriptions", state: this.descState(), ...(first ? { space: first } : {}) });
    return found;
  }

  /** plain: a URL the <video> element can play straight from the server (Range, ticket in the URL). */
  async streamUrl(nodeId: string): Promise<string | null> {
    return mode.streamUrl ? mode.streamUrl(this.ctx!, nodeId) : null;
  }

  /** Stop an upload in progress (the fragment in flight is aborted; e2ee/plain: the server deletes what was sent). */
  cancelUpload(token: string): boolean {
    const ac = this.uploads.get(token);
    ac?.abort();
    return !!ac;
  }

  /** Download (verified) into a Blob; with a token: "download-progress" events, cancel with cancelDownload(token). */
  async download(nodeId: string, token = ""): Promise<Blob> {
    const parts: Uint8Array[] = [];
    const ac = new AbortController();
    if (token) this.downloads.set(token, ac);
    let last = 0;
    try {
      await this.c().download(
        nodeId,
        { write: async (d) => void parts.push(new Uint8Array(d)) },
        {
          signal: ac.signal,
          onProgress: token
            ? (done, total) => {
                const t = Date.now();
                if (done > 0 && done < total && t - last < 100) return;
                last = t;
                this.onEvent({ type: "download-progress", token, done, total });
              }
            : undefined,
        },
      );
    } finally {
      this.downloads.delete(token);
    }
    const n = this.c().store.getNode(nodeId);
    return new Blob(parts as BlobPart[], { type: n ? mimeOf(n.name) : "" });
  }

  /**
   * Download into any sink (command line: a file or stdout), verified like every download. `onProgress`
   * gets the bytes written so far.
   */
  async downloadTo(nodeId: string, sink: { write(d: Uint8Array): Promise<void> }, onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<{ bytes: number; sha256: string | null }> {
    let bytes = 0;
    const v = await this.c().download(nodeId, { write: async (d) => ((bytes += d.byteLength), sink.write(d)) }, { signal, onProgress });
    return { bytes, sha256: v.plaintextSha256 };
  }

  /** One node by ID, with what a listing needs (null if gone). Trashed nodes too (`trashed`). */
  node(nodeId: string): { id: string; name: string; kind: "file" | "folder"; parentId: string | null; size: number | null; modifiedAt: number | null; sha256: string | null; trashed: boolean } | null {
    const n = this.c().store.getNode(nodeId);
    if (!n) return null;
    return {
      id: n.id,
      name: n.name,
      kind: n.kind as "file" | "folder",
      parentId: n.parentId,
      size: n.content?.sizeBytes ?? null,
      modifiedAt: n.content?.createdAt ?? null,
      sha256: n.content?.plaintextSha256 ?? null,
      trashed: inTrash(this.c().store, n.id),
    };
  }

  /** The child of a folder with this name (case-folded like the tree's uniqueness), not trashed; null if none. */
  childNamed(parentId: string, name: string): string | null {
    return this.c().store.childByKey(parentId, nameKey(name.normalize("NFC"))) ?? null;
  }

  /**
   * Upload a file from disk to `parentId` under `name` (command line). `onConflict`: "rename" = a name taken
   * gets a " (n)" suffix like in the app, "replace" = a new version of the file of that name, "skip" = nothing
   * is sent. An interrupted upload of the same file to the same folder continues where it stopped.
   */
  async uploadFile(
    path: string,
    parentId: string,
    name: string,
    onConflict: "rename" | "replace" | "skip" = "rename",
    onProgress?: (done: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<{ nodeId: string; name: string; size: number; resumed: number; skipped: boolean; replaced: boolean; sha256: string }> {
    const nfc = normalizeName(name.trim());
    const bad = validateName(nfc);
    if (bad) throw new Error(`invalid_name: ${bad}`);
    const was = this.childNamed(parentId, nfc);
    const wasNode = was ? this.c().store.getNode(was) : undefined;
    if (wasNode && onConflict === "skip") return { nodeId: wasNode.id, name: wasNode.name, size: wasNode.content?.sizeBytes ?? 0, resumed: 0, skipped: true, replaced: false, sha256: wasNode.content?.plaintextSha256 ?? "" };
    if (wasNode && onConflict === "replace" && wasNode.kind !== "file") throw new Error("name_taken_by_folder");
    const src = await this.disk().openSource(path);
    try {
      const taken = await takenOf(src, nfc, Math.floor(src.mtimeMs) || undefined);
      const replace = wasNode && onConflict === "replace" ? { nodeId: wasNode.id, baseVersionId: wasNode.content?.versionId ?? null } : undefined;
      const r = await this.c().upload(src, nfc, parentId, {
        signal,
        resumeKey: diskResumeKey(parentId, path, src.size, src.mtimeMs),
        takenAt: taken,
        ...(onProgress ? { onProgress: (done: number, total: number) => onProgress(done, total) } : {}),
        ...(replace ? { replace } : {}),
      });
      this.rememberTaken(r.version.manifestRef, taken);
      this.version++;
      void this.snapshotSoon();
      const n = this.c().store.getNode(r.nodeId);
      return { nodeId: r.nodeId, name: n?.name ?? nfc, size: src.size, resumed: r.resumed, skipped: false, replaced: !!replace, sha256: r.version.plaintextSha256 ?? "" };
    } finally {
      await src.close();
    }
  }

  /** Size and type of a file (the UI picks the download path by size). */
  fileInfo(nodeId: string): { size: number; mime: string } | null {
    const n = this.c().store.getNode(nodeId);
    return n?.content ? { size: n.content.sizeBytes, mime: mimeOf(n.name) } : null;
  }

  /** Ports from the UI for streamed downloads (worker.ts hands them over), by token. */
  private readonly ports = new Map<string, MessagePort>();
  private readonly portWaiters = new Map<string, (p: MessagePort) => void>();
  attachPort(token: string, port: MessagePort): void {
    const w = this.portWaiters.get(token);
    if (w) return (this.portWaiters.delete(token), w(port));
    this.ports.set(token, port);
  }
  private port(token: string): Promise<MessagePort> {
    const p = this.ports.get(token);
    if (p) return (this.ports.delete(token), Promise.resolve(p));
    return new Promise((resolve, reject) => {
      this.portWaiters.set(token, resolve);
      setTimeout(() => this.portWaiters.delete(token) && reject(new Error("stream_no_port")), 5000);
    });
  }

  /**
   * Download straight to disk: the decrypted fragments go in order
   * through a MessagePort to the service worker, whose streamed response the browser saves as a
   * download. Only what the stream asks for is sent (one fragment per pull), so the tab holds at most
   * the fragments in flight, whatever the file size. The whole-file SHA-256 is checked before the
   * stream is closed: a mismatch fails the download in the browser instead of finishing it.
   * "stream_not_started": the service worker never asked (no controller, it restarted): the UI falls back to a Blob.
   */
  async downloadStream(nodeId: string, token: string): Promise<{ bytes: number }> {
    const port = await this.port(token);
    const ac = new AbortController();
    this.downloads.set(token, ac);
    let credits = 0;
    let wake: (() => void) | null = null;
    let started = false;
    let cancelled = false;
    port.onmessage = (e: MessageEvent<{ pull?: boolean; cancel?: boolean }>) => {
      if (e.data?.pull) ((credits++), (started = true));
      if (e.data?.cancel) ((cancelled = true), ac.abort());
      wake?.();
    };
    const startTimer = setTimeout(() => {
      if (!started) ac.abort(new Error("stream_not_started"));
      wake?.();
    }, 20_000);
    let bytes = 0;
    let last = 0;
    try {
      await this.c().download(
        nodeId,
        {
          write: async (d) => {
            while (credits === 0) {
              if (ac.signal.aborted) throw ac.signal.reason instanceof Error ? ac.signal.reason : new Error("aborted");
              await new Promise<void>((r) => (wake = r));
              wake = null;
            }
            credits--;
            // Whole buffer of its own (decryptFragment makes one): transferred, not copied.
            const buf = d.byteOffset === 0 && d.byteLength === d.buffer.byteLength ? (d.buffer as ArrayBuffer) : d.slice().buffer;
            bytes += d.byteLength;
            port.postMessage({ chunk: buf }, [buf]);
          },
        },
        {
          signal: ac.signal,
          onProgress: (done, total) => {
            const t = Date.now();
            if (done > 0 && done < total && t - last < 100) return;
            last = t;
            this.onEvent({ type: "download-progress", token, done, total });
          },
        },
      );
      port.postMessage({ done: true });
      return { bytes };
    } catch (e) {
      const reason = ac.signal.reason instanceof Error && ac.signal.reason.message === "stream_not_started" ? "stream_not_started" : cancelled ? "cancelled" : String((e as Error)?.message ?? e);
      port.postMessage({ error: reason });
      throw new Error(reason === String((e as Error)?.message ?? e) ? reason : reason);
    } finally {
      clearTimeout(startTimer);
      this.downloads.delete(token);
      port.close();
    }
  }

  cancelDownload(token: string): boolean {
    const ac = this.downloads.get(token);
    ac?.abort();
    return !!ac;
  }

  // ── speed test (Settings → Network) ──

  private speedAbort: AbortController | null = null;

  /**
   * The line (speed.cloudflare.com) and Discord through this account's channels: `count` test fragments up
   * and back, then deleted; nothing in the account changes (no operation, no node). Metadata only (e2ee/plain:
   * the pieces would go through the instance; only the line test runs there). One test at a time.
   */
  async speedTest(o: { count?: number; sizeMb?: number; noLine?: boolean; noDiscord?: boolean; only?: "up" | "down"; lineRef?: { down: number; up: number; at: number } | null } = {}): Promise<SpeedTestResult> {
    if (this.speedAbort) throw new Error("a speed test is running");
    const ac = (this.speedAbort = new AbortController());
    const onProgress = (p: SpeedTestProgress) => this.onEvent({ type: "speed-progress", p });
    try {
      const f = globalThis.fetch.bind(globalThis);
      // `lineRef`: the line from an earlier test on this device (the Discord test alone is compared with it).
      // The line test alone (its button) reports why it failed (the test server refused, no data); within the
      // combined test the Discord part still runs without it.
      const measured = o.noLine ? null : await lineSpeed(f, 8, ac.signal, onProgress, this.cfg.lineTestOrigin).catch((e) => {
        if (o.noDiscord || ac.signal.aborted) throw e;
        return null;
      });
      const line = measured ?? (o.lineRef ? { down: o.lineRef.down, up: o.lineRef.up } : null);
      const lineAt = !measured && o.lineRef ? o.lineRef.at : undefined;
      if (ac.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const c = this.client;
      // The line test and the Discord test run apart (two buttons); without options both run, one after the other.
      const discordOk = !!c && mode.clientSnapshots && !o.noDiscord;
      const size = o.sizeMb ? Math.round(o.sizeMb * 1024 * 1024) - 28 : undefined;
      const d = discordOk ? await discordSpeed(c!, this.resume, { count: o.count, size, only: o.only, signal: ac.signal, onProgress }) : null;
      const channels = c?.blobs.lanes?.() ?? 0;
      const r: SpeedTestResult = {
        at: Date.now(),
        build: BUILD,
        platform: this.platform.kind,
        line,
        ...(lineAt ? { lineAt } : {}),
        discord: {
          up: d?.up ?? null,
          down: d?.down ?? null,
          upShare: d?.up != null && line?.up ? d.up / line.up : null,
          downShare: d?.down != null && line?.down ? d.down / line.down : null,
          channels,
          fragments: d?.posted.length ?? 0,
          fragmentBytes: size ?? c?.fragmentSize ?? 0,
          concUp: { auto: c?.autoConcurrency.upload ?? true, start: d?.startUp ?? 0, max: d?.maxUp ?? 0 },
          concDown: { auto: c?.autoConcurrency.download ?? true, start: d?.startDown ?? 0, max: d?.maxDown ?? 0 },
          rateLimited: d?.rateLimited ?? 0,
          errors: d?.errors ?? 0,
          deleted: d?.deleted ?? 0,
          leftOver: d?.leftOver ?? 0,
        },
        hints: speedHints({ line, up: d?.up ?? null, down: d?.down ?? null, channels, rateLimited: d?.rateLimited ?? 0, errors: d?.errors ?? 0, browser: this.platform.kind !== "desktop", metered: this.net.metered() }),
      };
      // The transfer log (when on) records it, marked as a test (transfer-report tells it from transfers).
      this.tlog?.emit("speedtest", { test: true, line, up: r.discord.up, down: r.discord.down, channels, n: r.discord.fragments, b: r.discord.fragmentBytes, concUp: r.discord.concUp, concDown: r.discord.concDown, r429: r.discord.rateLimited, errs: r.discord.errors });
      return r;
    } finally {
      this.speedAbort = null;
    }
  }

  /** Stop the running speed test (its messages are deleted). */
  speedTestCancel(): boolean {
    if (!this.speedAbort) return false;
    this.speedAbort.abort();
    return true;
  }

  // ── transfer logs (Settings → Diagnostics) ──

  /** Fragments in flight (Settings → Network): null = automatic (measured per direction). */
  setConcurrency(upload: number | null, download: number | null) {
    this.conc = { upload: upload || null, download: download || null };
    this.client?.setConcurrency(this.conc);
    return this.concurrency();
  }

  /** Pieces in flight now; `auto`/`autoDown`: the automatic value; `lean`: save data caps both at 2. */
  concurrency(): { upload: number; download: number; auto: boolean; autoDown: boolean; channels: number; lean: boolean; capUp: number; capDown: number } {
    const c = this.client;
    const lean = this.net.metered();
    const up = c?.uploadConcurrency ?? 4;
    const down = c?.downloadConcurrency ?? 4;
    return {
      upload: lean ? Math.min(2, up) : up,
      download: lean ? Math.min(2, down) : down,
      auto: this.conc.upload === null,
      autoDown: this.conc.download === null,
      channels: c?.blobs.lanes?.() ?? 1,
      lean,
      capUp: c?.autoCap("up") ?? 32,
      capDown: c?.autoCap("down") ?? 32,
    };
  }

  /** Turn this browser's transfer log on/off (the UI keeps the choice); e2ee/plain: the instance's log for this account too. */
  async setTransferLog(on: boolean, names = false): Promise<{ on: boolean; names: boolean; server: { on: boolean; all: boolean } | null }> {
    if (on) {
      this.tlogStore ??= this.platform.transferLog();
      this.tlog ??= new TransferLog(this.tlogStore.write, { src: this.logSrc, mode: mode.mode, build: BUILD });
      this.tlog.names = names;
    } else {
      await this.tlogStore?.flush();
      this.tlog = null;
    }
    this.client?.setTransferLog(this.tlog);
    let server: { on: boolean; all: boolean } | null = null;
    if (!mode.clientSnapshots && this.http) {
      server = await this.http
        .json<{ on: boolean; all: boolean }>("POST", "/v1/diagnostics/transfer-log", { on })
        .then((r) => r.body)
        .catch(() => null);
    }
    return { on: !!this.tlog, names: !!this.tlog?.names, server };
  }

  /** Build of this app and of the instance (Settings → Diagnostics). */
  async buildInfo(): Promise<{ app: string; server: string | null }> {
    const h = await getHealth(this.http?.baseUrl ?? this.platform.homeOrigin() ?? "").catch(() => null);
    return { app: BUILD, server: (h as { build?: string } | null)?.build ?? null };
  }

  async transferLogStatus(): Promise<{ on: boolean; names: boolean; bytes: number; where: string; server: { on: boolean; all: boolean } | null }> {
    this.tlogStore ??= this.platform.transferLog();
    let server: { on: boolean; all: boolean } | null = null;
    if (!mode.clientSnapshots && this.http) server = await this.http.json<{ on: boolean; all: boolean }>("GET", "/v1/diagnostics/transfer-log").then((r) => r.body).catch(() => null);
    return { on: !!this.tlog, names: !!this.tlog?.names, bytes: await this.tlogStore.size(), where: this.tlogStore.where, server };
  }

  /**
   * The log file to download: this browser's lines (all tabs) and, in e2ee/plain, the instance's lines
   * for this account, in one JSON Lines file (`src` tells them apart), gzipped when the browser can.
   */
  async transferLogFile(): Promise<{ data: Blob; gz: boolean; lines: number; serverLines: number }> {
    this.tlogStore ??= this.platform.transferLog();
    const mine = await this.tlogStore.text();
    let srv = "";
    if (!mode.clientSnapshots && this.http) {
      const r = await this.http.request("GET", "/v1/diagnostics/transfer-log?download=1").catch(() => null);
      if (r?.ok) srv = await r.text();
    }
    // First line: which builds wrote this file (the app here; the instance from its health), so a log
    // shared later says what version it came from even when it holds no file_start.
    const serverBuild = await getHealth(this.http?.baseUrl ?? this.platform.homeOrigin() ?? "")
      .then((h) => (h as { build?: string }).build ?? null)
      .catch(() => null);
    const head = JSON.stringify({ v: 1, t: Date.now(), src: this.logSrc, ev: "log_header", build: BUILD, mode: mode.mode, ...(serverBuild ? { serverBuild } : {}) }) + "\n";
    const count = (s: string) => (s.match(/\n/g) ?? []).length;
    if (!count(mine + srv)) return { ...(await this.platform.gzip("")), lines: 0, serverLines: 0 };
    const all = head + mine + srv;
    return { ...(await this.platform.gzip(all)), lines: count(all), serverLines: count(srv) };
  }

  async clearTransferLog(): Promise<{ kept: number }> {
    // Also when logging is off now: the files from an earlier session are still in OPFS.
    this.tlogStore ??= this.platform.transferLog();
    const r = await this.tlogStore.clear();
    if (!mode.clientSnapshots && this.http) await this.http.json("DELETE", "/v1/diagnostics/transfer-log").catch(() => null);
    return r;
  }

  async readRange(nodeId: string, start: number, end: number) {
    const r = await this.c().readRange(nodeId, start, end, this.rangeCache);
    const n = this.c().store.getNode(nodeId)!;
    return { ...r, name: n.name };
  }
  // ── the disk in the system (desktop, Linux FUSE: apps/desktop/src/vdisk.ts) ──

  private vdiskEntry(n: { id: string; name: string; kind: string; content: { sizeBytes: number; createdAt: number; manifestRef: string } | null; attrs?: { thumbHidden?: true } }) {
    const s = this.store;
    // Files: when the content was made (manifest takenAt, known in the index) else when it was written.
    // Folders: when something in them last changed (a file manager without inotify on FUSE compares it to
    // notice new files).
    const taken = s instanceof SqlIndexStore && n.content ? s.descInfo(n.content.manifestRef)?.taken : null;
    const mtime = n.kind === "folder" ? this.vdiskFolderTime(n.id) : taken || n.content?.createdAt || 0;
    // thumbHidden (rules 5): the file manager gets no thumbnail for it (vdisk-thumbs drops a cached one).
    return { id: n.id, name: n.name, kind: n.kind === "folder" ? ("folder" as const) : ("file" as const), size: n.content?.sizeBytes ?? 0, mtime, ...(n.attrs?.thumbHidden ? { thumbHidden: true as const } : {}) };
  }
  /** The newest change among a folder's children (added, renamed, a new version), ms; at least the folder's own. */
  private vdiskFolderTime(id: string): number {
    const tree = this.c().store;
    const when = (n: { created: { seq: number }; nameChanged: { seq: number }; placed: { seq: number }; content: { createdAt: number; seq: number } | null }) =>
      Math.max(this.serverTimes.get(n.placed.seq) ?? 0, this.serverTimes.get(n.nameChanged.seq) ?? 0, n.content ? (this.serverTimes.get(n.content.seq) ?? n.content.createdAt) : 0);
    const self = tree.getNode(id);
    let t = self ? when(self as never) : 0;
    for (const cid of tree.childIds(id)) {
      const c = tree.getNode(cid);
      if (c && !c.trashed) t = Math.max(t, when(c as never));
      // A child moved away or trashed changes the folder too: its trash time.
      if (c?.trashed) t = Math.max(t, c.trashed.at);
    }
    return t || 1;
  }
  /** A folder's children for the disk (not in the trash; unavailable files hidden as in the lists). */
  /** The disk in the system shows only the Drive: a node of the Gallery is not there (a stale ID from a placeholder too). */
  private onDisk(id: string): boolean {
    const tree = this.c().store;
    return !!tree.getNode(id) && spaceOf(tree, id) === "drive";
  }
  vdiskList(id: string) {
    const tree = this.c().store;
    const folder = id === "root" ? tree.getNode(ROOT_ID) : tree.getNode(id);
    if (!folder || folder.kind !== "folder" || !this.onDisk(folder.id)) return null;
    const out = [];
    for (const cid of tree.childIds(folder.id)) {
      const n = tree.getNode(cid);
      if (!n || n.trashed) continue;
      if (n.kind === "file" && !this.showUnavailable && this.unavailableInfo(n.id)) continue;
      out.push(this.vdiskEntry(n as never));
    }
    return out;
  }
  vdiskStat(id: string) {
    const n = this.c().store.getNode(id === "root" ? ROOT_ID : id);
    if (id === "root" && n) return { ...this.vdiskEntry(n as never), id: "root" };
    return n && !n.trashed && this.onDisk(n.id) ? this.vdiskEntry(n as never) : null;
  }
  // ── writing through the disk ──

  private vdiskFolder(id: string): string {
    const n = this.c().store.getNode(id === "root" ? ROOT_ID : id);
    if (!n || n.kind !== "folder" || n.trashed || !this.onDisk(n.id)) throw new Error("ENOENT: no such folder");
    return n.id;
  }
  private vdiskChild(dir: string, name: string) {
    const tree = this.c().store;
    for (const id of tree.childIds(dir)) {
      const n = tree.getNode(id);
      if (n && !n.trashed && n.name === name) return n;
    }
    return null;
  }
  private vdiskName(name: string): string {
    const nfc = normalizeName(name);
    if (validateName(nfc)) throw new Error("EINVAL: name not allowed");
    return nfc;
  }
  /**
   * A file written into the disk (closed): uploaded from its local copy into `dirId` as `name`; an existing
   * file of that name gets a new version (on the version this device saw: a concurrent change elsewhere
   * becomes a conflict copy). The copy is read from `path` and left there (the caller removes it).
   */
  async vdiskUpload(path: string, dirId: string, name: string, previews?: PreviewImage[] | null, onProgress?: (done: number, total: number) => void): Promise<{ id: string }> {
    const dir = this.vdiskFolder(dirId);
    const nfc = this.vdiskName(name);
    const was = this.vdiskChild(dir, nfc);
    if (was && was.kind !== "file") throw new Error("EISDIR: a folder of that name");
    const src = await this.disk().openSource(path);
    try {
      const taken = Math.floor(src.mtimeMs) || undefined;
      const r = await this.c().upload(src, nfc, dir, {
        takenAt: taken,
        // A failure after some fragments (no network, a channel gone): the next try goes on from them.
        resumeKey: `vdisk|${dir}|${nfc}|${src.size}|${taken ?? 0}`,
        ...(onProgress ? { onProgress: (done: number, total: number) => onProgress(done, total) } : {}),
        // The thumbnail and preview the disk made from the local copy, stored with the file as by the web.
        ...(previews?.length ? { previews: Promise.resolve(previews) } : {}),
        ...(was ? { replace: { nodeId: was.id, baseVersionId: was.content?.versionId ?? null } } : {}),
      });
      // The content date known in the index at once (the disk shows it as the file's mtime: the same the
      // written copy had, so an editor does not see the file as changed by someone else).
      this.rememberTaken(r.version.manifestRef, taken);
      this.version++;
      void this.snapshotSoon();
      return { id: r.nodeId };
    } finally {
      await src.close();
    }
  }
  vdiskCheckName(dirId: string, name: string): void {
    const dir = this.vdiskFolder(dirId);
    const was = this.vdiskChild(dir, this.vdiskName(name));
    if (was && was.kind !== "file") throw new Error("EISDIR: a folder of that name");
  }
  async vdiskMkdir(dirId: string, name: string): Promise<{ id: string }> {
    const dir = this.vdiskFolder(dirId);
    const nfc = this.vdiskName(name);
    if (this.vdiskChild(dir, nfc)) throw new Error("EEXIST: name taken");
    return { id: await this.mkdir(nfc, dir) };
  }
  /** Rename and / or move (mv in the file manager); a node of that name at the target is trashed first. */
  async vdiskRename(dirId: string, name: string, toDirId: string, toName: string): Promise<void> {
    const dir = this.vdiskFolder(dirId);
    const to = this.vdiskFolder(toDirId);
    const n = this.vdiskChild(dir, normalizeName(name));
    if (!n) throw new Error("ENOENT: no such file");
    const nfc = this.vdiskName(toName);
    const there = this.vdiskChild(to, nfc);
    if (there && there.id !== n.id) {
      if (there.kind === "folder" && [...this.c().store.childIds(there.id)].some((c) => !this.c().store.getNode(c)?.trashed)) throw new Error("ENOTEMPTY: folder not empty");
      await this.trash([there.id]);
    }
    if (to !== n.parentId) await this.move([n.id], to);
    if (nfc !== n.name) await this.rename(n.id, nfc);
  }
  /** A file or folder deleted on the Windows disk (its node known from the placeholder): into the trash. */
  async vdiskTrash(id: string): Promise<void> {
    const n = this.c().store.getNode(id);
    if (!n || n.trashed || !this.onDisk(id)) return;
    await this.trash([id]);
  }
  /** rm / rmdir: into the account's trash (30 days), never deleted for good from the disk. */
  async vdiskRemove(dirId: string, name: string, folder: boolean): Promise<void> {
    const dir = this.vdiskFolder(dirId);
    const n = this.vdiskChild(dir, normalizeName(name));
    if (!n) throw new Error("ENOENT: no such file");
    if (folder && n.kind !== "folder") throw new Error("ENOTDIR: not a folder");
    if (!folder && n.kind === "folder") throw new Error("EISDIR: a folder");
    if (folder && [...this.c().store.childIds(n.id)].some((c) => !this.c().store.getNode(c)?.trashed)) throw new Error("ENOTEMPTY: folder not empty");
    await this.trash([n.id]);
  }

  /** The stored thumbnail / preview of a file for the disk's thumbnails (no download of the file). */
  async vdiskPreview(id: string, kind: "t" | "p"): Promise<{ data: Uint8Array; mime: string } | null> {
    const n = this.c().store.getNode(id);
    const ref = n?.content?.manifestRef;
    // Thumbnail hidden on the account: the file manager shows its own icon.
    if (!ref || n.attrs?.thumbHidden) return null;
    const img = await this.c().readPreview(ref, kind).catch(() => null);
    return img ? { data: img.data, mime: img.mime } : null;
  }
  /** A folder's path in the disk ("" = the root), null when it is not a current folder. */
  vdiskPath(id: string): string | null {
    if (id === "root") return "";
    if (!this.onDisk(id)) return null;
    const p = this.folderPath(id);
    return p ? p.map((x) => x.name).join("/") : null;
  }

  /** Bytes [off, off+len) of a file, its fragments through `cache` (the disk's own, bounded). */
  async vdiskRead(id: string, off: number, len: number, cache: Map<string, Uint8Array>): Promise<Uint8Array> {
    const n = this.c().store.getNode(id);
    if (!n || n.kind !== "file" || !n.content) throw new Error("not a file");
    if (len === 0 || off >= n.content.sizeBytes) return new Uint8Array(0);
    const end = Math.min(n.content.sizeBytes - 1, off + len - 1);
    // A file manager sniffing the type reads the first few KB: answered from the manifest when it carries
    // them (no fragment downloaded).
    if (end < 64 * 1024) {
      const head = await this.c().headOf(n.content.manifestRef).catch(() => null);
      if (head && head.byteLength > end) return head.slice(off, end + 1);
    }
    // The disk's reader: a fragment wanted twice is fetched once, a waiting reader goes before the read-ahead,
    // the read-ahead starts at one fragment and grows while a sequential reader has to wait (fragment-reader.ts).
    return (await this.c().readRangeForDisk(id, off, end, cache)).data;
  }
  /** What the disk's pins need to know about a file (see vdisk.ts): its version, sizes and first bytes. */
  async vdiskInfo(id: string): Promise<{ versionId: string; name: string; dir: string; size: number; chunkSize: number; chunkCount: number; head: Uint8Array | null } | null> {
    const n = this.c().store.getNode(id);
    if (!n || n.kind !== "file" || !n.content) return null;
    const { manifest } = await this.c().loadManifest(n.content.manifestRef);
    const head = await this.c().headOf(n.content.manifestRef).catch(() => null);
    return { versionId: n.content.versionId, name: n.name, dir: n.parentId ?? "root", size: n.content.sizeBytes, chunkSize: manifest.chunkSizeBytes, chunkCount: manifest.chunks.length, head };
  }
  /** Fetch fragments into `cache` at read-ahead priority and wait for them (the disk keeps them: pins). */
  async vdiskFetch(id: string, indices: number[], cache: Map<string, Uint8Array>): Promise<void> {
    const n = this.c().store.getNode(id);
    if (!n || n.kind !== "file" || !n.content) return;
    await this.c().diskReader.fetchAll(n.content, indices, cache);
  }
  /** Set by the desktop agent: frees the disk's cache of these file versions, returns the bytes freed. */
  vdiskReleaser: ((versionIds: string[]) => number) | null = null;
  /**
   * Free what the disk keeps on this computer for a file or for every file under a folder: its cached fragments,
   * its pinned start and index, its subtitles. Nothing is deleted from the account: the pieces are fetched again
   * when something reads the file. Files open in the system are skipped by the next trim, not by this.
   */
  vdiskRelease(id: string, recursive = true): { files: number; bytes: number } {
    const tree = this.c().store;
    const versions: string[] = [];
    const walk = (nid: string, depth: number) => {
      const n = tree.getNode(nid === "root" ? ROOT_ID : nid);
      if (!n || n.trashed) return;
      if (n.kind === "file") {
        if (n.content) versions.push(n.content.versionId);
        return;
      }
      if (depth > 0 && !recursive) return;
      for (const cid of tree.childIds(n.id)) walk(cid, depth + 1);
    };
    walk(id, 0);
    const bytes = this.vdiskReleaser ? this.vdiskReleaser(versions) : 0;
    return { files: versions.length, bytes };
  }
  /** Fragments the disk may fetch at once and how far it reads ahead (the disk's settings; null keeps the value). */
  vdiskTune(o: { parallel?: number; readAheadMax?: number }): void {
    // Remembered: the account may not be open yet (the agent sets the disk up at start), and the client is
    // rebuilt when the channels change - the values then apply to the new one.
    this.diskTune = { ...this.diskTune, ...o };
    this.client?.diskReader.setLimits(this.diskTune);
  }
  private diskTune: { parallel?: number; readAheadMax?: number } = {};

  /**
   * Decrypted fragments of the last ranges (players read windows that overlap, seeking goes back): a few,
   * never the whole file (a 1 GB video streamed would otherwise stay in memory fragment by fragment).
   */
  private readonly rangeCache = new LruMap<string, Uint8Array>(6);

  // ── rename, move, trash (sync-core rules 1–6, Q1–Q3, Q9) ───────────

  /**
   * Commit one operation and translate the rule notices for the UI. A rule that skips the
   * operation (5, 6, Q2) is an answer, not an error: the caller shows the notice.
   */
  private async commit(op: Operation, what: string): Promise<OpOutcome> {
    let r: ApplyResult;
    try {
      r = await this.c().commitOp(op, what);
    } catch (e) {
      if (!(e instanceof OpFailedError) || !("outcome" in e.result) || e.result.outcome !== "skipped") throw e;
      r = e.result;
    }
    this.version++;
    return { outcome: r.outcome, notices: this.uiNotices([r], true) };
  }

  /** Rule notices this device should see: its own operations, and changes of others addressed to it (Q1). */
  private uiNotices(results: ApplyResult[], own: boolean): UiNotice[] {
    const me = this.acct?.deviceId;
    const out: UiNotice[] = [];
    const nameOf = (id?: string) => (id ? (this.client?.store.getNode(id)?.name ?? null) : null);
    for (const r of results)
      for (const n of r.notices) {
        if (n.silent || n.code === "group_members_skipped") continue;
        const forMe = n.notifyDeviceId ? n.notifyDeviceId === me : own;
        if (!forMe) continue;
        out.push({
          code: n.code,
          name: nameOf(n.nodeId),
          // name_suffixed / rename_overrode_unseen: the wanted / overwritten name; moves: the target folder
          other: n.code === "name_suffixed" || n.code === "rename_overrode_unseen" ? (n.reason ?? null) : (nameOf(n.relatedNodeId) ?? nameOf(n.reason) ?? null),
          count: n.items?.length ?? 0,
        });
      }
    return out;
  }

  async rename(nodeId: string, name: string): Promise<OpOutcome & { name: string | null; before: string | null }> {
    const nfc = normalizeName(name.trim());
    const bad = validateName(nfc);
    if (bad) throw new Error(`invalid_name: ${bad}`);
    const before = this.c().store.getNode(nodeId)?.name ?? null;
    const r = await this.commit({ type: "rename", nodeId, name: nfc }, "rename");
    return { ...r, name: this.c().store.getNode(nodeId)?.name ?? null, before };
  }

  /** Move one or more nodes into a folder (one group op, Q9: members a rule skips are left out). */
  async move(nodeIds: string[], parentId: string): Promise<OpOutcome & { from: Record<string, string> }> {
    const from: Record<string, string> = {};
    for (const id of nodeIds) {
      const n = this.c().store.getNode(id);
      if (n?.parentId) from[id] = n.parentId;
    }
    const ops = nodeIds.map((nodeId) => ({ type: "move" as const, nodeId, parentId }));
    // Drive <-> Gallery is a plain move (the subtree goes along); the op is rules 4 then (sync-core picks it).
    const r = await this.commit(ops.length === 1 ? ops[0]! : { type: "group", ops }, "move");
    return { ...r, from };
  }

  /** Undo of a move: every node back where it was. */
  async moveBack(from: Record<string, string>): Promise<OpOutcome> {
    const ops = Object.entries(from).map(([nodeId, parentId]) => ({ type: "move" as const, nodeId, parentId }));
    if (!ops.length) return { outcome: "noop", notices: [] };
    return this.commit(ops.length === 1 ? ops[0]! : { type: "group", ops }, "move back");
  }

  /**
   * Hide (or show again) the thumbnail of files on every device of the account (rules 5, set_attr): the
   * type icon instead of the picture. Folders are left out. One operation (a group for several).
   */
  async setThumbHidden(nodeIds: string[], hidden: boolean): Promise<OpOutcome & { changed: string[] }> {
    return this.setAttr(nodeIds, "thumbHidden", hidden);
  }

  /**
   * Set or clear a display attribute of files on every device of the account (`set_attr`): `thumbHidden` (rules 5),
   * `favorite` and `archived` (rules 6, Gallery photos). Folders are left out, and so are files that already are
   * the way asked. One operation (a group for several). Refused (an error, nothing written) when the instance does
   * not replay the rules the attribute needs: an older instance would refuse the op and every older client stop at it.
   */
  async setAttr(nodeIds: string[], attr: NodeAttr, value: boolean): Promise<OpOutcome & { changed: string[] }> {
    if (!NODE_ATTRS.includes(attr) || typeof value !== "boolean") throw new Error("bad arguments");
    if (!(await this.attrAvailable(attr))) throw new Error("the instance does not support this yet");
    const tree = this.c().store;
    const ids = nodeIds.filter((id) => tree.getNode(id)?.kind === "file" && (tree.getNode(id)!.attrs?.[attr] === true) !== value);
    if (!ids.length) return { outcome: "noop", notices: [], changed: [] };
    const ops = ids.map((nodeId) => ({ type: "set_attr" as const, nodeId, attr, value }));
    const r = await this.commit(ops.length === 1 ? ops[0]! : { type: "group", ops }, `${value ? "set" : "clear"} ${attr}`);
    // The disk in the system follows at once (its file manager thumbnails), not only after the next sync.
    this.onEvent({ type: "changed" });
    // Only these changed (Undo puts back just them; the others were that way already).
    return { ...r, changed: ids };
  }

  /** The instance replays rules 5 (file attributes): only then the thumbnail can be hidden per file. */
  private attrsKnown: Promise<boolean> | null = null;
  attrsAvailable(): Promise<boolean> {
    this.attrsKnown ??= getHealth(this.http?.baseUrl ?? this.platform.homeOrigin() ?? "")
      .then((h) => canWriteAttr(h.rulesVersion, "thumbHidden"))
      .catch(() => {
        this.attrsKnown = null;
        return false;
      });
    return this.attrsKnown;
  }

  /**
   * The instance replays rules 6 (favourites and the archive): only then may this device write `favorite` or
   * `archived`. An older instance refuses such an op and every older client stops at it ("update the app").
   * Reading them needs nothing: a log without them replays as before.
   */
  private attrs6Known: Promise<boolean> | null = null;
  attrs6Available(): Promise<boolean> {
    this.attrs6Known ??= getHealth(this.http?.baseUrl ?? this.platform.homeOrigin() ?? "")
      .then((h) => canWriteAttr(h.rulesVersion, "favorite"))
      .catch(() => {
        this.attrs6Known = null;
        return false;
      });
    return this.attrs6Known;
  }

  private attrAvailable(attr: NodeAttr): Promise<boolean> {
    return minRulesForAttr(attr) >= 6 ? this.attrs6Available() : this.attrsAvailable();
  }

  async trash(nodeIds: string | string[]): Promise<OpOutcome> {
    const ops = (Array.isArray(nodeIds) ? nodeIds : [nodeIds]).map((nodeId) => ({ type: "trash" as const, nodeId }));
    return this.commit(ops.length === 1 ? ops[0]! : { type: "group", ops }, "trash");
  }

  /** Restore from the trash; a node whose folder is still in the trash lands in „Recovered” (rule 4). */
  async restore(nodeIds: string[]): Promise<OpOutcome> {
    const ops = nodeIds.map((nodeId) => ({ type: "restore" as const, nodeId }));
    return this.commit(ops.length === 1 ? ops[0]! : { type: "group", ops }, "restore");
  }

  // ── the Safe (a part of the account under its own password; see metadata-client/safe.ts, safe-tree.ts) ──

  private safeTree(): SafeTree {
    const a = this.acct!;
    const pieces: SafePieces = mode.clientSnapshots
      ? { kind: "webhooks", client: this.c() as unknown as Extract<SafePieces, { kind: "webhooks" }>["client"] }
      : { kind: "instance", api: this.http! };
    return new SafeTree(new SafeStore<SafeTreeState>(this.http!, this.key!, a.accountId), { id: a.deviceId, name: a.deviceName }, { pieces });
  }

  /** Keep it open SAFE_IDLE_MS from now (every use). */
  private safeTouch() {
    const s = this.safe;
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    s.closesAt = Date.now() + SAFE_IDLE_MS;
    s.timer = setTimeout(() => this.safeClose(), SAFE_IDLE_MS);
  }

  private safeOpen(): NonNullable<AppCore["safe"]> {
    if (!this.safe) throw new Error("safe_closed");
    this.safeTouch();
    return this.safe;
  }

  /** Whether the account has a Safe and whether it is open here (nothing about what is inside). */
  async safeState(): Promise<SafeState> {
    const running = this.safeRunning.size;
    if (this.safe) return { exists: true, open: true, closesAt: this.safe.closesAt, running, usage: safeUsage(this.safe.u.state).fraction };
    const exists = await new SafeStore(this.http!, this.key!, this.acct!.accountId).exists();
    return exists ? { exists: true, open: false, running } : { exists: false, running };
  }

  /**
   * The open Safe as another device left it (polled by the UI while the Safe page is shown, and when the page
   * comes back into view). true = it changed (the UI paints it again). A Safe deleted meanwhile closes here.
   */
  async safeRefresh(): Promise<boolean> {
    const s = this.safe;
    if (!s) return false;
    try {
      const r = await new SafeStore<SafeTreeState>(this.http!, this.key!, this.acct!.accountId).refresh(s.u);
      if (!r || this.safe !== s || r.revision <= s.u.revision) return false;
      s.u = r;
      return true;
    } catch (e) {
      if (e instanceof SafeMissingError || e instanceof SafeDamagedError) {
        this.safeClose();
        return true;
      }
      return false;
    }
  }

  /** The core's Safe errors as codes the UI words (never "wrong password" for a damaged or deleted Safe). */
  private safeErr(e: unknown): unknown {
    if (e instanceof SafeBadPasswordError) return new Error("safe_bad_password");
    if (e instanceof SafeDamagedError) return new Error("safe_damaged");
    if (e instanceof SafeMissingError) return new Error("safe_missing");
    if (e instanceof SafeTooLargeError) return new Error("safe_full");
    if (e instanceof SafeFileGoneError) return new Error("safe_file_gone");
    return e;
  }

  /** A transfer of the Safe: cancelled by Close as by its own Cancel. */
  private async safeTransfer<T>(token: string, map: Map<string, AbortController>, f: (ac: AbortController) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    if (token) map.set(token, ac);
    this.safeRunning.add(ac);
    try {
      return await f(ac);
    } catch (e) {
      throw this.safeErr(e);
    } finally {
      this.safeRunning.delete(ac);
      if (token) map.delete(token);
    }
  }

  /** A new Safe (the UI asked twice for the password and for "I understand: a forgotten password opens it for nobody"). */
  async safeCreate(password: string): Promise<SafeState> {
    if (typeof password !== "string" || password.length < 8) throw new Error("safe_password_short");
    const tree = this.safeTree();
    const u = await tree.create(password);
    this.safe = { tree, u, timer: null, closesAt: 0 };
    this.safeTouch();
    this.onEvent({ type: "changed" });
    return this.safeState();
  }

  /** Open with the password; a wrong one → "safe_bad_password". Lets go of what the Safe no longer uses (background). */
  async safeUnlock(password: string): Promise<SafeState> {
    const tree = this.safeTree();
    try {
      const u = await new SafeStore<SafeTreeState>(this.http!, this.key!, this.acct!.accountId).unlock(password);
      this.safe = { tree, u, timer: null, closesAt: 0 };
    } catch (e) {
      throw this.safeErr(e);
    }
    this.safeTouch();
    void this.safeCleanup();
    // Every window / page showing the Safe paints it open (also when unlocked from elsewhere than its form).
    this.onEvent({ type: "changed" });
    return this.safeState();
  }

  /** Close: the master and every name leave memory; transfers into / out of the Safe still running are cancelled. */
  safeClose(): void {
    if (this.safe?.timer) clearTimeout(this.safe.timer);
    const was = !!this.safe;
    this.safe = null;
    for (const ac of this.safeRunning) ac.abort();
    if (was) this.onEvent({ type: "changed" });
  }

  private async safeCleanup() {
    const s = this.safe;
    if (!s) return;
    const r = await s.tree.cleanup(s.u).catch(() => null);
    if (r && this.safe === s) s.u = r.safe;
  }

  /** Children of a folder of the open Safe ("root" = its top), folders first. */
  safeList(parentId = "root"): SafeRow[] {
    const s = this.safeOpen();
    return safeChildren(s.u, parentId).map((n) => ({ id: n.id, name: n.name, kind: n.kind as "file" | "folder", size: n.content?.sizeBytes ?? null }));
  }

  /** The path of a Safe folder from its top (breadcrumbs). */
  safePath(id: string): { id: string; name: string }[] {
    const t = safeTreeOf(this.safeOpen().u);
    const out: { id: string; name: string }[] = [];
    for (let n = t.getNode(id); n && n.parentId !== null; n = t.getNode(n.parentId)) out.unshift({ id: n.id, name: n.name });
    return out;
  }

  private async safeDo<T extends { safe: import("@ddv4/metadata-client").UnlockedSafe<SafeTreeState> }>(f: (s: NonNullable<AppCore["safe"]>) => Promise<T>): Promise<T> {
    const s = this.safeOpen();
    const r = await f(s).catch((e: unknown) => {
      throw this.safeErr(e);
    });
    if (this.safe === s) s.u = r.safe;
    this.onEvent({ type: "changed" });
    return r;
  }

  async safeMkdir(name: string, parentId = "root"): Promise<string> {
    const nfc = normalizeName(name.trim());
    const bad = validateName(nfc);
    if (bad) throw new Error(`invalid_name: ${bad}`);
    return (await this.safeDo((s) => s.tree.mkdir(s.u, nfc, parentId))).nodeId;
  }

  async safeRename(id: string, name: string): Promise<void> {
    const nfc = normalizeName(name.trim());
    const bad = validateName(nfc);
    if (bad) throw new Error(`invalid_name: ${bad}`);
    await this.safeDo((s) => s.tree.rename(s.u, id, nfc));
  }

  /** Delete for good (the Safe has no trash of its own in the UI: its pieces go after 30 days). */
  async safeDelete(ids: string[]): Promise<void> {
    if (!ids.length) return;
    await this.safeDo((s) => s.tree.commit(s.u, { type: "group", ops: ids.flatMap((nodeId) => [{ type: "trash" as const, nodeId }, { type: "purge" as const, nodeId }]) }));
  }

  async safeUpload(file: Blob, name: string, parentId = "root", token = ""): Promise<{ nodeId: string }> {
    let last = 0;
    return this.safeTransfer(token, this.uploads, async (ac) => {
      const source = blobSource(file);
      const taken = await takenOf(source, name, (file as File).lastModified || undefined);
      const r = await this.safeDo((s) =>
        s.tree.upload(s.u, this.c(), source, name, parentId, {
          signal: ac.signal,
          takenAt: taken,
          onProgress: (done, total, stages) => {
            this.safeTouch();
            const t = Date.now();
            if (done > 0 && done < total && t - last < 100) return;
            last = t;
            this.onEvent({ type: "upload-progress", token, done, total, stages });
          },
        }),
      );
      return { nodeId: r.nodeId };
    });
  }

  /** Desktop: a file from disk into the Safe (the window cannot hand a Blob to the agent). */
  async safeUploadPath(path: string, parentId = "root", token = ""): Promise<{ nodeId: string }> {
    if (typeof path !== "string" || !path) throw new Error("bad arguments");
    const src = await this.disk().openSource(path);
    return this.safeTransfer(token, this.uploads, async (ac) => {
      try {
      const taken = await takenOf(src, src.name, Math.floor(src.mtimeMs) || undefined);
      const r = await this.safeDo((s) =>
        s.tree.upload(s.u, this.c(), src, src.name, parentId, {
          signal: ac.signal,
          takenAt: taken,
          onProgress: (done, total, stages) => (this.safeTouch(), this.onEvent({ type: "upload-progress", token, done, total, stages, name: src.name })),
        }),
      );
      return { nodeId: r.nodeId };
      } finally {
        await src.close();
      }
    });
  }

  async safeDownload(id: string, token = ""): Promise<Blob> {
    const s = this.safeOpen();
    const parts: Uint8Array[] = [];
    let last = 0;
    await this.safeTransfer(token, this.downloads, (ac) =>
      s.tree.download(s.u, this.c(), id, { write: async (d) => void parts.push(new Uint8Array(d)) }, {
        signal: ac.signal,
        onProgress: (done, total) => {
          this.safeTouch();
          const t = Date.now();
          if (done > 0 && done < total && t - last < 100) return;
          last = t;
          this.onEvent({ type: "download-progress", token, done, total });
        },
      }),
    );
    const n = safeTreeOf(s.u).getNode(id);
    return new Blob(parts as BlobPart[], { type: n ? mimeOf(n.name) : "" });
  }

  /** What a move into the Safe takes: bytes sent again, files, and files of the account's trash inside (deleted with the folder). */
  safeMovePlan(ids: string[]): SafeMovePlan {
    return SafeTree.moveInPlan(this.c().store, ids);
  }

  /** How many bytes a move would send again (the UI says so before it starts). */
  safeMoveSize(ids: string[], into: boolean): number {
    let bytes = 0;
    const t = into ? this.c().store : safeTreeOf(this.safeOpen().u);
    const walk = (id: string) => {
      const n = t.getNode(id);
      if (!n || n.trashed) return;
      if (n.kind === "file") bytes += n.content?.sizeBytes ?? 0;
      else for (const c of t.childIds(id)) walk(c);
    };
    ids.forEach(walk);
    return bytes;
  }

  /** Files / folders of the account into the Safe (sent again under new keys; the account's copies deleted for good). */
  async safeMoveIn(ids: string[], safeParentId = "root", token = ""): Promise<{ files: number; bytes: number }> {
    return this.safeTransfer(token, this.uploads, async (ac) => {
      const r = await this.safeDo((s) => s.tree.moveIn(s.u, this.c(), ids, safeParentId, { signal: ac.signal, onProgress: (done, total, file) => (this.safeTouch(), this.onEvent({ type: "upload-progress", token, done, total, name: file })) }));
      this.version++;
      void this.snapshotSoon();
      if (!mode.clientSnapshots) void this.gc?.run(false).catch(() => {});
      return { files: r.files, bytes: r.bytes };
    });
  }

  /** Out of the Safe into a folder of the Drive or the Gallery (sent again; the Safe's copies let go). */
  async safeMoveOut(ids: string[], parentId: string, token = ""): Promise<{ files: number; bytes: number }> {
    return this.safeTransfer(token, this.uploads, async (ac) => {
      const r = await this.safeDo((s) => s.tree.moveOut(s.u, this.c(), ids, parentId, { signal: ac.signal, onProgress: (done, total, file) => (this.safeTouch(), this.onEvent({ type: "upload-progress", token, done, total, name: file })) }));
      this.version++;
      void this.snapshotSoon();
      return { files: r.files, bytes: r.bytes };
    });
  }

  /** Delete for good (Q3: what another device changed unseen stays in the trash, 30 days again). */
  async purge(nodeIds: string[]): Promise<OpOutcome> {
    if (!nodeIds.length) return { outcome: "noop", notices: [] };
    const r = await this.commit(trashCleanupOp(nodeIds), "purge");
    void this.snapshotSoon();
    // e2ee/plain: tell the instance what was released (its background cleanup waits 30 days).
    if (!mode.clientSnapshots) void this.gc?.run(false).catch(() => {});
    return r;
  }

  async emptyTrash(): Promise<OpOutcome> {
    return this.purge(this.trashList().map((x) => x.id));
  }

  /**
   * The trash: nodes trashed on their own whose folder is not in the trash (purging the folder
   * covers the rest), newest first, with the day they go for good (30 days).
   */
  trashList(): TrashRow[] {
    const s = this.c().store;
    const own = this.store instanceof SqlIndexStore ? this.store.trashedNodes() : [...s.allNodes()].filter((n) => n.trashed);
    const out: TrashRow[] = [];
    for (const n of own) {
      if (!n.trashed || n.parentId === null || inTrash(s, n.parentId)) continue;
      const from = pathOf(s, n.parentId);
      out.push({
        id: n.id,
        name: n.name,
        kind: n.kind as "file" | "folder",
        size: n.content?.sizeBytes ?? null,
        trashedAt: n.trashed.at,
        purgeAt: n.trashed.at + TRASH_RETENTION_MS,
        from: from === null ? null : from,
        fromRecovered: this.underRecovered(n.parentId),
        space: spaceOf(s, n.id),
      });
    }
    return out.sort((a, b) => b.trashedAt - a.trashedAt || (a.id < b.id ? -1 : 1));
  }

  private underRecovered(id: string): boolean {
    let cur = this.c().store.getNode(id);
    for (let i = 0; cur && i < 4096; i++) {
      if (cur.parentId === null) return cur.id === RECOVERED_ID;
      cur = this.c().store.getNode(cur.parentId);
    }
    return false;
  }

  /** Number of items in „Recovered” (the sidebar shows the folder only when it has something). */
  recoveredCount(): number {
    const s = this.store;
    if (s instanceof SqlIndexStore) return s.countChildren(RECOVERED_ID, !this.showUnavailable);
    let n = 0;
    for (const id of this.c().store.childIds(RECOVERED_ID)) if (!this.c().store.getNode(id)?.trashed) n++;
    return n;
  }

  /** Move to… picker: live sub-folders of a folder. */
  subfolders(parentId = ROOT_ID): { id: string; name: string }[] {
    const s = this.store;
    if (s instanceof SqlIndexStore) return s.childFolders(parentId);
    const out: { id: string; name: string; k: string }[] = [];
    for (const id of this.c().store.childIds(parentId)) {
      const n = this.c().store.getNode(id);
      if (n && !n.trashed && n.kind === "folder") out.push({ id, name: n.name, k: nameKey(n.name) });
    }
    return out.sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : a.id < b.id ? -1 : 1)).map(({ k: _k, ...x }) => x);
  }

  // ── devices ────────────────────────────────────────────────────────

  /** Pair a new device that shows `code`. Returns the 6-digit code to compare. */
  async pairAccept(code: string) {
    const a = this.acct!;
    const http = this.http!;
    const t = code.trim();
    // The QR holds a link (…/#pair=ddn-pair1:…); accept both forms.
    const offer = t.includes("#pair=") ? decodeURIComponent(t.slice(t.indexOf("#pair=") + 6)) : t;
    return acceptPairing(offer, { accountId: a.accountId, accountKey: a.accountKey, fromDevice: a.deviceName }, (pub) => http.addPairedDevice(pub), http.pairingMailbox());
  }

  /** New device, step 1: offer to show as QR/text. The QR carries a link that opens the app on the other device. */
  async pairStart(serverUrl: string, deviceName: string): Promise<{ offer: string; link: string }> {
    const dk = await generateDeviceKey(this.platform.extractableDeviceKey);
    const p = await startPairing(dk.publicKey);
    this.pending = { p, serverUrl, deviceName, dk };
    return { offer: p.offer, link: `${serverUrl.replace(/\/$/, "")}/#pair=${p.offer}` };
  }

  /** New device, step 2 (poll every ~2 s): null until the other device answered, then the SAS to compare. */
  async pairPoll(): Promise<{ sas: string } | null> {
    const pd = this.pending;
    if (!pd) throw new Error("no pairing in progress");
    if (pd.result) return { sas: pd.result.sas };
    const r = await pd.p.complete(new HttpPairingMailbox(pd.serverUrl, null));
    if (!r) return null;
    const c = await getChallenge(pd.serverUrl);
    pd.result = {
      serverUrl: pd.serverUrl,
      instanceId: c.instanceId,
      accountId: r.bundle.accountId,
      deviceId: r.bundle.deviceCredential.deviceId,
      deviceName: pd.deviceName,
      accountKey: r.bundle.accountKey,
      devicePublicKey: pd.dk.publicKey,
      devicePrivateKey: pd.dk.privateKey,
      // The account already has a confirmed kit (first device); this one can show it any time.
      kitSavedAt: Date.now(),
      kitFormat: mode.kitVersion,
      sas: r.sas,
    };
    return { sas: r.sas };
  }

  /** New device, step 3: the user confirmed the codes match. */
  async pairConfirm(): Promise<void> {
    const r = this.pending?.result;
    if (!r) throw new Error("pairing not finished");
    const { sas: _sas, ...acct } = r;
    await this.platform.keys.save(acct);
    this.pending = null;
  }

  pairCancel(): void {
    this.pending = null;
  }

  // ── account settings shared by the devices (every mode) ──

  private settingsStore: AccountSettingsStore | null = null;
  private settings(): AccountSettingsStore {
    if (!this.settingsStore) this.settingsStore = new AccountSettingsStore(this.http!, this.key!, this.acct!.accountId);
    return this.settingsStore;
  }

  /** The AI endpoint of the account (used by the phones that describe photos); the key is not returned. */
  async aiSettings(): Promise<{ url: string; model: string; hasKey: boolean } | null | "unsupported"> {
    // An older instance without account settings (404): the section says so instead of failing.
    const v = await this.settings().load().catch((e: unknown) => {
      if (/\b404\b|not_found/.test(String((e as Error)?.message ?? e))) return "unsupported" as const;
      throw e;
    });
    if (v === "unsupported") return v;
    return v.ai ? { url: v.ai.url, model: v.ai.model, hasKey: !!v.ai.key } : null;
  }

  /** Store the AI endpoint (null = remove). An empty key keeps the stored one. */
  async setAiSettings(ai: { url: string; key: string; model: string } | null): Promise<void> {
    await this.settings().update((v) => {
      const { ai: old, ...rest } = v;
      return ai ? { ...rest, ai: { url: ai.url, model: ai.model, key: ai.key || old?.key || "" } } : (rest as typeof v);
    });
  }

  // ── optional password-protected account key ──

  async passwordKeyStatus() {
    return this.http!.passwordKeyStatus();
  }

  /** Turn on or change: the key is sealed here with Argon2id(password); the server gets only the result. */
  async setPasswordKey(login: string, password: string) {
    const a = this.acct!;
    return this.http!.setPasswordKey(await protectAccountKey(this.key!, a.accountId, login, password));
  }

  async removePasswordKey() {
    await this.http!.removePasswordKey();
    return this.http!.passwordKeyStatus();
  }

  passwordStrength(pw: string) {
    return passwordStrength(pw);
  }

  /** New device: login + password -> account key opened here -> device registered with the rescue key. */
  async joinWithPassword(serverUrl: string, login: string, password: string, deviceName: string): Promise<void> {
    const dk = await generateDeviceKey(this.platform.extractableDeviceKey);
    const r = await signInWithPassword(serverUrl, login, password, dk, undefined, (stage) => this.onEvent({ type: "auth-stage", stage }));
    await this.platform.keys.save({
      serverUrl,
      instanceId: r.instanceId,
      accountId: r.accountId,
      deviceId: r.deviceId,
      deviceName,
      accountKey: r.key.rawB64,
      devicePublicKey: dk.publicKey,
      devicePrivateKey: dk.privateKey,
      // The account already confirmed its rescue kit on the first device (that device reminds about an old one).
      kitSavedAt: Date.now(),
      kitFormat: mode.kitVersion,
    });
  }

  /** New device from the rescue kit: registers this device with the rescue key. */
  async joinWithKit(serverUrl: string, kitText: string, deviceName: string): Promise<void> {
    const { kit, key } = readKit(kitText);
    const dk = await generateDeviceKey(this.platform.extractableDeviceKey);
    this.onEvent({ type: "auth-stage", stage: "device" });
    const { deviceId, instanceId } = await rescueRegisterDevice(serverUrl, key, kit.accountId, dk);
    await this.platform.keys.save({
      serverUrl,
      instanceId,
      accountId: kit.accountId,
      deviceId,
      deviceName,
      accountKey: kit.key,
      devicePublicKey: dk.publicKey,
      devicePrivateKey: dk.privateKey,
      kitSavedAt: Date.now(),
      // The kit just used: an old format here is worth the reminder.
      kitFormat: kit.format ?? mode.kitVersion,
    });
  }

  /** Devices with their names (sealed with the account key; the server cannot read them) and kind (API keys). */
  async devices() {
    const list = await this.http!.listDevices();
    const a = this.acct!;
    return Promise.all(
      list.map(async (d) => {
        const info = await openDeviceInfo(this.key!, a.accountId, d.deviceId, d.nameSealed);
        return {
          deviceId: d.deviceId,
          createdAt: d.createdAt,
          addedBy: d.addedBy ?? null,
          lastSeenAt: d.lastSeenAt ?? null,
          name: info?.name ?? null,
          kind: info?.kind ?? "device",
          me: d.deviceId === a.deviceId,
        };
      }),
    );
  }

  /**
   * New API key (a device of this account for scripts, the command line, a local service), registered
   * and named by this device. The text is the only copy of its secret: shown once, never stored here.
   */
  async createApiKey(name: string): Promise<{ text: string; deviceId: string }> {
    const a = this.acct!;
    return createApiKey(this.http!, { server: a.serverUrl, instanceId: a.instanceId, accountId: a.accountId, key: this.key! }, name);
  }

  async renameDevice(deviceId: string, name: string) {
    const a = this.acct!;
    await this.http!.setDeviceName(deviceId, await sealDeviceName(this.key!, a.accountId, deviceId, name));
    if (deviceId === a.deviceId) {
      a.deviceName = name;
      await this.platform.keys.save(a);
    }
  }

  private async ensureOwnName() {
    const a = this.acct!;
    const me = (await this.http!.listDevices()).find((d) => d.deviceId === a.deviceId);
    if (me && !me.nameSealed) await this.renameDevice(a.deviceId, a.deviceName);
  }

  async revokeDevice(id: string) {
    await this.http!.revokeDevice(id);
  }

  // ── rescue kit + snapshots ────────────────────────────

  /** The rescue kit text (secret): metadata only = key + pointer webhook + message; e2ee/plain = key + instance. */
  async rescueKit(): Promise<{ kit: string; accountId: string }> {
    const kit = await mode.rescueKit(this.ctx!, this.c());
    this.startSnapshots();
    void this.snapshotSoon(true);
    return { kit, accountId: this.acct!.accountId };
  }

  async confirmKitSaved() {
    const a = this.acct!;
    a.kitSavedAt = Date.now();
    a.kitFormat = mode.kitVersion;
    await this.platform.keys.save(a);
  }

  /**
   * Ask (once per device) to save a new rescue kit: the kit confirmed here is of an older format that may
   * not restore the whole account (metadata only: kit 1 names one webhook, the account has more channels).
   * Marks the question as asked when it returns true.
   */
  async kitReminder(): Promise<boolean> {
    const a = this.acct;
    if (!a?.kitSavedAt || a.kitNudgedAt || !mode.kitOutdated || !this.ctx) return false;
    if ((a.kitFormat ?? 0) >= (mode.kitVersion ?? 0)) return false;
    if (!(await mode.kitOutdated(this.ctx, a.kitFormat).catch(() => false))) return false;
    a.kitNudgedAt = Date.now();
    await this.platform.keys.save(a);
    return true;
  }

  private startSnapshots() {
    // e2ee/plain: the instance writes snapshots in the background (no tab needed).
    if (this.snapTimer || !this.client || !mode.clientSnapshots) return;
    this.snapTimer = setInterval(() => void this.snapshotSoon(), SNAPSHOT_TICK_MS);
  }

  /** One scheduler tick (main tab only, metadata only; writes on the usual schedule, or now if forced). */
  async snapshotSoon(force = false) {
    if (!this.leader || !this.client || !mode.snapshotTick) return null;
    try {
      const r = await mode.snapshotTick(this.ctx!, this.client, force);
      if (r && r.kind !== "none") this.lastSnapshot = { at: Date.now(), kind: r.kind, written: r.written };
      return r;
    } catch {
      return null;
    }
  }

  // ── sharing ─────────────────────────────────────────────────

  async shareFile(nodeId: string, origin: string): Promise<{ link: string; shareId: string }> {
    if (this.unavailableInfo(nodeId)) throw new Error("file_unavailable");
    const c = this.c();
    const n = c.store.getNode(nodeId);
    if (!n || n.kind !== "file" || !n.content) throw new Error("not a file");
    const prep = await prepareShareWith(
      { loadManifest: (ref) => c.loadManifest(ref), attachments: () => mode.shareAttachments(this.ctx!, c, n.content!.manifestRef) },
      n.content.manifestRef,
      { name: n.name, size: n.content.sizeBytes, sha256: n.content.plaintextSha256 ?? "", mime: mimeOf(n.name) },
    );
    const note = toBase64(await sealJson(await this.key!.subkey("share-note"), { name: n.name, nodeId }, `ddn-share-note-v1|${this.acct!.accountId}`));
    const { shareId } = await this.http!.createShare({ attachments: prep.attachments, meta: prep.meta, ownerNote: note });
    return { shareId, link: shareLink(origin, shareId, prep.fileKey) };
  }

  async shares() {
    const list = await this.http!.listShares();
    const k = await this.key!.subkey("share-note");
    return Promise.all(
      list.map(async (s) => {
        let name: string | null = null;
        try {
          name = (await unsealJson<{ name: string }>(k, fromBase64(s.ownerNote), `ddn-share-note-v1|${this.acct!.accountId}`)).name;
        } catch {
          /* damaged note: show without a name */
        }
        return { shareId: s.shareId, createdAt: s.createdAt, revoked: s.revoked, name };
      }),
    );
  }

  async revokeShare(shareId: string) {
    await this.http!.revokeShare(shareId);
  }

  /** Recipient (no account needed): metadata of a shared file. */
  async shareOpen(serverUrl: string, shareId: string, keyB64u: string) {
    const fetchVia: typeof fetch = (input, init) => fetch(String(input), init);
    let k = keyB64u.replace(/-/g, "+").replace(/_/g, "/");
    while (k.length % 4) k += "=";
    const opened = await openShare(serverUrl, shareId, k, fetchVia);
    this.shared = { opened };
    return opened.meta;
  }

  /** Recipient: download and verify (SHA-256) the shared file. */
  async shareDownload(): Promise<Blob> {
    const s = this.shared;
    if (!s) throw new Error("no share open");
    const parts: Uint8Array[] = [];
    let last = 0;
    await s.opened.download({ write: async (d) => void parts.push(new Uint8Array(d)) }, (done, total) => {
      const t = Date.now();
      if (done < total && t - last < 100) return;
      last = t;
      this.onEvent({ type: "share-progress", done, total });
    });
    return new Blob(parts as BlobPart[], { type: s.opened.meta.mime ?? "" });
  }

  /** Set by close(): late notifications find the index closed and are dropped. */
  private closed = false;
  close() {
    this.closed = true;
    this.safeClose();
    void this.tlogStore?.stop();
    this.sub?.close();
    if (this.snapTimer) clearInterval(this.snapTimer);
    if (this.gcTimer) clearTimeout(this.gcTimer);
    if (this.unavailTimer) clearInterval(this.unavailTimer);
  }
}

/** A Map that keeps its `max` newest entries (by insertion / last set). */
class LruMap<K, V> extends Map<K, V> {
  constructor(private readonly max: number) {
    super();
  }
  override get(k: K): V | undefined {
    const v = super.get(k);
    if (v !== undefined) {
      super.delete(k);
      super.set(k, v);
    }
    return v;
  }
  override set(k: K, v: V): this {
    super.delete(k);
    super.set(k, v);
    while (this.size > this.max) super.delete(this.keys().next().value as K);
    return this;
  }
}

/**
 * Reads a pasted rescue kit. A damaged or cut code fails deep in base64/JSON parsing; the UI gets a code
 * it can explain instead ("bad_kit", or "kit_other_instance" for a kit of the other kind of instance).
 */
function readKit(kitText: string): { kit: ReturnType<typeof mode.decodeKit>; key: ReturnType<typeof accountKeyFromB64> } {
  try {
    const kit = mode.decodeKit(kitText);
    return { kit, key: accountKeyFromB64(kit.key) };
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    // Only the code goes up: the parser's text may quote pieces of the pasted (secret) kit.
    throw new Error(/kit of an? (e2ee\/plain|metadata-only) instance/.test(m) ? "kit_other_instance" : "bad_kit");
  }
}
