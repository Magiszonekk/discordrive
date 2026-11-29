// The disk is set up by the agent at start, before the account is open (N137-a): tuning the reader then must not
// throw, the values must apply once the account is open, and one failed setup must not make the later ones do nothing.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DdnServer, FakeDiscord } from "@ddv4/metadata-client/node";
import { AppCore } from "../../web-mo/src/app-core.js";
import { nodePlatform } from "../src/agent/node-platform.js";
import { serialQueue } from "../src/agent/serial.js";

const fake = new FakeDiscord();
const servers: DdnServer[] = [];
afterAll(async () => {
  for (const s of servers) await s.close().catch(() => {});
  await fake.close();
});

describe("disk setup before the account is open", () => {
  it("vdiskTune before open does not throw and applies after open (and after a rebuild of the client)", async () => {
    const origin = await fake.listen();
    const srv = new DdnServer({ rateLimits: false, signup: "open" });
    servers.push(srv);
    const { url } = await srv.listen(0);
    const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-setup-"));
    const core = new AppCore({ discordApiOrigin: origin }, nodePlatform({ dataDir: join(base, "data") }));
    // Not signed in yet: what the agent's setVdisk does at start.
    expect(() => core.vdiskTune({ readAheadMax: 2, parallel: 3 })).not.toThrow();
    await core.createAccount(url, "setup test");
    await core.open();
    const reader = (core as unknown as { c(): { diskReader: { parallel: number; readAheadMax: number } } }).c().diskReader;
    expect(reader.readAheadMax).toBe(2);
    expect(reader.parallel).toBe(3);
    // A later change goes to the open client at once.
    core.vdiskTune({ readAheadMax: 5 });
    expect(reader.readAheadMax).toBe(5);
    expect(reader.parallel).toBe(3);
  }, 30_000);

  it("a failed job does not poison the queue: the next ones run, the error is reported", async () => {
    const errs: string[] = [];
    const q = serialQueue((e) => errs.push(String((e as Error).message)));
    const ran: string[] = [];
    await q(async () => {
      throw new Error("not signed in");
    });
    await q(async () => void ran.push("second"));
    await Promise.all([q(async () => void ran.push("third")), q(async () => void ran.push("fourth"))]);
    expect(errs).toEqual(["not signed in"]);
    expect(ran).toEqual(["second", "third", "fourth"]);
  });

  it("jobs run one after another, not side by side", async () => {
    const q = serialQueue();
    let active = 0;
    let peak = 0;
    const job = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    };
    await Promise.all([q(job), q(job), q(job)]);
    expect(peak).toBe(1);
  });
});
