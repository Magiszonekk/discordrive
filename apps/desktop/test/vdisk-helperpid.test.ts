// helpersFor finds the helper processes of a mount point by what they were started as: the file the disk was told to use
// (any name: the release calls it ddn-fuse-linux-x64) or one named ddn-fuse*, serving exactly that mount point.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helpersFor } from "../src/vdisk.js";

describe.skipIf(process.platform !== "linux")("helpersFor", () => {
  it("finds a process by the given helper path, by a ddn-fuse* name, and not by another name or another mount point", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-hp-"));
    const sleep = spawnSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).stdout.trim();
    const mk = (name: string) => {
      const p = join(dir, name);
      copyFileSync(sleep, p);
      chmodSync(p, 0o755);
      return p;
    };
    // `sleep` ignores its first argument as a mount point: argv[1] is the number of seconds, so the "mount point" is "30".
    const kids = [mk("ddn-fuse"), mk("ddn-fuse-linux-x64"), mk("other-name")].map((p) => ({ p, c: spawn(p, ["30"], { stdio: "ignore" }) }));
    await new Promise((r) => setTimeout(r, 200));
    const pid = (n: string) => kids.find((k) => k.p.endsWith(n))!.c.pid!;
    try {
      const all = helpersFor("30");
      expect(all).toContain(pid("/ddn-fuse"));
      expect(all).toContain(pid("/ddn-fuse-linux-x64"));
      expect(all).not.toContain(pid("/other-name"));
      // A path given explicitly finds a process of any name (exact path), and only that one.
      expect(helpersFor("30", kids.find((k) => k.p.endsWith("other-name"))!.p)).toContain(pid("/other-name"));
      expect(helpersFor("31")).toEqual([]);
    } finally {
      for (const k of kids) k.c.kill("SIGKILL");
    }
  });
});
