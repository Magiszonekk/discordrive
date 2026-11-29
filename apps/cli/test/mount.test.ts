// `ddn mount` against a real instance with a fake Discord, on a real FUSE mount (skipped where FUSE or the helper
// is missing; the helper is the one the desktop app builds):
//   - a file of the account reads bit for bit through the folder; a listing needs no download;
//   - the mount is read-only; the folder it covers must be empty;
//   - `ddn serve` and `ddn mount` on one profile exclude each other (exit 7), the second profile is free;
//   - a stop (the caller's signal) unmounts and ends with 0;
//   - `ddn cache drop` frees what the mounted disk kept (not while it is mounted: the profile is busy, exit 7);
//   - `ddn mount --systemd` writes a unit with the right command, with no account.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DiscordWebhookTransport, HttpApi, WebhookVault, createAccountHttp, createApiKey, generateDeviceKey, inspectForVault, newAccountKey } from "@ddv4/metadata-client";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { main, type CliIo } from "../src/cli.js";
import { findHelper, socketPath, unitText } from "../src/mount.js";

const helper = fileURLToPath(new URL("../../desktop/native/fuse/target/release/ddn-fuse", import.meta.url));
const cleanups: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const c of cleanups.reverse()) await c().catch(() => {});
});
const tmp = (p: string) => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), p));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Never a synchronous call on the mount: the process that serves it is this one (its event loop answers the helper).
const sh = promisify(execFile);
const ls = async (d: string) => (await sh("ls", ["-A", d])).stdout.split("\n").filter(Boolean).sort();
const cat = async (f: string) => (await sh("cat", [f], { encoding: "buffer", maxBuffer: 64 << 20 })).stdout as unknown as Buffer;
const size = async (f: string) => Number((await sh("stat", ["-c", "%s", f])).stdout.trim());
const haveFuse = process.platform === "linux" && existsSync("/dev/fuse") && existsSync(helper);

// The command is Linux-only; its paths and unit file are POSIX (a Windows runner would write them with backslashes).
describe.skipIf(process.platform === "win32")("ddn mount: helper and unit", () => {
  it("finds the helper where it is told or next to the executable; the unit names the command and unmounts at stop", () => {
    expect(findHelper("/nonexistent/ddn-fuse", {}, "/nonexistent/ddn")).toBeNull();
    if (existsSync(helper)) expect(findHelper(helper, {}, "/nonexistent/ddn")).toBe(helper);
    const u = unitText({ exe: "/usr/local/bin/ddn", args: ["--profile=media", "mount", "--share=jellyfin", "/srv/media dir"], mountpoint: "/srv/media dir" });
    expect(u).toContain('ExecStart=/usr/local/bin/ddn --profile=media mount --share=jellyfin "/srv/media dir"');
    expect(u).toContain('ExecStopPost=-/usr/bin/fusermount3 -u -z "/srv/media dir"');
    expect(u).toContain("WantedBy=default.target");
    expect(u).toContain("Restart=on-failure");
  });

  it("the helper's socket stays within the limit of a Unix socket's path, and is the same for the same profile", async () => {
    const short = await socketPath("/home/u/.config/ddn/default", {});
    expect(short).toBe("/home/u/.config/ddn/default/mount/fuse.sock");
    const long = "/home/u/.config/ddn/env-" + "x".repeat(120);
    const a = await socketPath(long, { XDG_RUNTIME_DIR: tmpdir() });
    expect(Buffer.byteLength(a)).toBeLessThan(108);
    expect(await socketPath(long, { XDG_RUNTIME_DIR: tmpdir() })).toBe(a);
    expect(await socketPath(long + "y", { XDG_RUNTIME_DIR: tmpdir() })).not.toBe(a);
  });
});

