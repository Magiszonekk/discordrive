// Reads on the disk in the system (FUSE) are served side by side: while two programs wait for Discord (each CDN
// read takes 1.2 s here) the other reader is not held up, and a listing answers at once.
//   - two cold reads of different files take about as long as one (≤ 1.3 ×), not twice;
//   - `ls -l` started while they wait answers in under 200 ms;
//   - the same cold fragment read by three programs is fetched from the CDN once.
// Skipped where FUSE or the helper is missing.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { AppCore } from "../../web-mo/src/app-core.js";
import { nodePlatform } from "../src/agent/node-platform.js";
import { FragDiskCache, Vdisk } from "../src/vdisk.js";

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
const readHead = (file: string) => run("dd", [`if=${file}`, "bs=1M", "count=1", "status=none"], { encoding: "buffer" });

describe.skipIf(why !== null)(`parallel reads on the disk (FUSE)${why ? ` — skipped: ${why}` : ""}`, () => {
  it("two cold reads side by side, a listing in between, one fetch for a fragment three programs want", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-vdisk-par-"));
    const core = new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir: join(base, "data") }));
    await core.createAccount(url, "parallel reads");
    await core.open();
    await core.addWebhook(fake.addWebhook("1550000000000000601").url);
    const f = await core.mkdir("Anime");
    // Files of one fragment each (a bit over 1 MiB would be a head from the manifest: take 3 MiB, read at 2 MiB).
    for (const n of ["a.bin", "b.bin", "c.bin"]) await core.upload(new Blob([new Uint8Array(randomBytes(3 << 20))]), n, f);
    const mp = join(base, "d");
    const disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache: new FragDiskCache(join(base, "frags"), 256 << 20), core: core as never, noThumbnails: true });
    disks.push(disk);
    await disk.start();
    const dir = join(mp, "Anime");
    // Reads at 2 MiB: past the 64 KiB of the manifest, so each one needs its fragment from the CDN.
    const at = (file: string) => run("dd", [`if=${join(dir, file)}`, "bs=64K", "skip=32", "count=1", "status=none"], { encoding: "buffer" });
    await run("ls", ["-l", dir]); // (listed once: the entries are known)

    fake.cdnDelayMs = 1200;
    let t0 = Date.now();
    await at("a.bin");
    const single = Date.now() - t0;
    expect(single).toBeGreaterThan(1000);

    t0 = Date.now();
    const both = Promise.all([at("b.bin"), at("c.bin")]);
    await new Promise((r) => setTimeout(r, 300));
    const l0 = Date.now();
    await run("ls", ["-l", dir]);
    const lsMs = Date.now() - l0;
    await both;
    const twoMs = Date.now() - t0;
    expect(lsMs).toBeLessThan(200);
    expect(twoMs).toBeLessThanOrEqual(single * 1.3);

    // One fragment, three programs: one CDN read. (A fresh disk cache entry: the file was not read yet.)
    await core.upload(new Blob([new Uint8Array(randomBytes(3 << 20))]), "d.bin", f);
    disk.invalidate("all");
    await new Promise((r) => setTimeout(r, 300));
    const gets0 = fake.cdnGets;
    await Promise.all([at("d.bin"), at("d.bin"), at("d.bin")]);
    // The fragment itself; the manifest (one small object) may come with it.
    expect(fake.cdnGets - gets0).toBeLessThanOrEqual(2);
    fake.cdnDelayMs = 0;
    void readHead;
  }, 120_000);
});
