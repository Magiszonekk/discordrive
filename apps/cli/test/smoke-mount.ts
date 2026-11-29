// Smoke test of `ddn mount` with a built executable and the helper (CI, Linux): a local instance with a fake Discord,
// an account, a file put through the command line, then `ddn mount` in a process of its own: the folder lists the file,
// reads it bit for bit, SIGTERM unmounts it and the process ends with 0.
//   DDN_BIN=apps/cli/dist/ddn-linux-x64 DDN_FUSE=/path/to/ddn-fuse npx tsx apps/cli/test/smoke-mount.ts
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DiscordWebhookTransport, HttpApi, WebhookVault, createAccountHttp, createApiKey, generateDeviceKey, inspectForVault, newAccountKey } from "@ddv4/metadata-client";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";

const bin = process.env.DDN_BIN;
const helper = process.env.DDN_FUSE;
if (!bin || !helper || !existsSync(bin) || !existsSync(helper)) throw new Error("DDN_BIN and DDN_FUSE must name existing files");
if (!existsSync("/dev/fuse")) {
  console.log(JSON.stringify({ skipped: "no /dev/fuse" }));
  process.exit(0);
}
const run = promisify(execFile);
const tmp = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-mount-smoke-"));
const fake = new FakeDiscord();
const origin = await fake.listen();
const srv = new DdnServer({ dbPath: join(tmp, "ddn.db"), mode: "metadata-only", rateLimits: false, signup: "open" });
const { url } = await srv.listen(0);
const key = newAccountKey();
const dk = await generateDeviceKey();
const a = await createAccountHttp(url, dk, key);
const api = new HttpApi({ baseUrl: url, accountId: a.accountId, deviceId: a.deviceId, key: dk, instanceId: a.instanceId });
const v = new WebhookVault(api, key, a.accountId);
for (const c of ["1550000000000002001", "1550000000000002002"]) await v.addWebhook(await inspectForVault(new DiscordWebhookTransport({ apiOrigin: origin }), fake.addWebhook(c).url));
const made = await createApiKey(api, { server: url, instanceId: a.instanceId, accountId: a.accountId, key }, "mount smoke");
// The helper is used under the name the release gives it (ddn-fuse-linux-x64): no renaming.
const env = { ...process.env, DDN_CONFIG_DIR: join(tmp, "cfg"), DDN_API_KEY: made.text, DDN_TEST_DISCORD_ORIGIN: origin, DDN_FUSE: helper };
const ddn = (...a: string[]) => run(bin, a, { env, encoding: "utf8" });

const data = randomBytes(12 * 1024 * 1024 + 5);
const src = join(tmp, "film.bin");
writeFileSync(src, data);
await ddn("put", "--parents", src, "/Anime/");
const mp = join(tmp, "media");
mkdirSync(mp);
const child = spawn(bin, ["mount", mp, "--json", "--cache-gb", "1"], { env, stdio: ["ignore", "pipe", "pipe"] });
let out = "";
let err = "";
child.stdout.on("data", (d) => (out += d));
child.stderr.on("data", (d) => (err += d));
const exited = new Promise<number>((res) => child.once("exit", (c) => res(c ?? -1)));
const t0 = Date.now();
while (!out.includes('"mounted"') && Date.now() - t0 < 60_000) await new Promise((r) => setTimeout(r, 100));
const mounted = out.includes('"mounted"');
const listed = mounted ? (await run("ls", [join(mp, "Anime")], { encoding: "utf8" })).stdout.trim() : "";
const sha = mounted ? createHash("sha256").update((await run("cat", [join(mp, "Anime", "film.bin")], { encoding: "buffer", maxBuffer: 64 << 20 })).stdout as unknown as Buffer).digest("hex") : "";
child.kill("SIGTERM");
const code = await Promise.race([exited, new Promise<number>((r) => setTimeout(() => r(-2), 30_000))]);
const after = (await run("ls", ["-A", mp], { encoding: "utf8" })).stdout.trim();
const r = { mounted, listed, shaOk: sha === createHash("sha256").update(data).digest("hex"), exit: code, emptyAfter: after === "", err: err.slice(-300) };
console.log(JSON.stringify(r));
await srv.close();
await fake.close();
if (!(r.mounted && r.listed === "film.bin" && r.shaOk && r.exit === 0 && r.emptyAfter)) process.exit(1);
process.exit(0);
