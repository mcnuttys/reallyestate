/* global maplibregl */
// Really Estate: price bubbles on homes around you, plus a buzz when you pass an expensive one.

const STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';
const TILE_MIN_ZOOM = 13;     // below this we don't fetch homes
const BUBBLE_MIN_ZOOM = 15.5; // below this homes are dots
const MAX_TILES_PER_VIEW = 80;
const SIM = new URLSearchParams(location.search).has('sim');

// Price bands in $k: [min, color]. Bubbles and dots use the same colors.
const BANDS = [
  [0, '#5b7c99'], [300, '#3f8f8a'], [500, '#5a9e4b'], [750, '#d39b1e'], [1000, '#d9622b'], [1500, '#b8325a'],
];

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const settings = {
  threshold: store.get('threshold', 1000), radius: store.get('radius', 75),
  wakelock: store.get('wakelock', false), includeMulti: store.get('includeMulti', false),
};

const fmt = (k) => (k >= 1000 ? `$${(k / 1000).toFixed(k >= 10000 ? 0 : 1)}M` : `$${k}k`);
const tileKey = (lat, lon) => `${Math.floor(lat * 100)}_${Math.floor(lon * 100)}`;

function distanceM(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

// ---------- data ----------
let meta = null;
const tiles = new Map();  // key -> array of features
const pending = new Map();

async function loadMeta() {
  const res = await fetch('tiles/meta.json');
  if (!res.ok) throw new Error('No tiles found. Run the pipeline first (npm run build:portland).');
  meta = await res.json();
  meta.tileSet = new Set(meta.tiles);
  const built = new Date(meta.built).toLocaleDateString();
  $('data-info').textContent = `${meta.homes.toLocaleString()} homes in ${meta.name}. Data built ${built}. ` +
    `Buildings: Overture Maps (incl. © OpenStreetMap contributors). Prices: Redfin, Zillow.`;
}

function toFeature(r) {
  const [lon, lat, mid, low, high, sqft, zip, flags] = r;
  const multi = Boolean(flags & (meta.flags.APARTMENTS | meta.flags.LARGE));
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { mid, low, high, sqft, zip, flags, multi, label: multi ? `Bldg ${fmt(mid)}` : fmt(mid) } };
}

function loadTile(key) {
  if (tiles.has(key) || pending.has(key) || !meta.tileSet.has(key)) return pending.get(key);
  const p = fetch(`tiles/${key}.json`).then((r) => r.json()).then((list) => {
    tiles.set(key, list.map(toFeature));
    pending.delete(key);
  }).catch(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

function keysAround(lat, lon, ring = 1) {
  const out = [];
  for (let dy = -ring; dy <= ring; dy++) for (let dx = -ring; dx <= ring; dx++) out.push(tileKey(lat + dy / 100, lon + dx / 100));
  return out;
}

function keysInView(map) {
  const b = map.getBounds();
  const keys = [];
  for (let la = Math.floor(b.getSouth() * 100); la <= Math.floor(b.getNorth() * 100); la++) {
    for (let lo = Math.floor(b.getWest() * 100); lo <= Math.floor(b.getEast() * 100); lo++) keys.push(`${la}_${lo}`);
  }
  return keys.length > MAX_TILES_PER_VIEW ? [] : keys;
}

let refreshQueued = false;
function refreshSource(map) {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    const features = [];
    for (const list of tiles.values()) features.push(...list);
    map.getSource('homes')?.setData({ type: 'FeatureCollection', features });
  });
}

async function ensureTiles(map, keys) {
  const jobs = keys.map(loadTile).filter(Boolean);
  if (jobs.length) { await Promise.all(jobs); refreshSource(map); }
}

