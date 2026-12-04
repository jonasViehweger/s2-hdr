# Sentinel 2 HDR

This is a Web UI to make it more straightforward to generate beautiful
High Dynamic Range 4k Satellite Image desktop Wallpapers. It is outputting HDR Jpeg XL (JXL), this works for setting Desktop Wallpapers with Gnome 48+, but I haven't tested with any other OS.

100% vibe coded, please don't expect much.

Some results which in the browser will only look good on a HDR display in Chrome (Firefox does not support JXL HDR at the moment).

![sahara](./examples/sahara.jxl)
![bahamas-tongue-of-the-ocean](./examples/bahamas-tongue-of-the-ocean.jxl)
![sundarbans](./examples/sundarbans.jxl)
![carribean](./examples/carribean.jxl)
![namibia](./examples/namibia-too-high-contrast.jxl)

## Running on macOS

### Web UI (recommended)
Requires [Bun](https://bun.sh) or Node 22+ (the WASM JXL encoder is prebuilt in `web/src/wasm/`):

```bash
cd web
bun install   # or: npm install
bun run dev   # or: npm run dev  -> http://localhost:1410
```

Open `http://localhost:1410` in Chrome or Safari on an HDR/XDR display and sign in with a free [CDSE](https://dataspace.copernicus.eu/) account.

### Python CLI (`fetch.py` / `render.py`)
Requires `uv` (Python >= 3.13):

```bash
uv run fetch.py --lon -80.59605 --lat 25.15989 --date 2019-12-12
uv run render.py data/keys_2019-12-12.tif
```

On macOS, `render.py` writes 16-bit Rec.2100 PQ PNG, SDR PNG, and 10-bit Rec.2100 PQ HEIC (via `sips`). For CLI `.jxl` / `.avif` output as well, install `brew install jpeg-xl libavif`.

