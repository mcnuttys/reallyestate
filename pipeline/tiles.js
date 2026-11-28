// Estimates per home -> static tiles the phone app loads as you walk.
//   site/tiles/meta.json            area, build info, per-ZIP market numbers
//   site/tiles/<latKey>_<lonKey>.json  homes in a 0.01° x 0.01° cell (about 1.1 km x 0.8 km)
// Tile key: Math.floor(lat * 100) + '_' + Math.floor(lon * 100). The app uses the same formula.
import fs from 'node:fs';
import path from 'node:path';
import { connect, rows } from './lib/duck.js';
import { DATA, SITE, arg, writeJSON } from './lib/paths.js';

const SQFT_PER_M2 = 10.7639;
// Share of the outer footprint that is living space (exterior walls, porches, attached garages).
const LIVING_SHARE = 0.85;
// Calibration factor per ZIP is clamped so one odd ZIP can't swing estimates wildly.
const CALIBRATION_RANGE = [0.6, 1.4];
// Redfin ZIPs with fewer sales than this in the period are flagged as thin.
const THIN_SALES = 10;
// Bigger than this is almost certainly multi-unit (apartments, condos, triple-deckers merged into one
// footprint). The app shows these as grey "Bldg" bubbles and leaves them out of alerts by default.
const LARGE_SQFT = 4500;
const LARGE_FOOTPRINT_M2 = 350;

// Flags packed into each home record.
export const FLAG = { FLOORS_KNOWN: 1, FLOORS_FROM_HEIGHT: 2, APARTMENTS: 4, THIN_ZIP: 8, STATE_PPSF: 16, LARGE: 32 };

/**
 * Floors as [low, high]. Overture heights in Maine are mostly machine-estimated and run low:
 * buildings tagged with 3 floors have a median height near 6.8 m, so plain height / 3 undercounts.
 * This curve fits the tagged buildings in Portland: 5 m -> ~1.4, 6.8 m -> ~2.1, 9.4 m -> ~3.2.
 */
export function floorRange(height, numFloors) {
  if (numFloors && numFloors > 0) return { low: Math.max(1, numFloors - 0.5), high: numFloors + 0.5, flag: FLAG.FLOORS_KNOWN };
  if (height && height > 0) {
    const est = Math.max(1, 1 + (height - 4) / 2.5);
    return { low: Math.max(1, est - 0.5), high: Math.max(1.5, est + 0.5), flag: FLAG.FLOORS_FROM_HEIGHT };
  }
  return { low: 1, high: 2, flag: 0 };
}

function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const areaKey = arg('area', 'portland');
const info = JSON.parse(fs.readFileSync(path.join(DATA, `buildings_${areaKey}.json`), 'utf8'));
const zhvi = JSON.parse(fs.readFileSync(path.join(DATA, 'zhvi_me.json'), 'utf8'));
const redfin = JSON.parse(fs.readFileSync(path.join(DATA, 'redfin_me.json'), 'utf8'));

// Statewide fallback $/sqft: sales-weighted median across Maine ZIPs.
const statePpsf = median(Object.values(redfin).flatMap((r) => Array(Math.max(1, Math.round(r.homesSold || 1))).fill(r.ppsf)));

const con = await connect();
const homes = await rows(con, `SELECT lon, lat, area_m2, height, num_floors, class, zip FROM '${path.join(DATA, `buildings_${areaKey}.parquet`)}'`);
console.log(`${homes.length} homes, statewide $/sqft ${statePpsf}`);

