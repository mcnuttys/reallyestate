/* global maplibregl */
import { suggest, bestMatch, looksLikeAddress } from './search.js';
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
  // Tile keys covered by the build area; anything outside isn't requested at all.
  const [x0, y0, x1, y1] = meta.bbox;
  meta.inArea = (key) => {
    const [la, lo] = key.split('_').map(Number);
    return la >= Math.floor(y0 * 100) && la <= Math.floor(y1 * 100) && lo >= Math.floor(x0 * 100) && lo <= Math.floor(x1 * 100);
  };
  const built = new Date(meta.built).toLocaleDateString();
  $('data-info').textContent = `${meta.homes.toLocaleString()} homes in ${meta.name}. Data built ${built}. ` +
    `Buildings: Overture Maps (incl. © OpenStreetMap contributors). Prices: Redfin, Zillow${meta.assessed?.length ? ', Portland assessor' : ''}.`;
}

function toFeature(r) {
  const [lon, lat, mid, low, high, sqft, zip, flags, assessed, yearBuilt, units, useCode, assessedNow] = r;
  const multi = Boolean(flags & (meta.flags.APARTMENTS | meta.flags.LARGE));
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] },
    properties: { mid, low, high, sqft, zip, flags, multi, label: multi ? `Bldg ${fmt(mid)}` : fmt(mid),
      assessed, yearBuilt, units, use: meta.uses?.[useCode], assessedNow } };
}

