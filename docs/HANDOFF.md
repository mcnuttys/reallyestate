# Really Estate — Handoff

_As of 2026-11-28_

## Overview

Open the site on your phone, walk around, and every home near you shows a price bubble. When you pass a home worth more than a threshold you set, the phone buzzes. Everything is built from free data that refreshes monthly with no manual steps, and the whole app is static files on GitHub Pages.

- **Price bubbles:** each home's ballpark value, colored by price band. Zoomed out, homes are dots.
- **Expensive-home alert:** vibration plus a banner when a home over your threshold (default $1M) is within 75 m.
- **Facing arrow:** your position is an arrow with a view cone, from the phone compass (or direction of travel when there's no compass). Tapping the locate button again switches to facing-up mode, where the map turns with you and you sit lower on screen so more of what's ahead shows. Alerts say whether the home is ahead, left, right or behind.
- **Search:** type an address or town. Suggestions come from Photon (OpenStreetMap, no key); anything starting with a house number gets an exact lookup from the US Census geocoder (JSONP, since it sends no CORS headers). The map flies there, drops a pin and opens the nearest home's popup.
- **Tap a bubble:** value range, estimated size, the ZIP's $/sq ft and typical value, and caveats.
- **Optional precise estimate (later):** RentCast per-address value through a small proxy that holds the key.

Scope: all of Maine (the published default); `--area portland` builds a small area for quick development. No owner names shown.

## How it works

Every estimate is computed ahead of time by a monthly GitHub Action and saved as small JSON tiles. The phone only downloads the tiles around it, so there is no server and no rate limit.

```mermaid
flowchart LR
  subgraph monthly["Monthly GitHub Action (Node + DuckDB)"]
    Z[Zillow ZHVI by ZIP] --> T
    R[Redfin $/sqft by ZIP] --> T
    O[Overture building footprints] --> B[Likely homes + ZIP] --> T[Estimate every home]
    C[Census ZIP boundaries] --> B
  end
  T --> P[(site/tiles/*.json<br/>GitHub Pages)]
  P --> A[Phone: map + GPS + alerts]
  A -. later .-> W[Cloudflare Worker] -.-> RC[RentCast]
```

## Data sources

All free; the network hosts each one needs are listed so a locked-down environment can allow them.

| Source | What it gives | Access | Host |
| --- | --- | --- | --- |
| [Zillow Research — ZHVI](https://www.zillow.com/research/data/) | Typical home value by ZIP | CSV | files.zillowstatic.com |
| [Redfin Data Center](https://www.redfin.com/news/data-center/) | Median sale $/sq ft and sales count by ZIP | CSV (~2 GB, all US; streamed) | redfin-public-data.s3.us-west-2.amazonaws.com |
| [Overture Maps buildings](https://docs.overturemaps.org/) | Footprints, height, sometimes floors and type | GeoParquet on S3, DuckDB | overturemaps-us-west-2.s3.us-west-2.amazonaws.com |
| [Census ZCTA boundaries](https://www.census.gov/geographies/mapping-files/time-series/geo/cartographic-boundary.html) | ZIP polygons to tag each home | Shapefile (cb_2020_us_zcta520_500k) | www2.census.gov |
| [Portland Tax Parcels and Values](https://gis.portlandmaine.gov/maps/rest/services/planningCadastre/Tax_Parcels_and_Values/MapServer/1) | Per-parcel assessed value, land use, units, year built (late-2000s values; newest deed date 2007) | ArcGIS REST, paged; owner fields never requested | gis.portlandmaine.gov |
| [OpenFreeMap](https://openfreemap.org/) | Basemap tiles, no key | Vector tiles | tiles.openfreemap.org |
| [RentCast API](https://developers.rentcast.io) (later) | Per-address value | REST, key; 50 calls/month free | api.rentcast.io |

Redfin moved its downloads in 2026: the old `redfin_market_tracker/zip_code_market_tracker.tsv000.gz` is gone; the current file is `redfin_data_center/housing_market/monthly/all_zips.csv`.

DuckDB also downloads its `spatial` and `httpfs` extensions from extensions.duckdb.org on first run.

## Estimate method

```
value = footprint_sqft × 0.85 × floors × ZIP $/sqft × ZIP calibration
```

1. **Likely homes.** Overture buildings with subtype residential or unknown, class a home type or unknown, footprint 50–2,500 m². Each is tagged with the ZIP polygon containing its centroid.
2. **Living area.** Footprint area (in UTM 19N) × 0.85 for walls, porches and attached garages. In rural areas (a 0.01° cell with under 300 buildings) only the first 150 m² of footprint counts in full and the rest at 35%, because connected farmhouses put house, ell and barn under one outline.
3. **Floors.** Use Overture's floor count when present (±0.5). Otherwise derive from height. Overture heights in Maine are mostly machine-estimated and run low (tagged 3-floor buildings have a median height of 6.8 m), so the curve is `floors ≈ 1 + (height − 4) / 2.5`, ±0.5. With no height, assume 1–2 floors.
4. **ZIP $/sq ft.** Redfin rolling-3-month median sale $/sq ft. ZIPs with fewer than 10 sales are flagged as thin; ZIPs with none use the Maine-wide median.
5. **ZIP calibration.** Raw estimates overshoot where housing is multi-family, so each ZIP is scaled so its median single home matches Zillow's typical value (factor clamped to 0.6–1.4).
6. **Multi-unit buildings.** Anything over 4,500 sq ft, over 350 m² footprint, or tagged apartments is shown as a grey "Bldg" bubble, excluded from calibration and from alerts unless the user opts in.
7. **Range.** Low and high come from the floor range; the bubble shows the midpoint.

### Town assessments (Portland)

Maine has no free statewide file of assessed values (the state parcel layers have outlines only), so towns are added one at a time in `pipeline/assessments.js`. Portland's open layer is the only one so far, and its values are old: median single family $201k against a Zillow typical value of $515–720k, newest deed date 2007. The city's current 2025 revaluation values are only on the assessor lookup site, one property at a time.

Each building's centroid is matched to the parcel it sits on:

- **Home parcels** (single to four family, apartments, condos, seasonal): the biggest building takes the parcel's value. Garages and sheds under 30% of its footprint are dropped, as are other buildings on house lots. Apartment complexes (5+ units) and condo lots split the value among their buildings by footprint area.
- **Condos** are stacked copies of the lot outline, one per unit; they're grouped by map-block-lot (the parcel ID without its unit suffix) and summed.
- **Other parcels** (shops, offices, churches, city property): the building gets no bubble.
- **No parcel** (outside Portland, or in a right-of-way): the size-based estimate as before.
- **Grey "Bldg"** comes from the city's unit count (5+ units or a multi-unit condo building) instead of size, so big single-family houses now trigger alerts and two- to four-families show as normal bubbles.

Assessments are scaled per ZIP so the median single home or condo matches Zillow (about 2.1–3.2× in Portland, clamped to 0.8–4), and the bubble is the geometric mean of that and the size-based estimate; the range spans both. The two agree within 26% for a typical home and differ by 78% or more for one in ten. If Portland publishes current values, set `ASSESS_WEIGHT` near 1 and narrow the range.

All of these constants live at the top of `pipeline/tiles.js`.

Builds from Overture 2026-11-18.0:

| Area | Buildings scanned | Homes kept | Multi-unit | ZIPs | Median single home | Single homes over $1M | Tiles |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Portland | 36,431 | 31,505 | 4,322 | 11 | $544k | ~11% | 154 files, 1.5 MB |
| Maine | 1,252,125 | 796,048 | 60,965 | 426 | $350k | ~4% | 35,556 files, 38 MB (13 MB compressed) |

The statewide building and tile steps take under 30 seconds; the Redfin download (2 GB) dominates the run. The phone loads `meta.json` (45 KB) and only the tiles around it; cells with no homes have no file and return 404, which the app treats as empty.

Calibration across Maine ZIPs: median factor 0.89, 29 ZIPs hit the 0.6 floor and 7 hit the 1.4 ceiling. 78 small ZIPs have no Zillow value, so their estimates are uncalibrated; 5 have no Redfin data and use the Maine-wide $/sq ft.

## Known limitations and risks

The estimate is a ballpark; the app says so in every popup.

- **Footprint ≠ living area.** Basements are invisible; ells, sheds and porches can inflate the number.
- **Rural ZIPs run high before calibration.** Norway's raw estimate is about 45% over Zillow (calibration 0.68) even after the farmhouse correction, so the overshoot is in typical homes, not just big ones: Redfin's $/sq ft comes from homes that sold, which skew newer, and floor guesses without height data assume 1–2. Calibration fixes the median but not the spread.
- **Wrong building.** Barns and big garages on rural lots get their own bubbles when Overture has no type for them.
- **Multi-unit detection is size-based.** Triple-deckers merged into one footprint get caught; a small duplex looks like one house.
- **Condition, waterfront and lot size are ignored.** Waterfront homes will often be undervalued.
- **Old assessments.** Portland's open data predates its 2011, 2021 and 2025 revaluations, so a house that was renovated or sits in a neighborhood that changed since then can be off by hundreds of thousands, which is why the assessment is blended rather than used alone.
- **Thin ZIPs.** Islands and rural ZIPs have few sales; the calibration clamp limits damage but values are noisy.
- **Alerts need the page open.** Browsers don't give location to a page in the background or with the screen locked (iOS is strictest). A "keep screen on" toggle helps on walks. Background alerts need a native app (React Native/Expo, still JavaScript).
- **Compass needs a tap on iPhone.** iOS asks for motion and orientation permission the first time you tap the page. Phone compasses drift near cars and steel; waving the phone in a figure-8 recalibrates.
- **Vibration needs a tap first.** Browsers block `navigator.vibrate` until the user has touched the page once. iPhones don't support vibration from web pages at all; the banner still shows.
- **Data terms.** Credit Zillow, Redfin and Overture (includes OpenStreetMap, ODbL). Check Zillow and Redfin display terms before sharing widely.

## Repo structure

```
reallyestate/
  pipeline/
    lib/duck.js       # DuckDB with spatial + httpfs, anonymous S3
    lib/paths.js
    zhvi.js           # Zillow ZHVI by ZIP -> data/zhvi_me.json
    redfin.js         # Redfin $/sqft by ZIP -> data/redfin_me.json (streams 2 GB, keeps Maine)
    assessments.js    # town assessed values per parcel -> data/assess_<town>.geojson (Portland)
    buildings.js      # Overture + Census ZIPs -> data/buildings_<area>.parquet (--area portland|maine)
    tiles.js          # estimates -> site/tiles/meta.json + site/tiles/<lat>_<lon>.json
  site/
    index.html, style.css, app.js   # MapLibre map, GPS, bubbles, alerts, settings
  scripts/
    serve.js          # local static server (copies MapLibre into site/vendor)
    vendor.js
  .github/workflows/deploy.yml      # monthly + on push: build data, deploy to Pages
```

Tiles are 0.01° × 0.01° cells (about 1.1 × 0.8 km) keyed `floor(lat×100)_floor(lon×100)`. Each home is `[lon, lat, mid$k, low$k, high$k, sqft, zip, flags]`.

## Local development

```bash
npm install
npm run build:portland   # ~5 min, mostly the Redfin download (build:maine takes about the same)
npm run dev              # http://localhost:5173
```

- **Desktop:** `localhost` counts as a secure origin, so location works. Use DevTools ⋮ → More tools → Sensors to set a fake location, or open `http://localhost:5173/?sim`, tap the map to walk and use the ← → keys to turn. DevTools Sensors can also fake the compass (orientation alpha).
- **Phone:** location needs https. Run `cloudflared tunnel --url http://localhost:5173` and open the https URL it prints.
- **Behind a proxy:** Node's built-in fetch ignores `HTTPS_PROXY`; run with `NODE_USE_ENV_PROXY=1`.

## Build order

- [x] Repo and plan
- [x] Zillow and Redfin ZIP data for Maine
- [x] Overture buildings for Portland, then all of Maine, tagged with ZIP
- [x] Estimates, calibration and static tiles
- [x] Phone map: bubbles, GPS follow, alerts, settings, wake lock, `?sim` mode
- [x] GitHub Action: monthly rebuild and Pages deploy
- [ ] Enable Pages (Settings → Pages → Source: GitHub Actions) and walk-test on a phone
- [ ] Check 20 Portland homes with recent sales; tune `LIVING_SHARE`, the floor curve and the multi-unit cutoffs
- [x] Statewide build (38 MB of tiles, under a minute plus the Redfin download); published default is Maine
- [ ] Spot-check rural and island ZIPs (calibration clamps, uncalibrated ZIPs, barns getting bubbles)
- [x] Portland parcels: assessed value blend, outbuildings and non-homes removed, unit-based multi-unit flag
- [ ] More towns with open assessed values (South Portland, Westbrook, Falmouth, Scarborough, Cape Elizabeth): check each town's GIS
- [ ] "How big is it really?" correction in the popup
- [ ] RentCast "precise estimate" through a Cloudflare Worker with a hard 50-call cap and 30-day cache
- [ ] Installable PWA (manifest + offline cache of visited tiles)
