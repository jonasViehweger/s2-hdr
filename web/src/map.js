// Exploration map: OSM basemap, Sentinel-2 true colour tiles via openEO, and the frame geometry.
import Map from 'ol/Map.js';
import View from 'ol/View.js';
import TileLayer from 'ol/layer/Tile.js';
import OSM from 'ol/source/OSM.js';
import XYZ from 'ol/source/XYZ.js';
import { fromLonLat, toLonLat } from 'ol/proj.js';
import { defaults as defaultControls, ScaleLine } from 'ol/control.js';
import 'ol/ol.css';
import { computeResult, mapTileGraph } from './openeo.js';

const TILE = 512;
// Below this view zoom a 512 px tile spans > ~600 m/px; openeosh gets slow and PU-hungry there.
export const MIN_S2_ZOOM = 8;
const EMPTY = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * @param target element id
 * @param getSession () => session|null
 * @param onTileStatus ({loading, errors, lastError}) => void
 */
export function createMap(target, { center, zoom, getSession, onTileStatus }) {
  const status = { loading: 0, errors: 0, lastError: null };
  const report = () => onTileStatus?.({ ...status });
  let layerState = { level: 'L1C', date: null };

  const source = new XYZ({
    tileSize: TILE,
    // the URL is only a cache key: one tile cache per collection/date
    url: 's2/{z}/{x}/{y}',
    transition: 150,
    tileLoadFunction: (tile, _src) => {
      const session = getSession();
      const img = tile.getImage();
      const { level, date } = layerState;
      if (!session || !date) { img.src = EMPTY; return; }
      const extent = source.getTileGrid().getTileCoordExtent(tile.getTileCoord());
      status.loading++;
      report();
      computeResult(session.con, mapTileGraph(level, date, extent, TILE))
        .then((blob) => {
          const url = URL.createObjectURL(blob);
          img.onload = img.onerror = () => URL.revokeObjectURL(url);
          img.src = url;
        })
        .catch((e) => {
          // no acquisition under this tile is expected at swath edges; anything else is reported
          if (!/NoDataAvailable/i.test(e.message)) { status.errors++; status.lastError = e.message; }
          img.src = EMPTY;
        })
        .finally(() => { status.loading--; report(); });
    },
  });
  const s2 = new TileLayer({ source, minZoom: MIN_S2_ZOOM, preload: 0 });

  const map = new Map({
    target,
    layers: [new TileLayer({ source: new OSM() }), s2],
    view: new View({ center: fromLonLat(center), zoom, maxZoom: 16 }),
    controls: defaultControls().extend([new ScaleLine()]),
  });

  return {
    map,
    /** Show a collection/date (or hide the S2 layer with date=null). */
    setImagery(level, date) {
      if (layerState.level === level && layerState.date === date) return;
      layerState = { level, date };
      status.errors = 0;
      status.lastError = null;
      source.setUrl(`s2/${level}/${date}/{z}/{x}/{y}`); // new cache key -> reload
      s2.setVisible(!!date);
      report();
    },
    refresh() { source.refresh(); },
    zoom: () => map.getView().getZoom(),
  };
}

/**
 * The ground footprint of a frame of `framePx` CSS pixels centred in the view.
 * Web Mercator stretches by 1/cos(lat); we ignore the variation across the frame and the
 * difference to UTM (agreed simplification), using the scale at the centre.
 */
export function frameFootprint(map, framePx) {
  const view = map.getView();
  const c = view.getCenter();
  const res = view.getResolution(); // mercator units per CSS px
  const [lon, lat] = toLonLat(c);
  const k = Math.cos((lat * Math.PI) / 180);
  const halfW = (framePx.width * res) / 2, halfH = (framePx.height * res) / 2;
  const corners = [
    [c[0] - halfW, c[1] - halfH], [c[0] + halfW, c[1] - halfH],
    [c[0] + halfW, c[1] + halfH], [c[0] - halfW, c[1] + halfH],
  ].map((p) => toLonLat(p));
  return { lon, lat, widthM: 2 * halfW * k, heightM: 2 * halfH * k, corners };
}

export { fromLonLat, toLonLat };
