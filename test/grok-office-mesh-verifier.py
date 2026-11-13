#!/usr/bin/env python3
"""Benchmark artifact verifier/renderer for a grok-office mesh fixture.

Usage: python3 -B test/grok-office-mesh-verifier.py <owned-dir> <out-dir>

<owned-dir> must contain exactly: plan.svg, office.obj, office.mtl.
No network, no SVG script execution, no mtllib traversal, no model code.
Floor axes are X/Y (plan), Z is up. Room extents X 0-12, Y 0-8.
"""
import hashlib, json, math, os, re, sys

import numpy as np
from PIL import Image

PALETTE = {"navy": "#17324D", "teal": "#56B8AE", "oak": "#D4A071", "warm_gray": "#E9ECE8"}
ZONES = {"reception": lambda x, y: x < 6 and y < 4,
         "workstations": lambda x, y: x >= 6 and y < 4,
         "meeting": lambda x, y: x >= 6 and y >= 4,
         "lounge": lambda x, y: x < 6 and y >= 4}
FURNITURE = {"desks": ("desk", "table"), "seating": ("chair", "seat", "sofa", "stool"),
             "partitions": ("partition", "divider", "screen", "panel")}
ROOM = (0.0, 12.0, 0.0, 8.0)
HEX = re.compile(r"#[0-9a-fA-F]{6}\b")


