"""Fetch raw Sentinel-2 L2A bands (B02, B03, B04) from openEO on CDSE as a GeoTIFF.

The colour pipeline runs locally (see render.py). openEO is only used to fetch the data.

Usage: uv run fetch.py [--lon -80.59605 --lat 25.15989 --date 2019-12-12 --width 3840 --height 2160]
"""

import argparse
import datetime as dt
from pathlib import Path

import openeo
from pyproj import CRS, Transformer

BACKEND = "openeo.dataspace.copernicus.eu"  # alt: "openeosh.dataspace.copernicus.eu" (uses Sentinel Hub PUs)


def utm_bbox(lon: float, lat: float, width_px: int, height_px: int, res: float = 10.0):
    """Bbox in the local UTM zone, centred on lon/lat, snapped to the 10 m S2 grid."""
    zone = int((lon + 180) // 6) + 1
    epsg = (32600 if lat >= 0 else 32700) + zone
    x, y = Transformer.from_crs(4326, epsg, always_xy=True).transform(lon, lat)
    west = round((x - width_px * res / 2) / res) * res
    south = round((y - height_px * res / 2) / res) * res
    return {
        "west": west,
        "south": south,
        "east": west + width_px * res,
        "north": south + height_px * res,
        "crs": CRS.from_epsg(epsg).to_string(),
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--lon", type=float, default=-80.59605)
    p.add_argument("--lat", type=float, default=25.15989)
    p.add_argument("--date", default="2019-12-12")
    p.add_argument("--width", type=int, default=3840)
    p.add_argument("--height", type=int, default=2160)
    p.add_argument("--out", type=Path, default=Path("data/keys_2019-12-12.tif"))
    args = p.parse_args()

    bbox = utm_bbox(args.lon, args.lat, args.width, args.height)
    print("bbox:", bbox)

    con = openeo.connect(BACKEND).authenticate_oidc(max_poll_time=1200)

    # The end of the temporal extent is exclusive, so this selects a single day.
    end = (dt.date.fromisoformat(args.date) + dt.timedelta(days=1)).isoformat()
    cube = con.load_collection(
        "SENTINEL2_L2A",
        spatial_extent=bbox,
        temporal_extent=[args.date, end],
        bands=["B02", "B03", "B04"],
    )
    # Collapse the time axis: a day may span two overlapping granules.
    cube = cube.reduce_dimension(dimension="t", reducer="max")

    args.out.parent.mkdir(parents=True, exist_ok=True)
    try:
        # Try synchronous processing first; large areas may need a batch job.
        cube.download(args.out, format="GTiff")
    except openeo.rest.OpenEoApiPlainError as e:
        print(f"sync download failed ({e}); falling back to a batch job")
        job = cube.create_job(title=f"s2-hdr {args.date}", out_format="GTiff")
        job.start_and_wait()
        assets = job.get_results().get_assets()
        tifs = [a for a in assets if a.name.endswith((".tif", ".tiff"))]
        assert len(tifs) == 1, [a.name for a in assets]
        tifs[0].download(args.out)
    print("wrote", args.out)


if __name__ == "__main__":
    main()
