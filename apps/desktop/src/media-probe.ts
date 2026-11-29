// Which fragments of a media file are worth keeping on this computer past the cache's LRU, found from the
// first 64 KiB of the file (the manifest carries them: no fragment is downloaded to decide):
//   - the start: the first fragment (the header; a player begins here);
//   - the index a player needs before it can seek, when it is not in the first fragment: the `moov` box of an MP4/MOV
//     that follows its `mdat` (the camera and most releases), the `Cues` of a Matroska/WebM file (listed in its
//     SeekHead), and for Matroska the fragments up to the first Cluster (fonts and other attachments often come
//     before it and the player reads them all before the first frame).
// Pure functions: bytes and sizes in, fragment indices out.

/** Fragments at the start to keep, at most (fonts attached to a Matroska file can fill several). */
export const MAX_START_FRAGMENTS = 3;
/** Fragments at the end (the index) to keep, at most; an index spread over more is not worth keeping. */
export const MAX_TAIL_FRAGMENTS = 3;

export interface PinPlan {
  /** What the file looks like to the probe (for logs and tests). */
  kind: "mp4" | "mkv" | "other";
  /** Fragment indices to keep, ascending, unique. Always contains 0 for a file with fragments. */
  fragments: number[];
}

const u32 = (b: Uint8Array, at: number) => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
const u64 = (b: Uint8Array, at: number) => u32(b, at) * 2 ** 32 + u32(b, at + 4);
const tag = (b: Uint8Array, at: number) => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);

/** Fragment index holding byte `offset`, or null when it is outside the file. */
function fragmentAt(offset: number, size: number, cs: number): number | null {
  return offset >= 0 && offset < size ? Math.floor(offset / cs) : null;
}

function uniqueSorted(xs: (number | null)[], count: number): number[] {
  return [...new Set(xs.filter((x): x is number => x !== null && x >= 0 && x < count))].sort((a, b) => a - b);
}

/**
 * The fragments to keep for a file of `size` bytes in fragments of `cs` bytes, from its first bytes `head`.
 * An unknown or unreadable layout keeps the first fragment only.
 */
export function planPins(head: Uint8Array | null, size: number, cs: number): PinPlan {
  const count = Math.max(1, Math.ceil(size / cs));
  const start = [0];
  if (!head || head.length < 12 || size <= 0 || cs <= 0) return { kind: "other", fragments: start };
  try {
    if (tag(head, 4) === "ftyp") return mp4(head, size, cs, count);
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return mkv(head, size, cs, count);
  } catch {
    /* a layout that does not parse: the start only */
  }
  return { kind: "other", fragments: start };
}

/** ISO base media file: the boxes at the top level, as far as the head shows them. */
function mp4(head: Uint8Array, size: number, cs: number, count: number): PinPlan {
  let pos = 0;
  let moovAt: number | null = null;
  let moovInHead = false;
  while (pos + 8 <= head.length) {
    let boxSize = u32(head, pos);
    const type = tag(head, pos + 4);
    if (boxSize === 1) {
      if (pos + 16 > head.length) break;
      boxSize = u64(head, pos + 8);
    } else if (boxSize === 0) boxSize = size - pos; // to the end of the file
    if (boxSize < 8) break;
    if (type === "moov") {
      moovInHead = true;
      break;
    }
    const end = pos + boxSize;
    if (type === "mdat") {
      // The index follows the media data: where it ends (nothing follows when it runs to the end).
      if (end < size) moovAt = end;
      break;
    }
    pos = end;
  }
  const tail: (number | null)[] = [];
  if (!moovInHead && moovAt !== null) {
    const first = fragmentAt(moovAt, size, cs);
    if (first !== null) {
      const span = count - first;
      if (span <= MAX_TAIL_FRAGMENTS) for (let i = first; i < count; i++) tail.push(i);
    }
  }
  // moov before mdat but beyond the first fragment (a huge moov): not worth keeping, the start only.
  return { kind: "mp4", fragments: uniqueSorted([0, ...tail], count) };
}