// ---------- map ----------
function pillImage(color) {
  // A stretchable rounded "speech bubble" so text-fit can size it to the label.
  const ratio = 2, w = 40, h = 30, r = 11, tail = 6;
  const c = document.createElement('canvas');
  c.width = w * ratio; c.height = h * ratio;
  const g = c.getContext('2d');
  g.scale(ratio, ratio);
  g.fillStyle = color; g.strokeStyle = 'rgba(255,255,255,0.95)'; g.lineWidth = 1.5;
  const bh = h - tail;
  g.beginPath();
  g.moveTo(r, 1); g.lineTo(w - r, 1); g.arcTo(w - 1, 1, w - 1, r, r - 1); g.lineTo(w - 1, bh - r);
  g.arcTo(w - 1, bh - 1, w - r, bh - 1, r - 1); g.lineTo(w / 2 + tail, bh - 1); g.lineTo(w / 2, h - 1);
  g.lineTo(w / 2 - tail, bh - 1); g.lineTo(r, bh - 1); g.arcTo(1, bh - 1, 1, bh - r, r - 1); g.lineTo(1, r); g.arcTo(1, 1, r, 1, r - 1);
  g.closePath(); g.fill(); g.stroke();
  return {
    width: c.width, height: c.height, data: g.getImageData(0, 0, c.width, c.height).data,
    stretchX: [[r * ratio, (w / 2 - tail - 1) * ratio], [(w / 2 + tail + 1) * ratio, (w - r) * ratio]],
    stretchY: [[r * ratio, (bh - r) * ratio]], content: [8 * ratio, 4 * ratio, (w - 8) * ratio, (bh - 4) * ratio], pixelRatio: ratio,
  };
}

const MULTI_COLOR = '#7c838b';
// Multi-unit buildings get a neutral grey so they don't read as pricey single homes.
const bandExpr = (out, multiOut) => ['case', ['get', 'multi'], multiOut,
  ['step', ['get', 'mid'], out(0), ...BANDS.slice(1).flatMap(([min], i) => [min, out(i + 1)])]];

