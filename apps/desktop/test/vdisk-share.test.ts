// The disk in the system shared with other local users (a media server running as another user):
//   - nobody but the owner reads it unless sharing is on (the baseline);
//   - sharing to a group: members read (modes 0550 / 0440), everyone else is refused, even the listing;
//   - sharing to all: every local user reads (0555 / 0444);
//   - the same file read by ffprobe as the other user;
//   - names that are awkward for a media library (spaces, [ ] ( ) ' & #, accents, over 255 bytes) are listed and read.
// Another user is `sudo setpriv` as nobody, with the shared group's gid or without it (no group needs creating). Skipped without
// FUSE, without passwordless sudo, or where `allow_other` is not allowed (it is for root, or with the line
// `user_allow_other` in /etc/fuse.conf).
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { AppCore } from "../../web-mo/src/app-core.js";
import { nodePlatform } from "../src/agent/node-platform.js";
import { FragDiskCache, Vdisk, resolveShare } from "../src/vdisk.js";

const helper = fileURLToPath(new URL("../native/fuse/target/release/ddn-fuse", import.meta.url));
const run = promisify(execFile);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function allowOtherOk(): boolean {
  if (process.getuid?.() === 0) return true;
  try {
    return /^\s*user_allow_other\s*$/m.test(readFileSync("/etc/fuse.conf", "utf8"));
  } catch {
    return false;
  }
}
const sudoOk = spawnSync("sudo", ["-n", "setpriv", "--reuid=65534", "--regid=65534", "--clear-groups", "true"]).status === 0;
const why = Vdisk.unavailable(helper) ?? (!allowOtherOk() ? "allow_other is not allowed (no user_allow_other in /etc/fuse.conf)" : !sudoOk ? "no passwordless sudo" : null);
const GID = "1"; // any group the owner is not necessarily in: members are made by `sudo -g`
/** Run a command as another user: `member` has the shared group as its primary group, else it is a stranger. */
// (setpriv under sudo: sudoers on a runner lets the user become another user, not pick groups with `sudo -g`.)
const as = (member: boolean, cmd: string, ...args: string[]) => run("sudo", ["-n", "setpriv", "--reuid=65534", "--regid=65534", member ? `--groups=${GID}` : "--clear-groups", cmd, ...args], { encoding: "buffer" });

const fake = new FakeDiscord();
const servers: DdnServer[] = [];
const disks: Vdisk[] = [];
afterAll(async () => {
  for (const d of disks) await d.stop().catch(() => {});
  for (const s of servers) await s.close().catch(() => {});
  await fake.close();
});

describe("sharing settings", () => {
  it("resolves what the user typed, and refuses what does not exist", () => {
    expect(resolveShare(undefined)).toEqual({});
    expect(resolveShare("")).toEqual({});
    expect(resolveShare("off")).toEqual({});
    expect(resolveShare("all")).toEqual({ share: "all" });
    expect(resolveShare("1234")).toEqual({ share: "group:1234" });
    expect(resolveShare("group:1234")).toEqual({ share: "group:1234" });
    if (process.platform === "linux") expect(resolveShare("root")).toEqual({ share: "group:0" });
    expect(resolveShare("no-such-group-xyz").error).toMatch(/no group/);
    expect(resolveShare("a b; rm -rf").error).toMatch(/no group/);
  });
});

// Where the system does not allow `allow_other` for the user, the disk says why in words and is not mounted
// (and not mounted unshared: asked for sharing, it must not silently be private or open).
describe.skipIf(Vdisk.unavailable(helper) !== null || allowOtherOk())("sharing refused by the system", () => {
  it("reports the missing user_allow_other line and mounts nothing", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-share-no-"));
    const core = new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir: join(base, "data") }));
    await core.createAccount(url, "share refused");
    await core.open();
    const states: string[] = [];
    const mp = join(base, "d");
    const disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run", "fuse.sock"), cache: new FragDiskCache(join(base, "frags"), 64 << 20), core: core as never, noThumbnails: true, share: "all", onState: (s) => states.push(s) });
    disks.push(disk);
    // The reason is what start() says, and the last state stays that reason (a later generic "did not mount" hid it).
    await expect(disk.start()).rejects.toThrow(/user_allow_other/);
    await new Promise((r) => setTimeout(r, 700));
    expect(states.at(-1)).toMatch(/^error: .*user_allow_other.*\/etc\/fuse\.conf/);
    expect(disk.mounted()).toBe(false);
    await disk.stop();
  }, 60_000);
});

