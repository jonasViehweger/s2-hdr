// Sentinel-2 MSI band combinations and creative mixing modes.
// Pure data + helpers: shared by the UI, Web Worker, metadata, and Node/Bun tests.

/** Full set of Sentinel-2 bands fetched for instant interactive preview switching. */
export const ALL_BANDS = ['B01', 'B02', 'B03', 'B04', 'B08', 'B11', 'B12'];

export const BAND_INFO = {
  B01: { label: 'B01 · Coastal (443 nm, 60 m)', gsd: 60 },
  B02: { label: 'B02 · Blue (490 nm, 10 m)', gsd: 10 },
  B03: { label: 'B03 · Green (560 nm, 10 m)', gsd: 10 },
  B04: { label: 'B04 · Red (665 nm, 10 m)', gsd: 10 },
  B08: { label: 'B08 · NIR (842 nm, 10 m)', gsd: 10 },
  B11: { label: 'B11 · SWIR-1 (1610 nm, 20 m)', gsd: 20 },
  B12: { label: 'B12 · SWIR-2 (2190 nm, 20 m)', gsd: 20 },
};

/**
 * Mixing modes (RGB band combos are listed in R-G-B order, mapped to Sentinel-2 MSI equivalents
 * of the standard Landsat 8/9 OLI recipes, plus band-math and artistic modes).
 */
export const MIXES = {
  natural: {
    label: 'Natural Color (B04 · B03 · B02)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B04', 'B03', 'B02'],
    defaultColour: null, // follow the Look preset's colour mapping (sovdat, srgb, rec2020)
    description: 'True colour as seen from space (S2 equivalent of Landsat 4-3-2).',
  },
  color_ir: {
    label: 'Color Infrared · Vegetation (B08 · B04 · B03)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B08', 'B04', 'B03'],
    defaultColour: 'rec2020',
    description: 'Healthy vegetation pops in neon red & magenta; urban areas appear cyan/gray (Landsat 5-4-3).',
  },
  false_urban: {
    label: 'False Color Urban (B12 · B11 · B04)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B12', 'B11', 'B04'],
    defaultColour: 'rec2020',
    description: 'Cities glow vibrant purple/magenta, vegetation bright green, water deep black (Landsat 7-6-4).',
  },
  swir: {
    label: 'Short-Wave Infrared (B12 · B08 · B03)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B12', 'B08', 'B03'],
    defaultColour: 'rec2020',
    description: 'High-contrast glowing orange bare earth and deep blue water (Landsat 7-5-3).',
  },
  agriculture: {
    label: 'Agriculture (B11 · B08 · B02)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B11', 'B08', 'B02'],
    defaultColour: 'rec2020',
    description: 'Crops and forests in rich emerald greens against vibrant magenta soil (Landsat 6-5-2).',
  },
  geology: {
    label: 'Geology & Minerals (B12 · B11 · B02)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B12', 'B11', 'B02'],
    defaultColour: 'rec2020',
    description: 'Highlights rock formations and mineral deposits in vivid purples, blues, and yellows (Landsat 7-6-2).',
  },
  bathymetric: {
    label: 'Bathymetric · Coastal (B04 · B03 · B01)',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B04', 'B03', 'B01'],
    defaultColour: 'srgb',
    description: 'Uses ultra-blue coastal aerosol (B01) to reveal shallow reefs and sediment plumes (Landsat 4-3-1).',
  },
  custom_rgb: {
    label: 'Custom RGB Bands…',
    group: 'Classic RGB',
    mode: 'rgb',
    rgb: ['B08', 'B04', 'B03'],
    defaultColour: 'rec2020',
    custom: true,
    description: 'Assign any Sentinel-2 band independently to Red, Green, and Blue.',
  },
  indices_rgb: {
    label: 'Band Math · NDVI / NDWI / NDBI',
    group: 'Creative & Band Math',
    mode: 'indices',
    bands: ['B03', 'B04', 'B08', 'B11'],
    defaultColour: 'rec2020',
    description: 'R = NDVI (vegetation), G = NDWI (water), B = NDBI (built-up) — neon map of human impact vs. nature.',
  },
  cyberpunk: {
    label: 'Topographic Neon · Cyberpunk',
    group: 'Creative & Band Math',
    mode: 'cyberpunk',
    bands: ['B03', 'B08', 'B11'],
    defaultColour: 'rec2020',
    description: '10 m NIR + edge luminance mapped to brightness; NDWI/SWIR wrapped through a neon cosine palette.',
  },
  duotone: {
    label: 'Minimalist Duotone · Charcoal & Gold',
    group: 'Creative & Band Math',
    mode: 'duotone',
    bands: ['B03', 'B04', 'B08', 'B11'],
    defaultColour: 'rec2020',
    description: 'Crisp 10 m luminance shading with a logistic-sigmoid charcoal-to-gold spectral tint.',
  },
};

/** Exact deduplicated Sentinel-2 bands needed to render a mix (in canonical ALL_BANDS order). */
export function requiredBands(mixKey = 'natural', { customRgb = null, pansharpen = 0 } = {}) {
  const m = MIXES[mixKey] ?? MIXES.natural;
  const set = new Set(m.mode === 'rgb' ? (m.custom && customRgb ? customRgb : m.rgb) : m.bands);
  if (pansharpen > 0) set.add('B08'); // 10 m NIR sharpens 20 m SWIR and 60 m Coastal bands
  return ALL_BANDS.filter((b) => set.has(b));
}

/** True when the active mix includes a 20 m or 60 m band (where 10 m pan-sharpening helps most). */
export function usesLowResBand(mixKey = 'natural', customRgb = null) {
  const bands = requiredBands(mixKey, { customRgb, pansharpen: 0 });
  return bands.some((b) => (BAND_INFO[b]?.gsd ?? 10) > 10);
}