function addLayers(map) {
  [...BANDS, [null, MULTI_COLOR]].forEach(([, color], i) => {
    const img = pillImage(color);
    map.addImage(`pill-${i}`, { width: img.width, height: img.height, data: img.data },
      { pixelRatio: img.pixelRatio, stretchX: img.stretchX, stretchY: img.stretchY, content: img.content });
  });
  map.addSource('homes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('me', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });

  map.addLayer({ id: 'homes-dot', type: 'circle', source: 'homes', minzoom: TILE_MIN_ZOOM, maxzoom: BUBBLE_MIN_ZOOM + 0.5,
    paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 13, 2, 16, 5], 'circle-color': bandExpr((i) => BANDS[i][1], MULTI_COLOR),
      'circle-stroke-color': '#fff', 'circle-stroke-width': 0.5, 'circle-opacity': 0.9 } });
  map.addLayer({ id: 'homes-bubble', type: 'symbol', source: 'homes', minzoom: BUBBLE_MIN_ZOOM,
    layout: {
      'text-field': ['get', 'label'], 'text-font': ['Noto Sans Bold'], 'text-size': 12,
      'icon-image': bandExpr((i) => `pill-${i}`, `pill-${BANDS.length}`), 'icon-text-fit': 'both', 'icon-anchor': 'bottom', 'text-anchor': 'bottom',
      'text-offset': [0, -0.75], 'symbol-sort-key': ['-', 0, ['get', 'mid']], 'icon-allow-overlap': false,
    },
    paint: { 'text-color': '#ffffff' } });

  map.addLayer({ id: 'me-accuracy', type: 'circle', source: 'me', filter: ['==', ['get', 'kind'], 'accuracy'],
    paint: { 'circle-color': '#2f7fe0', 'circle-opacity': 0.12,
      'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 0, 0, 20, ['*', ['get', 'meters'], 8.6]] } });
  map.addLayer({ id: 'me-dot', type: 'circle', source: 'me', filter: ['==', ['get', 'kind'], 'dot'],
    paint: { 'circle-radius': 7, 'circle-color': '#2f7fe0', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });

  for (const id of ['homes-bubble', 'homes-dot']) {
    map.on('click', id, (e) => showPopup(map, e.features[0]));
    map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
  }
}

function showPopup(map, f) {
  const p = f.properties;
  const F = meta.flags;
  const z = meta.zips[p.zip] || {};
  const floors = p.flags & F.FLOORS_KNOWN ? 'floor count from map data'
    : p.flags & F.FLOORS_FROM_HEIGHT ? 'floors estimated from building height' : 'floors unknown (1–2 assumed)';
  const caveats = [];
  if (p.multi) caveats.push('Large or multi-unit building: the figure is for the whole building, and is the least reliable kind of estimate here.');
  if (p.flags & F.THIN_ZIP) caveats.push(`Few recent sales in ${p.zip}, so local prices are noisy.`);
  if (p.flags & F.STATE_PPSF) caveats.push('No local sales data; using the Maine-wide price per sq ft.');
  new maplibregl.Popup({ offset: 14, maxWidth: '280px' }).setLngLat(f.geometry.coordinates).setHTML(`
    <div class="popup">
      <div class="popup-value">${fmt(p.mid)}</div>
      <p>Range ${fmt(p.low)} – ${fmt(p.high)}</p>
      <p>About ${Number(p.sqft).toLocaleString()} sq ft, ${floors}.</p>
      <p>${p.zip}${z.city ? ` ${z.city}` : ''}: ${z.ppsf ? `$${z.ppsf}/sq ft` : 'no $/sq ft'}${z.homesSold ? ` (${z.homesSold} sales)` : ''}${z.zhvi ? `, typical home ${fmt(Math.round(z.zhvi / 1000))}` : ''}</p>
      ${caveats.map((c) => `<p class="note">${c}</p>`).join('')}
      <p class="note">Ballpark from building size × local prices. Not an appraisal.</p>
    </div>`).addTo(map);
}

// ---------- location + alerts ----------
let me = null;           // [lon, lat]
let following = true;
const alerted = new Set(store.get('alerted', []));

function setStatus(text) { $('status').textContent = text; }

function nearbySummary() {
  if (!me) return;
  let n = 0, top = null;
  for (const list of tiles.values()) for (const f of list) {
    const d = distanceM(me, f.geometry.coordinates);
    if (d > 150 || f.properties.multi) continue;
    n++;
    if (!top || f.properties.mid > top.properties.mid) top = f;
  }
  setStatus(n ? `${n} homes within 150 m · top ${fmt(top.properties.mid)}` : 'No homes in our data near you yet');
}

function checkAlerts(map) {
  if (!me || !settings.threshold) return;
  let best = null, bestD = 0;
  for (const list of tiles.values()) for (const f of list) {
    if (f.properties.mid < settings.threshold || (f.properties.multi && !settings.includeMulti)) continue;
    const id = f.geometry.coordinates.join(',');
    if (alerted.has(id)) continue;
    const d = distanceM(me, f.geometry.coordinates);
    if (d <= settings.radius && (!best || f.properties.mid > best.properties.mid)) { best = f; bestD = d; }
  }
  if (!best) return;
  alerted.add(best.geometry.coordinates.join(','));
  store.set('alerted', [...alerted].slice(-500));
  navigator.vibrate?.([200, 100, 200]);
  const toast = $('toast');
  toast.innerHTML = `<div><strong>${fmt(best.properties.mid)}</strong><br>${Math.round(bestD)} m away</div><button type="button">Show</button>`;
  toast.hidden = false;
  toast.querySelector('button').onclick = () => {
    following = false; updateLocateBtn();
    map.flyTo({ center: best.geometry.coordinates, zoom: 18 });
    showPopup(map, best);
    toast.hidden = true;
  };
  clearTimeout(checkAlerts.timer);
  checkAlerts.timer = setTimeout(() => { toast.hidden = true; }, 12000);
}

async function onPosition(map, lon, lat, accuracy) {
  me = [lon, lat];
  map.getSource('me')?.setData({ type: 'FeatureCollection', features: [
    { type: 'Feature', geometry: { type: 'Point', coordinates: me }, properties: { kind: 'accuracy', meters: accuracy / Math.cos(lat * Math.PI / 180) } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: me }, properties: { kind: 'dot' } },
  ] });
  if (following) map.easeTo({ center: me, zoom: Math.max(map.getZoom(), 17), duration: 600 });
  await ensureTiles(map, keysAround(lat, lon));
  nearbySummary();
  checkAlerts(map);
}

function updateLocateBtn() { $('locate-btn').classList.toggle('active', following); }

function startLocation(map) {
  if (SIM) {
    setStatus('Simulation: tap the map to set your location');
    map.on('click', (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ['homes-bubble', 'homes-dot'] }).length) return;
      onPosition(map, e.lngLat.lng, e.lngLat.lat, 8);
    });
    return;
  }
  if (!('geolocation' in navigator)) { setStatus('This browser has no location support'); return; }
  if (!window.isSecureContext) { setStatus('Location needs https (or localhost)'); return; }
  navigator.geolocation.watchPosition(
    (p) => onPosition(map, p.coords.longitude, p.coords.latitude, p.coords.accuracy),
    (err) => setStatus(err.code === 1 ? 'Location blocked. Pan the map to browse.' : 'Waiting for a location fix…'),
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
  );
}