// Pass 1: raw estimate = living sqft x floors x ZIP $/sqft.
for (const h of homes) {
  const rf = redfin[h.zip];
  h.ppsf = rf?.ppsf ?? statePpsf;
  h.flags = 0;
  if (!rf) h.flags |= FLAG.STATE_PPSF;
  else if ((rf.homesSold ?? 0) < THIN_SALES) h.flags |= FLAG.THIN_ZIP;
  if (h.class === 'apartments') h.flags |= FLAG.APARTMENTS;
  const f = floorRange(h.height, h.num_floors);
  h.flags |= f.flag;
  h.sqftPerFloor = h.area_m2 * SQFT_PER_M2 * LIVING_SHARE;
  h.rawLow = h.sqftPerFloor * f.low * h.ppsf;
  h.rawHigh = h.sqftPerFloor * f.high * h.ppsf;
  h.floorsMid = (f.low + f.high) / 2;
  if (h.sqftPerFloor * h.floorsMid > LARGE_SQFT || h.area_m2 > LARGE_FOOTPRINT_M2) h.flags |= FLAG.LARGE;
}

// Pass 2: per-ZIP calibration. The formula overshoots where many buildings are multi-unit
// (Portland triple-deckers), so scale each ZIP so its typical single home lands on Zillow's ZHVI.
const byZip = new Map();
for (const h of homes) {
  if (h.flags & (FLAG.APARTMENTS | FLAG.LARGE)) continue;
  if (!byZip.has(h.zip)) byZip.set(h.zip, []);
  byZip.get(h.zip).push((h.rawLow + h.rawHigh) / 2);
}
const zipMeta = {};
for (const zip of new Set(homes.map((h) => h.zip))) {
  const typical = zhvi[zip]?.zhvi;
  const rawMedian = median(byZip.get(zip) ?? []);
  let factor = 1;
  if (typical && rawMedian) factor = Math.min(CALIBRATION_RANGE[1], Math.max(CALIBRATION_RANGE[0], typical / rawMedian));
  zipMeta[zip] = {
    city: zhvi[zip]?.city ?? null,
    zhvi: typical ?? null,
    ppsf: redfin[zip]?.ppsf ?? null,
    homesSold: redfin[zip]?.homesSold ?? null,
    medianSale: redfin[zip]?.medianSale ?? null,
    calibration: Math.round(factor * 100) / 100,
  };
}

// Pass 3: write tiles. Home record: [lon, lat, mid$k, low$k, high$k, sqft, zip, flags]
const tilesDir = path.join(SITE, 'tiles');
fs.rmSync(tilesDir, { recursive: true, force: true });
fs.mkdirSync(tilesDir, { recursive: true });
const tiles = new Map();
for (const h of homes) {
  const k = zipMeta[h.zip].calibration;
  const low = Math.round((h.rawLow * k) / 1000);
  const high = Math.round((h.rawHigh * k) / 1000);
  const mid = Math.round((low + high) / 2);
  const key = `${Math.floor(h.lat * 100)}_${Math.floor(h.lon * 100)}`;
  if (!tiles.has(key)) tiles.set(key, []);
  tiles.get(key).push([
    Math.round(h.lon * 1e5) / 1e5, Math.round(h.lat * 1e5) / 1e5,
    mid, low, high, Math.round(h.sqftPerFloor * h.floorsMid), h.zip, h.flags,
  ]);
}
let bytes = 0;
for (const [key, list] of tiles) {
  const body = JSON.stringify(list);
  bytes += body.length;
  fs.writeFileSync(path.join(tilesDir, `${key}.json`), body);
}

const singles = [...tiles.values()].flat().filter((r) => !(r[7] & (FLAG.APARTMENTS | FLAG.LARGE)));
const mids = median(singles.map((r) => r[2]));
console.log(`${homes.length - singles.length} multi-unit/large buildings; ${singles.filter((r) => r[2] >= 1000).length} single homes over $1M`);
writeJSON(path.join(tilesDir, 'meta.json'), {
  area: areaKey, name: info.name, bbox: info.bbox, overtureRelease: info.release,
  built: new Date().toISOString(), homes: homes.length, tiles: [...tiles.keys()],
  medianHomeEstimateK: mids, statePpsf, flags: FLAG, zips: zipMeta,
});
console.log(`${tiles.size} tiles, ${(bytes / 1e6).toFixed(1)} MB, median single-home estimate $${mids}k`);
console.table(zipMeta);
