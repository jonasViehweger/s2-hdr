"""Render Sentinel-2 B02/B03/B04 reflectance to an HDR image (Rec.2020 primaries, PQ transfer).

Pipeline (all scene-linear until the final PQ encode):
  1. DN -> reflectance (L2A scaling, optional offset)
  2. reflectance -> CIE XYZ (D65) with a colour mapping from web/src/looks.json
     (default: the Sovdat et al. / sentinel-hub "natural color" fit)
  3. "Look" curve: the script's lightness gamma in CIELAB, but without clipping at L=1.
     Below SDR white this matches the SDR script; above it, highlights keep going.
  4. Map relative luminance to absolute nits: 1.0 (SDR white) -> --white nits (default 203, BT.2408)
  5. Roll off highlights smoothly to --peak nits, scaling RGB together to preserve hue
  6. XYZ -> linear Rec.2020, PQ (SMPTE ST 2084) encode, 16-bit PNG with a cICP chunk

The 16-bit PNG with cICP is itself viewable as HDR in Chromium. If avifenc/cjxl are on PATH,
it is also encoded to AVIF and JPEG XL.

Also writes an SDR preview (same look, highlights clipped) for comparison.
"""

import argparse
import json
import shutil
import struct
import subprocess
import sys
import zlib
from pathlib import Path

import numpy as np
import tifffile

# --- colour science ---------------------------------------------------------

# Colour mappings (band reflectance -> XYZ) and look presets, shared with the web app.
LOOKS = json.loads((Path(__file__).parent / "web/src/looks.json").read_text())

XYZ_TO_REC2020 = np.array([
    [1.7166512, -0.3556708, -0.2533663],
    [-0.6666844, 1.6164812, 0.0157685],
    [0.0176399, -0.0427706, 0.9421031],
])
XYZ_TO_SRGB = np.array([
    [3.2404542, -1.5371385, -0.4985314],
    [-0.9692660, 1.8760108, 0.0415560],
    [0.0556434, -0.2040259, 1.0572252],
])
D65 = np.array([0.95047, 1.0, 1.08883])


def lab_f(t):
    d = 6 / 29
    return np.where(t > d**3, np.cbrt(np.maximum(t, 0)), t / (3 * d * d) + 4 / 29)


def lab_finv(t):
    d = 6 / 29
    return np.where(t > d, t**3, 3 * d * d * (t - 4 / 29))


def look(xyz, gain, gamma, saturation=1.0):
    """The SDR script's tone curve: scale, then L' = L**gamma in CIELAB (L normalised to 0..1),
    with a and b scaled by `saturation`.

    L is not clipped, so reflectance above the SDR white point maps to L' > 1
    (relative luminance > 1), which is the HDR headroom.
    """
    xyz = xyz * gain
    fx, fy, fz = (lab_f(xyz[..., i] / D65[i]) for i in range(3))
    L = (116 * fy - 16) / 100
    a = 500 * (fx - fy) * saturation
    b = 200 * (fy - fz) * saturation
    L = np.sign(L) * np.abs(L) ** gamma
    fy = (100 * L + 16) / 116
    out = np.stack([lab_finv(fy + a / 500), lab_finv(fy), lab_finv(fy - b / 200)], -1)
    return out * D65


def rolloff(y, knee, peak):
    """Identity below `knee`, then a shoulder in log-luminance asymptotic to `peak`.

    Working in log space spreads the huge range of cloud brightness (bright cumulus
    can exceed 10x SDR white after the look curve) across the headroom instead of
    piling it up just under `peak`. Slope is continuous (1) at the knee.
    """
    a = np.log(peak / knee)
    x = np.log(np.maximum(y, 1e-9) / knee)
    return np.where(y <= knee, y, knee * np.exp(a * (1 - np.exp(-x / a))))


def pq_encode(nits):
    m1, m2 = 2610 / 16384, 2523 / 4096 * 128
    c1, c2, c3 = 3424 / 4096, 2413 / 4096 * 32, 2392 / 4096 * 32
    y = np.clip(nits / 10000, 0, 1) ** m1
    return ((c1 + c2 * y) / (1 + c3 * y)) ** m2


def srgb_encode(x):
    x = np.clip(x, 0, 1)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * x ** (1 / 2.4) - 0.055)


# --- PNG writer with cICP ---------------------------------------------------

def _chunk(tag, data):
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))


def write_png16(path, rgb16, cicp=None):
    h, w, _ = rgb16.shape
    raw = np.empty((h, 1 + w * 6), np.uint8)
    raw[:, 0] = 0
    raw[:, 1:] = rgb16.astype(">u2").reshape(h, -1).view(np.uint8)
    png = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 16, 2, 0, 0, 0))
    if cicp:
        # primaries, transfer, matrix (0 = RGB), full range
        png += _chunk(b"cICP", bytes([*cicp, 0, 1]))
    png += _chunk(b"IDAT", zlib.compress(raw.tobytes(), 6)) + _chunk(b"IEND", b"")
    Path(path).write_bytes(png)


# --- main -------------------------------------------------------------------

