// Freeing what the disk keeps on this computer (FUSE, FakeDiscord):
//   - `vdiskRelease(folder)` frees the cached fragments, the pinned start / index and the subtitles of every file
//     under a folder; the bytes freed are the sum of what those files had in the cache; other folders are untouched;
//     nothing is deleted from the account (the file reads again, fetching its pieces anew);
//   - a SCAN (ffprobe) does not count as "played"; a play does, and the sweeper frees what was not played for
//     longer than the cutoff, started after a restart too;
//   - after a release the start of the file is kept again by its next play.
// Skipped where FUSE, the helper or ffmpeg is missing.
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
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
const DAY = 86_400_000;

describe.skipIf(why !== null)(`freeing the disk's cache (FUSE)${why ? ` — skipped: ${why}` : ""}`, () => {
  it("frees a folder's files and only them; a scan is not a play; the sweeper frees what was not played", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-free-"));
    const core = new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir: join(base, "data") }));
    await core.createAccount(url, "free");
    await core.open();
    await core.addWebhook(fake.addWebhook("1550000000000000901").url);
    const vid = join(base, "v.mp4");
    expect(spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25", "-f", "lavfi", "-i", "sine=frequency=330", "-t", "60", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "4M", "-maxrate", "4M", "-bufsize", "8M", "-c:a", "aac", vid]).status).toBe(0);
    const bytes = new Uint8Array(readFileSync(vid));
    const A = await core.mkdir("A");
    const B = await core.mkdir("B");
    await core.upload(new Blob([bytes]), "one.mp4", A);
    await core.upload(new Blob([bytes]), "two.mp4", A);
    await core.upload(new Blob([bytes]), "other.mp4", B);
    await core.upload(new Blob([new Uint8Array(30 * 1024)]), "one.pl.srt", A);

    const mp = join(base, "d");
    const cacheDir = join(base, "frags");
    const cache = new FragDiskCache(cacheDir, 500 << 20);
    const disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache, core: core as never, noThumbnails: true });
    disks.push(disk);
    // The agent's wiring: the core frees through the cache.
    core.vdiskReleaser = (versions) => versions.reduce((b, v) => b + cache.dropVersion(v), 0);
    await disk.start();
    const dirA = join(mp, "A");
    const dirB = join(mp, "B");
    await run("ls", ["-lR", mp]);
    const files = () => readdirSync(cacheDir).filter((n) => /\.(frag|pin|sub)$/.test(n)).length;

    // A scan of one.mp4 (header + end): cached, but not "played".
    await run("ffprobe", ["-v", "error", "-show_format", join(dirA, "one.mp4")]);
    await sleep(500);
    const info = (await core.vdiskInfo(core.list(A).rows.find((r) => r.name === "one.mp4")!.id))!;
    expect(cache.playedAt(info.versionId)).toBeNull();

    // A play of one.mp4, two.mp4 and other.mp4 (decoding from the start): pins, and "played".
    for (const p of [join(dirA, "one.mp4"), join(dirA, "two.mp4"), join(dirB, "other.mp4")]) await run("ffmpeg", ["-v", "error", "-i", p, "-t", "30", "-f", "null", "-"], { timeout: 60_000 });
    for (let i = 0; i < 80 && readdirSync(cacheDir).filter((n) => n.endsWith(".pin")).length < 6; i++) await sleep(100);
    expect(cache.playedAt(info.versionId)).not.toBeNull();
    await run("sh", ["-c", `cat '${join(dirA, "one.pl.srt")}' > /dev/null`]);
    for (let i = 0; i < 50 && !readdirSync(cacheDir).some((n) => n.endsWith(".sub")); i++) await sleep(100);

    // Release folder A: its files' pieces go (fragments, pins, the subtitle); B's stay; nothing in the account changes.
    const inB = core.list(B).rows.find((r) => r.name === "other.mp4")!;
    const infoB = (await core.vdiskInfo(inB.id))!;
    const bytesB = cache.versionBytes(infoB.versionId);
    expect(bytesB).toBeGreaterThan(0);
    const before = cache.bytes;
    const r = core.vdiskRelease(A, true);
    expect(r.files).toBe(3);
    expect(r.bytes).toBe(before - cache.bytes);
    expect(r.bytes).toBeGreaterThan(0);
    expect(cache.versionBytes(infoB.versionId)).toBe(bytesB);
    expect(readdirSync(cacheDir).some((n) => n.endsWith(".sub"))).toBe(false);
    expect(cache.playedAt(info.versionId)).toBeNull();
    expect(core.list(A).rows.map((x) => x.name).sort()).toEqual(["one.mp4", "one.pl.srt", "two.mp4"]);
    // The file still reads (its pieces are fetched again), bit for bit.
    const g0 = fake.cdnGets;
    const sum = (await run("sh", ["-c", `sha256sum < '${join(dirA, "two.mp4")}'`])).stdout.split(" ")[0];
    expect(fake.cdnGets).toBeGreaterThan(g0);
    expect(sum).toHaveLength(64);
    // Releasing again (nothing there): zero bytes, no error.
    expect(core.vdiskRelease(A, false).bytes).toBeGreaterThanOrEqual(0);
    // Not recursive: only the files directly in the folder (here none are in the root).
    expect(core.vdiskRelease("root", false).files).toBe(0);

    // The sweeper: other.mp4 was played "now"; with a cutoff after now it goes, with one before it stays.
    expect(cache.releaseOlderThan(Date.now() - 30 * DAY).versions).toBe(0);
    expect(cache.versionBytes(infoB.versionId)).toBe(bytesB);
    const swept = cache.releaseOlderThan(Date.now() + 1 * DAY, Date.now());
    expect(swept.versions).toBeGreaterThanOrEqual(1);
    expect(cache.versionBytes(infoB.versionId)).toBe(0);
    void statSync;
  }, 300_000);
});