function loadTile(key) {
  if (tiles.has(key) || pending.has(key) || !meta.inArea(key)) return pending.get(key);
  // Cells with no homes (woods, water) have no file; a 404 just means an empty tile.
  const p = fetch(`tiles/${key}.json`).then((r) => (r.ok ? r.json() : [])).then((list) => {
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
function headingImage() {
  // Navigation arrow pointing up (north before rotation) with a fading cone showing your field of view.
  const ratio = 2, s = 96, c0 = s / 2;
  const c = document.createElement('canvas');
  c.width = s * ratio; c.height = s * ratio;
  const g = c.getContext('2d');
  g.scale(ratio, ratio);
  const cone = g.createRadialGradient(c0, c0, 4, c0, c0, c0);
  cone.addColorStop(0, 'rgba(47,127,224,0.45)');
  cone.addColorStop(1, 'rgba(47,127,224,0)');
  g.fillStyle = cone;
  g.beginPath(); g.moveTo(c0, c0); g.arc(c0, c0, c0, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55); g.closePath(); g.fill();
  g.beginPath(); g.arc(c0, c0, 13, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
  g.beginPath();
  g.moveTo(c0, c0 - 11); g.lineTo(c0 + 9, c0 + 9); g.lineTo(c0, c0 + 4); g.lineTo(c0 - 9, c0 + 9); g.closePath();
  g.fillStyle = '#2f7fe0'; g.fill();
  return { width: c.width, height: c.height, data: g.getImageData(0, 0, c.width, c.height).data, pixelRatio: ratio };
}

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
  // Plain dot until we know which way you're facing, then an arrow with a view cone.
  map.addLayer({ id: 'me-dot', type: 'circle', source: 'me',
    filter: ['all', ['==', ['get', 'kind'], 'dot'], ['!', ['get', 'hasHeading']]],
    paint: { 'circle-radius': 7, 'circle-color': '#2f7fe0', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } });
  const arrow = headingImage();
  map.addImage('me-arrow', { width: arrow.width, height: arrow.height, data: arrow.data }, { pixelRatio: arrow.pixelRatio });
  map.addLayer({ id: 'me-arrow', type: 'symbol', source: 'me',
    filter: ['all', ['==', ['get', 'kind'], 'dot'], ['get', 'hasHeading']],
    layout: { 'icon-image': 'me-arrow', 'icon-rotate': ['get', 'heading'], 'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true, 'icon-ignore-placement': true } });

  for (const id of ['homes-bubble', 'homes-dot']) {
    map.on('click', id, (e) => showPopup(map, e.features[0]));
    map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; });
  }
}

const titleCase = (s) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()).replace(/ W- /, ' with ').replace(/\bAdu\b/, 'ADU');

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
  const assessed = F.ASSESSED && p.flags & F.ASSESSED;
  const sizeBased = assessed ? Math.round((p.mid * p.mid) / p.assessedNow) : p.mid;
  const kind = assessed && p.use ? `${titleCase(p.use)}${p.units > 1 ? `, ${p.units} units` : ''}${p.yearBuilt > 0 ? `, built ${p.yearBuilt}` : ''}.` : '';
  new maplibregl.Popup({ offset: 14, maxWidth: '280px' }).setLngLat(f.geometry.coordinates).setHTML(`
    <div class="popup">
      <div class="popup-value">${fmt(p.mid)}</div>
      <p>Range ${fmt(p.low)} – ${fmt(p.high)}</p>
      ${kind ? `<p>${kind}</p>` : ''}
      <p>About ${Number(p.sqft).toLocaleString()} sq ft, ${floors}.</p>
      ${assessed ? `<p>City assessment ${fmt(p.assessed)} (late 2000s), scaled to today ${fmt(p.assessedNow)}. Size-based estimate ${fmt(sizeBased)}. Shown: a blend of the two.</p>` : ''}
      <p>${p.zip}${z.city ? ` ${z.city}` : ''}: ${z.ppsf ? `$${z.ppsf}/sq ft` : 'no $/sq ft'}${z.homesSold ? ` (${z.homesSold} sales)` : ''}${z.zhvi ? `, typical home ${fmt(Math.round(z.zhvi / 1000))}` : ''}</p>
      ${caveats.map((c) => `<p class="note">${c}</p>`).join('')}
      <p class="note">Ballpark from ${assessed ? 'city records and ' : ''}building size × local prices. Not an appraisal.</p>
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
  const dir = relativeDirection(best.geometry.coordinates);
  toast.innerHTML = `<div><strong>${fmt(best.properties.mid)}</strong><br>${Math.round(bestD)} m ${dir || 'away'}</div><button type="button">Show</button>`;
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

// ---------- heading (which way you're facing) ----------
let heading = null;        // degrees clockwise from north
let headingSource = null;  // 'compass' | 'gps' | 'sim'
let headingUp = false;     // rotate the map so you're always facing up
let myAccuracy = 0;
let renderQueued = false;
let compassStarted = false;

function bearingDeg(a, b) {
  const rad = Math.PI / 180;
  const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad);
  const x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

function relativeDirection(target) {
  if (heading === null || !me) return '';
  const d = ((bearingDeg(me, target) - heading + 540) % 360) - 180; // -180..180, 0 = straight ahead
  if (Math.abs(d) <= 35) return 'ahead';
  if (Math.abs(d) >= 145) return 'behind you';
  return d > 0 ? 'on your right' : 'on your left';
}

function renderMe(map) {
  if (renderQueued || !me) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    map.getSource('me')?.setData({ type: 'FeatureCollection', features: [
      { type: 'Feature', geometry: { type: 'Point', coordinates: me },
        properties: { kind: 'accuracy', meters: myAccuracy / Math.cos(me[1] * Math.PI / 180) } },
      { type: 'Feature', geometry: { type: 'Point', coordinates: me },
        properties: { kind: 'dot', hasHeading: heading !== null, heading: heading ?? 0 } },
    ] });
    if (headingUp && following && heading !== null && !map.isMoving()
      && Math.abs(((map.getBearing() - heading + 540) % 360) - 180) > 2) map.jumpTo({ bearing: heading });
  });
}

// In facing-up mode, sit lower on screen (like car navigation) so more of what's ahead is visible.
const lookAhead = () => (headingUp ? [0, Math.round(window.innerHeight * 0.2)] : [0, 0]);

function setHeading(map, h, source) {
  // Compass readings jitter; smooth them along the shortest way around the circle.
  if (heading === null || source !== 'compass' || headingSource !== 'compass') heading = h;
  else heading = (heading + (((h - heading + 540) % 360) - 180) * 0.3 + 360) % 360;
  headingSource = source;
  renderMe(map);
}

let compassAsked = false;
function enableCompass(map, fromTap = false) {
  const D = window.DeviceOrientationEvent;
  if (!D) return;
  // iOS (and newer Chrome) gate the compass behind requestPermission(), which only works from a tap.
  // Listening is harmless before that: events simply don't arrive until it's granted.
  if (fromTap && !compassAsked && typeof D.requestPermission === 'function') {
    compassAsked = true;
    D.requestPermission().catch(() => { compassAsked = false; });
  }
  if (compassStarted) return;
  {
    compassStarted = true;
    const type = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(type, (e) => {
      let h = null;
      if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading; // iOS: already true heading
      else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;     // Android: alpha is counter-clockwise
      if (h === null) return;
      setHeading(map, (h + (screen.orientation?.angle || 0) + 360) % 360, 'compass');
    });
  }
}

async function onPosition(map, lon, lat, accuracy, coords) {
  const prev = me;
  me = [lon, lat];
  myAccuracy = accuracy;
  // No compass (desktop, some phones): use the direction of travel while walking.
  if (headingSource !== 'compass') {
    if (coords && Number.isFinite(coords.heading) && (coords.speed ?? 0) > 0.7) setHeading(map, coords.heading, 'gps');
    else if (SIM && prev && distanceM(prev, me) > 3) setHeading(map, bearingDeg(prev, me), 'sim');
  }
  renderMe(map);
  if (following) {
    map.easeTo({ center: me, zoom: Math.max(map.getZoom(), 17), duration: 600, offset: lookAhead(),
      ...(headingUp && heading !== null ? { bearing: heading } : {}) });
  }
  await ensureTiles(map, keysAround(lat, lon));
  nearbySummary();
  checkAlerts(map);
}

function updateLocateBtn() {
  const btn = $('locate-btn');
  btn.classList.toggle('active', following);
  btn.classList.toggle('heading-up', following && headingUp);
  btn.setAttribute('aria-label', !following ? 'Follow my location' : headingUp ? 'Turn off facing-up mode' : 'Rotate map to the way I face');
}

function startLocation(map) {
  if (SIM) {
    setStatus('Simulation: tap the map to walk; ← → keys turn');
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      setHeading(map, ((heading ?? 0) + (e.key === 'ArrowRight' ? 20 : -20) + 360) % 360, 'sim');
    });
    map.on('click', (e) => {
      if (map.queryRenderedFeatures(e.point, { layers: ['homes-bubble', 'homes-dot'] }).length) return;
      onPosition(map, e.lngLat.lng, e.lngLat.lat, 8);
    });
    return;
  }
  if (!('geolocation' in navigator)) { setStatus('This browser has no location support'); return; }
  if (!window.isSecureContext) { setStatus('Location needs https (or localhost)'); return; }
  navigator.geolocation.watchPosition(
    (p) => onPosition(map, p.coords.longitude, p.coords.latitude, p.coords.accuracy, p.coords),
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

// ---------- search ----------
let searchPin = null;

function nearestHome(pt, maxM) {
  let best = null, bestD = maxM;
  for (const list of tiles.values()) for (const f of list) {
    const d = distanceM(pt, f.geometry.coordinates);
    if (d < bestD) { best = f; bestD = d; }
  }
  return best;
}

function goTo(map, place) {
  following = false; headingUp = false; updateLocateBtn();
  searchPin?.remove();
  searchPin = new maplibregl.Marker({ color: '#d9622b' }).setLngLat(place.center).addTo(map);
  // Start loading homes at the destination now so bubbles are there when the map lands.
  const loading = ensureTiles(map, keysAround(place.center[1], place.center[0]));
  if (place.bounds && !place.exact) map.fitBounds(place.bounds, { padding: 60, maxZoom: 17, bearing: 0, maxDuration: 2500 });
  else map.flyTo({ center: place.center, zoom: 18.5, bearing: 0, maxDuration: 2500 });
  if (!place.exact) return;
  // Address points sit on the street line, so open the closest home within a short distance.
  map.once('moveend', async () => {
    await loading;
    const f = nearestHome(place.center, 45);
    if (f) showPopup(map, f);
  });
}

function initSearch(map) {
  const form = $('search'), input = $('search-input'), list = $('search-results'), clear = $('search-clear');
  let items = [], active = -1, timer = null, controller = null;

  const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
  const pick = async (item) => {
    close();
    input.blur();
    const place = item.lookup ? await bestMatch(item.query).catch(() => null) : item;
    if (!place) { render([], 'No match in Maine'); return; }
    input.value = place.title;
    goTo(map, place);
  };
  function render(list_, emptyText) {
    items = list_;
    list.innerHTML = '';
    if (!items.length && !emptyText) return close();
    if (!items.length) list.appendChild(Object.assign(document.createElement('li'), { className: 'empty', textContent: emptyText }));
    items.forEach((it, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === active));
      li.textContent = it.title;
      if (it.sub) li.appendChild(Object.assign(document.createElement('small'), { textContent: it.sub }));
      li.addEventListener('pointerdown', (e) => e.preventDefault()); // keep focus so the tap registers
      li.addEventListener('click', () => pick(it));
      list.appendChild(li);
    });
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    clear.hidden = !input.value;
    clearTimeout(timer);
    controller?.abort();
    if (q.length < 3) return close();
    timer = setTimeout(async () => {
      controller = new AbortController();
      let found = [];
      try { found = await suggest(q, controller.signal); } catch { if (controller.signal.aborted) return; }
      // House-number searches get an exact-address lookup first; OSM often lacks house numbers.
      if (looksLikeAddress(q)) {
        found.unshift({ title: `Find “${q}”`, sub: 'Exact address lookup', lookup: true, query: q });
      }
      active = -1;
      render(found, 'No match in Maine');
    }, 250);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      active = (active + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      render(items);
    } else if (e.key === 'Escape') close();
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    pick(active >= 0 ? items[active] : { lookup: true, query: q });
  });
  clear.addEventListener('click', () => {
    input.value = ''; clear.hidden = true; close();
    searchPin?.remove(); searchPin = null;
    input.focus();
  });
}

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
  // Until we have your location, open on downtown Portland (the middle of the state is woods).
  const [x0, y0, x1, y1] = meta.bbox;
  const PORTLAND = [-70.2568, 43.6591];
  const inBox = PORTLAND[0] >= x0 && PORTLAND[0] <= x1 && PORTLAND[1] >= y0 && PORTLAND[1] <= y1;
  const map = new maplibregl.Map({
    container: 'map', style: STYLE_URL, center: inBox ? PORTLAND : [(x0 + x1) / 2, (y0 + y1) / 2], zoom: 14, maxPitch: 0,
    attributionControl: { compact: true, customAttribution: 'Homes: Overture Maps · Prices: Redfin, Zillow, Portland assessor · Search: Photon, US Census' },
  });
  window.__map = map; // handy in DevTools
  map.on('load', () => {
    addLayers(map);
    initSearch(map);
    map.on('moveend', () => { if (map.getZoom() >= TILE_MIN_ZOOM) ensureTiles(map, keysInView(map)); });
    map.on('dragstart', () => { following = false; updateLocateBtn(); });
    // Locate button cycles: browsing -> follow me (north up) -> follow me (facing up) -> follow me (north up).
    $('locate-btn').onclick = () => {
      enableCompass(map, true);
      if (!following) following = true;
      else headingUp = !headingUp;
      updateLocateBtn();
      const bearing = headingUp ? (heading ?? map.getBearing()) : 0;
      if (me) map.easeTo({ center: me, zoom: Math.max(map.getZoom(), 17), bearing, offset: lookAhead() });
      else map.easeTo({ bearing });
    };
    // Browsers only allow the compass (iOS) and vibration after the first tap on the page.
    document.addEventListener('pointerup', () => enableCompass(map, true), { once: true });
    enableCompass(map);
    updateLocateBtn();
    ensureTiles(map, keysInView(map));
    startLocation(map);
    applyWakeLock();
  });
}
main();
