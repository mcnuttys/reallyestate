// Shared DuckDB setup: spatial + httpfs, anonymous S3 for the public Overture bucket.
import { DuckDBInstance } from '@duckdb/node-api';

export async function connect() {
  const db = await DuckDBInstance.create(':memory:');
  const con = await db.connect();
  await con.run(`
    INSTALL spatial; LOAD spatial;
    INSTALL httpfs;  LOAD httpfs;
    CREATE SECRET overture (TYPE s3, PROVIDER config, KEY_ID '', SECRET '', REGION 'us-west-2');
  `);
  return con;
}

export async function rows(con, sql) {
  const r = await con.runAndReadAll(sql);
  // Counts come back as BigInt; plain numbers are easier to log and serialize.
  return r.getRowObjectsJS().map((row) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v])));
}
