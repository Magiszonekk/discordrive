// `ddn mount DIR`: the account as a read-only folder (FUSE), served by this process, for a media server or any
// program that reads files. The same disk as the desktop app's (apps/desktop/src/vdisk.ts: the helper ddn-fuse,
// the cache of decrypted fragments with its pins, subtitles and read-ahead), without a window.
//
//   ddn mount DIR [--share GROUP|all] [--cache-gb N] [--pin-gb N] [--read-ahead N] [--parallel N]
//                 [--auto-release-days N] [--cache-dir DIR] [--helper PATH] [--no-wait]
//   ddn mount --systemd [--unit-dir DIR] DIR …   print / install a systemd user unit for it (docs/jellyfin.md)
//   ddn cache drop PATH…                           free what the cache holds for files and folders (not while mounted)
//
// The profile is taken like `ddn serve` takes it: one process at a time per profile (`ddn serve` and `ddn mount`
// on the same profile exclude each other, exit 7); a second profile with the same key is the way to have both.
// Stops on SIGTERM / SIGINT (or the caller's signal): unmounts, closes the account, exit 0.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { CliError, EXIT } from "./profile.js";
import { emit, mustResolve, ROOTS, pathOfId, type Ctx } from "./cli.js";

/** Where the helper is looked for: --helper, DDN_FUSE, next to the executable, then PATH. */
export function findHelper(opt: string | undefined, env: NodeJS.ProcessEnv, exe = process.execPath): string | null {
  const names = process.platform === "win32" ? ["ddn-fuse.exe"] : ["ddn-fuse"];
  // A path given by the user may be relative (to the current folder); the ones from PATH are absolute already.
  const given = [opt, env.DDN_FUSE].filter((x): x is string => !!x).map((x) => resolve(x));
  const cands = [...given, ...names.map((n) => join(dirname(exe), n)), ...(env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean).flatMap((d) => names.map((n) => join(d, n)))];
  for (const c of cands) if (isAbsolute(c) && existsSync(c)) return c;
  return null;
}

/** `--name N` as a whole number in [lo, hi], or undefined when absent. */
function whole(c: Ctx, name: string, lo: number, hi: number): number | undefined {
  const v = c.p.opts.get(name);
  if (v === undefined) return undefined;
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < lo || n > hi) throw new CliError(EXIT.usage, `${name} must be a whole number from ${lo} to ${hi}`);
  return n;
}

/**
 * Where the helper's socket is: a Unix socket's path is limited (108 bytes on Linux), and a profile folder with a
 * long name (a key from the environment makes one per device) can pass it: then a short folder of ours under the
 * user's runtime directory, named by the profile, is used. 0700, made by the disk when it starts.
 */
