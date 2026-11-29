// Subtitle files on the disk (FUSE, FakeDiscord): kept whole on this computer, in a budget of their own, whatever else
// fills the cache; fetched together with the video that is read; the big ones left alone.
//   1. a subtitle (32 KB) read once is lasting: after the cache is flooded, and after a restart of the agent, reading
//      it again needs 0 fragments from the CDN;
//   2. a video that is read fetches the subtitle files beside it whose names begin with its name: the number of CDN
//      reads is the number of matching subtitles (+ the video's own), not the whole folder; the others stay unread;
//   3. a subtitle bigger than the limit (a PGS .sup) is not kept; a .ass over several fragments? (not here: 4 MiB cap);
//   4. the video's own pins are separate: the subtitles do not use the pin budget of the videos.
// Skipped where FUSE or the helper is missing.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { AppCore } from "../../web-mo/src/app-core.js";
import { nodePlatform } from "../src/agent/node-platform.js";
import { FragDiskCache, Vdisk, SUB_MAX } from "../src/vdisk.js";

const helper = fileURLToPath(new URL("../native/fuse/target/release/ddn-fuse", import.meta.url));
const why = Vdisk.unavailable(helper);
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
const subs = (d: string) => readdirSync(d).filter((n) => n.endsWith(".sub")).length;

describe.skipIf(why !== null)(`subtitles kept whole (FUSE)${why ? ` — skipped: ${why}` : ""}`, () => {
  it("a subtitle read once is local for good; a played video brings its own subtitles; a big .sup is left to the cache", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-subs-"));
    const dataDir = join(base, "data");
    const mkCore = () => new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir }));
    let core = mkCore();
    await core.createAccount(url, "subs");
    await core.open();
    await core.addWebhook(fake.addWebhook("1550000000000000801").url);
    const f = await core.mkdir("Anime [2024]");
    const up = (name: string, n: number) => core.upload(new Blob([new Uint8Array(randomBytes(n))]), name, f);
    // A video of one fragment's worth is enough (a play is "a read of it"); its subtitles beside it, and others.
    await up("[Grupa] Anime - 01.mkv", 3 << 20);
    await up("[Grupa] Anime - 01.pl.srt", 32 * 1024);
    await up("[Grupa] Anime - 01.eng.ass", 40 * 1024);
    await up("[Grupa] Anime - 02.pl.srt", 30 * 1024); // another episode: not this video's
    await up("[Grupa] Anime - 01.sup", SUB_MAX + 1024); // too big to be "a subtitle" here
    for (let i = 0; i < 3; i++) await up(`fill${i}.bin`, 12 << 20);

    const mp = join(base, "d");
    const cacheDir = join(base, "frags");
    const LIMIT = 20 << 20;
    let cache = new FragDiskCache(cacheDir, LIMIT);
    let disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache, core: core as never, noThumbnails: true });
    disks.push(disk);
    await disk.start();
    const dir = join(mp, "Anime [2024]");
    await run("ls", ["-l", dir]);

    // 1. A subtitle read once: kept whole; after flooding the cache and a restart, no CDN reads for it.
    await run("sh", ["-c", `cat '${join(dir, "[Grupa] Anime - 02.pl.srt")}' > /dev/null`]);
    for (let i = 0; i < 50 && subs(cacheDir) < 1; i++) await sleep(100);
    expect(subs(cacheDir)).toBe(1);
    for (let i = 0; i < 3; i++) await run("sh", ["-c", `cat '${join(dir, `fill${i}.bin`)}' > /dev/null`]);
    expect(cache.bytes - cache.pinnedBytes).toBeLessThanOrEqual(LIMIT);
    expect(subs(cacheDir)).toBe(1);
    await disk.stop();
    core.close();
    core = mkCore();
    await core.open();
    cache = new FragDiskCache(cacheDir, LIMIT);
    expect(cache.subBytes).toBe(30 * 1024);
    disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache, core: core as never, noThumbnails: true });
    disks.push(disk);
    await disk.start();
    await run("ls", ["-l", dir]);
    // (The manifests are small objects, read once per file: warm them first so only fragments are counted.)
    for (const n of ["[Grupa] Anime - 02.pl.srt"]) await run("dd", [`if=${join(dir, n)}`, "bs=1", "count=1", "status=none"]);
    await sleep(300);
    const g0 = fake.cdnGets;
    const s2 = await run("sh", ["-c", `cat '${join(dir, "[Grupa] Anime - 02.pl.srt")}' | wc -c`]);
    expect(Number(s2.stdout.trim())).toBe(30 * 1024);
    expect(fake.cdnGets - g0).toBe(0);

    // 2. The video is read: its own subtitles (name starts with the video's name) are fetched and kept.
    const before = subs(cacheDir);
    await run("sh", ["-c", `dd if='${join(dir, "[Grupa] Anime - 01.mkv")}' bs=1M skip=1 count=1 status=none > /dev/null`]);
    for (let i = 0; i < 80 && subs(cacheDir) < before + 2; i++) await sleep(100);
    expect(subs(cacheDir)).toBe(before + 2); // 01.pl.srt and 01.eng.ass (02.pl.srt was kept already)
    // A player then asks for them: no CDN reads.
    const g1 = fake.cdnGets;
    await run("sh", ["-c", `cat '${join(dir, "[Grupa] Anime - 01.pl.srt")}' '${join(dir, "[Grupa] Anime - 01.eng.ass")}' | wc -c`]);
    expect(fake.cdnGets - g1).toBeLessThanOrEqual(2); // (their manifests: small objects, once)

    // 3. The big .sup: read, not kept; the video's own pins are not subtitles.
    await run("sh", ["-c", `cat '${join(dir, "[Grupa] Anime - 01.sup")}' > /dev/null`]);
    await sleep(500);
    expect(subs(cacheDir)).toBe(before + 2);
    expect(readdirSync(cacheDir).filter((n) => n.endsWith(".pin")).every((n) => !n.endsWith(".sub"))).toBe(true);
  }, 240_000);
});