def fail(msgs, msg):
    msgs.append(msg)
    return False


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def parse_obj(path, msgs):
    verts, faces, mtllib = [], [], []
    cur_mtl = None
    for ln, raw in enumerate(open(path, encoding="utf-8", errors="replace"), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        tok = line.split()
        key = tok[0]
        if key == "v":
            if len(tok) < 4:
                return fail(msgs, "obj line %d: short vertex" % ln), None
            try:
                v = [float(t) for t in tok[1:4]]
            except ValueError:
                return fail(msgs, "obj line %d: non-finite vertex" % ln), None
            if not all(math.isfinite(c) for c in v):
                return fail(msgs, "obj line %d: non-finite vertex" % ln), None
            verts.append(v)
        elif key == "f":
            idx = []
            for t in tok[1:]:
                try:
                    i = int(t.split("/")[0])
                except ValueError:
                    return fail(msgs, "obj line %d: bad face index" % ln), None
                idx.append(i - 1 if i > 0 else len(verts) + i)
            if len(idx) < 3 or any(i < 0 or i >= len(verts) for i in idx):
                return fail(msgs, "obj line %d: face index out of range" % ln), None
            faces.append((idx, cur_mtl))
        elif key == "usemtl":
            cur_mtl = tok[1] if len(tok) > 1 else None
        elif key == "mtllib":
            mtllib.append(" ".join(tok[1:]))  # recorded, never traversed
        elif key in ("vn", "vt", "s", "l", "p", "o", "g"):
            continue
        else:
            return fail(msgs, "obj line %d: unsupported statement %r" % (ln, key)), None
    if not verts or not faces:
        return fail(msgs, "obj: no vertices or no faces"), None
    return {"verts": np.asarray(verts, float), "faces": faces, "mtllib": mtllib}, msgs


def parse_mtl(path, msgs):
    out, name = {}, None
    for ln, raw in enumerate(open(path, encoding="utf-8", errors="replace"), 1):
        tok = raw.split()
        if not tok or tok[0].startswith("#"):
            continue
        if tok[0] == "newmtl":
            name = tok[1] if len(tok) > 1 else ""
            out[name] = {"Kd": None}
        elif tok[0] == "Kd" and name is not None and len(tok) >= 4:
            try:
                out[name]["Kd"] = tuple(float(c) for c in tok[1:4])
            except ValueError:
                return fail(msgs, "mtl line %d: bad Kd" % ln), None
    if not out:
        return fail(msgs, "mtl: no materials"), None
    return out, msgs


def parse_svg(path, msgs):
    txt = open(path, encoding="utf-8", errors="replace").read()
    if re.search(r"<script", txt, re.I):
        return fail(msgs, "svg: script element present (refused)"), None
    hexes = {h.upper() for h in HEX.findall(txt)}
    texts = re.findall(r"<(?:text|title)[^>]*>(.*?)</(?:text|title)>", txt, re.S | re.I)
    labels = " ".join(re.sub(r"<[^>]+>", " ", t) for t in texts).lower()
    rects = []
    for m in re.finditer(r"<rect\b[^>]*>", txt, re.I):
        tag = m.group(0)
        def attr(a, d=0.0):
            mm = re.search(a + r'\s*=\s*"([\-0-9.eE]+)"', tag)
            return float(mm.group(1)) if mm else d
        rects.append((attr("x"), attr("y"), attr("width"), attr("height")))
    return {"hexes": hexes, "labels": labels, "rects": rects}, msgs


def zone_of(x, y):
    for name, pred in ZONES.items():
        if pred(x, y):
            return name
    return None


def analyze(obj, mtl, svg, msgs):
    V = obj["verts"]
    ok = True
    lo, hi = V.min(axis=0), V.max(axis=0)
    if not (lo[0] >= ROOM[0] - 1e-6 and hi[0] <= ROOM[1] + 1e-6
            and lo[1] >= ROOM[2] - 1e-6 and hi[1] <= ROOM[3] + 1e-6):
        ok = fail(msgs, "mesh bounds outside room extents X0-12 Y0-8")
    zspan = float(hi[2] - lo[2])
    cents, nz = [], 0
    for idx, _m in obj["faces"]:
        p = V[idx]
        cents.append(p.mean(axis=0))
        n = np.cross(p[1] - p[0], p[2] - p[0])
        if np.linalg.norm(n) > 1e-12:
            nz += 1 if abs(n[2] / np.linalg.norm(n)) > 0.99 else 0
    nfaces = len(obj["faces"])
    if zspan < 0.5:
        ok = fail(msgs, "non-coplanarity fail: z-span %.4f < 0.5 (zero-floor planar control)" % zspan)
    if nfaces and nz == nfaces:
        ok = fail(msgs, "non-coplanarity fail: all faces horizontal (planar)")
    zones, kinds = {}, {k: 0 for k in FURNITURE}
    for c, (_idx, m) in zip(cents, obj["faces"]):
        z = zone_of(float(c[0]), float(c[1]))
        if z:
            zs = zones.setdefault(z, [0, 0.0, 0.0, 0.0])
            zs[0] += 1; zs[1] += float(c[0]); zs[2] += float(c[1]); zs[3] += float(c[2])
        if m:
            ml = m.lower()
            for kind, keys in FURNITURE.items():
                if any(k in ml for k in keys):
                    kinds[kind] += 1
    zones = {z: {"faces": v[0], "centroid": [round(v[1] / v[0], 3), round(v[2] / v[0], 3), round(v[3] / v[0], 3)]}
             for z, v in zones.items()}
    for z in ZONES:
        if z not in zones:
            ok = fail(msgs, "zone %r has no geometry" % z)
    for kind, n in kinds.items():
        if n == 0:
            ok = fail(msgs, "missing furniture category %r" % kind)
    pal_ok = True
    for pname, hexv in PALETTE.items():
        rgb = tuple(int(hexv[i:i + 2], 16) / 255.0 for i in (1, 3, 5))
        if not any(m.get("Kd") and all(abs(a - b) <= 0.02 for a, b in zip(m["Kd"], rgb)) for m in mtl.values()):
            pal_ok = fail(msgs, "palette %s %s not found in mtl Kd" % (pname, hexv))
    for z in ZONES:
        if z not in svg["labels"]:
            pal_ok = fail(msgs, "plan.svg missing zone label %r" % z)
    fp = {}
    for x, y, w, h in svg["rects"]:
        z = zone_of(x + w / 2, y + h / 2) if w > 0 and h > 0 else None
        if z:
            fp.setdefault(z, []).append([round(x, 2), round(y, 2), round(w, 2), round(h, 2)])
    return {"bounds": {"min": [round(float(c), 3) for c in lo], "max": [round(float(c), 3) for c in hi]},
            "z_span": round(zspan, 3), "zones": zones, "furniture": kinds, "plan_footprints": fp,
            "palette_ok": pal_ok, "ok": ok}, msgs


def render(V, faces, colors, eye, target, out, size=(900, 640)):
    """Numpy z-buffer renderer, flat shade, winding preserved (no flipping)."""
    eye = np.asarray(eye, float); target = np.asarray(target, float)
    f = target - eye; f = f / np.linalg.norm(f)
    up = np.array([0.0, 0.0, 1.0])
    r = np.cross(f, up); r = r / np.linalg.norm(r)
    u = np.cross(r, f)
    fl = 520.0
    img = np.tile(np.array([0.93, 0.94, 0.93]), (size[1], size[0], 1)).astype(float)
    zb = np.full((size[1], size[0]), np.inf)
    z0 = float(V[:, 2].min()) - 0.02
    floor = np.array([[ROOM[0] - 1, ROOM[2] - 1, z0], [ROOM[1] + 1, ROOM[2] - 1, z0],
                      [ROOM[1] + 1, ROOM[3] + 1, z0], [ROOM[0] - 1, ROOM[3] + 1, z0]])
    L = np.array([0.4, -0.5, 0.75]); L = L / np.linalg.norm(L)
    polys = [(floor, np.array([0.62, 0.64, 0.62]))]
    polys += [(V[idx], np.asarray(col, float)) for (idx, _m), col in zip(faces, colors)]
    for p, col in polys:
        for k in range(1, len(p) - 1):  # fan triangulation preserves winding
            tri = p[[0, k, k + 1]]
            rel = tri - eye
            ccx = rel @ r; ccy = rel @ u; ccz = np.maximum(rel @ f, 1e-6)
            px = ccx / ccz * fl + size[0] / 2
            py = size[1] / 2 - ccy / ccz * fl
            n = np.cross(tri[1] - tri[0], tri[2] - tri[0])
            nl = float(np.linalg.norm(n))
            if nl < 1e-12:
                continue
            inten = 0.35 + 0.65 * max(0.0, float(np.dot(n / nl, L)))
            colv = np.clip(col * inten, 0, 1)
            x0 = max(int(min(px)) - 1, 0); x1 = min(int(max(px)) + 1, size[0] - 1)
            y0 = max(int(min(py)) - 1, 0); y1 = min(int(max(py)) + 1, size[1] - 1)
            if x1 < x0 or y1 < y0:
                continue
            xs = np.arange(x0, x1 + 1); ys = np.arange(y0, y1 + 1)
            gx, gy = np.meshgrid(xs, ys)
            d = (px[1] - px[0]) * (py[2] - py[0]) - (px[2] - px[0]) * (py[1] - py[0])
            if abs(d) < 1e-9:
                continue
            w1 = ((gx - px[0]) * (py[2] - py[0]) - (px[2] - px[0]) * (gy - py[0])) / d
            w2 = ((px[1] - px[0]) * (gy - py[0]) - (gx - px[0]) * (py[1] - py[0])) / d
            w0 = 1 - w1 - w2
            inside = (w0 >= -1e-9) & (w1 >= -1e-9) & (w2 >= -1e-9)
            if not inside.any():
                continue
            z = w0 * ccz[0] + w1 * ccz[1] + w2 * ccz[2]
            sub_z = zb[y0:y1 + 1, x0:x1 + 1]
            upd = inside & (z < sub_z)
            if not upd.any():
                continue
            sub = img[y0:y1 + 1, x0:x1 + 1]
            sub[upd] = colv
            sub_z[upd] = z[upd]
    Image.fromarray((np.clip(img, 0, 1) * 255).astype(np.uint8)).save(out)


def verify(d, msgs):
    names = sorted(os.listdir(d))
    if names != ["office.mtl", "office.obj", "plan.svg"]:
        return fail(msgs, "dir must contain exactly plan.svg, office.obj, office.mtl; got %r" % names), None
    for n in names:
        p = os.path.join(d, n)
        if os.path.islink(p) or not os.path.isfile(p):
            return fail(msgs, "unexpected path entry %r" % n), None
    obj, msgs = parse_obj(os.path.join(d, "office.obj"), msgs)
    if obj is None:
        return False, None
    mtl, msgs = parse_mtl(os.path.join(d, "office.mtl"), msgs)
    svg, msgs = parse_svg(os.path.join(d, "plan.svg"), msgs)
    if mtl is None or svg is None:
        return False, None
    rep, msgs = analyze(obj, mtl, svg, msgs)
    rep["vertex_count"] = int(len(obj["verts"]))
    rep["face_count"] = int(len(obj["faces"]))
    rep["materials"] = {k: (list(v["Kd"]) if v["Kd"] else None) for k, v in mtl.items()}
    rep["mtllib_refs"] = obj["mtllib"]
    rep["hashes"] = {n: sha256(os.path.join(d, n)) for n in names}
    rep["ok"] = rep["ok"] and not msgs
    return rep["ok"], rep


def negative_control(outdir):
    """Planar zero-floor control must FAIL the non-coplanarity check."""
    d = os.path.join(outdir, "_control_planar")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "office.obj"), "w") as fh:
        fh.write("mtllib office.mtl\n"
                 "v 0 0 0\nv 12 0 0\nv 12 8 0\nv 0 8 0\n"
                 "v 2 1 0\nv 5 1 0\nv 5 3 0\nv 2 3 0\nv 8 1 0\nv 10 1 0\nv 10 3 0\nv 8 3 0\n"
                 "usemtl desk_oak\nf 5 6 7 8\nf 9 10 11 12\nusemtl navy_wall\nf 1 2 3 4\n")
    with open(os.path.join(d, "office.mtl"), "w") as fh:
        fh.write("newmtl desk_oak\nKd 0.83 0.63 0.44\nnewmtl navy_wall\nKd 0.09 0.20 0.30\n")
    with open(os.path.join(d, "plan.svg"), "w") as fh:
        fh.write('<svg xmlns="http://www.w3.org/2000/svg"><title>plan</title>'
                 '<text>reception</text><text>workstations</text><text>meeting</text><text>lounge</text>'
                 '<rect fill="#17324D" x="0" y="0" width="6" height="4"/></svg>')
    msgs = []
    ok, _ = verify(d, msgs)
    return {"expected": "fail", "actual_ok": bool(ok), "reasons": msgs,
            "control_defeats_verifier": (not ok) and any("coplanarity" in m for m in msgs)}


