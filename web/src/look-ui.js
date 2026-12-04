// Look & band-mix controls: band combinations, custom RGB picker, remixing sliders
// (histogram stretch, 10 m pan-sharpening, wavelength dispersion), tone sliders, colour mapping,
// band balance, and the band -> XYZ matrix.
import { PRESETS, COLOURS, resolveLook } from './pipeline.js';
import { ALL_BANDS, BAND_INFO, MIXES, requiredBands, usesLowResBand } from './mixes.js';

const $ = (id) => document.getElementById(id);
const TONE = ['gain', 'gamma', 'saturation', 'white', 'knee', 'peak'];
const BAL = ['bal2', 'bal3', 'bal4']; // channel order B, G, R
const REMIX = ['stretch', 'pansharpen', 'dispersion'];
const RGB_IDS = ['band-r', 'band-g', 'band-b'];
const CUSTOM = 'custom';

/** @param onChange called (unthrottled) whenever the render parameters change */
export function initLook(onChange) {
  let preset = 'natural';
  let mix = 'natural';
  let colour = PRESETS[preset].colour; // key in COLOURS, or CUSTOM
  let customMatrix = null;

  // Populate grouped band-mix dropdown
  const groups = new Map();
  for (const [k, v] of Object.entries(MIXES)) {
    let g = groups.get(v.group);
    if (!g) {
      g = Object.assign(document.createElement('optgroup'), { label: v.group });
      groups.set(v.group, g);
      $('mix').append(g);
    }
    g.append(new Option(v.label, k));
  }
  for (const [idx, id] of RGB_IDS.entries()) {
    for (const b of ALL_BANDS) $(id).add(new Option(`${b} (${BAND_INFO[b].gsd}m)`, b));
    $(id).value = MIXES.custom_rgb.rgb[idx];
  }

  for (const [k, v] of Object.entries(PRESETS)) $('preset').add(new Option(v.label, k));
  for (const [k, v] of Object.entries(COLOURS)) $('colour').add(new Option(v.label, k));
  $('colour').add(new Option('Custom matrix', CUSTOM));

  // 3x3 matrix inputs
  const cells = [];
  for (const [r, name] of ['X', 'Y', 'Z'].entries()) {
    const tr = document.createElement('tr');
    tr.append(Object.assign(document.createElement('th'), { textContent: name }));
    cells[r] = [0, 1, 2].map(() => {
      const input = Object.assign(document.createElement('input'), { type: 'number', step: '0.001' });
      input.addEventListener('input', () => {
        customMatrix = readMatrix();
        colour = CUSTOM;
        sync();
      });
      const td = document.createElement('td');
      td.append(input);
      tr.append(td);
      return input;
    });
    $('matrix').tBodies[0].append(tr);
  }
  const readMatrix = () => cells.map((row) => row.map((c) => Number(c.value) || 0));
  const currentMatrix = () => (colour === CUSTOM ? customMatrix : COLOURS[colour].matrix);
  // custom matrices keep the weights of the mapping they were edited from
  let weightsFrom = colour;

  function setMatrixInputs(m) {
    m.forEach((row, r) => row.forEach((v, c) => (cells[r][c].value = String(+v.toFixed(4)))));
  }

  function expectedColour() {
    return MIXES[mix].defaultColour ?? PRESETS[preset].colour;
  }

  function applyPreset(key) {
    preset = key;
    const p = PRESETS[key];
    for (const id of TONE) $(id).value = p[id];
    for (const id of BAL) $(id).value = 1;
    for (const id of REMIX) $(id).value = 0;
    colour = weightsFrom = expectedColour();
    customMatrix = null;
    setMatrixInputs(currentMatrix());
    sync();
  }

  function applyMix(key) {
    mix = key;
    const targetColour = expectedColour();
    if (colour !== targetColour) {
      colour = weightsFrom = targetColour;
      customMatrix = null;
      setMatrixInputs(currentMatrix());
    }
    sync();
  }

  const customRgb = () => RGB_IDS.map((id) => $(id).value);

  function params() {
    const look = { ...Object.fromEntries(TONE.map((id) => [id, +$(id).value])), colour: weightsFrom };
    return {
      ...resolveLook(look, { balance: BAL.map((id) => +$(id).value), matrix: currentMatrix() }),
      mix,
      customRgb: MIXES[mix].custom ? customRgb() : null,
      stretch: +$('stretch').value,
      pansharpen: +$('pansharpen').value,
      dispersion: +$('dispersion').value,
    };
  }

  function isModified() {
    const p = PRESETS[preset];
    return TONE.some((id) => +$(id).value !== p[id]) ||
      BAL.some((id) => +$(id).value !== 1) ||
      REMIX.some((id) => +$(id).value !== 0) ||
      colour !== expectedColour();
  }

  function sync() {
    for (const id of [...TONE, ...BAL, ...REMIX]) {
      document.querySelector(`output[for=${id}]`).textContent = $(id).value;
    }
    $('preset').value = preset;
    $('mix').value = mix;
    $('colour').value = colour;
    const m = MIXES[mix];
    $('custom-rgb').hidden = !m.custom;
    const lowRes = usesLowResBand(mix, m.custom ? customRgb() : null);
    $('mix-desc').textContent = m.description +
      (lowRes ? ' Uses 20–60 m bands — try 10 m Pan-sharpening under Remix.' : '');
    const modified = isModified();
    $('modified').hidden = !modified;
    $('modified').textContent = `modified from “${PRESETS[preset].label}”`;
    $('reset').disabled = !modified;
    const chNames = m.mode === 'rgb'
      ? (m.custom ? [...customRgb()].reverse() : [...m.rgb].reverse())
      : ['B', 'G', 'R'];
    $('weights').textContent = `weights [${chNames.join(', ')}] = [${COLOURS[weightsFrom].weights.join(', ')}]` +
      (colour === CUSTOM ? ` (from ${COLOURS[weightsFrom].label})` : '');
    onChange();
  }

  for (const id of [...TONE, ...BAL, ...REMIX]) {
    $(id).addEventListener('input', sync);
    // double-click: reset just this control to its default
    $(id).addEventListener('dblclick', () => {
      $(id).value = BAL.includes(id) ? 1 : REMIX.includes(id) ? 0 : PRESETS[preset][id];
      sync();
    });
  }
  for (const id of RGB_IDS) $(id).onchange = sync;
  $('mix').onchange = () => applyMix($('mix').value);
  $('preset').onchange = () => applyPreset($('preset').value);
  $('colour').onchange = () => {
    if ($('colour').value === CUSTOM) {
      customMatrix = readMatrix();
      colour = CUSTOM;
    } else {
      colour = weightsFrom = $('colour').value;
      customMatrix = null;
      setMatrixInputs(currentMatrix());
    }
    sync();
  };
  $('reset').onclick = () => applyPreset(preset);

  applyPreset(preset);
  /** Preset key, marked if edited (for the file's metadata). */
  const name = () => (isModified() ? `${preset} (modified)` : preset);
  const mixKey = () => mix;
  const bandsForExport = () => requiredBands(mix, {
    customRgb: MIXES[mix].custom ? customRgb() : null,
    pansharpen: +$('pansharpen').value,
  });
  return { params, name, mixKey, bandsForExport };
}
