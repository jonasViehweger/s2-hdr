// Exif and XMP metadata for exported wallpapers (stored as JXL "Exif" and "xml " boxes).
//
// The Copernicus Sentinel data licence asks derived products to carry the notice
// "Contains modified Copernicus Sentinel data [year]"; it goes into Exif Copyright and dc:rights.

// Namespace for the project-specific XMP fields. `.invalid` is a reserved TLD: swap in a URL on a
// domain we own once the project has one (readers only use it as an identifier).
export const XMP_NS = 'http://ns.s2-hdr.invalid/1.0/';

/**
 * @typedef {object} WallpaperInfo
 * @property {'L1C'|'L2A'} level
 * @property {string} sensingTime ISO 8601 UTC of the acquisition (from STAC)
 * @property {string[]} platforms e.g. ['sentinel-2a']
 * @property {string[]} products STAC item ids used
 * @property {number} lat
 * @property {number} lon  centre of the frame
 * @property {{west, south, east, north, crs}} bbox
 * @property {number} width
 * @property {number} height
 * @property {number} metresPerPixel
 * @property {string} look preset key, with ' (modified)' if edited
 * @property {object} params render parameters (gain, gamma, matrix, ...)
 * @property {string} backend openEO backend URL
 */

export const attribution = (info) => `Contains modified Copernicus Sentinel data ${info.sensingTime.slice(0, 4)}`;

export function describe(info) {
  const sats = info.platforms.map((p) => p.replace(/^sentinel-(\w+)$/i, (_, s) => `Sentinel-${s.toUpperCase()}`)).join(', ');
  return `Sentinel-2 ${info.level} (${sats}), ${info.sensingTime.slice(0, 10)}, ` +
    `${fmtCoord(info.lat, 'N', 'S')} ${fmtCoord(info.lon, 'E', 'W')}, ${info.metresPerPixel.toFixed(1)} m/px`;
}
const fmtCoord = (v, pos, neg) => `${Math.abs(v).toFixed(5)}°${v >= 0 ? pos : neg}`;

// ------------------------------------------------------------------ Exif

const T = { BYTE: 1, ASCII: 2, SHORT: 3, LONG: 4, RATIONAL: 5, UNDEFINED: 7 };
const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };

// Exif ASCII is 7-bit: replace anything else (e.g. "°") so the byte count matches the string
const ascii = (tag, s) => {
  const b = [...new TextEncoder().encode(s.replace(/°/g, ' deg ').replace(/[^\x20-\x7e]/g, '?')), 0];
  return { tag, type: T.ASCII, count: b.length, data: b };
};
const rationals = (tag, pairs) => ({ tag, type: T.RATIONAL, count: pairs.length, pairs });
const bytes = (tag, arr, type = T.BYTE) => ({ tag, type, count: arr.length, data: arr });
const long = (tag, v) => ({ tag, type: T.LONG, count: 1, long: v });

/** Degrees -> [[d,1],[m,1],[s*1000,1000]] */
function dms(deg) {
  const a = Math.abs(deg);
  const d = Math.floor(a);
  const m = Math.floor((a - d) * 60);
  const s = Math.round(((a - d) * 60 - m) * 60 * 1000);
  return [[d, 1], [m, 1], [s, 1000]];
}

const exifDate = (iso) => iso.slice(0, 19).replace('T', ' ').replace(/-/g, ':'); // YYYY:MM:DD HH:MM:SS

/**
 * Exif box payload: 4-byte big-endian TIFF header offset (0) + little-endian TIFF with
 * IFD0 (description, software, copyright, date), the Exif IFD (DateTimeOriginal, UTC offset)
 * and the GPS IFD (frame centre, date/time of acquisition, WGS-84).
 */
