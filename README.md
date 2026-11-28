# Really Estate

Walk around with your phone and see ballpark home values as price bubbles on the map, with a buzz when you pass an expensive one. Built from free public data (Zillow ZHVI, Redfin, Overture building footprints, Census ZIP boundaries), rebuilt monthly by a GitHub Action and served as a static site on GitHub Pages. Covers all of Maine.

See [docs/HANDOFF.md](docs/HANDOFF.md) for data sources, the estimate method, limitations and what's next.

## Run it locally

```bash
npm install
npm run build:maine      # or build:portland for a quick small build
npm run dev
```

Open http://localhost:5173 (or http://localhost:5173/?sim and tap the map to fake your location). To try it on your phone, expose it over https with `cloudflared tunnel --url http://localhost:5173`.

## Publish

In the GitHub repo, set Settings → Pages → Source to **GitHub Actions**. The workflow in `.github/workflows/deploy.yml` then builds the data and deploys on every push to `main` and on the 3rd of each month.