describe.skipIf(!haveFuse)("ddn mount on a mount (FUSE)", () => {
  it("serves the account read-only, excludes serve on the profile, unmounts on stop, cache drop works", async () => {
    const fake = new FakeDiscord();
    const origin = await fake.listen();
    cleanups.push(() => fake.close());
    const dir = tmp("ddn-mount-srv-");
    const srv = new DdnServer({ dbPath: join(dir, "ddn.db"), mode: "metadata-only", rateLimits: false, signup: "open" });
    const { url } = await srv.listen(0);
    cleanups.push(() => srv.close());
    const key = newAccountKey();
    const dk = await generateDeviceKey();
    const a = await createAccountHttp(url, dk, key);
    const api = new HttpApi({ baseUrl: url, accountId: a.accountId, deviceId: a.deviceId, key: dk, instanceId: a.instanceId });
    const v = new WebhookVault(api, key, a.accountId);
    for (const c of ["1550000000000001001", "1550000000000001002"]) await v.addWebhook(await inspectForVault(new DiscordWebhookTransport({ apiOrigin: origin }), fake.addWebhook(c).url));
    const made = await createApiKey(api, { server: url, instanceId: a.instanceId, accountId: a.accountId, key }, "mount test");
    const cfg = tmp("ddn-mount-cfg-");
    const mkio = (extra: Record<string, string> = {}, stop?: AbortSignal) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = { out: (l) => void out.push(l), err: (l) => void err.push(l), env: { DDN_CONFIG_DIR: cfg, DDN_API_KEY: made.text, ...extra }, discordApiOrigin: origin, ...(stop ? { stop } : {}) };
      return { io, out, err };
    };

    // Files in the account (put through the command line, as a user would).
    const local = tmp("ddn-mount-local-");
    const data = new Uint8Array(randomBytes(3 * 1024 * 1024 + 77));
    writeFileSync(join(local, "movie.bin"), data);
    writeFileSync(join(local, "movie.pl.srt"), "1\n00:00:01,000 --> 00:00:02,000\nCześć\n");
    const P = mkio();
    expect(await main(["put", "--parents", "--json", join(local, "movie.bin"), join(local, "movie.pl.srt"), "/Anime/"], P.io)).toBe(0);

    const mp = join(tmp("ddn-mount-mp-"), "media");
    const stop = new AbortController();
    const M = mkio({}, stop.signal);
    const cacheDir = join(cfg, "mount-cache");
    const running = main(["mount", mp, "--cache-dir", cacheDir, "--helper", helper, "--cache-gb", "1", "--json"], M.io);
    for (let i = 0; i < 300 && !M.out.some((l) => l.includes('"mounted"')); i++) await sleep(100);
    expect(M.out.some((l) => l.includes('"event":"mounted"'))).toBe(true);

    // The files, bit for bit; the listing; read-only.
    expect(await ls(join(mp, "Anime"))).toEqual(["movie.bin", "movie.pl.srt"]);
    expect(await size(join(mp, "Anime", "movie.bin"))).toBe(data.byteLength);
    expect(sha(await cat(join(mp, "Anime", "movie.bin")))).toBe(sha(data));
    expect((await cat(join(mp, "Anime", "movie.pl.srt"))).toString("utf8")).toContain("Cześć");
    await expect(sh("sh", ["-c", `echo x > '${join(mp, "Anime", "new.txt")}'`])).rejects.toThrow();

    // The profile is taken: serve and other commands on it are refused (exit 7) while mounted.
    const S = mkio();
    expect(await main(["serve", "--listen", "127.0.0.1:0", "--json"], S.io)).toBe(7);
    expect(S.err.join("\n")).toMatch(/ddn mount/);
    expect(await main(["cache", "drop", "/Anime"], mkio().io)).toBe(7);

    // A second mount of the same profile: refused too, and a non-empty folder.
    const mp2 = join(tmp("ddn-mount-mp2-"), "media");
    expect(await main(["mount", mp2, "--helper", helper], mkio().io)).toBe(7);

    // Stop: unmounted, exit 0.
    stop.abort();
    expect(await running).toBe(0);
    // Unmounted: the folder is the empty one it was (listing it no longer goes through this process).
    for (let i = 0; i < 50 && (await ls(mp)).length; i++) await sleep(100);
    expect(await ls(mp)).toEqual([]);

    // The cache the mount kept (the files were read): `cache drop` frees it; the account is untouched.
    const kept = readdirSync(cacheDir).filter((n) => /\.(frag|pin|sub)$/.test(n));
    expect(kept.length).toBeGreaterThan(0);
    const D = mkio({}, undefined);
    expect(await main(["cache", "drop", "/Anime", "--cache-dir", cacheDir, "--json"], D.io)).toBe(0);
    expect(readdirSync(cacheDir).filter((n) => /\.(frag|pin|sub)$/.test(n))).toHaveLength(0);
    expect(D.out.join("\n")).toMatch(/"freed":\d+/);
    expect(await main(["ls", "/Anime"], mkio().io)).toBe(0);

    // A folder that is not empty.
    const full = tmp("ddn-mount-full-");
    writeFileSync(join(full, "x"), "x");
    const F = mkio();
    expect(await main(["mount", full, "--helper", helper], F.io)).toBe(2);
    expect(F.err.join("\n")).toMatch(/not empty/);
    // No helper: a clear message.
    const N = mkio();
    expect(await main(["mount", join(full, "y"), "--helper", "/nonexistent/ddn-fuse"], N.io)).toBe(2);
  }, 240_000);
});

describe.skipIf(process.platform === "win32")("ddn mount --systemd", () => {
  it("--systemd prints the unit and --install writes it, with no account", async () => {
    const cfg = tmp("ddn-mount-unit-");
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { out: (l) => void out.push(l), err: (l) => void err.push(l), env: { DDN_CONFIG_DIR: join(cfg, "none") } };
    expect(await main(["mount", "--systemd", "--share", "jellyfin", "--cache-gb", "20", "/srv/media"], io)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/ExecStart=.* mount --share=jellyfin --cache-gb=20 \/srv\/media/);
    out.length = 0;
    expect(await main(["mount", "--systemd", "--install", "--unit-dir", join(cfg, "units"), "/srv/media"], io)).toBe(0);
    expect(readFileSync(join(cfg, "units", "ddn-mount.service"), "utf8")).toContain("[Service]");
    expect(out.join("\n")).toContain("systemctl --user");
  });
});
