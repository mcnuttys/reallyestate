// Zillow Home Value Index (typical value, mid-tier, all homes) by ZIP -> data/zhvi_me.json
// { "04101": { zhvi, month, city, county } }
import path from 'node:path';
import { connect, rows } from './lib/duck.js';
import { DATA, writeJSON } from './lib/paths.js';

const URL =
  'https://files.zillowstatic.com/research/public_csvs/zhvi/Zip_zhvi_uc_sfrcondo_tier_0.33_0.67_sm_sa_month.csv';

const con = await connect();
await con.run(`CREATE TABLE z AS SELECT * FROM read_csv('${URL}', header = true, all_varchar = true) WHERE State = 'ME'`);

// Month columns are named YYYY-MM-DD; take the newest one.
const cols = (await rows(con, `SELECT column_name FROM information_schema.columns WHERE table_name = 'z'`))
  .map((c) => c.column_name)
  .filter((c) => /^\d{4}-\d{2}-\d{2}$/.test(c))
  .sort();
const latest = cols.at(-1);

const data = await rows(con, `
  SELECT lpad(RegionName, 5, '0') AS zip, City AS city, CountyName AS county,
         TRY_CAST("${latest}" AS DOUBLE) AS zhvi
  FROM z WHERE TRY_CAST("${latest}" AS DOUBLE) IS NOT NULL ORDER BY zip
`);
const out = {};
for (const r of data) out[r.zip] = { zhvi: Math.round(r.zhvi), month: latest, city: r.city, county: r.county };
console.log(`${data.length} Maine ZIPs with ZHVI for ${latest}`);
writeJSON(path.join(DATA, 'zhvi_me.json'), out);