export function buildExif(info, now = new Date()) {
  const t = new Date(info.sensingTime);
  const gps = [
    bytes(0x0000, [2, 3, 0, 0]), // GPSVersionID
    ascii(0x0001, info.lat >= 0 ? 'N' : 'S'),
    rationals(0x0002, dms(info.lat)),
    ascii(0x0003, info.lon >= 0 ? 'E' : 'W'),
    rationals(0x0004, dms(info.lon)),
    rationals(0x0007, [[t.getUTCHours(), 1], [t.getUTCMinutes(), 1], [t.getUTCSeconds() * 1000 + t.getUTCMilliseconds(), 1000]]),
    ascii(0x0012, 'WGS-84'), // GPSMapDatum
    ascii(0x001d, info.sensingTime.slice(0, 10).replace(/-/g, ':')), // GPSDateStamp
  ];
  const exif = [
    bytes(0x9000, [...'0232'].map((c) => c.charCodeAt(0)), T.UNDEFINED), // ExifVersion
    ascii(0x9003, exifDate(info.sensingTime)), // DateTimeOriginal
    ascii(0x9011, '+00:00'), // OffsetTimeOriginal
  ];
  const ifd0 = [
    ascii(0x010e, describe(info)), // ImageDescription
    ascii(0x0131, 's2-hdr'), // Software
    ascii(0x0132, exifDate(now.toISOString())), // DateTime (file creation)
    ascii(0x8298, attribution(info)), // Copyright
    long(0x8769, 0), // ExifIFD pointer, patched below
    long(0x8825, 0), // GPS IFD pointer, patched below
  ];

  // layout: header | IFD0 + data | Exif IFD + data | GPS IFD + data
  const ifdSize = (entries) => 2 + entries.length * 12 + 4 +
    entries.reduce((a, e) => { const n = SIZE[e.type] * e.count; return a + (n > 4 ? n + (n & 1) : 0); }, 0);
  const off0 = 8;
  const offExif = off0 + ifdSize(ifd0);
  const offGps = offExif + ifdSize(exif);
  ifd0[4].long = offExif;
  ifd0[5].long = offGps;
  const total = offGps + ifdSize(gps);

  const buf = new ArrayBuffer(4 + total);
  const dv = new DataView(buf, 4); // TIFF starts after the 4-byte offset (which stays 0)
  const u8 = new Uint8Array(buf, 4);
  dv.setUint16(0, 0x4949); // "II" little-endian
  dv.setUint16(2, 42, true);
  dv.setUint32(4, off0, true);

  function writeIfd(entries, at) {
    entries.sort((a, b) => a.tag - b.tag);
    dv.setUint16(at, entries.length, true);
    let data = at + 2 + entries.length * 12 + 4; // value area follows the IFD
    entries.forEach((e, i) => {
      const p = at + 2 + i * 12;
      dv.setUint16(p, e.tag, true);
      dv.setUint16(p + 2, e.type, true);
      dv.setUint32(p + 4, e.count, true);
      const n = SIZE[e.type] * e.count;
      const target = n > 4 ? data : p + 8;
      if (n > 4) { dv.setUint32(p + 8, data, true); data += n + (n & 1); }
      if (e.long != null) dv.setUint32(target, e.long, true);
      else if (e.pairs) e.pairs.forEach(([num, den], k) => { dv.setUint32(target + 8 * k, num, true); dv.setUint32(target + 8 * k + 4, den, true); });
      else u8.set(e.data, target);
    });
    dv.setUint32(at + 2 + entries.length * 12, 0, true); // no next IFD
  }
  writeIfd(ifd0, off0);
  writeIfd(exif, offExif);
  writeIfd(gps, offGps);
  return new Uint8Array(buf);
}

// ------------------------------------------------------------------ XMP

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const xmpCoord = (v, pos, neg) => {
  const a = Math.abs(v), d = Math.floor(a);
  return `${d},${((a - d) * 60).toFixed(6)}${v >= 0 ? pos : neg}`;
};
const r = (v, n = 4) => +Number(v).toFixed(n);

/** XMP packet (UTF-8 bytes) with Dublin Core, Exif GPS and the s2-hdr specifics. */
export function buildXmp(info) {
  const p = info.params;
  const params = {
    gain: p.gain, gamma: p.gamma, saturation: p.saturation, white: p.white, knee: p.knee, peak: p.peak,
    weights: p.weights.map((v) => r(v)), matrix: p.matrix.map((row) => row.map((v) => r(v))),
    ...(p.mix && p.mix !== 'natural' ? { mix: p.mix } : {}),
    ...(p.customRgb ? { customRgb: p.customRgb } : {}),
    ...(p.stretch ? { stretch: p.stretch } : {}),
    ...(p.pansharpen ? { pansharpen: p.pansharpen } : {}),
    ...(p.dispersion ? { dispersion: p.dispersion } : {}),
  };
  const li = (v) => `<rdf:li>${esc(v)}</rdf:li>`;
  const alt = (v) => `<rdf:Alt><rdf:li xml:lang="x-default">${esc(v)}</rdf:li></rdf:Alt>`;
  const xml = `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:s2hdr="${XMP_NS}"
    xmp:CreatorTool="s2-hdr"
    xmp:CreateDate="${esc(new Date().toISOString().slice(0, 19))}Z"
    photoshop:DateCreated="${esc(info.sensingTime)}"
    exif:GPSLatitude="${xmpCoord(info.lat, 'N', 'S')}"
    exif:GPSLongitude="${xmpCoord(info.lon, 'E', 'W')}"
    exif:GPSMapDatum="WGS-84"
    s2hdr:ProcessingLevel="${esc(info.level)}"
    s2hdr:SensingTime="${esc(info.sensingTime)}"
    s2hdr:Platform="${esc(info.platforms.join(', '))}"
    s2hdr:CRS="${esc(info.bbox.crs)}"
    s2hdr:BBoxWest="${r(info.bbox.west, 2)}"
    s2hdr:BBoxSouth="${r(info.bbox.south, 2)}"
    s2hdr:BBoxEast="${r(info.bbox.east, 2)}"
    s2hdr:BBoxNorth="${r(info.bbox.north, 2)}"
    s2hdr:CentreLat="${r(info.lat, 6)}"
    s2hdr:CentreLon="${r(info.lon, 6)}"
    s2hdr:MetresPerPixel="${r(info.metresPerPixel, 3)}"
    s2hdr:Look="${esc(info.look)}"
    s2hdr:LookParams="${esc(JSON.stringify(params))}"
    s2hdr:Encoding="Rec.2100 PQ, Rec.2020 primaries, SDR white ${esc(p.white)} nits"
    s2hdr:Backend="${esc(info.backend)}">
   <dc:title>${alt(describe(info))}</dc:title>
   <dc:description>${alt(describe(info))}</dc:description>
   <dc:rights>${alt(attribution(info))}</dc:rights>
   <dc:source>${esc(`Copernicus Sentinel-2 ${info.level}`)}</dc:source>
   <s2hdr:Products><rdf:Bag>${info.products.map(li).join('')}</rdf:Bag></s2hdr:Products>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
  return new TextEncoder().encode(xml);
}