export async function socketPath(profileDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const direct = join(profileDir, "mount", "fuse.sock");
  if (Buffer.byteLength(direct) < 100) return direct;
  const { createHash } = await import("node:crypto");
  const base = env.XDG_RUNTIME_DIR && existsSync(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : "/tmp";
  return join(base, `ddn-m-${process.getuid?.() ?? 0}-${createHash("sha256").update(profileDir).digest("hex").slice(0, 12)}`, "fuse.sock");
}

const quote = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/(["\\$`])/g, "\\$1")}"`);

/** The systemd user unit that runs `ddn mount` (text only; `install` writes it). */
export function unitText(o: { exe: string; args: string[]; mountpoint: string; description?: string }): string {
  return `[Unit]
Description=${o.description ?? "discordrive-next: the account as a folder (ddn mount)"}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${[o.exe, ...o.args].map(quote).join(" ")}
# A stop unmounts first; a mount left behind by a crash is taken down before the next start.
ExecStopPost=-/bin/sh -c 'mountpoint -q "$1" && fusermount3 -u -z "$1"; exit 0' sh ${quote(o.mountpoint)}
KillSignal=SIGTERM
TimeoutStopSec=60
Restart=on-failure
RestartSec=10
# The media server must not start before the folder is there: order it after this unit (After=ddn-mount.service) and
# give it RequiresMountsFor-style patience in its own unit; see docs/jellyfin.md.

[Install]
WantedBy=default.target
`;
}

export async function mount(c: Ctx): Promise<number> {
  const env = c.io.env ?? process.env;
  if (process.platform !== "linux") throw new CliError(EXIT.usage, "ddn mount works on Linux (FUSE)");
  const target = c.p.args[0];
  if (!target) throw new CliError(EXIT.usage, "usage: ddn mount DIR [--share GROUP|all] [--cache-gb N] … (ddn help)");
  const mountpoint = resolve(target);
  const share = c.p.opts.get("--share");
  const cacheGb = whole(c, "--cache-gb", 1, 100_000) ?? 10;
  const pinGb = whole(c, "--pin-gb", 0, 100_000);
  const readAhead = whole(c, "--read-ahead", 0, 32);
  const parallel = whole(c, "--parallel", 1, 64);
  const autoDays = whole(c, "--auto-release-days", 0, 3650) ?? 60;
  const cacheDir = typeof c.p.opts.get("--cache-dir") === "string" ? resolve(String(c.p.opts.get("--cache-dir"))) : join(c.profile.dir, "disk-cache");
  const helper = findHelper(typeof c.p.opts.get("--helper") === "string" ? String(c.p.opts.get("--helper")) : undefined, env);
  if (!helper) throw new CliError(EXIT.usage, "the FUSE helper ddn-fuse was not found: put it next to ddn, on PATH, or give --helper PATH / DDN_FUSE (it comes with the release, ddn-fuse-linux-x64 / -arm64)");

  const { Vdisk, FragDiskCache, resolveShare } = await import("../../desktop/src/vdisk.js");
  const why = Vdisk.unavailable(helper);
  if (why)
    throw new CliError(
      EXIT.usage,
      why === "no fusermount3" ? "fusermount3 is not installed (package fuse3)" : why === "no /dev/fuse" ? "this computer has no /dev/fuse (a container needs --device /dev/fuse)" : why === "helper not executable" ? `${helper} is not executable: chmod +x ${helper}` : why,
    );
  let shareSpec: string | undefined;
  if (typeof share === "string") {
    const r = resolveShare(share);
    if (r.error) throw new CliError(EXIT.usage, r.error);
    shareSpec = r.share;
  }

  // The folder: made when missing, empty when mounted over.
  try {
    mkdirSync(mountpoint, { recursive: true });
    if (readdirSync(mountpoint).length) throw new CliError(EXIT.usage, `${mountpoint} is not empty`);
  } catch (e) {
    if (e instanceof CliError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOTCONN") {
      // A mount nobody serves any more (a killed run): taken down here, then looked at again.
      spawnSync("fusermount3", ["-u", "-z", "-q", mountpoint]);
      try {
        if (readdirSync(mountpoint).length) throw new CliError(EXIT.usage, `${mountpoint} is not empty`);
      } catch (e2) {
        if (e2 instanceof CliError) throw e2;
        throw new CliError(EXIT.usage, `${mountpoint} is still mounted by an earlier run: fusermount3 -u -z ${mountpoint}`);
      }
    } else if (code === "EEXIST" || code === "ENOTDIR") throw new CliError(EXIT.usage, `${mountpoint} is a file, not a folder`);
    else
    throw new CliError(EXIT.failed, `${mountpoint}: ${String((e as Error).message)}`);
  }

  const cache = new FragDiskCache(cacheDir, cacheGb * 1024 ** 3);
  if (pinGb !== undefined) cache.pinLimit = pinGb * 1024 ** 3;
  const core = c.core as unknown as import("../../desktop/src/vdisk.js").VdiskCore & { vdiskTune(o: { parallel?: number; readAheadMax?: number }): void; vdiskReleaser: ((v: string[]) => number) | null };
  core.vdiskTune({ ...(readAhead !== undefined ? { readAheadMax: readAhead } : {}), ...(parallel !== undefined ? { parallel } : {}) });
  core.vdiskReleaser = (versions) => versions.reduce((b, v) => b + cache.dropVersion(v), 0);
  const say = (m: string) => {
    if (!c.json) c.io.err(`ddn mount: ${m}`);
  };
  // The disk reports through its state: an "error: …" is the reason it cannot run (the helper cannot mount, it
  // stopped for good); until it is mounted that fails the start, afterwards it stops the process.
  let giveUp: (e: CliError) => void = () => {};
  const failed = new Promise<never>((_, rej) => (giveUp = rej));
  failed.catch(() => {});
  const disk = new Vdisk({
    helper,
    mountpoint,
    socket: await socketPath(c.profile.dir, env),
    cache,
    core,
    noThumbnails: true,
    ...(shareSpec ? { share: shareSpec } : {}),
    log: (m) => say(m),
    onState: (s) => {
      if (c.json) c.io.out(JSON.stringify({ event: "state", state: s }));
      if (/^error: /.test(s)) giveUp(new CliError(EXIT.failed, s.replace(/^error: /, "")));
    },
  });
  await Promise.race([disk.start(), failed]);
  emit(c, { event: "mounted", mountpoint, share: shareSpec ?? null, cacheGb, cacheDir }, `mounted at ${mountpoint}${shareSpec ? ` (shared: ${shareSpec})` : ""}; stop with SIGTERM / Ctrl+C`);

  // The sweep of videos not played for a while: at start and every hour.
  const sweep = () => {
    if (autoDays <= 0) return;
    const r = cache.releaseOlderThan(Date.now() - autoDays * 86_400_000);
    if (r.versions) say(`freed ${r.bytes} bytes of ${r.versions} video(s) not played for ${autoDays} days`);
  };
  sweep();
  const timer = setInterval(sweep, 60 * 60_000);
  timer.unref?.();
  // The tree changed on another device: the folder shows it.
  const prevEvent = c.core.onEvent;
  c.core.onEvent = (e) => {
    if (e.type === "changed") disk.invalidate("all");
    prevEvent?.(e);
  };

  // Stop: SIGTERM / SIGINT or the caller's signal; or the disk giving up (the helper cannot run).
  const why2 = await new Promise<string>((done) => {
    const stop = (w: string) => () => done(w);
    process.once("SIGTERM", stop("SIGTERM"));
    process.once("SIGINT", stop("SIGINT"));
    c.io.stop?.addEventListener("abort", stop("stop"), { once: true });
    failed.catch((e) => done(`the disk stopped: ${String((e as Error).message)}`));
  });
  clearInterval(timer);
  say(`stopping (${why2})`);
  await disk.stop().catch(() => {});
  cache.flush();
  emit(c, { event: "unmounted" }, "unmounted");
  return /^the disk stopped/.test(why2) ? EXIT.failed : EXIT.ok;
}

/** `ddn mount --systemd DIR …`: the unit text on standard output, or installed into the user's unit folder (no account needed). */
export async function mountUnit(c: Pick<Ctx, "io" | "p" | "json">): Promise<number> {
  const target = c.p.args[0];
  if (!target) throw new CliError(EXIT.usage, "usage: ddn mount --systemd DIR … (the same options as ddn mount)");
  const mountpoint = resolve(target);
  const pass: string[] = [];
  for (const [k, v] of c.p.opts) if (!["--systemd", "--install", "--unit-dir", "--json", "--quiet", "-q"].includes(k)) pass.push(v === true ? k : `${k}=${v}`);
  // `--profile P` goes before the command (as everywhere), the other options after it.
  const profile = c.p.opts.has("--profile") ? [`--profile=${String(c.p.opts.get("--profile"))}`] : [];
  const args = [...profile, "mount", ...pass.filter((a) => !a.startsWith("--profile=")), mountpoint];
  // The bundle on Node (ddn-node.tar.gz) runs as `node ddn.cjs`: the unit must start the script, not node alone.
  const isNode = /(^|\/)(node|nodejs)$/.test(process.execPath) && !!process.argv[1] && !process.argv[1].startsWith("-");
  const exe = process.env.DDN_EXE || process.execPath;
  const text = unitText({ exe, args: isNode && !process.env.DDN_EXE ? [resolve(process.argv[1]!), ...args] : args, mountpoint });
  if (!c.p.opts.has("--install")) {
    c.io.out(text.trimEnd());
    return EXIT.ok;
  }
  const dir = typeof c.p.opts.get("--unit-dir") === "string" ? resolve(String(c.p.opts.get("--unit-dir"))) : join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "ddn-mount.service");
  writeFileSync(file, text, { mode: 0o644 });
  emit(c, { event: "installed", unit: file }, `installed ${file}\nnext: systemctl --user daemon-reload && systemctl --user enable --now ddn-mount.service\n(and once, to keep it running when you are logged out: loginctl enable-linger $USER)`);
  return EXIT.ok;
}

/** `ddn cache drop PATH…`: what the disk's cache holds for these files and folders is freed (the account is untouched). */
export async function cacheDrop(c: Ctx): Promise<number> {
  const sub = c.p.args[0];
  if (sub !== "drop") throw new CliError(EXIT.usage, "usage: ddn cache drop PATH…");
  const refs = c.p.args.slice(1);
  if (!refs.length) throw new CliError(EXIT.usage, "usage: ddn cache drop PATH…");
  const cacheDir = typeof c.p.opts.get("--cache-dir") === "string" ? resolve(String(c.p.opts.get("--cache-dir"))) : join(c.profile.dir, "disk-cache");
  if (!existsSync(cacheDir)) {
    emit(c, { freed: 0, files: 0 }, "nothing is kept (no cache yet)");
    return EXIT.ok;
  }
  const { FragDiskCache } = await import("../../desktop/src/vdisk.js");
  const cache = new FragDiskCache(cacheDir, 1024 ** 4);
  const core = c.core as unknown as { vdiskRelease(id: string, recursive?: boolean): { files: number; bytes: number }; vdiskReleaser: ((v: string[]) => number) | null };
  core.vdiskReleaser = (versions) => versions.reduce((b, v) => b + cache.dropVersion(v), 0);
  let files = 0;
  let bytes = 0;
  for (const ref of refs) {
    const id = mustResolve(c, ref);
    const r = core.vdiskRelease(id === ROOTS[c.space] ? "root" : id, true);
    files += r.files;
    bytes += r.bytes;
    emit(c, { path: pathOfId(c, id), files: r.files, freed: r.bytes }, `${pathOfId(c, id)}: ${r.bytes} bytes freed (${r.files} file(s))`);
  }
  cache.flush();
  void statSync;
  emit(c, { event: "done", files, freed: bytes }, null);
  return EXIT.ok;
}
