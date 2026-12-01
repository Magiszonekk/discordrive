#!/usr/bin/env python3
"""Builds app/src/main/assets/places/cities.bin, the offline list of towns the Gallery names photo places from.

Source: GeoNames (https://www.geonames.org), CC BY 4.0. Inputs, from https://download.geonames.org/export/dump/:
  cities5000.txt          (from cities5000.zip: every town with 5000+ inhabitants)
  alternateNamesV2.zip    (optional: Polish names)

    python3 build-places.py cities5000.txt [alternateNamesV2.zip] > ../app/src/main/assets/places/cities.bin

File layout (big endian): "DDNP", version 1 (u8), n (u32); n records of
lat (i32, 1e-5 degrees), lon (i32), country (2 ASCII bytes), population (u32), name offset (u32), Polish name
offset (u32, 0xFFFFFFFF = none), sorted by latitude; then the strings: length (u32) and zero-terminated UTF-8
texts. Districts of a city (feature code PPLX) are left out: a photo taken in Nowa Huta belongs to Kraków.
"""
import struct, sys, zipfile

NONE = 0xFFFFFFFF


def polish_names(path, wanted):
    best = {}
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.startswith("alternateNamesV2") and n.endswith(".txt"))
        with z.open(name) as f:
            for raw in f:
                p = raw.decode("utf-8", "replace").rstrip("\n").split("\t")
                if len(p) < 8 or p[2] != "pl":
                    continue
                gid = int(p[1])
                if gid not in wanted:
                    continue
                if p[6] == "1" or p[7] == "1":  # colloquial, historic
                    continue
                score = 2 if p[4] == "1" else 1
                if gid not in best or score > best[gid][0]:
                    best[gid] = (score, p[3])
    return {k: v[1] for k, v in best.items()}


def main():
    rows = []
    for line in open(sys.argv[1], encoding="utf-8"):
        p = line.rstrip("\n").split("\t")
        if p[7] == "PPLX":
            continue
        rows.append((int(p[0]), p[1], float(p[4]), float(p[5]), p[8], int(p[14] or 0)))
    pl = polish_names(sys.argv[2], {r[0] for r in rows}) if len(sys.argv) > 2 else {}
    rows.sort(key=lambda r: (r[2], r[3], r[0]))
    blob = bytearray(b"\0")  # offset 0 is never a name
    offsets = {}

    def put(s):
        if s not in offsets:
            offsets[s] = len(blob)
            blob.extend(s.encode("utf-8") + b"\0")
        return offsets[s]

    recs = bytearray()
    for gid, name, lat, lon, cc, pop in rows:
        n = put(name)
        pn = pl.get(gid)
        pn = put(pn) if pn and pn != name else NONE
        recs += struct.pack(">ii2sIII", round(lat * 1e5), round(lon * 1e5), cc.encode("ascii"), min(pop, 0xFFFFFFFF), n, pn)
    out = sys.stdout.buffer
    out.write(b"DDNP" + struct.pack(">BI", 1, len(rows)) + recs + struct.pack(">I", len(blob)) + blob)
    sys.stderr.write(f"{len(rows)} towns, {len(pl)} Polish names, {len(blob)} B of text\n")


main()