def main():
    p = argparse.ArgumentParser()
    p.add_argument("tif", type=Path)
    p.add_argument("--out", type=Path, default=Path("out"))
    p.add_argument("--offset", type=float, default=None,
                   help="DN offset to add before /10000 (L2A baseline>=04.00 uses -1000). "
                        "Default: guess from data.")
    p.add_argument("--look", default="natural", choices=LOOKS["looks"], help="preset from looks.json")
    p.add_argument("--colour", choices=LOOKS["colours"], help="colour mapping (default: the look's)")
    p.add_argument("--balance", type=float, nargs=3, default=[1, 1, 1], metavar=("B02", "B03", "B04"),
                   help="extra per-band gain on top of the mapping's weights")
    for k, h in [("gain", "2.5 => reflectance 0.4 is SDR white"), ("gamma", "CIELAB lightness gamma"),
                 ("saturation", "CIELAB chroma scale"), ("white", "nits for SDR white"),
                 ("knee", "shoulder start in nits"), ("peak", "peak nits for the highlight roll-off")]:
        p.add_argument(f"--{k}", type=float, default=None, help=f"{h} (default: the look's)")
    p.add_argument("--name", default=None)
    args = p.parse_args()
    preset = LOOKS["looks"][args.look]
    for k in ("gain", "gamma", "saturation", "white", "knee", "peak"):
        if getattr(args, k) is None:
            setattr(args, k, preset[k])
    colour = LOOKS["colours"][args.colour or preset["colour"]]
    print(f"look {args.look}, colour {args.colour or preset['colour']}:",
          {k: getattr(args, k) for k in ("gain", "gamma", "saturation", "white", "knee", "peak")})

    dn = tifffile.imread(args.tif).astype(np.float32)
    if dn.shape[0] == 3:  # band-first
        dn = np.moveaxis(dn, 0, -1)
    nodata = (dn == 0).all(-1) | (dn <= -32768).any(-1)
    print(f"nodata fraction: {nodata.mean():.1%}")
    print("DN percentiles (1/50/99/99.9) per band:",
          np.percentile(dn[~nodata], [1, 50, 99, 99.9], axis=0).round().T.tolist())
    offset = args.offset
    if offset is None:
        # Clear deep water in the blue band is ~0.02-0.06 reflectance. If the
        # 1st percentile of B02 is above ~1000, the offset hasn't been applied.
        offset = -1000.0 if np.percentile(dn[~nodata, 0], 1) > 1000 else 0.0
    print("using DN offset", offset)
    # Negative surface reflectance (atmospheric over-correction over dark water) is unphysical.
    refl = np.maximum((dn + offset) / 10000, 0)

    weights = np.array(colour["weights"]) * np.array(args.balance)
    xyz = np.einsum("ij,...j->...i", np.array(colour["matrix"]), refl * weights)
    rel = look(xyz, args.gain, args.gamma, args.saturation)  # relative: Y=1 is SDR white
    name = args.name or f"{args.tif.stem}_{args.look}"
    args.out.mkdir(parents=True, exist_ok=True)

    # SDR preview: same look, clipped.
    sdr = srgb_encode(np.einsum("ij,...j->...i", XYZ_TO_SRGB, rel))
    sdr[nodata] = 0
    write_png16(args.out / f"{name}_sdr.png", np.round(sdr * 65535).astype(np.uint16))

    # HDR
    xyz_nits = rel * args.white
    y = xyz_nits[..., 1]
    knee = min(args.knee, args.peak * 0.9)  # as pipeline.js
    scale = np.where(y > 0, rolloff(y, knee, args.peak) / np.maximum(y, 1e-6), 1.0)
    rgb = np.einsum("ij,...j->...i", XYZ_TO_REC2020, xyz_nits * scale[..., None])
    rgb = np.clip(rgb, 0, None)
    lum = (y * scale)[~nodata]
    print("HDR luminance percentiles (50/90/99/99.9/max) nits:",
          np.percentile(lum, [50, 90, 99, 99.9, 100]).round(1).tolist())
    pq = pq_encode(rgb)
    pq[nodata] = 0
    hdr_png = args.out / f"{name}_hdr_pq.png"
    write_png16(hdr_png, np.round(pq * 65535).astype(np.uint16), cicp=(9, 16))
    print("wrote", hdr_png)

    # CLLI: max content light level, max frame-average light level
    clli = f"{int(np.ceil(lum.max()))},{int(np.ceil(lum.mean()))}"
    if shutil.which("avifenc"):
        out = hdr_png.with_suffix(".avif")
        subprocess.run(["avifenc", "-q", "90", "-s", "4", "-d", "12", "-y", "444",
                        "--cicp", "9/16/9", "--clli", clli, hdr_png, out], check=True)
        print("wrote", out)
    else:
        hint = " (brew install libavif)" if sys.platform == "darwin" else ""
        print(f"avifenc not found{hint}; skipping AVIF")
    if shutil.which("cjxl"):
        out = hdr_png.with_suffix(".jxl")
        subprocess.run(["cjxl", "-d", "1", "-x", "color_space=RGB_D65_202_Rel_PeQ",
                        hdr_png, out], check=True)
        print("wrote", out)
    else:
        hint = " (brew install jpeg-xl)" if sys.platform == "darwin" else ""
        print(f"cjxl not found{hint}; skipping JPEG XL")
    if sys.platform == "darwin" and shutil.which("sips"):
        out = hdr_png.with_suffix(".heic")
        subprocess.run(["sips", "-s", "format", "heic", str(hdr_png), "--out", str(out)],
                       check=True, stdout=subprocess.DEVNULL)
        print("wrote", out)


if __name__ == "__main__":
    main()
