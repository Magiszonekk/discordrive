// Reading ranges of files for a disk that players and media servers read from (a FUSE mount, a sync root):
// many small reads, in order or jumping about, from several programs at once.
//
// What it adds to `readVersionRange` (which fetches the fragments of one request and forgets them):
//   - one fetch per fragment at a time: a fragment wanted by three readers (or by a reader and the read-ahead)
//     is fetched once, the others wait for it;
//   - a limit on fragments in flight for the whole disk, with a priority queue: a fragment a reader waits for
//     goes before any read-ahead, so a deep read-ahead never makes a seek wait behind it;
//   - read-ahead that adapts: it starts at one fragment, doubles (up to a limit) only when a sequential reader
//     had to wait for a fragment that was not there yet, and drops back to one with every seek; the fragments
//     it had queued but not started are dropped, the started ones are stopped when nobody waits for them;
//   - fresh links for the fragments ahead are asked for in advance (the same hint a download gives), so a
//     fragment's fetch waits for the CDN only, not for the message GET;
//   - the reads carry the version's upload ID, so the transfer log sees them.
// Every fragment is checked against its ciphertext hash and authenticated by AES-GCM, as everywhere.
import { AbortedError, type BlobStore } from "./blob-store.js";
import { decryptFragment, sha256Hex, type FileKey } from "./file-crypto.js";
import type { ChunkManifest } from "@ddv4/sync-core";
import type { Placement } from "./types.js";

export interface FragmentReaderSource {
  loadManifest(ref: string): Promise<{ manifest: ChunkManifest; key: FileKey }>;
  blobs: BlobStore;
}

export interface FragmentReaderOptions {
  /** Fragments in flight at most, for the whole reader (default 8). */
  parallel?: number;
  /** Fragments read ahead at most, per file (default 4; 0 = none). */
  readAheadMax?: number;
  /** True on a metered connection: no read-ahead then. */
  metered?: () => boolean;
}

export interface ReadVersion {
  versionId: string;
  sizeBytes: number;
  manifestRef: string;
  uploadId?: string;
}

/** Who waits for a fragment: a reader (0) goes before the read-ahead (1), which goes before an idle stream's leftovers (2). */
type Prio = 0 | 1 | 2;

interface Entry {
  prio: Prio;
  /** Readers waiting for it now. */
  waiters: number;
  ac: AbortController;
  /** In the queue for a slot (false: a slot is held or the fetch ended). */
  queued: boolean;
  grant: (() => void) | null;
  fail: ((e: unknown) => void) | null;
  version: string;
  index: number;
  promise: Promise<Uint8Array>;
}

/** One sequential reader of a file (a file can have several: a player and a scan, two players). */
interface Stream {
  /** The last fragment its previous read ended in. */
  last: number;
  depth: number;
  /** The fragments it asked ahead for. */
  ahead: Set<number>;
  at: number;
}

const MAX_STREAMS = 4;
/** A stream not read from for this long has its read-ahead nobody waits for dropped. */
const IDLE_MS = 3000;

export class FragmentReader {
  parallel: number;
  readAheadMax: number;
  private readonly metered: () => boolean;
  private readonly inflight = new Map<string, Entry>();
  private readonly queue: Entry[] = [];
  private active = 0;
  private readonly streams = new Map<string, Stream[]>();
  /** Counters for tests and the log: fetches started, fetches dropped before they ended, links asked ahead. */
  readonly stats = { fetched: 0, dropped: 0, linksAhead: 0 };

  constructor(
    private readonly c: FragmentReaderSource,
    o: FragmentReaderOptions = {},
  ) {
    this.parallel = Math.max(1, Math.round(o.parallel ?? 8));
    this.readAheadMax = Math.max(0, Math.round(o.readAheadMax ?? 4));
    this.metered = o.metered ?? (() => false);
  }

  setLimits(o: { parallel?: number; readAheadMax?: number }) {
    if (o.parallel !== undefined) this.parallel = Math.max(1, Math.min(64, Math.round(o.parallel)));
    if (o.readAheadMax !== undefined) this.readAheadMax = Math.max(0, Math.min(32, Math.round(o.readAheadMax)));
    this.pump();
  }