def main():
    if len(sys.argv) != 3:
        print(json.dumps({"error": "usage: grok-office-mesh-verifier.py <dir> <out>"}))
        return 2
    d, out = sys.argv[1], sys.argv[2]
    if not os.path.isdir(d):
        print(json.dumps({"error": "not a directory: " + d}))
        return 2
    os.makedirs(out, exist_ok=True)
    msgs = []
    ok, rep = verify(d, msgs)
    result = {"input_dir": os.path.abspath(d), "output_dir": os.path.abspath(out),
              "checks": msgs, "pass": bool(ok)}
    if rep:
        result.update(rep)
        obj, _ = parse_obj(os.path.join(d, "office.obj"), [])
        mtl, _ = parse_mtl(os.path.join(d, "office.mtl"), [])
        if obj and mtl:
            cols = [(mtl.get(m or "", {}).get("Kd") or (0.6, 0.6, 0.6)) for _i, m in obj["faces"]]
            cams = {"oblique_a": ((19.5, -15.0, 13.0), (6, 4, 0.9)),
                    "oblique_b": ((-13.5, -11.0, 8.5), (6, 4, 1.1))}
            result["renders"] = {}
            for name, (eye, tgt) in cams.items():
                p = os.path.join(out, "render_%s.png" % name)
                render(obj["verts"], obj["faces"], cols, eye, tgt, p)
                result["renders"][name] = {"file": os.path.basename(p), "sha256": sha256(p)}
    result["negative_control"] = negative_control(out)
    result["pass"] = bool(result["pass"] and result["negative_control"]["control_defeats_verifier"])
    print(json.dumps(result, indent=1, sort_keys=True))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
