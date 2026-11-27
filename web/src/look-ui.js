// Look controls: preset, tone sliders, colour mapping, band balance and the band -> XYZ matrix.
// Presets and mappings come from looks.json (via pipeline.js); any edit marks the look "modified",
// and Reset returns to the selected preset.
import { PRESETS, COLOURS, resolveLook } from './pipeline.js';

const $ = (id) => document.getElementById(id);
const TONE = ['gain', 'gamma', 'saturation', 'white', 'knee', 'peak'];
const BAL = ['bal2', 'bal3', 'bal4']; // band order B02, B03, B04
const CUSTOM = 'custom';

/** @param onChange called (unthrottled) whenever the render parameters change */
export function initLook(onChange) {
  let preset = 'natural';
  let colour = PRESETS[preset].colour; // key in COLOURS, or CUSTOM
  let customMatrix = null;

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

  function applyPreset(key) {
    preset = key;
    const p = PRESETS[key];
    for (const id of TONE) $(id).value = p[id];
    for (const id of BAL) $(id).value = 1;
    colour = weightsFrom = p.colour;
    customMatrix = null;
    setMatrixInputs(currentMatrix());
    sync();
  }

  function params() {
    const look = { ...Object.fromEntries(TONE.map((id) => [id, +$(id).value])), colour: weightsFrom };
    return resolveLook(look, { balance: BAL.map((id) => +$(id).value), matrix: currentMatrix() });
  }

  function isModified() {
    const p = PRESETS[preset];
    return TONE.some((id) => +$(id).value !== p[id]) || BAL.some((id) => +$(id).value !== 1) || colour !== p.colour;
  }

  function sync() {
    for (const id of [...TONE, ...BAL]) document.querySelector(`output[for=${id}]`).textContent = $(id).value;
    $('preset').value = preset;
    $('colour').value = colour;
    const modified = isModified();
    $('modified').hidden = !modified;
    $('modified').textContent = `modified from “${PRESETS[preset].label}”`;
    $('reset').disabled = !modified;
    $('weights').textContent = `weights [B02, B03, B04] = [${COLOURS[weightsFrom].weights.join(', ')}]` +
      (colour === CUSTOM ? ` (from ${COLOURS[weightsFrom].label})` : '');
    onChange();
  }

  for (const id of [...TONE, ...BAL]) {
    $(id).addEventListener('input', sync);
    // double-click: reset just this control to the preset
    $(id).addEventListener('dblclick', () => {
      $(id).value = BAL.includes(id) ? 1 : PRESETS[preset][id];
      sync();
    });
  }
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
  return { params, name };
}