/** EBML variable-length integer at `at`: the value, how many bytes it took, whether it is the reserved "unknown". */
function vint(b: Uint8Array, at: number, keepMarker: boolean): { v: number; n: number; unknown: boolean } | null {
  const first = b[at];
  if (first === undefined || first === 0) return null;
  let n = 1;
  while (n <= 8 && !(first & (0x80 >> (n - 1)))) n++;
  if (n > 8 || at + n > b.length) return null;
  let v = keepMarker ? first : first & (0xff >> n);
  let allOnes = (first & (0xff >> n)) === 0xff >> n;
  for (let i = 1; i < n; i++) {
    v = v * 256 + b[at + i]!;
    if (b[at + i] !== 0xff) allOnes = false;
  }
  return { v, n, unknown: !keepMarker && allOnes };
}

const ID = { segment: 0x18538067, seekHead: 0x114d9b74, seek: 0x4dbb, seekId: 0x53ab, seekPos: 0x53ac, cluster: 0x1f43b675, cues: 0x1c53bb6b };

/** Matroska / WebM: the Segment's children as far as the head shows them (SeekHead tells where Cues and Clusters are). */
function mkv(head: Uint8Array, size: number, cs: number, count: number): PinPlan {
  let pos = 0;
  // EBML header: skip it.
  const hid = vint(head, pos, true);
  if (!hid) return { kind: "mkv", fragments: [0] };
  pos += hid.n;
  const hsz = vint(head, pos, false);
  if (!hsz) return { kind: "mkv", fragments: [0] };
  pos += hsz.n + hsz.v;
  const sid = vint(head, pos, true);
  if (!sid || sid.v !== ID.segment) return { kind: "mkv", fragments: [0] };
  pos += sid.n;
  const ssz = vint(head, pos, false);
  if (!ssz) return { kind: "mkv", fragments: [0] };
  pos += ssz.n;
  const segStart = pos;
  const where = new Map<number, number>(); // element ID → position in the Segment (SeekHead)
  let firstCluster: number | null = null;
  while (pos + 2 <= head.length) {
    const id = vint(head, pos, true);
    if (!id) break;
    const sz = vint(head, pos + id.n, false);
    if (!sz) break;
    const body = pos + id.n + sz.n;
    if (id.v === ID.cluster) {
      firstCluster = pos;
      break;
    }
    if (id.v === ID.seekHead) {
      // Seek entries: SeekID (the element's ID bytes), SeekPosition (from the Segment's data start).
      let q = body;
      const stop = Math.min(head.length, body + sz.v);
      while (q + 2 <= stop) {
        const e = vint(head, q, true);
        const es = e && vint(head, q + e.n, false);
        if (!e || !es) break;
        const eb = q + e.n + es.n;
        if (e.v === ID.seek) {
          let r = eb;
          let key: number | null = null;
          let at: number | null = null;
          const estop = Math.min(stop, eb + es.v);
          while (r + 2 <= estop) {
            const f = vint(head, r, true);
            const fs = f && vint(head, r + f.n, false);
            if (!f || !fs) break;
            const fb = r + f.n + fs.n;
            if (fb + fs.v > head.length) break;
            if (f.v === ID.seekId) {
              let k = 0;
              for (let i = 0; i < fs.v; i++) k = k * 256 + head[fb + i]!;
              key = k;
            } else if (f.v === ID.seekPos) {
              let k = 0;
              for (let i = 0; i < fs.v; i++) k = k * 256 + head[fb + i]!;
              at = k;
            }
            r = fb + fs.v;
          }
          if (key !== null && at !== null) where.set(key, at);
        }
        q = eb + es.v;
      }
    }
    if (sz.unknown) break;
    pos = body + sz.v;
  }
  // An element before the first Cluster that runs past the head (attached fonts: hundreds of KB) means the media
  // starts at the next element or soon after: that position is taken as where the Clusters begin.
  const clusterAbs = firstCluster ?? (where.has(ID.cluster) ? segStart + where.get(ID.cluster)! : pos >= head.length - 1 && pos < size ? pos : null);
  const startFrags: (number | null)[] = [0];
  if (clusterAbs !== null) {
    const last = fragmentAt(clusterAbs, size, cs);
    if (last !== null) for (let i = 1; i <= Math.min(last, MAX_START_FRAGMENTS - 1); i++) startFrags.push(i);
  }
  const tail: (number | null)[] = [];
  if (where.has(ID.cues)) {
    // The Cues element's size is not in the head: its fragment and the next one (an index of a long film is a few hundred KB).
    const f = fragmentAt(segStart + where.get(ID.cues)!, size, cs);
    if (f !== null) tail.push(f, f + 1);
  }
  return { kind: "mkv", fragments: uniqueSorted([...startFrags, ...tail], count) };
}
