// Quick start from the disk's pins (FUSE, FakeDiscord): the start and the index of a file that was PLAYED stay on
// this computer whatever else fills the cache, and survive a restart of the agent; a file that was only scanned
// pins nothing.
//   1. a scan (ffprobe-like: the first bytes and the end) keeps nothing past the cache;
//   2. a play (ffmpeg reading on past the first fragment) keeps the first fragment and the index (moov at the end);
//   3. the cache is then filled with other data twice over its limit, the agent is restarted (a new cache over the
//      same folder, a new core): starting the file again fetches 0 fragments from the CDN for the header and the
//      index (ffprobe: header + moov), the media data in the middle is fetched as usual;
// Skipped where FUSE, the helper or ffmpeg is missing.
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { AppCore } from "../../web-mo/src/app-core.js";
import { nodePlatform } from "../src/agent/node-platform.js";
import { FragDiskCache, Vdisk } from "../src/vdisk.js";

const helper = fileURLToPath(new URL("../native/fuse/target/release/ddn-fuse", import.meta.url));
const why = Vdisk.unavailable(helper) ?? (spawnSync("ffmpeg", ["-version"]).status === 0 ? null : "no ffmpeg");
const fake = new FakeDiscord();
const servers: DdnServer[] = [];
const disks: Vdisk[] = [];
afterAll(async () => {
  for (const d of disks) await d.stop().catch(() => {});
  for (const s of servers) await s.close().catch(() => {});
  await fake.close();
});
const run = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FRAG = 10 * 1024 * 1024 - 28;

describe.skipIf(why !== null)(`pins: quick start of a played file (FUSE)${why ? ` — skipped: ${why}` : ""}`, () => {
  it("a play keeps its start and index; a scan does not; both survive a restart and a flooded cache", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-pins-"));
    const dataDir = join(base, "data");
    const mkCore = () => new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir }));
    let core = mkCore();
    await core.createAccount(url, "pins");
    await core.open();
    await core.addWebhook(fake.addWebhook("1550000000000000701").url);
    // A video of ~35 MB (4 fragments) with its index at the end, as a camera writes it: no faststart.
    const vid = join(base, "film.mp4");
    const ff = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25", "-f", "lavfi", "-i", "sine=frequency=330", "-t", "60", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "4M", "-maxrate", "4M", "-bufsize", "8M", "-c:a", "aac", vid]);
    expect(ff.status).toBe(0);
    const size = statSync(vid).size;
    expect(size).toBeGreaterThan(2.2 * FRAG);
    const folder = await core.mkdir("Kino");
    await core.upload(new Blob([new Uint8Array(readFileSync(vid))]), "film.mp4", folder);
    await core.upload(new Blob([new Uint8Array(readFileSync(vid))]), "scan.mp4", folder);
    // Filler: other files that flood the cache.
    for (let i = 0; i < 3; i++) await core.upload(new Blob([new Uint8Array(randomBytes(12 << 20))]), `fill${i}.bin`, folder);

    const mp = join(base, "d");
    const cacheDir = join(base, "frags");
    const LIMIT = 30 << 20;
    let cache = new FragDiskCache(cacheDir, LIMIT);
    let disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache, core: core as never, noThumbnails: true });
    disks.push(disk);
    await disk.start();
    const dir = join(mp, "Kino");
    const pins = () => readdirSync(cacheDir).filter((n) => n.endsWith(".pin"));

    // 1. A scan: header + the end (ffprobe) reads fragment 0 and the last one, never 0 and 1 → no pins.
    await run("ffprobe", ["-v", "error", "-show_format", join(dir, "scan.mp4")]);
    await sleep(800);
    expect(pins()).toHaveLength(0);

    // 2. A play: ffmpeg decodes from the start, reading on past the first fragment.
    await run("ffmpeg", ["-v", "error", "-i", join(dir, "film.mp4"), "-t", "40", "-f", "null", "-"], { timeout: 60_000 });
    // The pins arrive while ffmpeg runs; wait until their number stops changing.
    let kept = 0;
    for (let i = 0, still = 0; i < 100 && still < 8; i++) {
      await sleep(100);
      const n = pins().length;
      still = n > 0 && n === kept ? still + 1 : 0;
      kept = n;
    }
    expect(Math.ceil(size / FRAG)).toBe(3);
    // The first fragment and the one with the index (moov at the end), nothing of the middle.
    expect(pins().map((n) => n.replace(/^[0-9a-f]+-/, ""))).toEqual(["0.pin", "2.pin"]);
    const bytesPinned = cache.pinnedBytes;
    expect(bytesPinned).toBeGreaterThan(0);

    // 3. Flood the cache twice over its limit, then restart the agent: a new core and a new cache over the same folder.
    for (let i = 0; i < 3; i++) await run("sh", ["-c", `cat '${join(dir, `fill${i}.bin`)}' > /dev/null`]);
    expect(cache.bytes - cache.pinnedBytes).toBeLessThanOrEqual(LIMIT);
    // (The filler files are not media: nothing of them is kept.)
    expect(pins().length).toBe(kept);
    await disk.stop();
    core.close();
    core = mkCore();
    await core.open();
    cache = new FragDiskCache(cacheDir, LIMIT);
    expect(cache.pinnedBytes).toBe(bytesPinned);
    disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache, core: core as never, noThumbnails: true });
    disks.push(disk);
    await disk.start();
    // The manifest is read once (a small object): not counted against the fragments.
    await run("ls", ["-l", dir]);
    await run("dd", [`if=${join(dir, "film.mp4")}`, "bs=64K", "count=1", "status=none"]);
    await sleep(200);
    const gets0 = fake.cdnGets;
    // Starting the file as a player does: the header and the index (ffprobe), no media data yet.
    const j = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "film.mp4")]);
    expect(Number(j.stdout.trim())).toBeGreaterThan(55);
    expect(fake.cdnGets - gets0).toBe(0);
    // Control: the same on the file that was only scanned needs the CDN (its fragments were not kept).
    const gets1 = fake.cdnGets;
    await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", join(dir, "scan.mp4")]);
    expect(fake.cdnGets - gets1).toBeGreaterThan(0);


    // 4. A file open in the system: the helper tells the agent (open / release), the cache holds its version.
    //    (The fragments of an open file go last when the cache is trimmed: tested on the cache itself in
    //    frag-cache.test.ts; here that the helper's open and release reach it.)
    const holds: string[] = [];
    const origHold = cache.hold.bind(cache);
    const origRelease = cache.release.bind(cache);
    cache.hold = (v) => (holds.push(`+${v.slice(0, 4)}`), origHold(v));
    cache.release = (v) => (holds.push(`-${v.slice(0, 4)}`), origRelease(v));
    const holder = spawn("sh", ["-c", `exec 3< '${join(dir, "film.mp4")}'; dd bs=4096 count=1 <&3 status=none > /dev/null; sleep 3`]);
    let held = false;
    for (let i = 0; i < 30 && !held; i++) {
      await sleep(100);
      held = holds.some((h) => h.startsWith("+"));
    }
    expect(held).toBe(true);
    await new Promise((r) => holder.once("close", r));
    let freed = false;
    for (let i = 0; i < 30 && !freed; i++) {
      await sleep(100);
      freed = holds.some((h) => h.startsWith("-"));
    }
    expect(freed).toBe(true);
    expect(holds.filter((h) => h.startsWith("+")).length).toBe(holds.filter((h) => h.startsWith("-")).length);
  }, 240_000);
});
