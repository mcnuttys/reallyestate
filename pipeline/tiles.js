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
// Rural New England houses are often connected farmhouses (house, ell, barn under one outline), so a
// big footprint overstates living space. Where a 0.01° cell has fewer buildings than RURAL_CELL, only
// the first RURAL_HOUSE_M2 of footprint counts in full and the rest at RURAL_EXTRA_SHARE. In Norway
// this cut homes estimated over $500k from 601 to about 300 and grey "Bldg" bubbles from 222 to 65.
const RURAL_CELL = 300;
const RURAL_HOUSE_M2 = 150;
const RURAL_EXTRA_SHARE = 0.35;
const LARGE_FOOTPRINT_M2 = 350;

// Town assessments are scaled per ZIP so the median home's assessment matches Zillow's typical value.
// Portland's open GIS layer still carries values from the late 2000s (newest deed date 2007), so the
// scale is large (about 2.6x) and neighborhoods that changed since then are off. The published value
// is therefore a blend of the scaled assessment and the size-based estimate (geometric mean), and the
// range spans both.
const ASSESS_SCALE_RANGE = [0.8, 4];
const ASSESS_WEIGHT = 0.5;
// A ZIP needs this many assessed single homes and condos for its own scale; otherwise the town's is used.
const ASSESS_MIN_SAMPLE = 30;
// Land uses that count as homes. Buildings on any other parcel (shops, offices, churches, city
// property, vacant lots) get no bubble.
const HOME_USES = new Set(['SINGLE FAMILY', 'SINGLE FAMILY W- ADU', 'TWO FAMILY', 'TWO FAMILY W- ADU', 'THREE FAMILY',
  'THREE FAMILY W- ADU', 'FOUR FAMILY', '5 TO 10 FAMILY', '11 TO 20 FAMILY', '21 PLUS FAMILY', 'CONDOMINIUMS',
  'CONDO MASTER / COMMON ELEMENT', 'SEASONAL', 'MULTI-USE RESIDENTIAL', 'ROOMING HOUSES', 'APARTMENT ROOMS']);
const CONDO = 'CONDOMINIUMS';
const CONDO_MASTER = 'CONDO MASTER / COMMON ELEMENT';
// On a lot with several buildings, ones smaller than this share of the biggest are garages and sheds.
const OUTBUILDING_SHARE = 0.3;

// Flags packed into each home record.
export const FLAG = { FLOORS_KNOWN: 1, FLOORS_FROM_HEIGHT: 2, APARTMENTS: 4, THIN_ZIP: 8, STATE_PPSF: 16, LARGE: 32, ASSESSED: 64 };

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
await con.run(`CREATE TEMP TABLE h AS SELECT row_number() OVER () - 1 AS i, lon, lat, area_m2, height, num_floors, class, zip
  FROM '${path.join(DATA, `buildings_${areaKey}.parquet`)}'`);
let homes = await rows(con, 'SELECT * FROM h ORDER BY i');
console.log(`${homes.length} homes, statewide $/sqft ${statePpsf}`);

// Pass 1: raw estimate = living sqft x floors x ZIP $/sqft.
const cellKey = (h) => `${Math.floor(h.lat * 100)}_${Math.floor(h.lon * 100)}`;
const cellCount = new Map();
for (const h of homes) cellCount.set(cellKey(h), (cellCount.get(cellKey(h)) ?? 0) + 1);
for (const h of homes) {
  const rural = cellCount.get(cellKey(h)) < RURAL_CELL;
  const houseArea = rural && h.area_m2 > RURAL_HOUSE_M2
    ? RURAL_HOUSE_M2 + (h.area_m2 - RURAL_HOUSE_M2) * RURAL_EXTRA_SHARE : h.area_m2;
  const rf = redfin[h.zip];
  h.ppsf = rf?.ppsf ?? statePpsf;
  h.flags = 0;
  if (!rf) h.flags |= FLAG.STATE_PPSF;
  else if ((rf.homesSold ?? 0) < THIN_SALES) h.flags |= FLAG.THIN_ZIP;
  if (h.class === 'apartments') h.flags |= FLAG.APARTMENTS;
  const f = floorRange(h.height, h.num_floors);
  h.flags |= f.flag;
  h.sqftPerFloor = houseArea * SQFT_PER_M2 * LIVING_SHARE;
  h.rawLow = h.sqftPerFloor * f.low * h.ppsf;
  h.rawHigh = h.sqftPerFloor * f.high * h.ppsf;
  h.floorsMid = (f.low + f.high) / 2;
  if (h.sqftPerFloor * h.floorsMid > LARGE_SQFT || houseArea > LARGE_FOOTPRINT_M2) h.flags |= FLAG.LARGE;
}