describe.skipIf(why !== null)(`disk shared with other users${why ? ` — skipped: ${why}` : ""}`, () => {
  it("is closed to others by default, open to a group or to all when asked, names included", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    // Under /tmp: other users must be able to walk down to the mount (a home folder or a runner's work folder may not allow it).
    const base = mkdtempSync(join("/tmp", "ddn-share-"));
    // Others must reach the mount's parents.
    spawnSync("chmod", ["755", base]);
    const core = new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir: join(base, "data") }));
    await core.createAccount(url, "share test");
    await core.open();
    await core.addWebhook(fake.addWebhook("1550000000000000501").url);

    // (The account keeps names in NFC: a name typed decomposed comes back composed.)
    const names = ["Odcinek 01 [1080p] (moov-end).mp4", "O'Brien & Co #1.txt", "zażółć gęślą jaźń.txt", "\u00e9cole NFC.txt"];
    const folder = await core.mkdir("Anime [2024] (BD)");
    const data = new Uint8Array(randomBytes(300_000));
    for (const n of names) await core.upload(new Blob([data]), n === names[3] ? "e\u0301cole NFC.txt" : n, folder);
    // Names longer than Linux allows in one directory entry (255 bytes): the account allows up to 1024 characters.
    const longAscii = `${"d".repeat(300)}.mkv`;
    const longJp = `${"日本語のタイトル".repeat(20)}.mkv`;
    expect(new TextEncoder().encode(longJp).length).toBeGreaterThan(255);
    await core.upload(new Blob([data]), longAscii, folder);
    await core.upload(new Blob([data]), longJp, folder);
    // A small real video for ffprobe, with its index at the end of the file as camera files have it.
    const vid = join(base, "v.mp4");
    const ff = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", vid]);
    const haveVideo = ff.status === 0;
    if (haveVideo) await core.upload(new Blob([new Uint8Array(readFileSync(vid))]), "video.mp4", folder);

    const mount = async (n: string, share?: string) => {
      const mp = join(base, n);
      const disk = new Vdisk({ helper, mountpoint: mp, socket: join(base, `run-${n}`, "fuse.sock"), cache: new FragDiskCache(join(base, `frags-${n}`), 64 << 20), core: core as never, noThumbnails: true, share });
      disks.push(disk);
      await disk.start();
      return { disk, dir: join(mp, "Anime [2024] (BD)"), mp };
    };
    const reads = async (member: boolean, file: string) => {
      try {
        const o = await as(member, "cat", file);
        return sha(o.stdout);
      } catch {
        return null;
      }
    };

    // 0. Not shared: another user is refused, with the group's rights too.
    let m = await mount("closed");
    expect(await reads(true, join(m.dir, names[0]!))).toBeNull();
    expect(await reads(false, join(m.dir, names[0]!))).toBeNull();
    expect(sha(new Uint8Array((await run("cat", [join(m.dir, names[0]!)], { encoding: "buffer" })).stdout))).toBe(sha(data));
    expect((await run("stat", ["-c", "%a", join(m.dir, names[0]!)])).stdout.trim()).toBe("444");
    // Names over 255 bytes are listed shortened (the same each time), and read through that name.
    const listed = (await readdir(m.dir)).sort();
    for (const n of names) expect(listed).toContain(n);
    const shortOnes = listed.filter((n) => !names.includes(n) && n !== "video.mp4");
    expect(shortOnes).toHaveLength(2);
    for (const n of shortOnes) {
      expect(new TextEncoder().encode(n).length).toBeLessThanOrEqual(255);
      expect(n.endsWith(".mkv")).toBe(true);
      expect((await stat(join(m.dir, n))).size).toBe(data.length);
      expect(sha(new Uint8Array((await run("cat", [join(m.dir, n)], { encoding: "buffer" })).stdout))).toBe(sha(data));
    }
    expect((await readdir(m.dir)).sort()).toEqual(listed);
    await m.disk.stop();

    // 1. Shared with a group: members read, strangers do not (not even the listing); modes 0550 / 0440.
    m = await mount("group", `group:${GID}`);
    expect((await run("stat", ["-c", "%a %g", join(m.dir, names[0]!)])).stdout.trim()).toBe(`440 ${GID}`);
    expect((await run("stat", ["-c", "%a %g", m.dir])).stdout.trim()).toBe(`550 ${GID}`);
    for (const n of names) expect(await reads(true, join(m.dir, n))).toBe(sha(data));
    expect(await reads(false, join(m.dir, names[0]!))).toBeNull();
    expect(new TextDecoder().decode((await as(true, "ls", m.dir)).stdout).split("\n")).toContain(names[1]);
    await expect(as(false, "ls", m.dir)).rejects.toThrow();
    for (const n of shortOnes) expect(await reads(true, join(m.dir, n))).toBe(sha(data));
    // (sudo does not search the caller's PATH, so ffprobe is named by its path; where the other user cannot run
    // it at all, e.g. a runner's private tool folder, this step is skipped.)
    const ffprobe = spawnSync("sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).stdout.trim();
    if (haveVideo && ffprobe && (await as(true, ffprobe, "-version").then(() => true, () => false))) {
      // The same file as a media server reads it: ffprobe as the other user.
      const p = await as(true, ffprobe, "-v", "error", "-show_entries", "format=duration:stream=codec_name", "-of", "json", join(m.dir, "video.mp4"));
      const j = JSON.parse(new TextDecoder().decode(p.stdout)) as { streams: { codec_name: string }[]; format: { duration: string } };
      expect(j.streams[0]!.codec_name).toBe("h264");
      expect(Number(j.format.duration)).toBeGreaterThan(2.5);
      await expect(as(false, ffprobe, "-v", "error", join(m.dir, "video.mp4"))).rejects.toThrow();
    }
    await m.disk.stop();

    // 2. Shared with all: every local user reads; modes 0555 / 0444.
    m = await mount("all", "all");
    expect((await run("stat", ["-c", "%a", join(m.dir, names[0]!)])).stdout.trim()).toBe("444");
    expect((await run("stat", ["-c", "%a", m.dir])).stdout.trim()).toBe("555");
    expect(await reads(false, join(m.dir, names[0]!))).toBe(sha(data));
    expect(await reads(true, join(m.dir, names[2]!))).toBe(sha(data));
    await m.disk.stop();

    // 3. A writable disk is never shared (sharing is ignored there: the owner's files stay the owner's).
    writeFileSync(join(base, "x"), "");
    const mp = join(base, "rw");
    const outbox = join(base, "outbox");
    const rw = new Vdisk({ helper, mountpoint: mp, socket: join(base, "run-rw", "fuse.sock"), cache: new FragDiskCache(join(base, "frags-rw"), 64 << 20), core: core as never, noThumbnails: true, outbox, share: "all" });
    disks.push(rw);
    await run("mkdir", ["-p", outbox]);
    await rw.start();
    expect(await reads(false, join(mp, "Anime [2024] (BD)", names[0]!))).toBeNull();
    await rw.stop();
  }, 180_000);
});
