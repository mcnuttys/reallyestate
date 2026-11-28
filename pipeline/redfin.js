// Redfin ZIP-level market data -> data/redfin_me.json
// { "04101": { ppsf, medianSale, homesSold, periodEnd } }
// The source file is ~2 GB for the whole US; DuckDB streams it and keeps Maine rows only.
import path from 'node:path';
import { connect, rows } from './lib/duck.js';
import { DATA, writeJSON } from './lib/paths.js';

const URL =
  'https://redfin-public-data.s3.us-west-2.amazonaws.com/redfin_data_center/housing_market/monthly/all_zips.csv';

const con = await connect();
console.log('streaming Redfin ZIP data (large file, a few minutes)…');
const data = await rows(con, `
  WITH me AS (
    SELECT "REGION NAME" AS zip, "FREQUENCY" AS freq, "PERIOD END" AS period_end,
           TRY_CAST("HOMES SOLD" AS DOUBLE) AS homes_sold,
           TRY_CAST("MEDIAN SALE PRICE NSA ($)" AS DOUBLE) AS median_sale,
           TRY_CAST("MEDIAN SALE PRICE PER SQ.FT. ($)" AS DOUBLE) AS ppsf
    FROM read_csv('${URL}', header = true, all_varchar = true)
    WHERE "REGION TYPE" = 'Zip' AND "REGION NAME" BETWEEN '03901' AND '04992'
  )
  SELECT zip, freq, period_end, homes_sold, median_sale, ppsf FROM me
  WHERE ppsf IS NOT NULL
  -- Prefer rolling 3-month figures (steadier for small ZIPs), then the latest period.
  QUALIFY row_number() OVER (
    PARTITION BY zip ORDER BY (freq ILIKE '%3 month%') DESC, period_end DESC) = 1
  ORDER BY zip
`);

const out = {};
for (const r of data) {
  out[r.zip] = {
    ppsf: Math.round(r.ppsf),
    medianSale: r.median_sale && Math.round(r.median_sale),
    homesSold: r.homes_sold,
    periodEnd: r.period_end,
    freq: r.freq,
  };
}
console.log(`${data.length} Maine ZIPs with $/sqft`);
writeJSON(path.join(DATA, 'redfin_me.json'), out);