  /** Bytes [start, end] (inclusive) of a version, through `cache` (decrypted fragments). */
  async read(v: ReadVersion, start: number, end: number, cache: Map<string, Uint8Array>): Promise<{ data: Uint8Array; size: number; start: number; end: number }> {
    const size = v.sizeBytes;
    if (size === 0) return { data: new Uint8Array(0), size, start: 0, end: -1 };
    if (!(start >= 0 && start < size)) throw new RangeError(`range start ${start} outside 0..${size - 1}`);
    end = Math.min(end, size - 1);
    if (end < start) throw new RangeError("empty range");
    const { manifest, key } = await this.c.loadManifest(v.manifestRef);
    const cs = manifest.chunkSizeBytes;
    const chunks = [...manifest.chunks].sort((a, b) => a.index - b.index);
    const first = Math.floor(start / cs);
    const last = Math.floor(end / cs);
    const out = new Uint8Array(end - start + 1);

    // What the fragments are: from the cache, or a fetch (joined when one is on its way).
    const need = new Map<number, Uint8Array | Entry>();
    let waited = false;
    for (let i = first; i <= last; i++) {
      const hit = cache.get(`${v.versionId}:${i}`);
      if (hit) need.set(i, hit);
      else {
        waited = true;
        need.set(i, this.ensure(v, chunks, key, i, 0, cache));
      }
    }

    // Read-ahead follows the reader. A read continues the stream it picks up where (reads of one player reach us
    // out of order by up to a fragment when a mount serves them side by side); else it is a new stream (a seek,
    // or another reader of the same file): the others are not touched at once, their read-ahead only goes behind
    // everything else and is dropped when they stay idle.
    const now = Date.now();
    const list = (this.streams.get(v.versionId) ?? []).filter((x) => {
      if (now - x.at <= IDLE_MS) return true;
      this.drop(v.versionId, x.ahead, 0, -1);
      return false;
    });
    let stream = list.find((x) => first >= x.last - 1 && first <= x.last + 1);
    const sequential = !!stream;
    if (!stream) {
      for (const o of list) for (const k of o.ahead) this.demote(v.versionId, k);
      stream = { last, depth: 1, ahead: new Set(), at: now };
      list.push(stream);
      while (list.length > MAX_STREAMS) {
        const old = list.shift()!;
        this.drop(v.versionId, old.ahead, first, last);
      }
    } else if (waited) stream.depth = Math.min(Math.max(1, stream.depth * 2), Math.max(1, this.readAheadMax));
    stream.last = Math.max(stream.last, last);
    stream.at = now;
    this.streams.delete(v.versionId);
    this.streams.set(v.versionId, list);
    while (this.streams.size > 64) this.streams.delete(this.streams.keys().next().value!);
    const depth = this.metered() ? 0 : Math.min(stream.depth, this.readAheadMax);
    // The links of the fragments ahead are asked for now (metadata only: cheap, and the fetch then waits for
    // the CDN alone); the fragments themselves only once this read's own have arrived (below), so a start does
    // not share a narrow line with its own read-ahead.
    if (depth > 0 && sequential) this.linksAhead(v, chunks, last + 1, depth + 4);

    // Wait for the fragments the reader needs (they are fetched side by side).
    const parts = await Promise.all(
      [...need].map(async ([i, x]) => {
        if (x instanceof Uint8Array) return [i, x] as const;
        x.waiters++;
        try {
          return [i, await x.promise] as const;
        } finally {
          x.waiters--;
        }
      }),
    );
    if (depth > 0) {
      for (let i = last + 1; i <= Math.min(last + depth, chunks.length - 1); i++) {
        if (cache.has(`${v.versionId}:${i}`)) continue;
        stream.ahead.add(i);
        this.ensure(v, chunks, key, i, 1, cache);
      }
    }
    for (const [i, pt] of parts) {
      const from = Math.max(start, i * cs) - i * cs;
      const to = Math.min(end, i * cs + pt.byteLength - 1) - i * cs;
      out.set(pt.subarray(from, to + 1), Math.max(start, i * cs) - start);
    }
    return { data: out, size, start, end };
  }

  /** Ask for these fragments in the background (read-ahead priority): a pin, a scan, a test. */
  prefetch(v: ReadVersion, indices: number[], cache: Map<string, Uint8Array>): Promise<void> {
    return this.c.loadManifest(v.manifestRef).then(({ manifest, key }) => {
      const chunks = [...manifest.chunks].sort((a, b) => a.index - b.index);
      for (const i of indices) if (i >= 0 && i < chunks.length && !cache.has(`${v.versionId}:${i}`)) this.ensure(v, chunks, key, i, 1, cache);
    });
  }

  /** Like prefetch, and waits until every one of them is in `cache` (or failed: the first error is thrown). */
  async fetchAll(v: ReadVersion, indices: number[], cache: Map<string, Uint8Array>): Promise<void> {
    const { manifest, key } = await this.c.loadManifest(v.manifestRef);
    const chunks = [...manifest.chunks].sort((a, b) => a.index - b.index);
    const es: Entry[] = [];
    for (const i of indices) if (i >= 0 && i < chunks.length && !cache.has(`${v.versionId}:${i}`)) es.push(this.ensure(v, chunks, key, i, 1, cache));
    await Promise.all(es.map((e) => e.promise));
  }