// Pass 1b: town assessments, where a town publishes them (pipeline/assessments.js).
const USES = [];
const useCode = (u) => { if (!USES.includes(u)) USES.push(u); return USES.indexOf(u); };
const assessStats = [];
for (const file of fs.readdirSync(DATA).filter((f) => /^assess_.+\.geojson$/.test(f))) {
  const town = file.slice(7, -8);
  const matches = await rows(con, `
    WITH p AS (SELECT id, use, units, yearBuilt, total, geom FROM ST_Read('${path.join(DATA, file)}') WHERE total > 0)
    SELECT h.i, p.id, p.use, p.units, p.yearBuilt, p.total FROM h JOIN p ON ST_Contains(p.geom, ST_Point(h.lon, h.lat))`);
  if (!matches.length) continue;
  const byHome = new Map();
  for (const m of matches) {
    if (!byHome.has(m.i)) byHome.set(m.i, []);
    byHome.get(m.i).push(m);
  }
  // Group buildings by the lot they stand on. Condo units are stacked copies of the lot outline, so
  // they're grouped by map-block-lot (the ID without its unit suffix) and their values summed.
  const lots = new Map();
  for (const [i, ps] of byHome) {
    const h = homes[i];
    const condos = ps.filter((p) => p.use === CONDO);
    let key, lot;
    if (condos.length) {
      key = `c:${condos[0].id.slice(0, 9)}`;
      lot = { condo: true, total: condos.reduce((s, p) => s + p.total, 0), units: condos.length,
        unitMedian: median(condos.map((p) => p.total)), use: CONDO,
        yearBuilt: median(condos.map((p) => p.yearBuilt).filter(Boolean)) };
    } else {
      const p = ps.find((x) => HOME_USES.has(x.use) && x.use !== CONDO_MASTER);
      if (!p) { h.drop = ps.some((x) => x.use !== CONDO_MASTER) ? 'not a home' : null; continue; }
      key = `p:${p.id}`;
      lot = { condo: false, total: p.total, units: p.units || 1, use: p.use, yearBuilt: p.yearBuilt };
    }
    if (!lots.has(key)) lots.set(key, { ...lot, homes: [] });
    lots.get(key).homes.push(h);
  }
  // Share each lot's value among its buildings. Houses (up to 4 units): the biggest building takes it
  // all and garages/sheds are dropped. Apartment complexes and condos: split by footprint area.
  for (const lot of lots.values()) {
    const biggest = Math.max(...lot.homes.map((h) => h.area_m2));
    const keep = lot.homes.filter((h) => h.area_m2 >= biggest * OUTBUILDING_SHARE);
    for (const h of lot.homes) if (!keep.includes(h)) h.drop = 'outbuilding';
    const split = lot.condo || lot.units >= 5;
    const main = keep.find((h) => h.area_m2 === biggest);
    const sharers = split ? keep : [main];
    for (const h of keep) if (!sharers.includes(h)) h.drop = 'outbuilding';
    const area = sharers.reduce((s, h) => s + h.area_m2, 0);
    for (const h of sharers) {
      const share = h.area_m2 / area;
      h.assess = { town, total: lot.total * share, units: Math.max(1, Math.round(lot.units * share)), use: lot.use,
        yearBuilt: lot.yearBuilt, condo: lot.condo, unitMedian: lot.unitMedian };
      h.flags = (h.flags & ~(FLAG.APARTMENTS | FLAG.LARGE)) | FLAG.ASSESSED;
      // Grey "Bldg" bubbles are for buildings people don't buy whole: 5+ apartments and condo buildings.
      if (lot.units >= 5 || (lot.condo && lot.units > 1)) h.flags |= FLAG.LARGE;
    }
  }
  const dropped = homes.filter((h) => h.drop).length;
  assessStats.push({ town, parcelsMatched: byHome.size, lots: lots.size, dropped });
  console.log(`${town}: ${byHome.size} buildings on parcels, ${lots.size} lots; dropped ${dropped} (outbuildings, non-homes)`);
}
homes = homes.filter((h) => !h.drop);

