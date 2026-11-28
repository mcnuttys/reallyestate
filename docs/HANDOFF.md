# Maine Home Value Estimator — Handoff

_As of 2026-11-28_

## Overview

The app shows an estimated home value for any address near the user in Maine, built entirely from free data that refreshes on a schedule with no manual steps.

- **Area value:** typical home value and price per square foot for the user's ZIP code.
- **Per-house estimate:** building footprint × estimated floors × ZIP price per square foot, shown as a range.
- **Optional precise estimate:** a RentCast API call for a single address, cached. The free plan allows 50 calls a month.

Scope for v1: Maine only. No owner names shown, even though they are public record.

## Data sources

Every source below is free; only RentCast has a usage cap.

| Source | What it gives | Access | Refresh | Cost / limit |
| --- | --- | --- | --- | --- |
| [Zillow Research — ZHVI](https://www.zillow.com/research/data/) | Typical home value by ZIP | CSV download | Monthly | Free |
| [Redfin Data Center](https://www.redfin.com/news/data-center/) | Median sale price and $/sqft by ZIP | TSV download | Monthly | Free |
| [Overture Maps buildings](https://docs.overturemaps.org/) | Building footprints, sometimes height/floors | GeoParquet, query with DuckDB | Monthly releases | Free |
| [Microsoft US Building Footprints](https://github.com/microsoft/USBuildingFootprints) | Building footprints (backup) | GeoJSON per state | Occasional | Free |
| [US Census Geocoder](https://geocoding.geo.census.gov/) | Address → latitude/longitude | REST API, no key | Live | Free |
| [RentCast API](https://developers.rentcast.io) | Per-address value estimate, comps, property record | REST API, key | Live | 50 calls/month free, then paid tiers |
| [Maine Revenue Services certified ratios](https://www.maine.gov/revenue/taxes/property-tax/state-valuation) | Assessed-to-market ratio per town | PDF, yearly | Yearly | Free (optional, only if assessor data is added later) |
| [Maine GeoLibrary parcels](https://www.maine.gov/geolib) | Statewide parcel boundaries | ArcGIS Hub download | Varies | Free (optional; check fields — assessed values not guaranteed) |

Not available: Zillow's public API (shut down September 2021) and Zestimates (Bridge Interactive is invite-only for MLS partners).

## Architecture

```mermaid
flowchart LR
  subgraph refresh["Monthly refresh · GitHub Action"]
    Z[Zillow ZHVI]
    R[Redfin $/sqft]
    O[Overture buildings]
  end
  DB[(Your database<br/>SQLite / PostGIS)]
  Z --> DB
  R --> DB
  O --> DB
  subgraph lookup["Each lookup"]
    A[User address] --> G[Census geocoder] --> F[Find footprint] --> E[Estimate range]
  end
  DB -- footprints + ZIP $/sqft --> F
  E -- on tap --> RC[RentCast<br/>optional, cached]
```

A scheduled job loads the three free datasets into your own database each month, so lookups never hit a rate limit; only the optional RentCast call leaves your system.

## Estimate method

The estimate multiplies living area by the ZIP's median price per square foot, and shows a range because floor count is usually a guess.

```
value = (footprint_m2 × 10.764) × floors × ZIP median $/sqft
```

1. **Find the building.** Geocode the address, then pick the footprint containing the point. If none, take the largest footprint within about 30 m.
2. **Footprint area.** Compute the polygon area in square meters (project to UTM zone 19N, EPSG:26919, for Maine) and convert to square feet.
3. **Floors.** Use Overture's floor count or height (height ÷ 3 m) when present. Otherwise assume 1 to 2 floors.
4. **Range.** Low = 1 floor (or known floors − 0.5), high = 2 floors (or known floors + 0.5); headline = midpoint.
5. **Fallback.** No footprint found → show the ZIP's typical value (ZHVI) instead.
6. **User correction.** A "How big is the home?" field replaces the computed square footage and collapses the range.
7. **Precise estimate (optional).** A button calls RentCast `/avm/value`; cache the result per address for about 30 days to stretch the 50 free calls.

## Known limitations and risks

The free estimate is a ballpark; label it as such in the app.

- **Footprint ≠ living area.** Basements are invisible; attached garages and porches inflate the number.
- **Wrong building.** The geocoded point can land on a barn, garage or neighbor's house, which is common on rural Maine lots.
- **Floor count guessed.** Most footprints lack height, so the range is wide (often 2× between low and high).
- **Condition and features ignored.** Renovations, waterfront and lot size don't enter the formula.
- **Thin ZIP data.** Rural ZIPs with few sales give noisy $/sqft; fall back to county or ZHVI when Redfin's sample is small.
- **Data terms.** Check Zillow and Redfin's terms of use for display and attribution before launch.
- **RentCast cap.** 50 calls a month; overages are billed, so enforce a hard limit in code.

## Repo structure and build order

The pipeline is easiest in Python (DuckDB reads Overture directly); the app can be any language that calls the lookup API.

```
reallyestate/
  ingest/
    zhvi.py          # download ZHVI ZIP CSV, filter to Maine
    redfin.py        # download Redfin ZIP data, keep $/sqft
    footprints.py    # DuckDB query of Overture buildings, Maine bbox
  db/
    schema.sql       # zip_values, zip_ppsf, buildings (geometry), estimate_cache
  api/
    lookup.py        # address -> geocode -> footprint -> estimate
    rentcast.py      # optional precise estimate, cached, hard call limit
  .github/workflows/
    refresh.yml      # scheduled GitHub Action: monthly ingest
  README.md
  .env.example       # RENTCAST_API_KEY (never commit the real key)
```

- [x] Create the repo and add this doc as `docs/HANDOFF.md`
- [ ] Write `zhvi.py` and `redfin.py`; load into SQLite
- [ ] Write `footprints.py`; load Maine buildings into SpatiaLite or PostGIS
- [ ] Build `lookup.py` with the Census Geocoder and the estimate formula
- [ ] Test on 20 known addresses with recent sale prices; tune the floor assumption
- [ ] Add the scheduled GitHub Action for monthly refresh
- [ ] Add RentCast behind a button, with caching and a 50-call monthly cap
- [ ] Build the app UI: location → ZIP value, address → estimate range, square-footage correction
