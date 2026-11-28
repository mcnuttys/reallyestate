// Address and place search with no API key.
// - Photon (OpenStreetMap) gives suggestions as you type: towns, streets, places, some addresses.
// - The US Census geocoder matches exact street addresses (best for "12 Sherman St").
//   It doesn't send CORS headers, so it's called with JSONP.

const MAINE_BBOX = [-71.09, 42.97, -66.93, 47.47];
const PHOTON = 'https://photon.komoot.io/api/';
const CENSUS = 'https://geocoding.geo.census.gov/geocoder/locations/onelineaddress';

export const looksLikeAddress =(q) => /^\s*\d+[a-z]?\s+\S/i.test(q);

export async function suggest(query, signal) {
  const url = `${PHOTON}?q=${encodeURIComponent(query)}&limit=6&lang=en&bbox=${MAINE_BBOX.join(',')}`;
  const res = await fetch(url, { signal });
  if (!res.ok) return [];
  const data = await res.json();
  return data.features
    .filter((f) => f.properties.state === 'Maine')
    .map((f) => {
      const p = f.properties;
      const street = [p.housenumber, p.street].filter(Boolean).join(' ');
      const title = p.name || street || p.city || p.county;
      const sub = [p.name && street, p.city || p.locality, p.postcode].filter(Boolean).join(', ');
      // Towns and streets come with an extent; fit to it instead of zooming to a point.
      const e = p.extent;
      return { title, sub, center: f.geometry.coordinates, bounds: e ? [[e[0], e[3]], [e[2], e[1]]] : null,
        exact: Boolean(p.housenumber) };
    })
    .filter((s, i, all) => all.findIndex((o) => o.title === s.title && o.sub === s.sub) === i);
}

function jsonp(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const cb = `__geo${Date.now()}${Math.floor(Math.random() * 1e6)}`;
    const script = document.createElement('script');
    const done = () => { delete window[cb]; script.remove(); clearTimeout(timer); };
    const timer = setTimeout(() => { done(); reject(new Error('timeout')); }, timeoutMs);
    window[cb] = (data) => { done(); resolve(data); };
    script.onerror = () => { done(); reject(new Error('network')); };
    script.src = `${url}&format=jsonp&callback=${cb}`;
    document.head.appendChild(script);
  });
}

export async function geocodeAddress(query) {
  const q = /\b(ME|Maine)\b/i.test(query) ? query : `${query}, ME`;
  const data = await jsonp(`${CENSUS}?address=${encodeURIComponent(q)}&benchmark=Public_AR_Current`);
  const m = data?.result?.addressMatches?.[0];
  if (!m) return null;
  const title = m.matchedAddress.replace(/, ME, (\d{5})$/, ' $1').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  return { title, sub: 'US Census address match', center: [m.coordinates.x, m.coordinates.y], bounds: null, exact: true };
}

// What Enter does: exact address via Census when it starts with a house number, else the top suggestion.
export async function bestMatch(query) {
  if (looksLikeAddress(query)) {
    try {
      const hit = await geocodeAddress(query);
      if (hit) return hit;
    } catch { /* fall through to Photon */ }
  }
  return (await suggest(query))[0] ?? null;
}