  /** Fragments being fetched or waiting for a slot. */
  get pending(): number {
    return this.inflight.size;
  }

  private linksAhead(v: ReadVersion, chunks: ChunkManifest["chunks"], from: number, n: number) {
    const ps = chunks
      .slice(from, from + n)
      .map((ch) => ch.placements?.[0] as Placement | undefined)
      .filter((p): p is Placement => !!p);
    if (!ps.length) return;
    this.stats.linksAhead += ps.length;
    void this.c.blobs.prefetch?.(ps, { x: v.uploadId, first: from }).catch(() => {});
  }

  /** The fetch of one fragment: the one on its way (a reader joining raises it to reader priority), or a new one. */
  private ensure(v: ReadVersion, chunks: ChunkManifest["chunks"], key: FileKey, i: number, prio: Prio, cache: Map<string, Uint8Array>): Entry {
    const k = `${v.versionId}:${i}`;
    const have = this.inflight.get(k);
    if (have) {
      if (prio < have.prio) {
        have.prio = prio;
        // (Queued: it now goes ahead of what was queued after it at a lower priority: pump picks by priority.)
      }
      return have;
    }
    const ch = chunks[i];
    const e = { prio, waiters: 0, ac: new AbortController(), queued: true, grant: null, fail: null, version: v.versionId, index: i } as unknown as Entry;
    e.promise = new Promise<Uint8Array>((resolve, reject) => {
      e.fail = reject;
      e.grant = () => {
        e.queued = false;
        void this.fetchOne(v, ch, key, i, e, cache).then(resolve, reject);
      };
    });
    // A read-ahead nobody waits for must not end as an unhandled rejection.
    e.promise.catch(() => {});
    this.inflight.set(k, e);
    this.queue.push(e);
    this.pump();
    return e;
  }

  private async fetchOne(v: ReadVersion, ch: ChunkManifest["chunks"][number] | undefined, key: FileKey, i: number, e: Entry, cache: Map<string, Uint8Array>): Promise<Uint8Array> {
    this.active++;
    this.stats.fetched++;
    try {
      if (!ch || ch.index !== i) throw new Error(`manifest has no chunk ${i}`);
      const ct = await this.c.blobs.get(ch.placements![0] as Placement, e.ac.signal, { x: v.uploadId, i });
      if (ch.ciphertextHash && (await sha256Hex(ct)) !== ch.ciphertextHash) throw new Error(`chunk ${i}: ciphertext hash mismatch`);
      const pt = await decryptFragment(key, ct);
      cache.set(`${v.versionId}:${i}`, pt);
      return pt;
    } finally {
      this.active--;
      if (this.inflight.get(`${v.versionId}:${i}`) === e) this.inflight.delete(`${v.versionId}:${i}`);
      this.pump();
    }
  }

  /** Free slots go to the entries waiting longest within the highest priority. */
  private pump() {
    while (this.active < this.parallel && this.queue.length) {
      let best = 0;
      for (let n = 1; n < this.queue.length; n++) if (this.queue[n]!.prio < this.queue[best]!.prio) best = n;
      const e = this.queue.splice(best, 1)[0]!;
      // (fetchOne counts itself in `active` before its first await.)
      e.grant!();
    }
  }

  /** A stream went quiet or was pushed out: its read-ahead nobody waits for is dropped (queued: removed; started: stopped). */
  private drop(version: string, ahead: Set<number>, keepFrom: number, keepTo: number) {
    for (const idx of ahead) {
      if (idx >= keepFrom && idx <= keepTo + 1) continue;
      const k = `${version}:${idx}`;
      const e = this.inflight.get(k);
      if (!e || e.prio === 0 || e.waiters > 0) continue;
      this.inflight.delete(k);
      this.stats.dropped++;
      if (e.queued) {
        const n = this.queue.indexOf(e);
        if (n >= 0) this.queue.splice(n, 1);
        e.queued = false;
        e.fail?.(new AbortedError());
      } else e.ac.abort();
    }
    ahead.clear();
  }

  /** The read-ahead of a stream a new read left behind: still fetched, but after everything else. */
  private demote(version: string, idx: number) {
    const e = this.inflight.get(`${version}:${idx}`);
    if (e && e.prio === 1 && e.waiters === 0) e.prio = 2;
  }
}