// ---------- screen wake lock ----------
let wakeLock = null;
async function applyWakeLock() {
  try {
    if (settings.wakelock && document.visibilityState === 'visible' && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    } else if (wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not supported or denied */ }
}
document.addEventListener('visibilitychange', applyWakeLock);

// ---------- settings UI ----------
function initSettings() {
  const sheet = $('settings'), btn = $('settings-btn');
  btn.onclick = () => { sheet.hidden = !sheet.hidden; btn.setAttribute('aria-expanded', String(!sheet.hidden)); };
  $('threshold').value = String(settings.threshold);
  $('radius').value = String(settings.radius);
  $('wakelock').checked = settings.wakelock;
  $('include-multi').checked = settings.includeMulti;
  $('include-multi').onchange = (e) => { settings.includeMulti = e.target.checked; store.set('includeMulti', settings.includeMulti); };
  $('threshold').onchange = (e) => { settings.threshold = Number(e.target.value); store.set('threshold', settings.threshold); };
  $('radius').onchange = (e) => { settings.radius = Number(e.target.value); store.set('radius', settings.radius); };
  $('wakelock').onchange = (e) => { settings.wakelock = e.target.checked; store.set('wakelock', settings.wakelock); applyWakeLock(); };
}

// ---------- boot ----------
async function main() {
  initSettings();
  try { await loadMeta(); } catch (e) { setStatus(e.message); return; }
  const [x0, y0, x1, y1] = meta.bbox;
  const map = new maplibregl.Map({
    container: 'map', style: STYLE_URL, center: [(x0 + x1) / 2, (y0 + y1) / 2], zoom: 13.5, maxPitch: 0,
    attributionControl: { compact: true, customAttribution: 'Homes: Overture Maps · Prices: Redfin, Zillow' },
  });
  window.__map = map; // handy in DevTools
  map.on('load', () => {
    addLayers(map);
    map.on('moveend', () => { if (map.getZoom() >= TILE_MIN_ZOOM) ensureTiles(map, keysInView(map)); });
    map.on('dragstart', () => { following = false; updateLocateBtn(); });
    $('locate-btn').onclick = () => { following = true; updateLocateBtn(); if (me) map.easeTo({ center: me, zoom: 17 }); };
    updateLocateBtn();
    ensureTiles(map, keysInView(map));
    startLocation(map);
    applyWakeLock();
  });
}
main();
