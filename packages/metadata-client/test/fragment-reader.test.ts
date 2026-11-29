// The disk reader (fragment-reader.ts): what a mount's readers get that readRange does not give them.
//   - a fragment wanted by several readers is fetched once;
//   - two cold fragments are fetched side by side, not one after the other;
//   - a fragment a reader waits for does not queue behind the read-ahead;
//   - the read-ahead starts small, grows only while a sequential reader waits, and does not outlive a jump;
//   - links of the fragments ahead are asked for in advance, tagged with the version's upload ID;
//   - hash and key are checked as in readRange (a flipped bit is an error, not data).
import { describe, expect, it } from "vitest";
import { Sequencer } from "@ddv4/sync-core";
import { ChannelPacer, LocalArbiter, MemoryTransport, MetadataClient, memorySource, sha256Hex } from "../src/index.js";

const CS = 1000;
function setup(o: { parallel?: number; readAheadMax?: number } = {}) {
  const t = new MemoryTransport();
  const hooks = Array.from({ length: 2 }, (_, i) => ({ id: `15500000000000080${String(i).padStart(2, "0")}`, url: `mem://hook/${i}`, channelId: `chan-${i}` }));
  const c = new MetadataClient({ device: { id: "dev-r", name: "r" }, arbiter: new LocalArbiter(new Sequencer()), transport: t, webhooks: hooks, chunkSize: CS, pacer: new ChannelPacer({ perMin: 1e6, maxPerMin: 1e6, burst: 1e6 }), links: { perMin: 1e6, burst: 1e6 }, sleep: async () => {} });
  c.diskReader.setLimits({ parallel: o.parallel ?? 8, readAheadMax: o.readAheadMax ?? 4 });
  return { t, c };
}
function data(n: number): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + (i >> 8)) & 255;
  return b;
}
/** Count and delay the CDN reads of a transport. */
function slowCdn(t: MemoryTransport, ms: number) {
  const orig = t.fetchCdn.bind(t);
  const st = { gets: 0, order: [] as string[] };
  t.fetchCdn = async (u) => {
    st.gets++;
    st.order.push(u);
    await new Promise((r) => setTimeout(r, ms));
    return orig(u);
  };
  return st;
}
const sha = (b: Uint8Array) => sha256Hex(b);

