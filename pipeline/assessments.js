// Town assessed values per parcel -> data/assess_<town>.geojson
// Only towns that publish parcels with values in an open ArcGIS service are listed. Owner fields are
// never requested, so names don't enter the pipeline.
import path from 'node:path';
import { DATA, writeJSON } from './lib/paths.js';

export const TOWNS = {
  portland: {
    name: 'Portland',
    url: 'https://gis.portlandmaine.gov/maps/rest/services/planningCadastre/Tax_Parcels_and_Values/MapServer/1/query',
    fields: {
      id: 'IAS_PARCEL_ID', use: 'LAND_USE', units: 'UNITS', stories: 'STORIES', yearBuilt: 'YRBLT',
      land: 'CURRENT_LAND_VALUE', building: 'CURRENT_BLDG_VALUE', total: 'CURRENT_TOTAL_VALUE',
    },
  },
};

const PAGE = 1000;

async function getJSON(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(45_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(JSON.stringify(body.error));
      return body;
    } catch (err) {
      if (i >= tries) throw err;
      console.warn(`  retry ${i} (${err.message})`);
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

async function fetchTown(key, town) {
  const outFields = Object.values(town.fields).join(',');
  const q = (extra) => `${town.url}?where=1%3D1&f=${extra}`;
  const { count } = await getJSON(`${q('json')}&returnCountOnly=true`);
  console.log(`${town.name}: ${count} parcels`);
  const features = [];
  for (let offset = 0; offset < count; offset += PAGE) {
    const page = await getJSON(`${q('geojson')}&outFields=${outFields}&outSR=4326&orderByFields=OBJECTID`
      + `&resultOffset=${offset}&resultRecordCount=${PAGE}&geometryPrecision=6`);
    for (const f of page.features) {
      const a = f.properties;
      features.push({
        type: 'Feature',
        geometry: f.geometry,
        properties: Object.fromEntries(Object.entries(town.fields).map(([k, src]) => [k, a[src] ?? null])),
      });
    }
    process.stdout.write(`\r  ${features.length}/${count}`);
  }
  process.stdout.write('\n');
  writeJSON(path.join(DATA, `assess_${key}.geojson`), { type: 'FeatureCollection', town: town.name, features });
}

for (const [key, town] of Object.entries(TOWNS)) await fetchTown(key, town);
