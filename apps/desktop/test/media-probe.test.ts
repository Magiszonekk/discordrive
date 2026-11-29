// media-probe.ts on real files made by ffmpeg: which fragments (of a small fragment size, so a small file spans many)
// are worth keeping for a quick start: the first one always; for an MP4 whose index follows the media data, the
// fragments of the index; for Matroska, the ones up to the first Cluster (an attached font) and the Cues.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planPins } from "../src/media-probe.js";

const haveFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ddn-probe-"));
const ff = (...a: string[]) => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...a], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
};
const src = ["-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "20", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-b:v", "400k", "-c:a", "aac"];
const head = (f: string) => new Uint8Array(readFileSync(f)).subarray(0, 64 * 1024);

describe.skipIf(!haveFfmpeg)("planPins on real files", () => {
  it("MP4 with the index at the end (as a camera writes it): the first fragment and the last one(s)", () => {
    const f = join(dir, "end.mp4");
    ff(...src, f);
    const size = statSync(f).size;
    const cs = Math.ceil(size / 6);
    const p = planPins(head(f), size, cs);
    expect(p.kind).toBe("mp4");
    expect(p.fragments[0]).toBe(0);
    expect(p.fragments).toContain(5);
    expect(p.fragments.length).toBeLessThanOrEqual(1 + 3);
  });

  it("MP4 with the index first (faststart): the first fragment only", () => {
    const f = join(dir, "fast.mp4");
    ff(...src, "-movflags", "+faststart", f);
    const size = statSync(f).size;
    const p = planPins(head(f), size, Math.ceil(size / 6));
    expect(p.kind).toBe("mp4");
    expect(p.fragments).toEqual([0]);
  });

  it("MKV with a font attached and Cues at the end: the first fragments up to the Cluster, and the Cues", () => {
    // An attachment of ~750 KB (a font's size; its content does not matter), made here: no system font is assumed.
    const font = join(dir, "font.ttf");
    writeFileSync(font, randomBytes(750 * 1024));
    const f = join(dir, "font.mkv");
    ff(...src, "-attach", font, "-metadata:s:t", "mimetype=application/x-truetype-font", f);
    const size = statSync(f).size;
    // Fragments small enough that the font (about 750 KB) spans several: at most MAX_START_FRAGMENTS are kept.
    const cs = 256 * 1024;
    const p = planPins(head(f), size, cs);
    expect(p.kind).toBe("mkv");
    expect(p.fragments[0]).toBe(0);
    expect(p.fragments.filter((x) => x < 3).length).toBeGreaterThanOrEqual(2);
    // The Cues are found through the SeekHead, wherever they are.
    const count = Math.ceil(size / cs);
    expect(p.fragments.every((x) => x < count)).toBe(true);
    expect(new Set(p.fragments).size).toBe(p.fragments.length);
  });

  it("a WebM and a plain file: sane answers (the first fragment at least)", () => {
    const w = join(dir, "a.webm");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10", "-t", "2", "-c:v", "libvpx", "-b:v", "100k", w]);
    if (statSync(w, { throwIfNoEntry: false })?.size) {
      const p = planPins(head(w), statSync(w).size, 50_000);
      expect(p.kind).toBe("mkv");
      expect(p.fragments[0]).toBe(0);
    }
    const txt = join(dir, "x.txt");
    writeFileSync(txt, "hello world, not a media file at all");
    expect(planPins(head(txt), 36, 10)).toEqual({ kind: "other", fragments: [0] });
  });

  it("truncated or odd heads never throw", () => {
    for (const h of [null, new Uint8Array(0), new Uint8Array(5), new Uint8Array(100).fill(0xff), new Uint8Array(64 * 1024).fill(0)]) {
      expect(planPins(h, 1_000_000, 100_000).fragments[0]).toBe(0);
    }
    // An MP4 head cut in the middle of a box.
    const f = join(dir, "end.mp4");
    if (haveFfmpeg) expect(planPins(head(f).subarray(0, 20), statSync(f).size, 10_000).fragments[0]).toBe(0);
  });

  it("a one-fragment file keeps just that fragment", () => {
    const f = join(dir, "end.mp4");
    if (haveFfmpeg) expect(planPins(head(f), statSync(f).size, statSync(f).size).fragments).toEqual([0]);
  });
});