// Scale assessments to today's market, per ZIP: median assessed single home or condo unit vs ZHVI.
const assessScale = {};
{
  const byZipA = new Map();
  const byTown = new Map();
  for (const h of homes) {
    if (!h.assess) continue;
    const a = h.assess;
    const v = a.condo ? null : a.units === 1 && /SINGLE|SEASONAL/.test(a.use) ? a.total : null;
    const vals = a.condo ? Array(a.units).fill(a.unitMedian) : v ? [v] : [];
    if (!vals.length) continue;
    for (const [m, k] of [[byZipA, h.zip], [byTown, a.town]]) {
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(...vals);
    }
  }
  const clamp = (x) => Math.min(ASSESS_SCALE_RANGE[1], Math.max(ASSESS_SCALE_RANGE[0], x));
  // Town scale: ZHVI-weighted by how many assessed homes each ZIP has.
  const townScale = {};
  for (const [town, vals] of byTown) {
    const ratios = [...byZipA].filter(([zip]) => zhvi[zip]?.zhvi).flatMap(([zip, vs]) => vs.map(() => zhvi[zip].zhvi / median(vs)));
    townScale[town] = ratios.length ? clamp(median(ratios)) : 1;
    console.log(`${town}: town-wide assessment scale ${townScale[town].toFixed(2)} (median assessed ${Math.round(median(vals) / 1000)}k)`);
  }
  for (const h of homes) {
    if (!h.assess || assessScale[h.zip]) continue;
    const vs = byZipA.get(h.zip) ?? [];
    assessScale[h.zip] = zhvi[h.zip]?.zhvi && vs.length >= ASSESS_MIN_SAMPLE ? clamp(zhvi[h.zip].zhvi / median(vs)) : townScale[h.assess.town];
  }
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
    assessScale: assessScale[zip] ? Math.round(assessScale[zip] * 100) / 100 : null,
  };
}

// Pass 3: write tiles. Home record: [lon, lat, mid$k, low$k, high$k, sqft, zip, flags]
// Assessed homes add [assessed$k, yearBuilt, units, useCode, assessedScaled$k], useCode indexing meta.uses.
const tilesDir = path.join(SITE, 'tiles');
fs.rmSync(tilesDir, { recursive: true, force: true });
fs.mkdirSync(tilesDir, { recursive: true });
const tiles = new Map();
for (const h of homes) {
  const k = zipMeta[h.zip].calibration;
  let low = (h.rawLow * k) / 1000;
  let high = (h.rawHigh * k) / 1000;
  let mid = (low + high) / 2;
  let extra = [];
  if (h.assess) {
    const a = (h.assess.total * assessScale[h.zip]) / 1000;
    mid = Math.exp(ASSESS_WEIGHT * Math.log(a) + (1 - ASSESS_WEIGHT) * Math.log(mid));
    low = Math.min(low, a, mid * 0.9);
    high = Math.max(high, a, mid * 1.1);
    extra = [Math.round(h.assess.total / 1000), h.assess.yearBuilt || 0, h.assess.units, useCode(h.assess.use), Math.round(a)];
  }
  [low, mid, high] = [low, mid, high].map(Math.round);
  const key = `${Math.floor(h.lat * 100)}_${Math.floor(h.lon * 100)}`;
  if (!tiles.has(key)) tiles.set(key, []);
  tiles.get(key).push([
    Math.round(h.lon * 1e5) / 1e5, Math.round(h.lat * 1e5) / 1e5,
    mid, low, high, Math.round(h.sqftPerFloor * h.floorsMid), h.zip, h.flags, ...extra,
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
  built: new Date().toISOString(), homes: homes.length, tileCount: tiles.size,
  medianHomeEstimateK: mids, statePpsf, flags: FLAG, uses: USES, assessed: assessStats, zips: zipMeta,
});
console.log(`${tiles.size} tiles, ${(bytes / 1e6).toFixed(1)} MB, median single-home estimate $${mids}k`);
console.table(zipMeta);
