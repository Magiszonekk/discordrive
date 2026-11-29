// FragDiskCache v2: files named by version, pins outside the LRU with their own budget, last-use times that
// survive a restart, dropping a version, fragments of open files going last, and the earlier naming cleaned.
import { mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FragDiskCache } from "../src/vdisk.js";

const mk = () => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-fc-"));
const bytes = (n: number, v = 1) => new Uint8Array(n).fill(v);
const names = (d: string) => readdirSync(d).sort();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("fragment cache v2", () => {
  it("stores, reads back and names files by the version", () => {
    const d = mk();
    const c = new FragDiskCache(d, 1000);
    c.set("ver-a:0", bytes(100, 7));
    c.set("ver-a:1", bytes(100, 8));
    expect(c.get("ver-a:0")![0]).toBe(7);
    expect(c.has("ver-a:1")).toBe(true);
    expect(c.has("ver-a:2")).toBe(false);
    expect(names(d).every((n) => /^[0-9a-f]{16}-\d+\.frag$/.test(n))).toBe(true);
    expect(names(d)).toHaveLength(2);
    expect(c.bytes).toBe(200);
  });

  it("the LRU limit holds and drops the least recently used", async () => {
    const c = new FragDiskCache(mk(), 300);
    c.set("v:0", bytes(100));
    await sleep(5);
    c.set("v:1", bytes(100));
    await sleep(5);
    c.set("v:2", bytes(100));
    await sleep(5);
    c.get("v:0"); // 0 is the freshest now
    await sleep(5);
    c.set("v:3", bytes(100));
    expect(c.has("v:1")).toBe(false);
    expect(c.has("v:0") && c.has("v:2") && c.has("v:3")).toBe(true);
    expect(c.bytes).toBe(300);
  });

  it("pins stay outside the LRU limit and survive the cache being filled many times over", () => {
    const d = mk();
    const c = new FragDiskCache(d, 300);
    c.set("film:0", bytes(100, 9));
    c.set("film:9", bytes(100, 5));
    expect(c.pin("film:0")).toBe(true);
    expect(c.pin("film:9")).toBe(true);
    for (let i = 0; i < 40; i++) c.set(`other:${i}`, bytes(100));
    expect(c.has("film:0") && c.has("film:9")).toBe(true);
    expect(c.get("film:0")![0]).toBe(9);
    expect(c.isPinned("film:0")).toBe(true);
    expect(c.bytes - c.pinnedBytes).toBeLessThanOrEqual(300);
    expect(c.pinnedBytes).toBe(200);
    expect(names(d).filter((n) => n.endsWith(".pin"))).toHaveLength(2);
    // Not in the cache: cannot be pinned.
    expect(c.pin("nothing:1")).toBe(false);
  });

  it("the pin budget: the least recently used pin goes back to the cache, not another file's open pins", async () => {
    const c = new FragDiskCache(mk(), 10_000);
    c.pinLimit = 250;
    for (const k of ["a:0", "b:0", "c:0"]) {
      c.set(k, bytes(100));
      await sleep(5);
    }
    c.pin("a:0");
    await sleep(5);
    c.pin("b:0");
    await sleep(5);
    c.pin("c:0"); // 300 > 250: a is the oldest pin, back to the cache
    expect(c.isPinned("a:0")).toBe(false);
    expect(c.has("a:0")).toBe(true);
    expect(c.isPinned("b:0") && c.isPinned("c:0")).toBe(true);
    expect(c.pinnedBytes).toBe(200);
    // A pin of a file that is open stays, the next oldest goes.
    c.hold("b");
    c.set("d:0", bytes(100));
    c.pin("d:0");
    expect(c.isPinned("b:0")).toBe(true);
    expect(c.isPinned("c:0")).toBe(false);
    c.release("b");
  });

  it("pins and last-use times survive a restart (a new cache over the same folder)", async () => {
    const d = mk();
    const c = new FragDiskCache(d, 250);
    c.set("v:0", bytes(100, 1));
    await sleep(5);
    c.set("v:1", bytes(100, 2));
    c.pin("v:0");
    // The use times are the files' mtimes: v:1 is older than the fresh v:2, v:3 written after the restart.
    const old = new Date(Date.now() - 3_600_000);
    for (const n of readdirSync(d)) if (n.endsWith("-1.frag")) utimesSync(join(d, n), old, old);
    const c2 = new FragDiskCache(d, 250);
    expect(c2.isPinned("v:0")).toBe(true);
    expect(c2.has("v:1")).toBe(true);
    c2.set("w:0", bytes(100, 3));
    c2.set("w:1", bytes(100, 4)); // over 250 unpinned: the oldest (v:1, an hour old) goes first
    expect(c2.has("v:1")).toBe(false);
    expect(c2.has("w:0") && c2.has("w:1")).toBe(true);
    expect(c2.get("v:0")![0]).toBe(1);
  });

  it("a use is written to the file only now and then (not on every read)", () => {
    const d = mk();
    const c = new FragDiskCache(d, 1000);
    c.set("v:0", bytes(10));
    const f = join(d, readdirSync(d)[0]!);
    const before = statSync(f).mtimeMs;
    for (let i = 0; i < 20; i++) c.get("v:0");
    expect(statSync(f).mtimeMs).toBe(before);
  });

  it("dropVersion removes every fragment of that version, pins too, and only that version", () => {
    const d = mk();
    const c = new FragDiskCache(d, 10_000);
    for (let i = 0; i < 4; i++) c.set(`gone:${i}`, bytes(50));
    c.set("kept:0", bytes(50));
    c.pin("gone:0");
    c.pin("kept:0");
    expect(c.dropVersion("gone")).toBe(200);
    expect([0, 1, 2, 3].some((i) => c.has(`gone:${i}`))).toBe(false);
    expect(c.has("kept:0") && c.isPinned("kept:0")).toBe(true);
    expect(c.bytes).toBe(50);
    expect(c.pinnedBytes).toBe(50);
    expect(names(d)).toHaveLength(1);
  });

  it("fragments of an open file go last when the cache is trimmed", async () => {
    const c = new FragDiskCache(mk(), 300);
    c.set("open:0", bytes(100));
    await sleep(5);
    c.set("x:0", bytes(100));
    await sleep(5);
    c.set("x:1", bytes(100));
    c.hold("open");
    await sleep(5);
    c.set("x:2", bytes(100)); // over: the oldest by use is open:0, but it is open: x:0 goes instead
    expect(c.has("open:0")).toBe(true);
    expect(c.has("x:0")).toBe(false);
    expect(c.isHeld("open")).toBe(true);
    c.release("open");
    expect(c.isHeld("open")).toBe(false);
  });

  it("files of the earlier naming are removed at start; others are left alone", () => {
    const d = mk();
    writeFileSync(join(d, "9f8e7d6c5b4a39281716f5e4d3c2b1a099887766.frag"), bytes(100));
    writeFileSync(join(d, "notes.txt"), "x");
    const c = new FragDiskCache(d, 1000);
    expect(names(d)).toEqual(["notes.txt"]);
    expect(c.bytes).toBe(0);
  });

  it("a fragment larger than the whole limit is not kept", () => {
    const c = new FragDiskCache(mk(), 100);
    c.set("big:0", bytes(500));
    expect(c.has("big:0")).toBe(false);
  });

  it("subtitle pins have a budget of their own, apart from the videos' pins", async () => {
    const d = mk();
    const c = new FragDiskCache(d, 10_000);
    c.pinLimit = 150;
    c.subLimit = 250;
    // Two video pins (200 > 150): the older goes back; subtitles (3 x 100 > 250) lose their oldest, videos' stay.
    for (const k of ["m1:0", "m2:0", "s1:0", "s2:0", "s3:0"]) {
      c.set(k, bytes(100));
      await sleep(5);
    }
    c.pin("m1:0");
    await sleep(5);
    c.pin("m2:0");
    await sleep(5);
    expect(c.isPinned("m1:0")).toBe(false);
    expect(c.isPinned("m2:0")).toBe(true);
    c.pin("s1:0", "sub");
    await sleep(5);
    c.pin("s2:0", "sub");
    await sleep(5);
    c.pin("s3:0", "sub");
    expect(c.isPinned("s1:0")).toBe(false);
    expect(c.isPinned("s2:0") && c.isPinned("s3:0") && c.isPinned("m2:0")).toBe(true);
    expect(c.subBytes).toBe(200);
    expect(c.pinnedBytes).toBe(300);
    expect(names(d).filter((n) => n.endsWith(".sub"))).toHaveLength(2);
    expect(names(d).filter((n) => n.endsWith(".pin"))).toHaveLength(1);
    // After a restart the kinds and their sizes are known again.
    const c2 = new FragDiskCache(d, 10_000);
    expect(c2.subBytes).toBe(200);
    expect(c2.isPinned("s2:0") && c2.isPinned("m2:0")).toBe(true);
    // dropVersion takes subtitle pins too.
    expect(c2.dropVersion("s2")).toBe(100);
    expect(c2.subBytes).toBe(100);
  });

  it("last played is kept across a restart; the sweeper frees videos not played since the cutoff, not played-today or open ones", () => {
    const d = mk();
    const DAY = 86_400_000;
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    const c = new FragDiskCache(d, 10_000);
    for (const v of ["old", "new", "open", "scanned"]) {
      c.set(`${v}:0`, bytes(100));
      c.set(`${v}:1`, bytes(100));
      c.pin(`${v}:0`);
    }
    c.markPlayed("old", t0 - 90 * DAY);
    c.markPlayed("new", t0 - 5 * DAY);
    c.markPlayed("open", t0 - 200 * DAY);
    c.hold("open");
    c.flush();
    // "scanned": pins from before plays were recorded: no play on record.
    expect(c.playedAt("old")).toBe(t0 - 90 * DAY);
    expect(c.playedAt("scanned")).toBeNull();
    const c2 = new FragDiskCache(d, 10_000);
    expect(c2.playedAt("old")).toBe(t0 - 90 * DAY);
    c2.hold("open");
    const r = c2.releaseOlderThan(t0 - 60 * DAY, t0);
    // Only "old" goes: "new" is recent, "open" is open, "scanned" gets a period of grace (now) and stays.
    expect(r).toEqual({ versions: 1, bytes: 200 });
    expect(c2.has("old:0") || c2.has("old:1")).toBe(false);
    expect(c2.has("new:0") && c2.has("open:0") && c2.has("scanned:0") && c2.isPinned("scanned:0")).toBe(true);
    expect(c2.playedAt("scanned")).toBe(t0);
    // A month later "scanned" is old too.
    expect(c2.releaseOlderThan(t0 + 100 * DAY - 60 * DAY, t0 + 100 * DAY).versions).toBeGreaterThanOrEqual(1);
    expect(c2.has("scanned:0")).toBe(false);
    // Dropping a version forgets its play.
    expect(c2.playedAt("old")).toBeNull();
  });

  it("a play is noted at most every ten minutes and dropVersion tells the listeners", () => {
    const c = new FragDiskCache(mk(), 10_000);
    c.markPlayed("v", 1_000_000);
    c.markPlayed("v", 1_000_000 + 60_000);
    expect(c.playedAt("v")).toBe(1_000_000);
    c.markPlayed("v", 1_000_000 + 11 * 60_000);
    expect(c.playedAt("v")).toBe(1_000_000 + 11 * 60_000);
    const gone: string[] = [];
    c.onDrop.add((h) => gone.push(h));
    c.set("v:0", bytes(10));
    expect(c.versionBytes("v")).toBe(10);
    c.dropVersion("v");
    expect(gone).toEqual([FragDiskCache.versionHash("v")]);
    expect(c.versionBytes("v")).toBe(0);
  });
});