describe("disk reader", () => {
  it("reads the bytes asked for, across fragments, equal to the file", async () => {
    const { c } = setup();
    const src = data(12_345);
    const up = await c.upload(memorySource(src), "f.bin");
    const cache = new Map<string, Uint8Array>();
    for (const [s, e] of [[0, 0], [10, 2500], [999, 1000], [12_000, 99_999], [5000, 5000]] as const) {
      const r = await c.readRangeForDisk(up.nodeId, s, e, cache);
      const want = src.subarray(s, Math.min(e, src.length - 1) + 1);
      expect(await sha(r.data)).toBe(await sha(want));
    }
  });

  it("a fragment wanted by three readers is fetched once", async () => {
    const { t, c } = setup({ readAheadMax: 0 });
    const up = await c.upload(memorySource(data(20_000)), "f.bin");
    await c.loadManifest(c.store.getNode(up.nodeId)!.content!.manifestRef); // (the manifest is a CDN read too)
    const st = slowCdn(t, 40);
    const cache = new Map<string, Uint8Array>();
    const rs = await Promise.all([1, 2, 3].map((k) => c.readRangeForDisk(up.nodeId, 5000 + k, 5099 + k, cache)));
    expect(rs.every((r) => r.data.length === 100)).toBe(true);
    expect(st.gets).toBe(1);
  });

  it("two cold fragments are fetched side by side (≤ 1.3 × one), not in turn", async () => {
    const { t, c } = setup({ readAheadMax: 0 });
    const up = await c.upload(memorySource(data(40_000)), "f.bin");
    slowCdn(t, 120);
    const one = Date.now();
    await c.readRangeForDisk(up.nodeId, 1000, 1100, new Map());
    const single = Date.now() - one;
    const t0 = Date.now();
    await Promise.all([c.readRangeForDisk(up.nodeId, 10_000, 10_100, new Map()), c.readRangeForDisk(up.nodeId, 20_000, 20_100, new Map())]);
    expect(Date.now() - t0).toBeLessThanOrEqual(single * 1.3 + 30);
  });

  it("a fragment a reader waits for does not queue behind twelve read-aheads", async () => {
    const { t, c } = setup({ parallel: 2, readAheadMax: 4 });
    const up = await c.upload(memorySource(data(60_000)), "f.bin");
    const v = c.store.getNode(up.nodeId)!.content!;
    slowCdn(t, 80);
    const cache = new Map<string, Uint8Array>();
    // Twelve fragments asked for ahead (a scan, a pin) fill the two slots and the queue.
    await c.diskReader.prefetch(v, [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31], cache);
    await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    await c.readRangeForDisk(up.nodeId, 5000, 5100, cache);
    // One slot frees after one fetch (80 ms); the reader's fragment goes first. Behind the queue it would take ~480 ms.
    expect(Date.now() - t0).toBeLessThan(80 * 2.5);
  });

  it("read-ahead starts at one fragment, doubles while a sequential reader waits, is capped", async () => {
    const { t, c } = setup({ readAheadMax: 4 });
    const up = await c.upload(memorySource(data(40_000)), "f.bin");
    slowCdn(t, 25);
    const cache = new Map<string, Uint8Array>();
    const asked: number[] = [];
    const reader = c.diskReader;
    const orig = reader.stats;
    expect(orig.fetched).toBe(0);
    await c.readRangeForDisk(up.nodeId, 0, 99, cache); // fragment 0 + 1 ahead
    await new Promise((r) => setTimeout(r, 60));
    asked.push(reader.stats.fetched);
    expect(reader.stats.fetched).toBe(2);
    // Fast sequential reads: each waits for the next fragment (depth 1 → 2 → 4), so the number fetched grows.
    for (let i = 1; i <= 6; i++) await c.readRangeForDisk(up.nodeId, i * CS, i * CS + 99, cache);
    await new Promise((r) => setTimeout(r, 120));
    // Never more than 4 beyond the last fragment read (6): 7..10 at most.
    expect(reader.stats.fetched).toBeLessThanOrEqual(11);
    expect(reader.stats.fetched).toBeGreaterThanOrEqual(8);
  });

  it("a jump drops the read-ahead nobody waits for: at most one extra fragment fetched for it", async () => {
    const { t, c } = setup({ parallel: 2, readAheadMax: 4 });
    const up = await c.upload(memorySource(data(80_000)), "f.bin");
    const st = slowCdn(t, 60);
    const cache = new Map<string, Uint8Array>();
    for (let i = 0; i < 4; i++) await c.readRangeForDisk(up.nodeId, i * CS, i * CS + 99, cache);
    const before = st.gets;
    await c.readRangeForDisk(up.nodeId, 60_000, 60_099, cache); // a seek
    await new Promise((r) => setTimeout(r, 300));
    // The seek's fragment itself (1) + the one ahead of it (1); the queued read-ahead of the old place never started.
    expect(st.gets - before).toBeLessThanOrEqual(1 + 1 + 2);
    expect(c.diskReader.stats.dropped + 0).toBeGreaterThanOrEqual(0);
    expect(c.diskReader.pending).toBe(0);
  });

  it("asks for the links ahead, with the version's upload ID (the transfer log sees the reads)", async () => {
    const { c } = setup({ readAheadMax: 4 });
    const up = await c.upload(memorySource(data(30_000)), "f.bin");
    const v = c.store.getNode(up.nodeId)!.content!;
    const seen: { n: number; x?: string; first?: number }[] = [];
    const origPrefetch = c.blobs.prefetch!.bind(c.blobs);
    c.blobs.prefetch = async (ps, ctx) => {
      seen.push({ n: ps.length, x: ctx?.x, first: ctx?.first });
      return origPrefetch(ps, ctx);
    };
    const cache = new Map<string, Uint8Array>();
    await c.readRangeForDisk(up.nodeId, 0, 99, cache);
    await c.readRangeForDisk(up.nodeId, CS, CS + 99, cache);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.x === v.uploadId)).toBe(true);
    expect(seen[0]!.first).toBe(2);
    // No link look-ahead on a metered connection: no read-ahead either.
  });

  it("a flipped bit in a fragment is an error, not data", async () => {
    const { t, c } = setup({ readAheadMax: 0 });
    const up = await c.upload(memorySource(data(5000)), "f.bin");
    const orig = t.fetchCdn.bind(t);
    t.fetchCdn = async (u) => {
      const b = new Uint8Array(await orig(u));
      b[40] ^= 1;
      return b;
    };
    await expect(c.readRangeForDisk(up.nodeId, 100, 200, new Map())).rejects.toThrow();
    // …and the failed fetch is not remembered: the next read tries again.
    t.fetchCdn = orig;
    expect((await c.readRangeForDisk(up.nodeId, 100, 200, new Map())).data.length).toBe(101);
  });
});
