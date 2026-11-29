// helpersFor finds the helper processes of a mount point by what they were started as: the file the disk was told to use
// (any name: the release calls it ddn-fuse-linux-x64) or one named ddn-fuse*, serving exactly that mount point.
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { helpersFor } from "../src/vdisk.js";

describe.skipIf(process.platform !== "linux")("helpersFor", () => {
  it("finds a process by the given helper path, by a ddn-fuse* name, and not by another name or another mount point", async () => {
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-hp-"));
    // A process whose argv[0] is the given path and argv[1] a "mount point", with no copy of any binary (a runner's `sleep`
    // may be a multi-call program that ends when renamed): bash's `exec -a`. `sleep 30` stays the mount point "30".
    const mk = (name: string) => join(dir, name);
    const kids = [mk("ddn-fuse"), mk("ddn-fuse-linux-x64"), mk("other-name")].map((p) => ({ p, c: spawn("bash", ["-c", 'exec -a "$0" sleep "$1"', p, "30"], { stdio: "ignore" }) }));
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
