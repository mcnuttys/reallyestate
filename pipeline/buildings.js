// Overture building footprints -> data/buildings_<area>.parquet
// One row per likely home: centroid, footprint area, height/floors, ZIP.
//   node pipeline/buildings.js --area portland   (fast, for development)
//   node pipeline/buildings.js --area maine      (whole state)
import fs from 'node:fs';
import path from 'node:path';
import { connect, rows } from './lib/duck.js';
import { DATA, arg } from './lib/paths.js';

export const AREAS = {
  // Portland peninsula, Back Cove, Deering, Munjoy Hill, plus Peaks Island.
  portland: { name: 'Portland, ME', bbox: [-70.36, 43.62, -70.18, 43.72] },
  maine: { name: 'Maine', bbox: [-71.09, 42.97, -66.93, 47.47] },
};

const RELEASE = arg('release', process.env.OVERTURE_RELEASE || 'latest');
const areaKey = arg('area', 'portland');
const area = AREAS[areaKey];
if (!area) throw new Error(`unknown --area ${areaKey}; use one of ${Object.keys(AREAS).join(', ')}`);

// Footprints outside this range are sheds/garages or commercial blocks.
const MIN_M2 = 50;
const MAX_M2 = 2500;
// Overture building classes we treat as homes. NULL class is kept (most rural buildings are unlabeled).
const HOME_CLASSES = ['house', 'detached', 'residential', 'semidetached_house', 'terrace', 'apartments',
  'bungalow', 'cabin', 'dwelling_house', 'farm', 'static_caravan', 'houseboat'];

async function latestRelease() {
  const xml = await (await fetch('https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/?list-type=2&prefix=release/&delimiter=/')).text();
  const releases = [...xml.matchAll(/<Prefix>release\/([^<]+)\/<\/Prefix>/g)].map((m) => m[1]).sort();
  return releases.at(-1);
}

async function zctaFile() {
  const file = path.join(DATA, 'cb_2020_us_zcta520_500k.zip');
  if (!fs.existsSync(file)) {
    console.log('downloading Census ZIP (ZCTA) boundaries…');
    const res = await fetch('https://www2.census.gov/geo/tiger/GENZ2020/shp/cb_2020_us_zcta520_500k.zip');
    if (!res.ok) throw new Error(`ZCTA download failed: ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return file;
}

const release = RELEASE === 'latest' ? await latestRelease() : RELEASE;
const [xmin, ymin, xmax, ymax] = area.bbox;
const out = path.join(DATA, `buildings_${areaKey}.parquet`);
console.log(`Overture ${release}, area ${area.name}`);

const con = await connect();
const zcta = await zctaFile();
await con.run(`
  CREATE TABLE zips AS
  -- NAD83 and WGS84 differ by under a meter here, so relabel instead of transforming.
  SELECT ZCTA5CE20 AS zip, ST_SetCRS(geom, 'OGC:CRS84') AS geom FROM ST_Read('/vsizip/${zcta}/cb_2020_us_zcta520_500k.shp')
  WHERE ZCTA5CE20 BETWEEN '03901' AND '04992'
    AND ST_Intersects(ST_SetCRS(geom, 'OGC:CRS84'), ST_SetCRS(ST_MakeEnvelope(${xmin}, ${ymin}, ${xmax}, ${ymax}), 'OGC:CRS84'));
`);

console.time('overture query');
await con.run(`
  CREATE TABLE raw AS
  SELECT id, class, subtype, height, num_floors, geometry
  FROM read_parquet('s3://overturemaps-us-west-2/release/${release}/theme=buildings/type=building/*', hive_partitioning = 1)
  WHERE bbox.xmin >= ${xmin} AND bbox.xmax <= ${xmax} AND bbox.ymin >= ${ymin} AND bbox.ymax <= ${ymax};
`);
console.timeEnd('overture query');

await con.run(`
  CREATE TABLE homes AS
  WITH b AS (
    SELECT id, class, subtype, height, num_floors,
           ST_Centroid(geometry) AS c,
           ST_Area(ST_Transform(geometry, 'EPSG:4326', 'EPSG:26919', always_xy := true)) AS area_m2
    FROM raw
    WHERE (subtype IS NULL OR subtype = 'residential')
      AND (class IS NULL OR class IN (${HOME_CLASSES.map((c) => `'${c}'`).join(', ')}))
  )
  SELECT b.id, round(ST_X(b.c), 6) AS lon, round(ST_Y(b.c), 6) AS lat, round(b.area_m2, 1) AS area_m2,
         b.height, b.num_floors, b.class, z.zip
  FROM b JOIN zips z ON ST_Intersects(z.geom, b.c)
  WHERE b.area_m2 BETWEEN ${MIN_M2} AND ${MAX_M2};
`);

const [stats] = await rows(con, `
  SELECT (SELECT count(*) FROM raw) AS raw, count(*) AS homes, count(height) AS with_height,
         count(num_floors) AS with_floors, count(DISTINCT zip) AS zips FROM homes`);
console.log(stats);
await con.run(`COPY (SELECT * FROM homes ORDER BY zip, lat, lon) TO '${out}' (FORMAT parquet)`);
fs.writeFileSync(out.replace(/\.parquet$/, '.json'), JSON.stringify({ area: areaKey, name: area.name, bbox: area.bbox, release, ...stats }));
console.log(`wrote ${path.relative(process.cwd(), out)}`);
