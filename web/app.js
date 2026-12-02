// Countywise: map, panels, and controls (UI rebuilt in).
//
// Data flow: metrics.json (raw values + percentiles) -> HS.scoreCounty with the
// user's settings (scoring.js) -> per-county results -> MapLibre feature state
// -> fill color. County shapes come from counties.pmtiles (vector tiles); the
// two are joined by geoid. Every control change re-runs that loop; with ~3,100
// counties it takes a few milliseconds, so the map recolors instantly.
//
// Screen: top bar (search, live match count, settings, light/dark), a left rail
// that switches the panel (Priorities, Must-haves, Rankings, About), the map, and
// floating cards on the map (legend, single-criterion banner, county inspector).
//
// Two map modes:
//   total view  - your match score; counties failing a must-have are gray
//   single view - one criterion over the whole country: a measured value in a
//                 themed color ramp, or that criterion's 0-100 score (red to green)

const STORAGE_KEY = "countywise-settings";
const UI_KEY = "countywise-ui";
// Renamed from Homestead Scout: copy saved settings from the old keys once, then drop them.
try {
  for (const [old, key] of [["homestead-scout-settings", STORAGE_KEY], ["homestead-scout-ui", UI_KEY]]) {
    const v = localStorage.getItem(old);
    if (v !== null && localStorage.getItem(key) === null) localStorage.setItem(key, v);
    localStorage.removeItem(old);
  }
} catch { /* storage blocked: nothing to carry over */ }

// Map colors per theme. Match score: brighter/greener = better on both basemaps.
const PALETTE = {
  light: {
    style: "https://tiles.openfreemap.org/styles/positron",
    total: ["#e8f2e1", "#bfdfb0", "#7fc18d", "#36986b", "#0b6a4c"],
    filtered: "#e3e6ea", nodata: "#b9c0c8", faded: "#f2f4f6", line: "#ffffff", hover: "#0f1720", selected: "#f97316", cmp: "#7c3aed", stateLine: "#4b5563",
  },
  dark: {
    style: "https://tiles.openfreemap.org/styles/dark",
    total: ["#1c3b34", "#1f5e4a", "#2b8c63", "#55bd78", "#aaeea0"],
    filtered: "#1e232a", nodata: "#3b434e", faded: "#171b21", line: "#0b0e12", hover: "#ffffff", selected: "#fb923c", cmp: "#a78bfa", stateLine: "#aab4c0",
  },
};
const ABSOLUTE_BREAKS = [40, 55, 70, 85];   // fixed bands for the "Absolute" color option
const NEAR_MISS_SHOWN = 10;
const MISS_PAGE = 25;      // closest-matches-that-miss list: rows per "show more" step
const TOP_N_LIST = 25;
const HIST_BINS = 40;
// Aerial photos: USGS National Map imagery (USDA NAIP, ~1 m, public domain, US only)..
const SAT_TILES = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}";
const SAT_AUTO_ZOOM = 10;   // "Auto": photos start about where one county fills the screen
const SAT_ON_ZOOM = 8;      // "Satellite": from state/county scale, never the national view
let labelBase = {};         // each basemap label layer's own [text color, halo color, halo width]
// State overview: below this zoom, "Auto" clicks open a state instead of a county.
const STATE_ZOOM = 5;
let stateData = null;       // states.json: per state facts, cities, vote, party control
let selectedState = null;
const stateCounties = {};   // "TN" -> [geoids]
const stateRanks = {};      // fact key -> { "TN": 1 = highest of the 48 states }

let settings = loadSettings();
let ui = loadUi();

// ---------- share links: #s=<priorities and filters that differ from the defaults + compared counties> ----------
const SHARE_BACKUP_KEY = `${STORAGE_KEY}:before-share`;
let sharedView = false;

function b64url(s) { return btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
function unb64url(s) { return decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/")))); }

function shareUrl() {
  const payload = { s: HS.shareDelta(settings), m: (ui.cmp || []).slice(0, 4) };
  return `${location.origin}${location.pathname}#s=${b64url(JSON.stringify(payload))}`;
}
/** Settings and compare list from the page's #s= hash, or null (also for a damaged or old link). */
function readShareHash() {
  try {
    const m = /^#s=([\w-]+)$/.exec(location.hash);
    if (!m) return null;
    const p = JSON.parse(unb64url(m[1]));
    const s = HS.fromShareDelta(p.s);
    if (!s) return null;
    return { settings: s, cmp: (Array.isArray(p.m) ? p.m : []).filter((g) => /^\d{5}$/.test(g)).slice(0, 4) };
  } catch { return null; }
}
{
  const sh = readShareHash();
  if (sh) {
    // Keep the visitor's own setup so "Back to mine" can restore it.
    try { localStorage.setItem(SHARE_BACKUP_KEY, JSON.stringify({ settings, cmp: ui.cmp || [] })); } catch { /* ignore */ }
    settings = sh.settings;
    ui.cmp = sh.cmp;
    ui.panel = sh.cmp.length ? "compare" : "rank";
    saveUi(); saveSettings();
    sharedView = true;
  }
  if (location.hash.startsWith("#s=")) history.replaceState(null, "", location.pathname + location.search);
}
let counties = {};        // geoid -> { name, bbox, raw, pct, ref } from metrics.json
let names = {};           // geoid -> "Sevier County, TN"
let bboxes = {};          // geoid -> [[minLng, minLat], [maxLng, maxLat]]
let results = {};         // geoid -> HS.scoreCounty result
let analysis = null;      // HS.analyze: what each must-have removes
let ranks = {};           // geoid -> rank among counties that pass every must-have
let ranked = [];          // [[geoid, result]] best first
let selectedId = null;
const CMP_MAX = 4;          // counties the Compare tab holds
let cmpMsg = "", cmpMsgTimer = 0;
const CMP_PLUS = '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
let view = null;          // null = total view; else { crit: id, part: metric | "score", info?: true }
let dataReady = false;

const SRC = { source: "counties", sourceLayer: "counties" }; // feature-state target in the tiles
const pal = () => PALETTE[document.documentElement.dataset.theme === "dark" ? "dark" : "light"];
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const critById = (id) => settings.criteria.find((c) => c.id === id);
/** What a single-criterion view is showing: a scored criterion or an unscored info layer. */
const viewDef = () => (view.info ? HS.INFO_LAYERS.find((l) => l.id === view.crit) : critById(view.crit));
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const ICON = {
  chev: '<svg class="i chev" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>',
  map: '<svg class="i" viewBox="0 0 24 24"><path d="m9 4-6 2v14l6-2 6 2 6-2V4l-6 2z"/><path d="M9 4v14M15 6v14"/></svg>',
  x: '<svg class="i" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  expand: '<svg class="i" viewBox="0 0 24 24"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  collapse: '<svg class="i" viewBox="0 0 24 24"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>',
  star: '<svg class="i" viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
  clock: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  work: '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2M3 13h18"/></svg>',
  mount: '<svg class="i" viewBox="0 0 24 24"><path d="m3 20 6-11 4 7 3-4 5 8z"/></svg>',
  wave: '<svg class="i" viewBox="0 0 24 24"><path d="M2 12c2.5-3 4.5-3 7 0s4.5 3 7 0 4.5-3 6 0M2 18c2.5-3 4.5-3 7 0s4.5 3 7 0 4.5-3 6 0"/></svg>',
  check: '<svg class="i" viewBox="0 0 24 24" style="width:13px;height:13px"><path d="m5 12 5 5L20 7"/></svg>',
  ban: '<svg class="i" viewBox="0 0 24 24" style="width:13px;height:13px"><circle cx="12" cy="12" r="9"/><path d="m6 6 12 12"/></svg>',
  spark: '<svg class="i" viewBox="0 0 24 24" style="color:var(--accent)"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
};

// ---------- persistence (per browser; safe if storage is blocked) ----------

function loadSettings() {
  try { return HS.mergeSettings(JSON.parse(localStorage.getItem(STORAGE_KEY))); }
  catch { return HS.defaultSettings(); }
}
function saveSettings() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* private mode etc. */ }
}
function loadUi() {
  try { return { closed: {}, open: {}, panel: "criteria", ...JSON.parse(localStorage.getItem(UI_KEY)) }; }
  catch { return { closed: {}, open: {}, panel: "criteria" }; }
}
function saveUi() { try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch { /* ignore */ } }

// ---------- formatting ----------

function fmtValue(part, v) {
  if (v === null || v === undefined) return "no data";
  if (part.mode === "bool" || typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return v;
  const n = Number(v).toLocaleString(undefined, { maximumFractionDigits: part.digits ?? 2, minimumFractionDigits: 0 });
  // $, $/acre, $/month; a zero-width space lets "$10,600/acre" wrap before "/acre" in narrow tables.
  if ((part.unit || "").startsWith("$")) return "$" + n + (part.unit.length > 1 ? "\u200b" + part.unit.slice(1) : "");
  if (part.unit === "°F" || (part.unit || "").startsWith("%")) return n + part.unit;   // 96°F, 33.8%, 12% of land
  return part.unit ? `${n} ${part.unit}` : n;
}
/**
 * Same as fmtValue, as HTML for the narrow number columns: the unit sits in its own span that
 * never splits, so "5.37 kWh/m²/day" wraps to "5.37" over "kWh/m²/day" instead of spilling into
 * the next column.
 */
function valHtml(part, v) {
  const s = fmtValue(part, v);
  const m = /^([$]?[-\d.,<]+[%°F]*)\u200b?(\s?)(.+)$/.exec(s);
  if (!m || typeof v !== "number") return esc(s);
  return `${esc(m[1])}${m[2] ? " " : ""}<span class="unit">${esc(m[3])}</span>`;
}
const fmtPct = (x) => (x >= 0.995 ? "100%" : x < 0.005 && x > 0 ? "<1%" : `${Math.round(x * 100)}%`);
const fmtInt = (n) => Number(n).toLocaleString();
/** "Sevier County, TN" -> ["Sevier County", "TN"] */
const splitName = (n) => { const i = n.lastIndexOf(", "); return [n.slice(0, i), n.slice(i + 2)]; };

/** Background and text color for a 0-100 score badge (red to green, readable text). */
function scoreColors(s) {
  if (s === null || s === undefined) return ["var(--surface-3)", "var(--text-3)"];
  const ramp = HS.RAMPS.score;
  const i = Math.max(0, Math.min(ramp.length - 1, Math.floor((s / 100) * ramp.length)));
  return [ramp[i], i >= 2 && i <= 4 ? "#1d2a12" : "#ffffff"];
}
const badge = (s) => { const [bg, fg] = scoreColors(s); return `<span class="score-badge" style="background:${bg};color:${fg}">${s === null ? "–" : Math.round(s)}</span>`; };

// ---------- map ----------

if (!window.maplibregl || !window.pmtiles) throw new Error("map libraries did not load");   // index.html shows the message

const pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", pmtilesProtocol.tile);

const map = new maplibregl.Map({ container: "map", style: pal().style, center: [-96, 38.5], zoom: 3.8, minZoom: 2,
  attributionControl: { compact: true } });
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
// The basemap style names a few icons (e.g. "circle-11") its sprite lacks; give them an empty
// 1x1 image so MapLibre stops warning about them in the console.
map.on("styleimagemissing", (e) => { if (!map.hasImage(e.id)) map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) }); });
const setState = (id, state) => map.setFeatureState({ ...SRC, id }, state);
const setStateFs = (id, state) => map.getSource("states") && map.setFeatureState({ source: "states", sourceLayer: "states", id }, state);

/** County fill + outline layers (re-added whenever the basemap style changes). */
function addCountyLayers() {
  if (map.getSource("counties")) return;
  const tilesUrl = new URL("data/counties.pmtiles", window.location.href).href;
  map.addSource("counties", { type: "vector", url: `pmtiles://${tilesUrl}`, promoteId: { counties: "geoid" } });
  // Draw counties above every basemap road and area, under only the trailing block of labels.
  const layers = map.getStyle().layers;
  let lastShape = -1;
  layers.forEach((l, i) => { if (l.type !== "symbol") lastShape = i; });
  const firstLabel = layers[lastShape + 1]?.id;
  const p = pal();
  const dark = p === PALETTE.dark;
  labelBase = {};
  for (const l of map.getStyle().layers) {
    if (l.type !== "symbol") continue;
    if (dark) {   // light text with a dark halo reads on every fill color
      map.setPaintProperty(l.id, "text-color", "#dfe5ec");
      map.setPaintProperty(l.id, "text-halo-color", "rgba(8, 11, 15, 0.85)");
      map.setPaintProperty(l.id, "text-halo-width", 1.2);
    }
    // Remember each label's own colors, so the satellite switch can swap them and swap back.
    labelBase[l.id] = ["text-color", "text-halo-color", "text-halo-width"].map((k) => map.getPaintProperty(l.id, k));
  }
  // Aerial photos sit above the basemap's roads and areas, under the county layers and labels.
  // minzoom keeps the national view from ever requesting imagery (applyBasemap sets the real start).
  map.addSource("satellite", { type: "raster", tiles: [SAT_TILES], tileSize: 256, maxzoom: 16,
    attribution: "Imagery: USGS The National Map, USDA NAIP" });
  map.addLayer({ id: "satellite", type: "raster", source: "satellite", minzoom: SAT_AUTO_ZOOM,
    layout: { visibility: "none" } }, firstLabel);
  map.addLayer({ id: "county-fill", type: "fill", source: "counties", "source-layer": "counties",
    paint: { "fill-color": p.nodata, "fill-opacity": dark ? 0.95 : 0.88 } }, firstLabel);
  map.addLayer({ id: "county-line", type: "line", source: "counties", "source-layer": "counties",
    paint: {
      "line-color": ["case",
        ["boolean", ["feature-state", "selected"], false], p.selected,
        ["boolean", ["feature-state", "cmp"], false], p.cmp,
        ["boolean", ["feature-state", "hover"], false], p.hover, p.line],
      // Zoom must be the outer expression: thin lines when zoomed out, a bit thicker up close.
      "line-width": ["interpolate", ["linear"], ["zoom"],
        3, ["case", ["boolean", ["feature-state", "selected"], false], 2.6, ["boolean", ["feature-state", "cmp"], false], 2.4, ["boolean", ["feature-state", "hover"], false], 1.6, 0.2],
        7, ["case", ["boolean", ["feature-state", "selected"], false], 3, ["boolean", ["feature-state", "cmp"], false], 2.8, ["boolean", ["feature-state", "hover"], false], 2, 0.8]],
    } }, firstLabel);
  // State borders: drawn above county lines so the country reads as states when zoomed out.
  const statesUrl = new URL("data/states.pmtiles", window.location.href).href;
  map.addSource("states", { type: "vector", url: `pmtiles://${statesUrl}`, promoteId: { states: "state_abbr" } });
  const fs = (k) => ["boolean", ["feature-state", k], false];
  map.addLayer({ id: "state-line", type: "line", source: "states", "source-layer": "states",
    layout: { "line-join": "round" },
    paint: {
      "line-color": ["case", fs("selected"), p.selected, fs("hover"), p.hover, p.stateLine],
      "line-opacity": ["case", fs("selected"), 1, fs("hover"), 1, 0.75],
      "line-width": ["interpolate", ["linear"], ["zoom"],
        3, ["case", fs("selected"), 3, fs("hover"), 2.2, 0.9],
        8, ["case", fs("selected"), 4, fs("hover"), 3, 1.8]],
    } }, firstLabel);
  applyBasemap();
}

/** Zoom where aerial imagery takes over, or null for "Map only". */
function satStart() {
  const mode = ui.basemap || "auto";
  return mode === "map" ? null : mode === "satellite" ? SAT_ON_ZOOM : SAT_AUTO_ZOOM;
}

/**
 * Make the map more detailed as you zoom in. County colors are nearly solid at country
 * scale (the scores are the point there) and fade out zoomed in, so towns and roads show.
 * With satellite on, the colors fade to nothing where the photos start, leaving outlines.
 * Every paint value here is a zoom expression, so MapLibre blends smoothly while zooming.
 */
function applyBasemap() {
  if (!map.getLayer("county-fill")) return;
  const dark = pal() === PALETTE.dark, solid = dark ? 0.95 : 0.88, t = satStart();
  const zoomed = (...stops) => ["interpolate", ["linear"], ["zoom"], ...stops];
  map.setPaintProperty("county-fill", "fill-opacity", t === null
    ? zoomed(6, solid, 9, 0.35, 11, 0.15)
    : zoomed(6, solid, t - 1, 0.35, t, 0.2, t + 0.5, 0));
  map.setLayoutProperty("satellite", "visibility", t === null ? "none" : "visible");
  if (t !== null) {
    map.setLayerZoomRange("satellite", t, 24);
    map.setPaintProperty("satellite", "raster-opacity", zoomed(t, 0, t + 0.5, 1));
  }
  // Place names: quiet at country scale (they'd compete with the colors), full strength from zoom 8.
  const DEFAULTS = ["#000000", "rgba(0, 0, 0, 0)", 0];
  for (const [id, base] of Object.entries(labelBase)) {
    if (!map.getLayer(id)) continue;
    map.setPaintProperty(id, "icon-opacity", zoomed(6, 0.5, 8, 1));
    map.setPaintProperty(id, "text-opacity", zoomed(6, dark ? 0.7 : 0.85, 8, 1));
    // On the photos, white text with a dark halo. A label whose color is already a zoom
    // expression can't be nested in another one, so it keeps its own color.
    const onPhoto = ["#ffffff", "rgba(0, 0, 0, 0.85)", 1.5];
    ["text-color", "text-halo-color", "text-halo-width"].forEach((k, i) => {
      const own = base[i] ?? DEFAULTS[i];
      if (Array.isArray(own) && t !== null) return;
      map.setPaintProperty(id, k, t === null ? own : ["step", ["zoom"], own, t, onPhoto[i]]);
    });
  }
}

// Basemap style changes (light/dark) drop our layers: put them back and repaint.
map.on("style.load", () => {
  if (!dataReady) return;
  addCountyLayers();
  recompute();
  if (selectedId) setState(selectedId, { selected: true });
  if (selectedState) setStateFs(selectedState, { selected: true });
  refreshCmp();
});

map.once("load", async () => {
  // no-cache: re-check with the server each load, so new pipeline exports always show up.
  let metrics, states;
  try {
    [metrics, states] = await Promise.all([
      fetch("data/metrics.json", { cache: "no-cache" }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }),
      // The state overview is optional: if states.json is missing, clicks just open counties.
      fetch("data/states.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
  } catch (err) {
    window.bootFail("Couldn't load the county data", "Check your internet connection and try again. If it keeps happening, the data file may be missing from the site.");
    return;
  }
  counties = HS.prepareCounties(metrics.counties);
  for (const [g, c] of Object.entries(counties)) {
    names[g] = c.name;
    bboxes[g] = [[c.bbox[0], c.bbox[1]], [c.bbox[2], c.bbox[3]]];
    (stateCounties[c.name.slice(-2)] ||= []).push(g);
  }
  if (states) {
    stateData = states.states;
    rankStates();
    stateOrder = Object.keys(stateData).sort((a, b) => stateData[a].name.localeCompare(stateData[b].name));
  }
  $("#data-note").textContent = `${fmtInt(Object.keys(counties).length)} counties · data built ${metrics.generated}.`;
  dataReady = true;
  addCountyLayers();
  const all = new maplibregl.LngLatBounds();
  Object.values(bboxes).forEach((b) => { all.extend(b[0]); all.extend(b[1]); });
  // County tiles start at zoom 2, so a phone-width map must not zoom out past that.
  map.fitBounds(all, { padding: window.innerWidth > 820 ? 40 : 6, duration: 0 });
  buildCriteriaUI();
  buildWhere();
  setUpMapInteraction();
  recompute();
  const boot = $("#boot");
  if (boot) { boot.classList.add("done"); setTimeout(() => boot.remove(), 400); }
});
// If the basemap cannot load (offline, blocked), "load" never fires: say so instead of a blank map.
map.on("error", () => {
  if (!dataReady && !map.isStyleLoaded()) window.bootFail("Couldn't load the basemap", "Check your internet connection and try again.");
});
setTimeout(() => {
  if (!dataReady) window.bootFail("This is taking longer than expected", "The map or the county data has not finished loading. Check your connection, then try again.");
}, 30000);

/** A MapLibre step expression on a feature-state number: colors[0] below breaks[0], etc. */
function stepOn(prop, colors, breaks) {
  const step = ["step", ["coalesce", ["feature-state", prop], 0], colors[0]];
  breaks.forEach((b, i) => step.push(b, colors[i + 1]));
  return step;
}
function quantileBreaks(values, classes) {
  const sorted = [...values].sort((a, b) => a - b);
  const breaks = [];
  for (let i = 1; i < classes; i++) breaks.push(sorted[Math.floor((i / classes) * sorted.length)]);
  // MapLibre "step" needs strictly increasing stops.
  for (let i = 1; i < breaks.length; i++) if (breaks[i] <= breaks[i - 1]) breaks[i] = breaks[i - 1] + 1e-9;
  return breaks;
}
/** Breaks centered on 0 for a diverging ramp (population change): the middle class straddles 0. */
function divergingBreaks(values) {
  const mags = values.map(Math.abs).sort((a, b) => a - b);
  const q = (p) => mags[Math.min(mags.length - 1, Math.floor(p * mags.length))];
  const [m1, m2, m3] = [q(0.15), q(0.5), q(0.85)];
  return [-m3, -m2, -m1, m1, m2, m3];
}
/** Round a class edge to 2 significant digits so the legend reads cleanly. */
function roundNice(x) {
  if (x === 0 || !Number.isFinite(x)) return x;
  const mag = 10 ** (Math.floor(Math.log10(Math.abs(x))) - 1);
  return Math.round(x / mag) * mag;
}
const legendRow = (color, text) => `<div class="legend-row"><span class="legend-swatch" style="background:${color}"></span>${text}</div>`;

// ---------- scoring loop ----------

let pending = false;
/** Batch rapid changes into one recompute per animation frame. */
function schedule() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; recompute(); saveSettings(); });
}

function recompute() {
  if (!dataReady) return;
  for (const [geoid, county] of Object.entries(counties)) results[geoid] = HS.scoreCounty(settings, county);
  analysis = HS.analyze(settings, results);
  ranked = Object.entries(results).filter(([, r]) => r.passes && r.total !== null).sort((a, b) => b[1].total - a[1].total);
  ranks = Object.fromEntries(ranked.map(([g], i) => [g, i + 1]));
  if (map.getLayer("county-fill")) { if (view) paintSingle(); else paintTotal(); }
  renderBanner();
  renderStats();
  updateCriteria();
  renderFunnel();
  updateWhere();
  renderMustHaves();
  renderNearMisses();
  renderTopList();
  renderMissSection();
  syncPresets();
  if (selectedId) renderDetails(selectedId);
  if (selectedState) renderStateCard(selectedState);
  refreshCmp();
}

/**
 * The match scores on the map and where its color classes break. One function so the map and the Results
 * list always use the same breaks (quantile groups, or fixed bands for few counties or when asked for).
 */
function totalBreaks() {
  const p = pal();
  const topIds = settings.topN > 0 ? new Set(ranked.slice(0, settings.topN).map(([g]) => g)) : null;
  const shown = ranked.filter(([g]) => !topIds || topIds.has(g)).map(([, r]) => r.total);
  // Quantile groups are meaningless for a handful of counties, so fall back to fixed bands.
  const absolute = settings.colorScale === "absolute" || shown.length < 10;
  const breaks = absolute ? ABSOLUTE_BREAKS : shown.length ? quantileBreaks(shown, p.total.length) : [20, 40, 60, 80];
  return { shown, absolute, breaks };
}

/** A score badge in the map's color for that score, so a row and its county on the map match. */
function mapBadge(score) {
  if (score === null || score === undefined) return badge(score);
  const colors = pal().total, { breaks } = totalBreaks();
  let i = 0;
  while (i < breaks.length && score >= breaks[i]) i++;
  const bg = colors[Math.min(i, colors.length - 1)];
  const n = parseInt(bg.slice(1), 16), lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return `<span class="score-badge" style="background:${bg};color:${lum > 0.55 ? "#12251a" : "#ffffff"}">${Math.round(score)}</span>`;
}

/** Total view: match score of counties passing every must-have; color scale and "highlight top N". */
function paintTotal() {
  const p = pal();
  const topIds = settings.topN > 0 ? new Set(ranked.slice(0, settings.topN).map(([g]) => g)) : null;
  for (const [geoid, r] of Object.entries(results)) {
    setState(geoid, {
      total: r.total ?? 0, nodata: r.total === null, filtered: !r.passes,
      faded: !!topIds && r.passes && r.total !== null && !topIds.has(geoid),
    });
  }
  const { shown, absolute, breaks } = totalBreaks();
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "filtered"], false], p.filtered,
    ["boolean", ["feature-state", "nodata"], false], p.nodata,
    ["boolean", ["feature-state", "faded"], false], p.faded,
    stepOn("total", p.total, breaks)]);

  const el = $("#legend");
  if (!shown.length) {
    el.innerHTML = `<div class="title">No counties left</div><div class="sub">${esc(noneHint())}</div>`;
    return;
  }
  const lo = absolute ? 0 : Math.min(...shown), hi = absolute ? 100 : Math.max(...shown);
  const edges = [lo, ...breaks, hi].map((x) => Math.round(x));
  el.innerHTML = `<div class="title">Match score</div>
    <div class="sub">${absolute ? "Fixed bands" : "5 groups with equal numbers of counties"}${shown.length < 10 && settings.colorScale !== "absolute" ? " (few counties left)" : ""}</div>
    <div class="ramp">${p.total.map((c) => `<span style="background:${c}"></span>`).join("")}</div>
    <div class="ramp-labels">${edges.map((e) => `<span>${e}</span>`).join("")}</div>
    <div class="extra">
      ${topIds ? legendRow(p.faded, `Passes, outside your top ${settings.topN}`) : ""}
      ${legendRow(p.filtered, "Filtered out")}
      ${legendRow(p.nodata, "Not enough data")}
    </div>`;
}

/** The number a single-criterion view shows for one county (or null). */
function viewValue(geoid) {
  if (view.part === "score") return results[geoid].subs[view.crit];
  const v = counties[geoid].raw[view.part];
  if (typeof v === "boolean") return v ? 1 : 0;
  return v ?? null;
}

/** Single view: one criterion (a raw measurement or its score) over the whole map. */
function paintSingle() {
  const crit = viewDef();
  const part = crit.parts.find((p) => p.metric === view.part);
  const values = [];
  for (const geoid of Object.keys(results)) {
    const v = viewValue(geoid);
    setState(geoid, { v: v ?? 0, vnull: v === null });
    if (v !== null) values.push(v);
  }
  const el = $("#legend");
  if (!values.length) {
    map.setPaintProperty("county-fill", "fill-color", pal().nodata);
    el.innerHTML = `<div class="title">${esc(crit.label)}</div><div class="sub">No data loaded yet.</div>`;
    return;
  }
  let colors, breaks, labels, ramp = false, zeroClass = false;
  if (view.part === "score") {
    colors = HS.RAMPS.score;
    breaks = [1, 2, 3, 4, 5, 6].map((i) => (100 * i) / 7);
    ramp = true;
  } else if (part.categorical) {
    colors = part.catColors || ["#4daf4a", "#bdbdbd"];   // default: 0 = false/none (green), 1 = true (gray)
    breaks = [0.5];
    labels = part.categories || ["No state income tax", "Has a state income tax"];
  } else {
    colors = [...HS.RAMPS[part.ramp]];
    if (part.reverse) colors.reverse();
    // When a big share of counties sit exactly on the lowest value (33% have 0% drinking-water
    // violations), quantile classes would collapse into several "0 to 0" groups. That value gets
    // its own group and the rest are split evenly.
    const minV = Math.min(...values);
    zeroClass = !part.diverging && values.filter((x) => x === minV).length / values.length >= 1 / colors.length;
    const rest = zeroClass ? values.filter((x) => x > minV) : values;
    const inner = part.diverging ? divergingBreaks(values) : quantileBreaks(rest, zeroClass ? colors.length - 1 : colors.length);
    breaks = zeroClass ? [minV + 1e-9 * Math.max(1, Math.abs(minV)), ...inner] : inner;
    const edges = [Math.min(...rest), ...inner, Math.max(...values)];
    // Round inner edges for readability; keep the true minimum and maximum.
    const shown = edges.map((x, i) => (i === 0 || i === edges.length - 1 ? x : roundNice(x)));
    labels = shown.slice(0, -1).map((e, i) => `${fmtValue(part, e)} to ${fmtValue(part, shown[i + 1])}`);
    if (zeroClass) labels.unshift(`${fmtValue(part, minV)} (lowest)`);
  }
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "vnull"], false], pal().nodata,
    stepOn("v", colors, breaks)]);
  const title = view.part === "score" ? `${crit.label} score` : part.label;
  const sub = view.part === "score" ? "Your 0-100 score for this criterion"
    : part.categorical ? "" : part.diverging ? "Blue = shrinking, red = growing"
    : zeroClass ? "Lowest value is its own group; the other 6 have equal numbers of counties" : "7 groups with equal numbers of counties";
  el.innerHTML = `<div class="title">${esc(title)}</div>${sub ? `<div class="sub">${sub}</div>` : ""}
    ${ramp ? `<div class="ramp">${colors.map((c) => `<span style="background:${c}"></span>`).join("")}</div>
      <div class="ramp-labels"><span>0 · worst</span><span>100 · best</span></div>`
      : colors.map((c, i) => legendRow(c, labels[i])).join("")}
    <div class="extra">${legendRow(pal().nodata, "No data")}</div>`;
}

function setView(next) {
  view = next;
  recompute();
}

/** Banner on the map while one criterion is shown: what it is, which measurement, and a way back. */
function renderBanner() {
  const el = $("#view-banner");
  if (!view) { el.hidden = true; return; }
  const crit = viewDef();
  const opts = [...crit.parts.map((p) => [p.metric, p.label]), ...(view.info ? [] : [["score", "Score"]])];
  el.innerHTML = `<span class="vb-label">Map shows</span><b>${esc(crit.label)}</b>
    <span class="seg mini">${opts.map(([id, label]) => `<button data-part="${id}" class="${view.part === id ? "on lv-off" : ""}">${esc(label)}</button>`).join("")}</span>
    <button class="btn sm" id="back-total">${ICON.x} Back to match score</button>`;
  el.hidden = false;
  $$("[data-part]", el).forEach((b) => b.addEventListener("click", () => { view.part = b.dataset.part; recompute(); }));
  $("#back-total", el).addEventListener("click", () => setView(null));
}

// ---------- top bar ----------

function renderStats() {
  const el = $("#results-bar");
  const n = ranked.length, all = Object.keys(results).length;
  if (!n) { el.innerHTML = `<span class="none">No counties match</span><span class="muted">${esc(noneHint(true))}</span>`; return; }
  const [g, r] = ranked[0];
  el.innerHTML = `<span><span class="big">${fmtInt(n)}</span> of ${fmtInt(all)} counties<span class="sfx"> match</span></span>
    <span class="sep"></span>
    <span class="best"><small>Best match</small><a href="#" id="best-link">${esc(names[g])} · ${Math.round(r.total)}</a></span>`;
  $("#best-link").addEventListener("click", (e) => { e.preventDefault(); zoomTo(g); });
  const nReq = analysis.reqs.length;
  const b = $("#must-count");
  b.hidden = !nReq;
  b.textContent = nReq;
}

function showPanel(name) {
  ui.panel = name;
  saveUi();
  $$(".rail-btn").forEach((b) => b.classList.toggle("active", b.dataset.panel === name));
  $$(".panel-body").forEach((s) => { s.hidden = s.id !== `panel-${name}`; });
  // The Compare table needs room for 4 columns: widen the panel (the map shrinks to match).
  document.documentElement.classList.toggle("cmp-wide", name === "compare");
  requestAnimationFrame(() => map.resize());
  refreshCmp();
}
$$(".rail-btn").forEach((b) => b.addEventListener("click", () => showPanel(b.dataset.panel)));
showPanel(ui.panel || "criteria");

// ---------- share link buttons, notice and toast ----------

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
}
async function copyShare() {
  const url = shareUrl();
  try { await navigator.clipboard.writeText(url); toast("Link copied. It holds your priorities, filters and compared counties."); }
  catch { window.prompt("Copy this link:", url); }
}
$("#share-btn").addEventListener("click", copyShare);

/** Shown after opening someone's link: what happened, and a way back to this browser's own setup. */
function showShareNote() {
  const el = $("#share-note");
  el.hidden = !sharedView;
  if (!sharedView) return;
  el.innerHTML = `<b>You opened a shared view.</b> It replaced your priorities and filters while you look.
    <span class="sn-actions"><button type="button" class="btn sm" data-back>Back to mine</button><button type="button" class="btn sm" data-keep>Keep this</button></span>`;
  const done = () => { sharedView = false; el.hidden = true; try { localStorage.removeItem(SHARE_BACKUP_KEY); } catch { /* ignore */ } };
  $("[data-keep]", el).addEventListener("click", done);
  $("[data-back]", el).addEventListener("click", () => {
    let mine = null;
    try { mine = JSON.parse(localStorage.getItem(SHARE_BACKUP_KEY)); } catch { /* ignore */ }
    for (const g of ui.cmp || []) if (map.getSource("counties")) setState(g, { cmp: false });
    settings = HS.mergeSettings(mine?.settings);
    ui.cmp = Array.isArray(mine?.cmp) ? mine.cmp : [];
    saveUi();
    lastQuery = null;
    renderUnderstood();
    view = null;
    pickStates = false;
    mustSignature = null;
    syncModeControls();
    buildCriteriaUI();
    schedule();
    refreshCmp();
    done();
  });
}
showShareNote();

$("#theme-btn").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  ui.theme = next;
  saveUi();
  map.setStyle(pal().style, { diff: false });   // "style.load" re-adds the county layers
});

{
  const pop = $("#settings-pop"), btn = $("#settings-btn");
  btn.addEventListener("click", (e) => { e.stopPropagation(); pop.hidden = !pop.hidden; btn.classList.toggle("on", !pop.hidden); });
  document.addEventListener("click", (e) => {
    if (!pop.hidden && !pop.contains(e.target)) { pop.hidden = true; btn.classList.remove("on"); }
  });
}

document.addEventListener("keydown", (e) => {
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName);
  if (e.key === "/" && !typing) { e.preventDefault(); $("#search-text").focus(); }
  if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !typing && selectedState && !selectedId) {
    e.preventDefault();
    stepState(e.key === "ArrowLeft" ? -1 : 1);
  }
  if (e.key === "Escape" && !typing) {
    if (selectedId && ui.cardWide) setCardWide(false);
    else if (selectedId) select(null);
    else if (selectedState) selectState(null);
    else if (view) setView(null);
  }
});

// ---------- Priorities panel: theme groups and criterion rows ----------

const levelButtons = (label) => `<div class="seg" role="group" aria-label="How much ${esc(label)} matters">${HS.LEVELS
  .map(([id, text]) => id === "must"
    ? `<button type="button" class="lv-must" data-level="must" title="Also make this a dealbreaker: counties that fail it are hidden (see Filters)">${ICON.ban}${text}</button>`
    : `<button type="button" class="lv-${id}" data-level="${id}">${text}</button>`).join("")}</div>`;

/** First-run strip: three steps, shown until dismissed or the first county click. */
function syncFirstRun() {
  const el = $("#firstrun");
  if (el) el.hidden = !!ui.tourDone;
  const open = $("#firstrun-open");
  if (open) open.hidden = !ui.tourDone;
}
function endFirstRun() {
  if (ui.tourDone) return;
  ui.tourDone = true; saveUi(); syncFirstRun();
}
$("#firstrun-ok")?.addEventListener("click", endFirstRun);
$("#firstrun-open")?.addEventListener("click", () => { ui.tourDone = false; saveUi(); syncFirstRun(); });

function buildCriteriaUI() {
  syncFirstRun();
  const root = $("#criteria");
  root.innerHTML = "";
  for (const theme of HS.THEMES) {
    if (theme.id === "location") continue;   // Location is a must-have only: it lives in the Must-haves panel
    root.appendChild(groupSection(theme));
  }
  const ref = document.createElement("div");
  ref.className = "group ref-layers";
  ref.innerHTML = `<div class="eyebrow with-line">Reference layers</div>` + HS.INFO_LAYERS.map((layer) => `
    <div class="ref-row"><div><b>${esc(layer.label)}</b><span class="muted small">Shown in county details. Never affects scores.</span></div>
      <button class="btn sm" data-info="${layer.id}">${ICON.map} Map</button></div>`).join("");
  $$("[data-info]", ref).forEach((b) => b.addEventListener("click", () => {
    const layer = HS.INFO_LAYERS.find((l) => l.id === b.dataset.info);
    setView(view && view.info && view.crit === layer.id ? null : { crit: layer.id, part: layer.parts[0].metric, info: true });
  }));
  root.appendChild(ref);
  applyCritSearch();
}

/** One theme: a sticky header (collapse, summary, share of score, level bar that sets every item) over its criterion rows. */
function groupSection(theme) {
  const crits = settings.criteria.filter((c) => c.theme === theme.id);
  const sec = document.createElement("section");
  sec.className = "group";
  sec.dataset.theme = theme.id;
  // Every category starts collapsed so the panel is a short list of colored headers; a category
  // the user opened or closed before keeps that state.
  const closed = theme.id in ui.closed ? ui.closed[theme.id] : true;
  sec.classList.toggle("closed", closed);
  sec.innerHTML = `
    <div class="group-head">
      <button class="group-toggle" aria-expanded="${!closed}">${ICON.chev}
        <span class="group-name">${esc(theme.label)}</span></button>
      <div class="group-meta"><span class="group-sum"></span><span class="group-share"></span></div>
      <div class="seg group-seg" role="group" aria-label="Set every ${esc(theme.label)} item at once">${HS.LEVELS.filter(([id]) => id !== "must")
        .map(([id, t]) => `<button type="button" class="lv-${id}" data-level="${id}" title="Set every item in ${esc(theme.label)} to ${t}">${t}</button>`).join("")}</div>
      <div class="group-bar" aria-hidden="true"><i></i></div>
    </div>
    <div class="group-body"></div>`;
  const body = $(".group-body", sec);
  crits.forEach((crit) => body.appendChild(criterionRow(crit)));
  // Anywhere on the header (except the level bar) opens or closes the category.
  $(".group-head", sec).addEventListener("click", (e) => {
    if (e.target.closest(".group-seg")) return;
    const now = !sec.classList.contains("closed");
    sec.classList.toggle("closed", now);
    $(".group-toggle", sec).setAttribute("aria-expanded", String(!now));
    ui.closed[theme.id] = now;
    saveUi();
  });
  $$(".group-seg [data-level]", sec).forEach((b) => b.addEventListener("click", () => {
    for (const c of crits) { HS.setLevel(c, b.dataset.level); rerenderParts(c); }
    schedule();
  }));
  return sec;
}

function criterionRow(crit) {
  const row = document.createElement("div");
  row.className = "crit";
  row.dataset.id = crit.id;
  row.classList.toggle("open", !!ui.open[crit.id]);
  row.innerHTML = `
    <div class="crit-row">
      <button class="crit-main" aria-expanded="${!!ui.open[crit.id]}" title="Show details">${ICON.chev}
        <span class="crit-name">${esc(crit.label)}<span class="share"></span><span class="pill must" hidden>Filter</span><span class="pill nodata" hidden>No data</span></span>
      </button>
      ${levelButtons(crit.label)}
      <span class="crit-desc"></span>
      <button type="button" class="map-btn map-quick" title="Show on map" aria-label="Show ${esc(crit.label)} on the map">${ICON.map}</button>
    </div>
    <div class="crit-details">
      <p class="plain muted"></p>
      <p class="help">${esc(crit.help)}</p>
      <div class="detail-actions"><button class="btn sm map-btn">${ICON.map} Show on map</button></div>
      <div class="kv">
        ${crit.parts.map((p, i) => `<span>${crit.parts.length > 1 ? esc(p.label.split(" (")[0]) : "Better when"}</span>
          <select class="dirsel" data-slot="${i}" aria-label="${esc(p.label)}: what counts as better"></select>`).join("")}
        <span>Exact weight</span>
        <div class="weight-row"><input type="range" class="weight" min="0" max="10" step="1" aria-label="${esc(crit.label)} exact weight, 0 to 10"><span class="w"></span></div>
      </div>
      <div class="reqs"></div>
      <div class="parts"></div>
    </div>`;
  // The whole row (not the level buttons) opens the details.
  $(".crit-row", row).addEventListener("click", (e) => { if (!e.target.closest(".seg, .crit-main, .map-quick")) $(".crit-main", row).click(); });
  $(".crit-main", row).addEventListener("click", () => {
    const open = !row.classList.contains("open");
    row.classList.toggle("open", open);
    $(".crit-main", row).setAttribute("aria-expanded", String(open));
    if (open) ui.open[crit.id] = true; else delete ui.open[crit.id];
    saveUi();
    if (open) refreshHistograms(crit);
  });
  $$(".seg button", row).forEach((b) => b.addEventListener("click", () => {
    HS.setLevel(crit, b.dataset.level);
    rerenderParts(crit);
    schedule();
  }));
  $(".weight", row).addEventListener("input", (e) => {
    HS.setWeight(crit, Number(e.target.value));
    rerenderParts(crit);
    schedule();
  });
  $$(".map-btn", row).forEach((b) => b.addEventListener("click", () => {
    setView(view && !view.info && view.crit === crit.id ? null : { crit: crit.id, part: crit.parts[0].metric });
  }));
  const parts = $(".parts", row);
  crit.parts.forEach((part, i) => parts.appendChild(partControls(crit, part, i)));
  $$(".dirsel", row).forEach((sel) => {
    const part = crit.parts[Number(sel.dataset.slot)];
    sel.innerHTML = HS.directionOptions(part).map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join("");
    sel.addEventListener("change", () => {
      if (part.mode === "bool") part.good = sel.value === "true";
      else {
        part.mode = sel.value;
        if (part.mode === "band" && !part.curve) part.curve = HS.defaultCurve(Object.values(counties).map((c) => c.raw[part.metric]));
      }
      $(`.part[data-slot="${sel.dataset.slot}"]`, row)._render();   // show or hide the curve editor
      schedule();
    });
  });
  return row;
}

/** Refresh every row and group header from settings (cheap: text and classes only). */
function updateCriteria() {
  const shares = HS.shares(settings);
  const byKey = Object.fromEntries(analysis.reqs.map((r) => [r.key, r]));
  $$("[data-info]").forEach((b) => b.classList.toggle("on", !!view && view.info && view.crit === b.dataset.info));
  for (const crit of settings.criteria) {
    const row = $(`.crit[data-id="${crit.id}"]`);
    if (!row) continue;
    const level = HS.levelOf(crit);
    const isMust = crit.parts.some(HS.isActive);
    const pref = HS.isPreferred(crit);
    row.classList.toggle("off", !pref && !isMust);
    row.classList.toggle("is-must", isMust);
    row.classList.toggle("is-on", pref && !isMust);
    $$(".seg button", row).forEach((b) => b.classList.toggle("on", b.dataset.level === level));
    $(".pill.must", row).hidden = !isMust || level === "must";
    const noData = crit.parts.every((p) => Object.values(counties).every((c) => c.raw[p.metric] == null));
    $(".pill.nodata", row).hidden = !noData;
    $(".share", row).textContent = pref && shares[crit.id] > 0 ? fmtPct(shares[crit.id]) : "";
    $(".crit-desc", row).textContent = HS.shortLine(crit);
    $(".plain", row).textContent = HS.plainLine(crit);
    $$(".map-btn", row).forEach((b) => b.classList.toggle("on", !!view && !view.info && view.crit === crit.id));
    $$(".dirsel", row).forEach((sel) => {
      const part = crit.parts[Number(sel.dataset.slot)];
      if (document.activeElement !== sel) sel.value = part.mode === "bool" ? String(part.good) : part.mode;
    });
    const slider = $(".weight", row);
    if (document.activeElement !== slider) slider.value = crit.weight;
    $(".w", row).textContent = crit.weight || "off";
    $(".reqs", row).innerHTML = crit.parts.map((part, i) => {
      const r = byKey[HS.reqKey(crit, i)];
      return r ? `<div class="req-line">${ICON.ban}<b>${esc(HS.describeRequire(part))}</b><span>removes ${fmtInt(r.removes)}</span></div>` : "";
    }).join("");
    if (row.classList.contains("open")) refreshHistograms(crit);
  }
  for (const sec of $$(".group[data-theme]")) {
    const crits = settings.criteria.filter((c) => c.theme === sec.dataset.theme);
    const on = crits.filter(HS.isPreferred).length;
    const must = crits.reduce((a, c) => a + c.parts.filter(HS.isActive).length, 0);
    const share = crits.reduce((a, c) => a + shares[c.id], 0);
    const levels = new Set(crits.map((c) => HS.levelOf(c)));   // a level lights up only when every item is at it
    $(".group-sum", sec).textContent = `${on} of ${crits.length} on` + (must ? ` · ${must} filter${must > 1 ? "s" : ""}` : "") + (levels.size > 1 ? " · mixed levels" : "");
    $(".group-share", sec).textContent = share > 0 ? `${fmtPct(share)} of score` : "";
    $(".group-bar i", sec).style.width = `${Math.round(share * 100)}%`;
    $$(".group-seg [data-level]", sec).forEach((b) => b.classList.toggle("on", levels.size === 1 && levels.has(b.dataset.level)));
  }
  renderPrioHero();
}

/** Top of Priorities: a stacked bar of each category's share of the score, and the current best match. */
function renderPrioHero() {
  const el = $("#prio-hero");
  if (!el) return;
  const shares = HS.shares(settings);
  const rows = HS.THEMES.filter((t) => t.id !== "location")
    .map((t) => ({ t, share: settings.criteria.filter((c) => c.theme === t.id).reduce((a, c) => a + (shares[c.id] || 0), 0) }))
    .filter((x) => x.share > 0).sort((a, b) => b.share - a.share);
  const best = ranked[0];
  el.innerHTML = rows.length ? `<div class="prio-hero">
      <div class="ph-title">What counts most in your score</div>
      <div class="ph-bar" role="img" aria-label="Share of the score by category">${rows.map(({ t, share }) => `<i class="th" data-theme="${t.id}" style="flex:${share}" title="${esc(t.label)} ${fmtPct(share)}"></i>`).join("")}</div>
      <div class="ph-legend">${rows.slice(0, 4).map(({ t, share }) => `<span><i class="th dot" data-theme="${t.id}"></i>${esc(t.label)} <b>${fmtPct(share)}</b></span>`).join("")}${rows.length > 4 ? `<span class="muted">+${rows.length - 4} more</span>` : ""}</div>
      <div class="ph-best">${best ? `Best match now: <a href="#" id="ph-best">${esc(names[best[0]])}</a> · ${Math.round(best[1].total)}` : "No county passes your filters."}</div></div>`
    : `<div class="prio-hero empty"><div class="ph-title">Nothing counts yet</div><div class="ph-best">Pick a profile below, or set an item to Low, Med or High.</div></div>`;
  $("#ph-best", el)?.addEventListener("click", (e) => { e.preventDefault(); zoomTo(best[0]); });
}

/** Filter the priority list by what was typed: hides other items and categories, and opens the matching ones. */
function applyCritSearch() {
  const q = ($("#crit-q")?.value || "").trim();
  const root = $("#criteria");
  let any = false;
  for (const sec of $$(".group[data-theme]", root)) {
    const theme = HS.THEMES.find((t) => t.id === sec.dataset.theme);
    let hits = 0;
    for (const row of $$(".crit", sec)) {
      const crit = critById(row.dataset.id);
      const ok = !q || HS.matchFilterOption(q, { crit: crit.label, part: crit.parts.map((p) => p.label).join(" "), text: HS.SHORT[crit.id] || "", theme: theme.label, help: crit.help || "" });
      row.hidden = !ok;
      if (ok) hits++;
    }
    sec.hidden = !!q && !hits;
    const closed = theme.id in ui.closed ? ui.closed[theme.id] : true;
    sec.classList.toggle("closed", q ? !hits : closed);
    if (hits) any = true;
  }
  $(".ref-layers", root)?.toggleAttribute("hidden", !!q);
  $("#crit-none").hidden = !(q && !any);
}
$("#crit-q").addEventListener("input", applyCritSearch);
$("#crit-q").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; applyCritSearch(); } });

/** Redraw a criterion's measurement boxes (must-have checkbox and limits) after a change elsewhere. */
function rerenderParts(crit) {
  $$(`.part[data-crit="${crit.id}"]`).forEach((box) => box._render && box._render());
}
function refreshHistograms(crit) {
  $$(`.part[data-crit="${crit.id}"]`).forEach((box) => {
    const part = crit.parts[Number(box.dataset.slot)];
    $(".hist-wrap", box).innerHTML = histHtml(part);
  });
}

/**
 * A starting limit for a measurement that has no standard one: the national
 * median on the "worse" side (more is better -> at least the median), or the
 * middle half for an ideal range.
 */
function startingLimit(part) {
  const h = histogram(part.metric);
  if (!h) return {};
  const q = (p) => roundNice(h.values[Math.floor(p * (h.values.length - 1))]);
  if (part.mode === "higher") return { min: q(0.5), max: null };
  if (part.mode === "lower") return { min: null, max: q(0.5) };
  return { min: q(0.25), max: q(0.75) };
}

function partControls(crit, part, slot) {
  const box = document.createElement("div");
  box.className = "part";
  box.dataset.crit = crit.id;
  box.dataset.slot = slot;
  const render = () => {
    const req = part.require;
    const reqRow = part.mode === "bool"
      ? `<div class="row"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Use as a filter: ${esc(HS.describeRequire(part).replace("Must be: ", ""))}</label></div>`
      : `<div class="row"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Use as a filter:</label>
          at least <input type="number" step="any" class="req-min" value="${req.min ?? ""}" placeholder="none">
          at most <input type="number" step="any" class="req-max" value="${req.max ?? ""}" placeholder="none">
          <span>${esc(part.unit || "")}</span></div>`;
    box.innerHTML = `
      <div class="part-title">${esc(part.label)} <span>${esc(HS.describePart(part))}</span></div>
      <div class="hist-wrap"></div>
      ${reqRow}
      ${part.sizeOptions ? `<div class="row"><label>City size <select class="size">${Object.entries(part.sizeOptions)
        .map(([m, t]) => `<option value="${m}" ${m === part.metric ? "selected" : ""}>${t}</option>`).join("")}</select></label></div>` : ""}
      ${crit.parts.length > 1 ? `<div class="row"><label>Share of "${esc(crit.label)}"
        <input class="mix" type="range" min="0" max="5" step="1" value="${part.mix}"></label><span class="mixv">${part.mix}</span></div>` : ""}
      ${part.mode === "band" ? curveEditor(part) : ""}`;
    if ($(`.crit[data-id="${crit.id}"]`)?.classList.contains("open") || !document.body.contains(box)) $(".hist-wrap", box).innerHTML = histHtml(part);
    $(".req-on", box).addEventListener("change", (e) => {
      req.on = e.target.checked; req.auto = false;
      if (req.on && part.mode !== "bool" && req.min === null && req.max === null) { Object.assign(req, startingLimit(part)); render(); }
      schedule();
    });
    for (const [cls, key] of [[".req-min", "min"], [".req-max", "max"]]) {
      const inp = $(cls, box);
      if (inp) bindLimit(inp, (v) => { req[key] = v; schedule(); }, () => req[key], true);
    }
    $(".size", box)?.addEventListener("change", (e) => {
      part.metric = e.target.value;
      if (view && view.crit === crit.id && view.part !== "score") view.part = part.metric;
      schedule();
    });
    const mix = $(".mix", box);
    if (mix) mix.addEventListener("input", () => { part.mix = Number(mix.value); $(".mixv", box).textContent = part.mix; schedule(); });
    $$(".curve input", box).forEach((inp) => inp.addEventListener("change", () => {
      const i = Number(inp.dataset.i), j = Number(inp.dataset.j), v = Number(inp.value);
      if (!Number.isFinite(v)) return;
      part.curve[i][j] = j === 1 ? Math.max(0, Math.min(100, v)) : v;
      part.curve.sort((a, b) => a[0] - b[0]);
      render(); schedule();
    }));
    $(".add-pt", box)?.addEventListener("click", () => {
      const last = part.curve[part.curve.length - 1];
      part.curve.push([last[0] * 1.5 || 1, last[1]]);
      render(); schedule();
    });
    $(".del-pt", box)?.addEventListener("click", () => { if (part.curve.length > 2) { part.curve.pop(); render(); schedule(); } });
  };
  box._render = render;
  render();
  return box;
}

function curveEditor(part) {
  const rows = part.curve.map(([x, y], i) => `<tr>
      <td><input type="number" step="any" value="${x}" data-i="${i}" data-j="0" aria-label="value"></td>
      <td>${esc(part.unit)} &rarr;</td><td><input type="number" step="1" min="0" max="100" value="${y}" data-i="${i}" data-j="1" aria-label="score"></td>
      <td>points</td></tr>`).join("");
  return `<div class="muted small" style="margin-top:8px">Ideal-range curve: value → score</div>
    <table class="curve">${rows}</table>
    <div class="row"><button class="btn sm add-pt">+ Point</button><button class="btn sm del-pt">− Point</button>
    <span>Straight lines between points; flat beyond the ends.</span></div>`;
}

// ---------- histograms ----------

const histCache = {};   // metric -> { lo, hi, bins, values } (values sorted; the data never changes)

/**
 * Distribution of one measurement across all counties. The axis spans the 1st to
 * 99th percentile so a few extreme counties (Loving County, TX) don't squash the
 * rest; values beyond the ends are counted in the end bars.
 */
function histogram(metric) {
  if (metric in histCache) return histCache[metric];
  const v = Object.values(counties).map((c) => c.raw[metric]).filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return (histCache[metric] = null);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1)))];
  let lo = q(0.01), hi = q(0.99);
  if (hi <= lo) { lo = v[0]; hi = v[v.length - 1]; }
  if (hi <= lo) hi = lo + 1;
  const bins = new Array(HIST_BINS).fill(0);
  for (const x of v) bins[Math.max(0, Math.min(HIST_BINS - 1, Math.floor(((x - lo) / (hi - lo)) * HIST_BINS)))]++;
  return (histCache[metric] = { lo, hi, bins, values: v });
}

/** Small SVG histogram with the must-have limits drawn on it, plus "N counties outside". */
function histHtml(part, compact = false) {
  const req = part.require;
  if (part.mode === "bool") {
    const vals = Object.values(counties).map((c) => c.raw[part.metric]).filter((x) => typeof x === "boolean");
    const yes = vals.filter(Boolean).length;
    const cats = part.categories || ["No state income tax", "Has a state income tax"];
    const bad = part.good === false ? yes : vals.length - yes;
    return `<div class="hist-note">${esc(cats[0])}: <b>${fmtInt(vals.length - yes)}</b> counties · ${esc(cats[1])}: <b>${fmtInt(yes)}</b>.
      As a filter it removes ${fmtInt(bad)}${req.on ? "" : " (not on)"}.</div>`;
  }
  const h = histogram(part.metric);
  if (!h) return "<div class='hist-note'>No data loaded yet.</div>";
  const { min, max } = req;
  const hasLimit = min !== null || max !== null;
  const W = 300, H = 46, bw = W / HIST_BINS, peak = Math.max(...h.bins);
  const xOf = (val) => Math.max(0, Math.min(W, ((val - h.lo) / (h.hi - h.lo)) * W));
  const inside = (val) => (min === null || val >= min) && (max === null || val <= max);
  const outCls = req.on ? "out" : "out-preview";
  const bars = h.bins.map((c, i) => {
    if (!c) return "";
    const mid = h.lo + ((i + 0.5) * (h.hi - h.lo)) / HIST_BINS;
    const bh = Math.max(1.5, (c / peak) * (H - 2));
    return `<rect x="${(i * bw + 0.5).toFixed(1)}" y="${(H - bh).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${bh.toFixed(1)}" rx="1"
      class="${!hasLimit || inside(mid) ? "in" : outCls}"><title>${c} counties</title></rect>`;
  }).join("");
  const lines = [min, max].filter((x) => x !== null)
    .map((x) => `<line x1="${xOf(x)}" x2="${xOf(x)}" y1="0" y2="${H}" class="limit ${req.on ? "" : "preview"}"/>`).join("");
  const outside = h.values.filter((v) => !inside(v)).length;
  const short = (x) => fmtValue({ ...part, digits: Math.min(part.digits ?? 2, 2) }, roundNice(x));
  const note = !hasLimit ? "Set a minimum or maximum to see what it would remove."
    : `<b>${fmtInt(outside)}</b> of ${fmtInt(h.values.length)} counties are outside this range` + (req.on ? "." : " (preview: not a filter yet).");
  return `<svg class="hist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
      aria-label="Distribution of ${esc(part.label)} across counties">${bars}${lines}</svg>
    <div class="hist-axis"><span>${short(h.lo)} or less</span><span>${short(h.hi)} or more</span></div>
    ${compact ? "" : `<div class="hist-note">${note}</div>`}`;
}

// ---------- Must-haves panel ----------

/** Does this county fail must-have `key` under the current missing-data policy? */
const failsReq = (r, key) => r.fails.includes(key) || (settings.missing === "drop" && r.unknown.includes(key));

/**
 * Top of the Filters tab: one big number (counties left), a bar, one plain line, and the conflict notice
 * when the filters contradict each other. The per-filter funnel moved into renderCutFunnel (collapsed).
 */
function renderFunnel() {
  renderClearBar();
  const el = $("#funnel");
  const reqs = analysis.reqs;
  const n = Object.keys(results).length;
  const left = ranked.length;
  const conflict = left ? null : HS.findConflicts(settings, results);
  const sub = !reqs.length ? "No filters yet. Add one below to start narrowing."
    : left === 0 ? "Nothing passes every filter."
    : `${reqs.length} ${reqs.length > 1 ? "filters are" : "filter is"} on, hiding ${fmtInt(n - left)} counties.`;
  el.innerHTML = `${conflictNotice(conflict)}<div class="hero${reqs.length && !left ? " empty" : ""}">
      <div class="hero-num"><span class="big">${fmtInt(left)}</span><span class="of">of ${fmtInt(n)} counties match</span></div>
      <div class="hero-bar"><span style="width:${n ? (100 * left) / n : 0}%"></span></div>
      <div class="hero-sub">${esc(sub)}</div></div>`;
  $$(".relax", el).forEach((b) => b.addEventListener("click", () => relaxReq(b.dataset.key)));
  renderCutFunnel();
  const mn = $("#must-n");
  mn.textContent = reqs.length || "";
  mn.hidden = !reqs.length;
}

/** "What each filter cuts": the funnel applying filters biggest-first, in a collapsed disclosure. */
function renderCutFunnel() {
  const el = $("#cutfunnel");
  const reqs = analysis.reqs;
  if (reqs.length < 2) { el.innerHTML = ""; return; }
  const entries = Object.entries(results), n = entries.length;
  let left = entries;
  const steps = [...reqs].sort((a, b) => b.removes - a.removes)
    .map((q) => { left = left.filter(([, r]) => !failsReq(r, q.key)); return { q, left: left.length }; });
  const bar = (count) => `<span class="fbar"><span style="width:${(100 * count) / n}%"></span></span>`;
  const unknown = entries.filter(([, r]) => r.passes && r.unknown.length).length;
  el.innerHTML = `<details class="cutf"><summary>What each filter cuts <span>${reqs.length} filters, biggest first</span></summary>
    <div class="frow first"><span class="flabel">All counties</span>${bar(n)}<span class="fnum">${fmtInt(n)}</span></div>
    ${steps.map(({ q, left: c }) => `<div class="frow"><span class="flabel" title="${esc(HS.describeRequire(q.part))}">${esc(HS.describeRequire(q.part))}</span>${bar(c)}<span class="fnum">${fmtInt(c)}</span></div>`).join("")}
    ${unknown && settings.missing === "keep" ? `<div class="muted small" style="margin-top:6px">${fmtInt(unknown)} kept despite missing data.</div>` : ""}</details>`;
  const d = $("details", el);
  d.open = !!ui.cutOpen;
  d.addEventListener("toggle", () => { ui.cutOpen = d.open; saveUi(); });
}

/** One-line reason for an empty result: names the clashing filters when there are any (see Filters tab). */
function noneHint(short) {
  const c = analysis && HS.findConflicts(settings, results);
  if (!c || !c.size) return "Loosen a filter to bring some back.";
  if (short) return "Filters conflict (see Filters)";
  const g = c.groups[0].map((k) => analysis.reqs.find((x) => x.key === k)).filter(Boolean).map((q) => q.crit.label);
  return c.size === 1 ? `${g[0]} is impossible on its own.` : `${g.join(" and ")} block each other.`;
}

/** Name of a requirement for the conflict notice, e.g. "Great Lakes: Must be: Yes". */
function reqName(key) {
  const q = analysis.reqs.find((x) => x.key === key);
  return q ? `<b>${esc(q.crit.label)}</b> <span class="muted">(${esc(HS.describeRequire(q.part))})</span>` : esc(key);
}

/** Red notice when the must-haves contradict each other (HS.findConflicts); empty string otherwise. */
function conflictNotice(c) {
  if (!c) return "";
  const relax = (key) => {
    const q = analysis.reqs.find((x) => x.key === key);
    return `<button type="button" class="relax" data-key="${esc(key)}">Relax ${q ? esc(q.crit.label) : ""}</button>`;
  };
  let body;
  if (c.size === 1) {
    body = `<p>No county meets this filter on its own:</p><ul>${c.groups.map(([k]) => `<li>${reqName(k)} ${relax(k)}</li>`).join("")}</ul>`;
  } else if (c.size > 1) {
    const shown = c.groups.slice(0, 3), more = c.groups.length - shown.length;
    body = `<p>These filters block each other. No county passes all of them together:</p>
      <ul>${shown.map((g) => `<li>${g.map(reqName).join(" <i>and</i> ")}<span class="relax-row">${g.map((k) => relax(k)).join("")}</span></li>`).join("")}</ul>
      ${more > 0 ? `<p class="muted small">and ${more} more combination${more > 1 ? "s" : ""}.</p>` : ""}`;
  } else {
    const b = c.best && analysis.reqs.find((x) => x.key === c.best.key);
    body = `<p>No single pair of filters is the cause: they only fail together.</p>
      ${b ? `<p>Relaxing ${reqName(b.key)} would bring back ${fmtInt(c.best.count)} counties. ${relax(b.key)}</p>` : ""}`;
  }
  return `<div class="conflict" role="alert"><div class="conflict-title">Your filters leave no counties</div>${body}
    <p class="muted small">Relax turns that must-have off. Its importance on the Priorities tab is unchanged.</p></div>`;
}

/** Turn one filter back into a preference (the must-have limit is switched off, its value is kept). */
function relaxReq(key) {
  const q = analysis.reqs.find((x) => x.key === key);
  if (!q) return;
  HS.clearFilter(settings, key);
  rerenderParts(q.crit);
  schedule();
}

/** "Clear all filters" at the top of the Filters tab; after a clear it offers Undo until the next change. */
let clearUndo = null;   // settings as they were before the last Clear all
function renderClearBar() {
  const el = $("#clear-bar");
  const n = HS.requirements(settings).length;
  if (n) clearUndo = null;   // any new filter ends the undo offer
  if (n) {
    el.innerHTML = `<button type="button" class="link-btn danger" id="clear-all" title="Remove every filter, including the location">Clear all</button>`;
    $("#clear-all", el).addEventListener("click", () => {
      clearUndo = JSON.parse(JSON.stringify(settings));
      HS.clearAllFilters(settings);
      afterFilterReset();
    });
  } else if (clearUndo) {
    el.innerHTML = `<span class="cleared">Cleared. <button type="button" class="link-btn" id="clear-undo">Undo</button></span>`;
    $("#clear-undo", el).addEventListener("click", () => {
      settings = clearUndo; clearUndo = null;
      afterFilterReset();
    });
  } else el.innerHTML = "";
}
/** Rebuild every control that shows filters after settings were replaced wholesale. */
function afterFilterReset() {
  pickStates = false;
  mustSignature = null;
  syncModeControls();
  buildCriteriaUI();
  schedule();
}

/** "Where": a region menu plus a state grid. Region = Location must-have (filter only). */
let pickStates = false;   // the user chose "Pick states": show the Location card even before any state is ticked
function buildWhere() {
  const crit = settings.criteria.find((c) => c.filterOnly);
  const el = $("#where");
  el.innerHTML = `<div class="where">
    <div class="where-head"><b>Only counties in</b><span class="muted where-sum"></span>
      <button class="icon-btn sm x where-x" title="Remove this filter" aria-label="Remove the location filter" hidden>${ICON.x}</button></div>
    <select class="loc-region" aria-label="Region"><option value="">Anywhere in the lower 48</option>
      ${Object.entries(HS.REGIONS).map(([id, r]) => `<option value="${id}">${esc(r.label)}</option>`).join("")}
      <option value="custom">States I pick</option></select>
    <details><summary>Pick states</summary>
      <div class="state-grid">${HS.STATES.map((s) => `<label data-st="${s}"><input type="checkbox" value="${s}">${s}</label>`).join("")}</div>
    </details></div>`;
  $(".where-x", el).addEventListener("click", () => { HS.clearFilter(settings, "location:0"); pickStates = false; schedule(); });
  $(".loc-region", el).addEventListener("change", (e) => {
    const v = e.target.value;
    const loc = settings.criteria.find((c) => c.filterOnly);
    if (v === "") { HS.setLocation(settings, null, []); pickStates = false; }
    else if (v !== "custom") HS.setLocation(settings, v);
    else { HS.setLocation(settings, null, loc.parts[0].require.states); pickStates = true; $("details", el).open = true; }
    schedule();
  });
  $$(".state-grid input", el).forEach((box) => box.addEventListener("change", () => {
    const picked = $$(".state-grid input", el).filter((b) => b.checked).map((b) => b.value);
    HS.setLocation(settings, null, picked);
    schedule();
  }));
  return crit;
}

function updateWhere() {
  const crit = settings.criteria.find((c) => c.filterOnly);
  const el = $("#where .where");
  if (!crit || !el) return;
  const part = crit.parts[0], r = part.require, on = HS.isActive(part);
  $(".where-x", el).hidden = false;
  $("#where").hidden = !(on || pickStates);
  const sel = $(".loc-region", el);
  if (document.activeElement !== sel) sel.value = !on ? (pickStates ? "custom" : "") : r.region || "custom";
  $$(".state-grid label", el).forEach((lab) => {
    const checked = on && r.states.includes(lab.dataset.st);
    lab.classList.toggle("on", checked);
    $("input", lab).checked = checked;
  });
  el.classList.toggle("active", on);
  const q = analysis.reqs.find((x) => x.part === part);
  $(".where-sum", el).textContent = on ? `${r.states.length} states · removes ${fmtInt(q ? q.removes : 0)}` : "no limit";
}

const mustOpen = {};   // filter key -> its distribution is showing (kept across rebuilds)
let mustSignature = null;   // null forces a rebuild (an empty string is a real signature: no filters); rebuild the rows only when the set of must-haves changes (keeps focus while typing)

function mustLabel(q) {
  const size = q.part.sizeOptions ? ` (${q.part.sizeOptions[q.part.metric]})` : "";
  return q.crit.parts.length > 1 ? `${q.crit.label}: ${q.part.label}${size}` : `${q.crit.label}${size}`;
}

/** The inline editor for one must-have: "at most [300000] $", "[25] to [60] in", or the yes/no answer. */
function mustEditor(q) {
  const p = q.part, r = p.require;
  if (p.mode === "bool") return `<span>${esc(HS.describeRequire(p).replace(/^Must be: /, "Only counties: "))}</span>`;
  // The card title is the criterion ("Low cost"); the sentence names the measurement it limits.
  const what = q.crit.parts.length > 1 ? "" : `<span class="mwhat">${esc(p.label)}</span>`;
  const unit = `<span>${esc(p.unit || "")}</span>`;
  const inp = (cls, v) => `<input type="number" step="any" class="${cls}" value="${v ?? ""}" placeholder="none">`;
  const size = p.sizeOptions ? `<span>to a</span><select class="msize">${Object.entries(p.sizeOptions)
    .map(([m, t]) => `<option value="${m}" ${m === p.metric ? "selected" : ""}>${t}</option>`).join("")}</select><span>city</span>` : "";
  if (r.min !== null && r.max !== null) return `${what}<span>between</span>${inp("mmin", r.min)}<span>and</span>${inp("mmax", r.max)}${unit}${size}`;
  if (r.min !== null) return `${what}<span>at least</span>${inp("mmin", r.min)}${unit}${size}`;
  return `${what}<span>at most</span>${inp("mmax", r.max)}${unit}${size}`;
}

/**
 * Wire a limit box so it never drops a filter mid-edit. Clearing the box to type a new
 * number used to set the limit to "none", which turned the filter off and removed its card
 * while you were still typing. Now only a complete number is applied; if the box is left
 * empty or half-typed ("-", "1e"), the last good limit comes back when you leave it.
 * allowEmpty: on leaving an empty box, clear that limit instead (Preferences details,
 * where "none" is a real choice for one side of a range).
 */
function bindLimit(input, set, get, allowEmpty = false) {
  input.addEventListener("input", () => {
    const t = input.value.trim(), v = Number(t);
    if (t !== "" && Number.isFinite(v)) set(v);
  });
  input.addEventListener("change", () => {
    if (input.value.trim() === "" && allowEmpty) { set(null); return; }
    const v = get();
    input.value = v ?? "";
  });
}

function renderMustHaves() {
  const el = $("#musthaves");
  const reqs = analysis.reqs.filter((q) => q.part.mode !== "set");   // Location has its own card
  const sig = reqs.map((q) => `${q.key}:${q.part.metric}:${q.part.require.min === null}:${q.part.require.max === null}`).join("|");
  if (sig !== mustSignature) {
    mustSignature = sig;
    const locOn = HS.isActive(settings.criteria.find((c) => c.filterOnly).parts[0]);
    el.innerHTML = reqs.length ? reqs.map((q) => `<div class="must-row th${mustOpen[q.key] ? " open" : ""}" data-key="${q.key}" data-theme="${q.crit.theme}">
        <div class="mtop"><button type="button" class="mtoggle" aria-expanded="${!!mustOpen[q.key]}" title="Show how counties are spread on this measure">${ICON.chev}<b>${esc(mustLabel(q))}</b></button>${q.part.require.auto ? `<span class="auto">from Require</span>` : ""}
          <button class="icon-btn sm x" title="Remove this filter" aria-label="Remove this filter">${ICON.x}</button></div>
        <div class="medit">${mustEditor(q)}</div>
        <div class="mcount"></div>
        <div class="mhist"></div></div>`).join("")
      : locOn ? "" : `<div class="must-empty">None yet. Add one below, or describe what you want in the search bar at the top.</div>`;
    $$(".must-row", el).forEach((row) => {
      const q = reqs.find((x) => x.key === row.dataset.key);
      const rerender = () => { rerenderParts(q.crit); schedule(); };
      $(".mtoggle", row).addEventListener("click", () => {
        const now = !row.classList.contains("open");
        row.classList.toggle("open", now);
        $(".mtoggle", row).setAttribute("aria-expanded", String(now));
        mustOpen[q.key] = now;
        if (now) $(".mhist", row).innerHTML = q.part.mode === "bool" ? "" : histHtml(q.part, true);
      });
      $(".x", row).addEventListener("click", () => { HS.clearFilter(settings, q.key); rerender(); });
      for (const [cls, key] of [[".mmin", "min"], [".mmax", "max"]]) {
        const box = $(cls, row);
        if (box) bindLimit(box, (v) => { q.part.require[key] = v; q.part.require.auto = false; rerender(); }, () => q.part.require[key]);
      }
      $(".msize", row)?.addEventListener("change", (e) => { q.part.metric = e.target.value; rerender(); });
    });
  }
  for (const q of reqs) {
    const row = $(`.must-row[data-key="${q.key}"]`, el);
    if (!row) continue;
    if (row.classList.contains("open")) $(".mhist", row).innerHTML = q.part.mode === "bool" ? "" : histHtml(q.part, true);
    const c = $(".mcount", row);
    c.innerHTML = `Removes <b>${fmtInt(q.removes)}</b> ${q.removes === 1 ? "county" : "counties"}` +
      (q.onlyThis ? ` · ${fmtInt(q.onlyThis)} only by this filter` : "") +
      (q.unknown ? ` · ${fmtInt(q.unknown)} have no data (${settings.missing === "drop" ? "removed" : "kept"})` : "");
    c.classList.toggle("strong", q.onlyThis > 0);
  }
  renderAdd();
}

/**
 * "Add a dealbreaker": one-tap popular filters, a search box, and topic tiles. A topic opens only its own
 * 3 to 10 items, so nobody scrolls a list of 51. Typing replaces the browse view with matching items.
 */
const addState = { q: "", theme: null };   // search text, and which topic tile is open

/** Every filter not yet on, as { key, theme, themeId, crit, part, text, help }. */
function addOptions() {
  const opts = [];
  for (const c of settings.criteria) {
    if (c.filterOnly) continue;
    const themeLabel = HS.THEMES.find((t) => t.id === c.theme).label;
    c.parts.forEach((p, i) => {
      if (HS.isActive(p)) return;
      const limits = p.mode === "bool" || p.require.min !== null || p.require.max !== null ? {} : startingLimit(p);
      const preview = { ...p, require: { ...p.require, ...limits } };
      opts.push({ key: `${c.id}:${i}`, theme: themeLabel, themeId: c.theme, crit: c.label, part: p.label, help: c.help || "",
        text: HS.describeRequire(preview).replace(/^Must be: /, "") });
    });
  }
  return opts;
}

const optButton = (o, showTheme) => `<button type="button" class="opt th" data-theme="${o.themeId}" data-key="${esc(o.key)}">
    <span class="opt-name">${esc(o.crit)}${showTheme ? `<em>${esc(o.theme)}</em>` : ""}</span><span class="opt-text">${esc(o.text)}</span></button>`;

function renderAdd() {
  const el = $("#add-body");
  if (!el) return;
  const opts = addOptions();
  const q = addState.q.trim();
  const loc = settings.criteria.find((c) => c.filterOnly);
  const locOn = HS.isActive(loc.parts[0]);
  let html;
  if (q) {
    const hits = opts.filter((o) => HS.matchFilterOption(q, o));
    const locHits = !locOn && /where|state|region|coast|south|north|east|west|midwest|location|county|appalach|ozark|plains|england/i.test(q) ? 1 : 0;
    html = hits.length ? `<div class="opt-list">${hits.slice(0, 12).map((o) => optButton(o, true)).join("")}</div>${hits.length > 12 ? `<p class="muted small">${hits.length - 12} more. Type a little more to narrow it.</p>` : ""}`
      : `<p class="muted tray-none">Nothing matches "${esc(q)}". Try a simpler word like lake, tax, rain, crime or cost.</p>`;
    if (locHits) html += `<p class="muted small">Looking for a place? Open <b>Where</b> under "Browse by topic".</p>`;
  } else {
    const active = new Set(HS.requirements(settings).map((r) => r.key));
    const pop = HS.POPULAR_FILTERS.map((f) => `<button type="button" class="pop${active.has(f.key) ? " done" : ""}" data-key="${f.key}" ${active.has(f.key) ? "disabled" : ""}>${active.has(f.key) ? ICON.check : "+"} ${esc(f.label)}</button>`).join("");
    const byTheme = {};
    for (const o of opts) (byTheme[o.themeId] ||= []).push(o);
    const tiles = [`<button type="button" class="topic-tile th${addState.theme === "location" ? " on" : ""}" data-theme="location" data-t="location"><b>Where</b><span class="tn">${locOn ? "set" : "regions"}</span></button>`]
      .concat(HS.THEMES.filter((t) => t.id !== "location" && byTheme[t.id]).map((t) => `<button type="button" class="topic-tile th${addState.theme === t.id ? " on" : ""}" data-theme="${t.id}" data-t="${t.id}"><b>${esc(t.label)}</b><span class="tn">${byTheme[t.id].length}</span></button>`)).join("");
    let list = "";
    if (addState.theme === "location") {
      list = `<div class="opt-list">${Object.entries(HS.REGIONS).map(([id, r]) => `<button type="button" class="opt th" data-region="${id}"><span class="opt-name">${esc(r.label)}</span><span class="opt-text">${r.states.length} states</span></button>`).join("")}
        <button type="button" class="opt th" data-region="custom"><span class="opt-name">States I pick</span><span class="opt-text">Tick the states yourself</span></button></div>`;
    } else if (addState.theme && byTheme[addState.theme]) list = `<div class="opt-list">${byTheme[addState.theme].map((o) => optButton(o, false)).join("")}</div>`;
    html = `<div class="tray-label">Popular</div><div class="pops">${pop}</div>
      <div class="tray-label">Browse by topic</div><div class="topic-tiles">${tiles}</div>${list}`;
  }
  el.innerHTML = html;
  $$(".opt[data-key], .pop:not(.done)", el).forEach((b) => b.addEventListener("click", () => addMust(b.dataset.key)));
  $$(".opt[data-region]", el).forEach((b) => b.addEventListener("click", () => addRegion(b.dataset.region)));
  $$(".topic-tile", el).forEach((b) => b.addEventListener("click", () => { addState.theme = addState.theme === b.dataset.t ? null : b.dataset.t; renderAdd(); }));
}

/** Pick a Location from the tray: a named region, or "States I pick" (opens the state grid). */
function addRegion(id) {
  if (id === "custom") { pickStates = true; $("#where .loc-region").value = "custom"; $("#where details").open = true; }
  else HS.setLocation(settings, id);
  addState.theme = null;
  schedule();
  revealCard("#where");
}

/** Scroll a new card into view and flash it, so it is clear where the click landed. */
function revealCard(selector) {
  setTimeout(() => {
    const card = $(selector);
    if (!card) return;
    card.scrollIntoView({ block: "nearest", behavior: "smooth" });
    card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash");
  }, 150);
}

function addMust(key) {
  const [cid, slot] = key.split(":");
  const crit = critById(cid), part = crit.parts[Number(slot)];
  if (part.mode !== "bool" && part.require.min === null && part.require.max === null) Object.assign(part.require, startingLimit(part));
  part.require = { ...part.require, on: true, auto: false };
  mustOpen[key] = true;
  rerenderParts(crit);
  if (addState.q) { addState.q = ""; $("#add-q").value = ""; }
  schedule();
  revealCard(`.must-row[data-key="${key}"]`);
}

$("#add-q").addEventListener("input", (e) => { addState.q = e.target.value; renderAdd(); });
$("#add-q").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; addState.q = ""; renderAdd(); } });

/** How far a near miss is off its limit, in words ("over by 40 per 100k"). */
function missText(part, county) {
  if (part.mode === "set") return `in ${county.raw.state}, outside your area`;
  if (part.mode === "bool") return HS.describeRequire(part).replace("Must be: ", "needs: ");
  const v = county.raw[part.metric];
  const by = HS.missBy(part, county);
  const over = part.require.max !== null && v > part.require.max;
  // One extra digit, so 24.96 in vs a 25 in limit doesn't read as "25, under by 0".
  const fine = { ...part, digits: (part.digits ?? 2) + 1 };
  return `${fmtValue(fine, v)}, ${over ? "over" : "under"} by ${fmtValue(fine, roundNice(by))}`;
}

/** Counties that fail exactly one must-have, best match score first: the ones worth relaxing for. */
function renderNearMisses() {
  const el = $("#cutting");
  if (!analysis.reqs.length || !analysis.nearMisses.length) { el.innerHTML = ""; return; }
  const misses = analysis.nearMisses
    .map((m) => ({ ...m, total: results[m.geoid].total }))
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
  const reqByKey = Object.fromEntries(analysis.reqs.map((q) => [q.key, q]));
  const rows = misses.slice(0, NEAR_MISS_SHOWN).map((m) => {
    const q = reqByKey[m.key];
    return `<li data-geoid="${m.geoid}"><b>${esc(names[m.geoid])}</b>${badge(m.total)}
      <span class="why">${esc(q.crit.label)}: ${esc(missText(q.part, counties[m.geoid]))}</span></li>`;
  }).join("");
  el.innerHTML = `<details class="near"><summary>Almost made it <span>${fmtInt(misses.length)} counties fail just one filter</span></summary>
    <ol class="near-list">${rows}</ol></details>`;
  const near = $("details.near", el);
  near.open = !!ui.nearOpen;
  near.addEventListener("toggle", () => { ui.nearOpen = near.open; saveUi(); });
  $$(".near-list li", el).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
}

/**
 * What a county misses, in plain words: [{ label, text }] for each filter it fails, plus
 * "no data" ones when the missing-data setting drops counties without data.
 */
function missList(geoid) {
  const r = results[geoid];
  const byKey = Object.fromEntries(analysis.reqs.map((q) => [q.key, q]));
  const rows = r.fails.map((k) => byKey[k]).filter(Boolean)
    .map((q) => ({ id: q.crit.id, label: q.crit.label, text: missText(q.part, counties[geoid]) }));
  if (settings.missing === "drop") {
    for (const k of r.unknown) if (byKey[k]) rows.push({ id: byKey[k].crit.id, label: byKey[k].crit.label, text: "no data for this county" });
  }
  return rows;
}

/**
 * Results panel, second list: counties that fail at least one filter, ranked by their
 * match score with the failed criteria left out (fewer misses first on a tie), each saying exactly what it misses. The first
 * list only shows counties passing every filter, so a 99-score county with no lake would
 * otherwise be invisible.
 */
function renderMissSection() {
  const el = $("#miss-section");
  if (!analysis.reqs.length) { el.innerHTML = ""; return; }
  // Rank by the score on everything EXCEPT what the county fails, so "99 apart from the lake" comes first.
  const rows = Object.entries(results)
    .filter(([, r]) => !r.passes)
    .map(([g, r]) => {
      const miss = missList(g);
      return { g, total: r.total, miss, adj: HS.scoreWithout(settings, r, new Set(miss.map((m) => m.id))) };
    })
    .filter((x) => x.miss.length && x.adj !== null)
    .sort((a, b) => b.adj - a.adj || a.miss.length - b.miss.length);
  if (!rows.length) { el.innerHTML = ""; return; }
  const shown = Math.min(rows.length, ui.missShown || MISS_PAGE);
  const items = rows.slice(0, shown).map((x) => {
    const [county, st] = splitName(names[x.g]);
    return `<li data-geoid="${x.g}" class="${x.g === selectedId ? "sel" : ""}">
      <span class="nm">${esc(county)}<span>${esc(st)}</span></span>${badge(x.adj)}
      <span class="miss-n">Misses ${x.miss.length}</span>
      <span class="miss-adj">${Math.round(x.adj)} on everything else${x.total === null ? "" : `, ${Math.round(x.total)} overall`}</span>
      <ul class="miss-why">${x.miss.slice(0, 3).map((m) => `<li><b>${esc(m.label)}</b> ${esc(m.text)}</li>`).join("")}
        ${x.miss.length > 3 ? `<li class="more">and ${x.miss.length - 3} more</li>` : ""}</ul></li>`;
  }).join("");
  // With only a few counties passing, the close misses are the next thing to look at, so they go first.
  (ranked.length < 10 ? $("#res-hero") : $("#res-list-sec")).after(el);
  el.innerHTML = `<details class="missd"><summary>Close, but they miss a filter <span>${fmtInt(rows.length)} counties</span></summary>
    <p class="muted small">Ranked by their score on everything else, so a county that is great except for one miss comes first.</p>
    <ol class="miss-list">${items}</ol>
    ${shown < rows.length ? `<button class="btn sm miss-more">Show ${Math.min(MISS_PAGE, rows.length - shown)} more</button>` : ""}</details>`;
  const md = $("details.missd", el);
  md.open = ui.missOpen !== undefined ? !!ui.missOpen : ranked.length < 10;
  md.addEventListener("toggle", () => { ui.missOpen = md.open; saveUi(); });
  $$(".miss-list > li", el).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
  $(".miss-more", el)?.addEventListener("click", () => { ui.missShown = shown + MISS_PAGE; saveUi(); renderMissSection(); });
}

// ---------- Rankings panel ----------

let listState = null;      // Results list limited to one state (list only; the map is untouched)
let listShown = TOP_N_LIST;   // how many rows the list shows; grows with "Show more"

/** The passing counties the list is showing: everyone, or just the chosen state. */
const visibleRanked = () => (listState ? ranked.filter(([g]) => splitName(names[g])[1] === listState) : ranked);

/** Summary card: how many pass, what you asked for (filters removable), what counts most, links to edit. */
function renderResHero() {
  const el = $("#res-hero");
  const sum = HS.summarizeSettings(settings);
  const conflict = ranked.length ? null : HS.findConflicts(settings, results);
  const shownF = sum.filters.slice(0, 6), moreF = sum.filters.length - shownF.length;
  el.innerHTML = `${conflictNotice(conflict)}<div class="asked">
      <div class="rh-row"><span class="rh-label">You asked for</span>
        ${shownF.length ? `<span class="chips">${shownF.map((f) => `<span class="chip must">${esc(f.label)}<button type="button" class="cx" data-key="${esc(f.key)}" aria-label="Remove this filter">${ICON.x}</button></span>`).join("")}${moreF > 0 ? `<span class="muted small">+${moreF} more</span>` : ""}</span>`
          : `<span class="muted">no filters</span>`}</div>
      <div class="rh-row"><span class="rh-label">Counts most</span>
        ${sum.priorities.length ? `<span class="rh-prio">${sum.priorities.map((p) => `<span><i class="th dot" data-theme="${p.id}"></i>${esc(p.label)} <b>${fmtPct(p.share)}</b></span>`).join("")}</span>` : `<span class="muted">nothing yet</span>`}</div>
      <div class="rh-links"><button type="button" class="link-btn" data-go="filters">Edit filters</button><button type="button" class="link-btn" data-go="criteria">Edit priorities</button></div>
    </div>`;
  $$(".cx", el).forEach((b) => b.addEventListener("click", () => { HS.clearFilter(settings, b.dataset.key); mustSignature = null; schedule(); }));
  $$(".relax", el).forEach((b) => b.addEventListener("click", () => relaxReq(b.dataset.key)));
  $$("[data-go]", el).forEach((b) => b.addEventListener("click", () => showPanel(b.dataset.go)));
}

/** The states with the most passing counties, as chips that limit the list to one state. */
function renderResStates() {
  const el = $("#res-states");
  const counts = {};
  for (const [g] of ranked) { const st = splitName(names[g])[1]; counts[st] = (counts[st] || 0) + 1; }
  let top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (listState && !top.some(([st]) => st === listState)) top = [[listState, counts[listState] || 0], ...top.slice(0, 5)];
  if (Object.keys(counts).length < 2 && !listState) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="rs-label">Where they are</div><div class="rs-chips">${top.map(([st, c]) =>
    `<button type="button" class="st-chip${st === listState ? " on" : ""}" data-st="${st}" aria-pressed="${st === listState}">${esc(st)} <b>${fmtInt(c)}</b></button>`).join("")}
    ${listState ? `<button type="button" class="link-btn" id="rs-clear">Show all states</button>` : ""}</div>`;
  $$(".st-chip", el).forEach((b) => b.addEventListener("click", () => { listState = listState === b.dataset.st ? null : b.dataset.st; listShown = TOP_N_LIST; renderTopList(); }));
  $("#rs-clear", el)?.addEventListener("click", () => { listState = null; listShown = TOP_N_LIST; renderTopList(); });
}

function renderTopList() {
  renderResHero();
  renderResStates();
  const all = visibleRanked();
  const top = all.slice(0, listShown);
  $("#rank-sub").textContent = ranked.length
    ? "Counties that pass every filter, best score first. Click one to zoom to it."
    : "No counties pass your filters.";
  $("#res-count").textContent = ranked.length
    ? `${fmtInt(listState ? all.length : ranked.length)} ${(listState ? all.length : ranked.length) === 1 ? "county" : "counties"}${listState ? ` in ${listState}` : " pass"}, best first`
    : "";
  const list = $("#top-list");
  list.innerHTML = top.map(([g, r]) => {
    const rank = ranks[g];
    const [county, st] = splitName(names[g]);
    const ex = HS.explain(settings, r);
    const ups = ex.filter((e) => e.sub >= HS.STRONG).slice(0, 2).map((e) => `<span class="chip up">${esc(e.crit.label)}</span>`);
    const downs = ex.filter((e) => e.sub <= HS.WEAK).sort((a, b) => a.delta - b.delta).slice(0, 1).map((e) => `<span class="chip down">${esc(e.crit.weakLabel || e.crit.label)}</span>`);
    return `<li data-geoid="${g}" class="${g === selectedId ? "sel" : ""}${rank <= 3 ? " top" : ""}"><span class="rk">${rank}</span>
      <span class="nm">${esc(county)}<span>${esc(st)}</span></span>${mapBadge(r.total)}
      <button type="button" class="cmp-chk${cmpHas(g) ? " on" : ""}" data-geoid="${g}" aria-pressed="${cmpHas(g)}" title="Add to compare" aria-label="Add ${esc(county)} to compare">${cmpHas(g) ? ICON.check : CMP_PLUS}</button>
      <span class="why">${ups.length ? `<span class="why-l">Strong</span>${ups.join("")}` : ""}${downs.length ? `<span class="why-l">Weak</span>${downs.join("")}` : ""}${ups.length || downs.length ? "" : `<span class="muted">Balanced across your preferences</span>`}</span></li>`;
  }).join("");
  $$("li", list).forEach((li) => li.addEventListener("click", (e) => {
    if (e.target.closest(".cmp-chk")) { cmpToggle(li.dataset.geoid); return; }
    zoomTo(li.dataset.geoid);
  }));
  const more = $("#res-more");
  more.hidden = top.length >= all.length;
  more.textContent = `Show ${Math.min(TOP_N_LIST, all.length - top.length)} more`;
  more.onclick = () => { listShown += TOP_N_LIST; renderTopList(); };
}

// ---------- state overview ----------

/**
 * Facts that can make a state "stand out": each is ranked among the 48 states (DC is
 * a city, so it would top or bottom most lists). [key, word for high, word for low, rest].
 * The first word takes the ordinal: "2nd-highest home values", "3rd-most rural".
 */
const STATE_FACTS = [
  ["pop_change_pct", "fastest", "slowest", "growth since 2020"],
  ["density_per_sqmi", "most", "least", "crowded"],
  ["pct_pop_rural", "most", "least", "rural (share of people)"],
  ["home_value", "highest", "lowest", "home values"],
  ["median_income", "highest", "lowest", "incomes"],
  ["top_income_pct", "highest", null, "income tax"],
  ["combined_sales_pct", "highest", null, "sales tax"],
  ["property_tax_pct", "highest", "lowest", "property tax"],
  ["farmland_value_acre", "priciest", "cheapest", "farmland"],
  ["pct_public_land", "most", "least", "public land"],
  ["frost_free_days", "longest", "shortest", "growing season"],
  ["precip_in", "wettest", "driest", ""],
  ["ghi_annual", "sunniest", "cloudiest", ""],
  ["median_age", "oldest", "youngest", "population"],
  ["pct_bachelors", "most", "fewest", "college grads"],
  ["violent_per_100k", "most", "least", "violent crime"],
  ["rep_pct", "most", null, "Republican vote (2024)"],
  ["dem_pct", "most", null, "Democratic vote (2024)"],
];
const RANK_ONLY = ["pop", "pct_broadband", "pct_with_children"];   // ranked for tiles and rows, never "stand outs"
const STANDOUT_TOP = 3;   // a fact is a "stand out" if the state is in the top or bottom 3
const PARTY = { R: "Republican", D: "Democratic", Split: "Split (no majority)", Nonpartisan: "Nonpartisan" };

/** Rank every fact among the 48 states once, high to low (ties share a rank). */
function rankStates() {
  const sts = Object.keys(stateData).filter((s) => s !== "DC");
  for (const key of [...STATE_FACTS.map((f) => f[0]), ...RANK_ONLY]) {
    const vals = sts.map((s) => stateData[s][key]).filter((v) => v !== null);
    stateRanks[key] = {};
    for (const s of sts) {
      const v = stateData[s][key];
      if (v !== null) stateRanks[key][s] = { hi: 1 + vals.filter((x) => x > v).length, lo: 1 + vals.filter((x) => x < v).length };
    }
  }
}

/** 1 -> "1st", 2 -> "2nd", 11 -> "11th", 23 -> "23rd". */
function ordinal(n) {
  const last = n % 10, lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
  return `${n}${last === 1 ? "st" : last === 2 ? "nd" : last === 3 ? "rd" : "th"}`;
}
const phrase = (rank, word, rest) => {
  const w = rank === 1 ? word[0].toUpperCase() + word.slice(1) : `${ordinal(rank)}-${word}`;
  return rest ? `${w} ${rest}` : w;
};

/** "Stands out for" chips: facts where the state is near the top or bottom of the 48. */
function standouts(st) {
  const d = stateData[st], out = [];
  if (d.top_income_pct === 0) out.push({ r: 0, text: "No income tax on wages" });
  if (d.state_sales_pct === 0) out.push({ r: 0, text: d.combined_sales_pct === 0 ? "No sales tax" : "No state sales tax" });
  for (const [key, hiWord, loWord, rest] of STATE_FACTS) {
    const rk = stateRanks[key]?.[st];
    if (!rk) continue;
    if (key === "top_income_pct" && d.top_income_pct === 0) continue;
    if (key === "combined_sales_pct" && d.state_sales_pct === 0) continue;
    if (rk.hi <= STANDOUT_TOP) out.push({ r: rk.hi, text: phrase(rk.hi, hiWord, rest) });
    else if (loWord && rk.lo <= STANDOUT_TOP) out.push({ r: rk.lo, text: phrase(rk.lo, loWord, rest) });
  }
  return out.sort((a, b) => a.r - b.r).slice(0, 8);
}

/** "24th highest of 48" for a fact row (blank for DC). */
function rankNote(key, st, hiWord = "highest") {
  const rk = stateRanks[key]?.[st];
  return rk ? `${ordinal(rk.hi)}-${hiWord} of 48` : "";
}

/** What a click on the map opens right now: "state" or "county". */
function clickTarget() {
  if (!stateData) return "county";
  const mode = ui.clickMode || "auto";
  if (mode !== "auto") return mode;
  return map.getZoom() < STATE_ZOOM ? "state" : "county";
}

function updateClickMode() {
  $$("#click-mode button").forEach((b) => b.classList.toggle("on", b.dataset.mode === (ui.clickMode || "auto")));
  const now = $("#click-now");
  if (now) now.textContent = clickTarget() === "state" ? "states" : "counties";
}

function clearState() {
  if (selectedState) setStateFs(selectedState, { selected: false });
  selectedState = null;
}

function selectState(st) {
  if (selectedId) select(null);
  clearState();
  selectedState = st;
  if (st) { setStateFs(st, { selected: true }); renderStateCard(st); } else $("#details").hidden = true;
}

/** Fly to a state at a zoom where clicks open counties again. */
function exploreState(st) {
  const b = stateData[st].bbox, box = [[b[0], b[1]], [b[2], b[3]]];
  const pad = window.innerWidth > 820 ? { top: 60, bottom: 60, left: 60, right: 460 } : 30;
  const fit = map.cameraForBounds(box, { padding: pad }).zoom;
  map.flyTo({ center: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], zoom: Math.max(fit, STATE_ZOOM + 0.1), padding: pad });
}

const fmtPop = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : fmtInt(n);
const fmtMoney = (n) => n === null ? "no data" : `$${fmtInt(Math.round(n))}`;
const fmtRate = (n, d = 1) => n === null ? "no data" : `${n.toFixed(d)}%`;
const fmtSigned = (n) => `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;

/*
 * The state card is laid out so every fact sits in the same place for every state:
 * a fixed-height header, 8 key-number tiles in a fixed order, then tabs. The tab you're
 * on and the scroll position carry over when you step to another state, and every row
 * is always drawn ("None", "no data") instead of being skipped. The one list whose
 * length varies ("Stands out for") is last on its tab, so it can't push anything.
 */
const STATE_TABS = [["overview", "Overview"], ["people", "People"], ["money", "Money"], ["politics", "Politics"], ["land", "Land"]];
let stateOrder = [];   // state codes sorted by name, for the ‹ › arrows

/** Step to the previous (-1) or next (+1) state by name, wrapping around. */
function stepState(dir) {
  if (!selectedState) return;
  const i = stateOrder.indexOf(selectedState);
  selectState(stateOrder[(i + dir + stateOrder.length) % stateOrder.length]);
}

/** Where a state sits among the 48: 0 = lowest value, 1 = highest. null for DC or no data. */
function rankPos(key, st) {
  const rk = stateRanks[key]?.[st];
  if (!rk) return null;
  const n = Object.keys(stateRanks[key]).length;
  return n > 1 ? (rk.lo - 1) / (n - 1) : 0.5;
}

/** A thin track with a dot where the state sits, low on the left, high on the right. */
const rankTrack = (key, st) => {
  const x = rankPos(key, st);
  return `<div class="t-track${x === null ? " none" : ""}">${x === null ? "" : `<span style="left:${(x * 100).toFixed(1)}%"></span>`}</div>`;
};
const fillTrack = (pct, cls = "") => `<div class="t-track fill ${cls}"><b style="width:${Math.max(0, Math.min(100, pct)).toFixed(1)}%"></b></div>`;
const tile = (label, value, sub, track) => `<div class="tile"><div class="t-label">${label}</div>
  <div class="t-value">${value}</div><div class="t-sub" title="${esc(sub.replace(/<[^>]+>/g, ""))}">${sub || "&nbsp;"}</div>${track}</div>`;
/** "9th-highest of 48", or a note for DC (a city, so not ranked among states). */
const rankText = (key, st, word = "highest") => (st === "DC" ? "Not ranked (a city)" : rankNote(key, st, word) || "no data");

/** The counties of this state that pass the user's filters (updates live with the settings). */
function statePass(st) {
  const gs = stateCounties[st] || [];
  const pass = gs.filter((g) => results[g]?.passes && results[g].total !== null).sort((a, b) => results[b].total - results[a].total);
  return { gs, pass };
}

function stateTiles(st) {
  const d = stateData[st];
  const { gs, pass } = statePass(st);
  const margin = d.rep_pct - d.dem_pct;
  const lead = `${margin >= 0 ? "R" : "D"} +${Math.abs(margin).toFixed(1)}`;
  return `<div class="tiles">
    ${tile("Population", fmtPop(d.pop), `${fmtSigned(d.pop_change_pct)} since 2020`, rankTrack("pop", st))}
    ${tile("Typical home", fmtMoney(d.home_value), rankText("home_value", st), rankTrack("home_value", st))}
    ${tile("Income tax", d.top_income_pct === 0 ? "None" : fmtRate(d.top_income_pct, 2),
      d.top_income_pct === 0 ? "No state tax on wages" : `top rate · ${rankText("top_income_pct", st)}`, rankTrack("top_income_pct", st))}
    ${tile("Sales tax", fmtRate(d.combined_sales_pct, 2), d.combined_sales_pct === 0 ? "No sales tax" : `state + local · ${rankText("combined_sales_pct", st)}`,
      rankTrack("combined_sales_pct", st))}
    ${tile("Rural", `${Math.round(d.pct_pop_rural)}%`, "of people live outside metros", rankTrack("pct_pop_rural", st))}
    ${tile("2024 vote", lead, `R ${Math.round(d.rep_pct)}% · D ${Math.round(d.dem_pct)}%`,
      `<div class="t-track vote-track"><b class="r" style="width:${d.rep_pct}%"></b><b class="o" style="width:${d.other_pct}%"></b><b class="d" style="width:${d.dem_pct}%"></b></div>`)}
    ${tile("Growing season", `${Math.round(d.frost_free_days)} days`, rankText("frost_free_days", st, "longest"), rankTrack("frost_free_days", st))}
    ${tile("Match your filters", `${fmtInt(pass.length)} <small>of ${fmtInt(gs.length)}</small>`, "counties", fillTrack(gs.length ? (100 * pass.length) / gs.length : 0, "acc"))}
  </div>`;
}

/** One fact row: label and a one-line note on the left, the value on the right. Always one line each. */
const stRow = (label, value, sub = "") => `<div class="srow"><div class="sl"><div class="cn">${label}</div>
  <div class="cv" title="${esc(String(sub).replace(/<[^>]+>/g, ""))}">${sub || "&nbsp;"}</div></div><div class="sv">${value}</div></div>`;
const stSec = (title, body) => `<div class="insp-sec"><h3>${title}</h3>${body}</div>`;

function tabOverview(st) {
  const d = stateData[st];
  const { gs, pass } = statePass(st);
  const avg = pass.length ? pass.reduce((t, g) => t + results[g].total, 0) / pass.length : null;
  const best = [0, 1, 2].map((i) => {
    const g = pass[i];
    return g ? `<li data-geoid="${g}">${badge(results[g].total)}<span class="nm">${esc(splitName(names[g])[0])}</span>
        <span class="muted small">#${fmtInt(ranks[g])} in the U.S.</span></li>`
      : `<li class="empty"><span class="score-badge ghost">–</span><span class="muted small">${i === 0 ? "No county here passes your filters" : ""}</span></li>`;
  }).join("");
  const chips = standouts(st);
  return stSec("For you", `${stRow("Counties that pass your filters", `${fmtInt(pass.length)} of ${fmtInt(gs.length)}`,
      `${gs.length ? Math.round((100 * pass.length) / gs.length) : 0}% of the state`)}
      ${stRow("Average match score", avg === null ? "–" : Math.round(avg), "of the counties that pass")}
      <div class="cn sub-h">Best matches</div><ol class="sf-best">${best}</ol>`) +
    stSec("Stands out for", chips.length ? `<div class="chips">${chips.map((c) => `<span class="chip stand">${esc(c.text)}</span>`).join("")}</div>
      <p class="note" style="margin:8px 0 0">Top or bottom 3 among the 48 lower states.</p>`
      : `<p class="note" style="margin:0">${st === "DC" ? "DC is a city, so it isn't ranked against states." : "Nothing in the top or bottom 3 of the 48 states. A middle-of-the-road state."}</p>`);
}

function tabPeople(st) {
  const d = stateData[st];
  const cities = [0, 1, 2, 3, 4].map((i) => {
    const c = d.cities[i];
    return `<li><span class="ci">${i + 1}</span><span class="nm">${c ? esc(c.name) : "–"}</span><span class="cp">${c ? fmtPop(c.pop) : ""}</span></li>`;
  }).join("");
  const bar = (label, rural) => `<div class="ru-row"><span>${label}</span><div class="ru-bar"><span class="u" style="width:${100 - rural}%"></span><span class="r" style="width:${rural}%"></span></div><b>${Math.round(rural)}%</b></div>`;
  return stSec("Size and growth", `
      ${stRow("Population", fmtPop(d.pop), rankText("pop", st, "largest"))}
      ${stRow("Growth since 2020", fmtSigned(d.pop_change_pct), rankText("pop_change_pct", st, "fastest"))}
      ${stRow("People per sq mi", fmtInt(Math.round(d.density_per_sqmi)), rankText("density_per_sqmi", st, "most crowded"))}`) +
    stSec("City or country", `<div class="ru">${bar("People", d.pct_pop_rural)}${bar("Land", d.pct_land_rural)}
        <div class="ru-key"><span><i class="u"></i>Metro counties</span><span><i class="r"></i>Rural and small-town counties</span></div></div>
      ${stRow("Live in a 1M+ metro", `${Math.round(d.pct_pop_big_metro)}%`, "of people")}
      ${stRow("Within an hour of a 100k city", `${Math.round(d.pct_pop_near_city)}%`, "of people, by drive time")}`) +
    stSec("Biggest cities", `<ol class="cities">${cities}</ol>`) +
    stSec("Who lives there", `
      ${stRow("Typical age", d.median_age.toFixed(1), rankText("median_age", st, "oldest"))}
      ${stRow("Households with kids", fmtRate(d.pct_with_children, 0), rankText("pct_with_children", st))}
      ${stRow("Bachelor's degree", fmtRate(d.pct_bachelors, 0), rankText("pct_bachelors", st))}
      ${stRow("Home broadband", fmtRate(d.pct_broadband, 0), rankText("pct_broadband", st))}
      ${stRow("Violent crime", d.violent_per_100k === null ? "no data" : `${Math.round(d.violent_per_100k)} per 100k`, rankText("violent_per_100k", st, "most"))}`);
}

function tabMoney(st) {
  const d = stateData[st];
  return stSec("Taxes", `
      ${stRow("State income tax", d.top_income_pct === 0 ? "None" : fmtRate(d.top_income_pct, 2),
        d.income_note ? esc(d.income_note) : d.top_income_pct === 0 ? "No state tax on wages" : `top rate · ${rankText("top_income_pct", st)}`)}
      ${stRow("Sales tax", fmtRate(d.combined_sales_pct, 2), `${fmtRate(d.state_sales_pct, 2)} state + ${fmtRate(d.avg_local_sales_pct, 2)} avg local`)}
      ${stRow("Property tax", fmtRate(d.property_tax_pct, 2), `of home value a year · ${rankText("property_tax_pct", st)}`)}`) +
    stSec("Costs and incomes", `
      ${stRow("Typical home value", fmtMoney(d.home_value), rankText("home_value", st))}
      ${stRow("Typical household income", fmtMoney(d.median_income), rankText("median_income", st))}
      ${stRow("Home value to income", d.home_value && d.median_income ? `${(d.home_value / d.median_income).toFixed(1)}x` : "no data", "years of income to buy a typical home")}
      ${stRow("Farmland per acre", fmtMoney(d.farmland_value_acre), rankText("farmland_value_acre", st, "priciest"))}`) +
    `<p class="note pad">Taxes: Tax Foundation, Jan 2026. "Typical" = county medians averaged by population.</p>`;
}

function tabPolitics(st) {
  const d = stateData[st];
  const vote = [["r", d.rep_pct, "Republican"], ["o", d.other_pct, "Other"], ["d", d.dem_pct, "Democratic"]];
  const party = (x) => (x ? PARTY[x] || x : "–");
  // today's control, and the party taking over in January 2027 where the Nov 2026 election changed it.
  const ctl = (now, next) => (next && next !== now ? `${party(now)} <span class="muted">→</span> <b>${party(next)}</b> <span class="muted small">Jan 2027</span>` : party(now));
  const flips = [[d.governor, d.gov_next], [d.house, d.house_next], [d.senate, d.senate_next]].filter(([a, b]) => b && a !== b).length;
  // The Nov 2026 election comes first: it is the newest political information we have.
  const row = (label, now, next, sub = "") => stRow(label, ctl(now, next), sub);
  return stSec("After the Nov 2026 election", `
      <p class="note">${flips ? `<b>${flips} change${flips === 1 ? "s" : ""} party</b> when the winners take office in January 2027.`
        : "No change in party control: the same parties hold power from January 2027."} Results unofficial until certified (mid-December).</p>
      ${row(st === "DC" ? "Mayor" : "Governor", d.governor, d.gov_next)}
      ${row(st === "DC" ? "Council" : st === "NE" ? "Legislature" : "State House", d.house, d.house_next, st === "NE" ? "one chamber, elected without parties" : "")}
      ${d.senate ? row("State Senate", d.senate, d.senate_next) : stRow("State Senate", "–", "no separate senate")}`) +
    stSec("2024 presidential vote (latest presidential election)", `<div class="vote">${vote.map(([c, v]) => `<span class="${c}" style="width:${v}%"></span>`).join("")}</div>
      <div class="vote-key">${vote.map(([c, v, l]) => `<span><i class="${c}"></i>${l} ${v.toFixed(1)}%</span>`).join("")}</div>
      ${stRow("Margin", `${d.rep_pct >= d.dem_pct ? "R" : "D"} +${Math.abs(d.rep_pct - d.dem_pct).toFixed(1)}`, "points between the two parties")}`) +
    `<p class="note pad">Party control: NCSL (today: Oct 2026 table; January 2027: election results, Nov 19, 2026, unofficial). Vote: MIT Election Lab. Shown for context, never scored.</p>`;
}

function tabLand(st) {
  const d = stateData[st];
  const n = (k) => `${fmtInt(d[k])} ${d[k] === 1 ? "county" : "counties"}`;
  return stSec("Climate", `
      ${stRow("Growing season", `${Math.round(d.frost_free_days)} days`, `${Math.round(d.frost_free_min)} to ${Math.round(d.frost_free_max)} across counties · ${rankText("frost_free_days", st, "longest")}`)}
      ${stRow("Rain and snow", `${Math.round(d.precip_in)} in/yr`, `${Math.round(d.precip_min)} to ${Math.round(d.precip_max)} across counties · ${rankText("precip_in", st, "wettest")}`)}
      ${stRow("Sun", `${d.ghi_annual.toFixed(2)} kWh/m²/day`, rankText("ghi_annual", st, "sunniest"))}`) +
    stSec("Land", `
      ${stRow("Land area", `${fmtInt(Math.round(d.land_sqmi))} sq mi`, `${fmtInt(d.n_counties)} counties`)}
      ${stRow("Rural land", `${Math.round(d.pct_land_rural)}%`, "outside metro counties")}
      ${stRow("Public land", d.pct_public_land == null ? "no data" : `${Math.round(d.pct_public_land)}%`,
        d.pct_federal_land == null ? "" : `${Math.round(d.pct_federal_land)}% federal · ${rankText("pct_public_land", st, "most")}`)}`) +
    stSec("Water", `
      ${stRow("On the ocean", n("n_ocean"))}
      ${stRow("On a Great Lake", n("n_great_lake"))}
      ${stRow("With a large lake", n("n_lake"))}
      ${stRow("On a major river", n("n_river"))}`) +
    `<p class="note pad">Climate is averaged by land area, so big counties count for their size.</p>`;
}

const STATE_TAB_BODY = { overview: tabOverview, people: tabPeople, money: tabMoney, politics: tabPolitics, land: tabLand };

function renderStateCard(st) {
  const d = stateData[st], el = $("#details");
  const tab = STATE_TAB_BODY[ui.stateTab] ? ui.stateTab : "overview";
  const keepScroll = el.dataset.kind === "state" ? el.scrollTop : 0;
  el.dataset.kind = "state";
  el.innerHTML = `<div class="insp-head st-head">
      <div class="st-nav">
        <button class="icon-btn sm prev" aria-label="Previous state" title="Previous state (left arrow)">‹</button>
        <h2>${esc(d.name)}</h2>
        <button class="icon-btn sm next" aria-label="Next state" title="Next state (right arrow)">›</button>
        <button class="icon-btn sm close" aria-label="Close">${ICON.x}</button>
      </div>
      <div class="st-sub"><span class="state">State overview · ${fmtInt(d.n_counties)} ${d.n_counties === 1 ? "county" : "counties"}</span>
        <button class="btn sm primary explore-btn">Explore its counties</button></div>
    </div>
    ${stateTiles(st)}
    <div class="st-tabs" role="tablist">${STATE_TABS.map(([id, label]) =>
      `<button role="tab" data-tab="${id}" aria-selected="${id === tab}" class="${id === tab ? "on" : ""}">${label}</button>`).join("")}</div>
    <div class="st-body" role="tabpanel">${STATE_TAB_BODY[tab](st)}</div>`;
  $(".close", el).addEventListener("click", () => selectState(null));
  $(".prev", el).addEventListener("click", () => stepState(-1));
  $(".next", el).addEventListener("click", () => stepState(1));
  $(".explore-btn", el).addEventListener("click", () => exploreState(st));
  $$(".st-tabs button", el).forEach((b) => b.addEventListener("click", () => { ui.stateTab = b.dataset.tab; saveUi(); renderStateCard(st); }));
  $$(".sf-best li[data-geoid]", el).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
  el.hidden = false;
  el.scrollTop = keepScroll;
}


// ---------- compare (up to 4 counties side by side) ----------

function cmpList() { return (ui.cmp || []).filter((g) => counties[g]); }
function cmpHas(g) { return (ui.cmp || []).includes(g); }

/** Add or remove a county; a 5th is refused with a short message. */
function cmpToggle(g) {
  const list = ui.cmp || [];
  const i = list.indexOf(g);
  if (i >= 0) { list.splice(i, 1); cmpMsg = ""; if (map.getSource("counties")) setState(g, { cmp: false }); }
  else if (list.length >= CMP_MAX) {
    cmpMsg = `Compare holds ${CMP_MAX} counties. Remove one first.`;
    clearTimeout(cmpMsgTimer);
    cmpMsgTimer = setTimeout(() => { cmpMsg = ""; refreshCmp(); }, 4500);
  } else { list.push(g); cmpMsg = ""; if (map.getSource("counties")) setState(g, { cmp: true }); }
  ui.cmp = list;
  saveUi();
  refreshCmp();
}

/** The county card's two compare buttons: add/remove, and open the tab once something is picked. */
function syncCmpCard() {
  const b = $("#details .cmp-btn");
  if (!b) return;
  const on = cmpHas(b.dataset.geoid), n = cmpList().length;
  b.classList.toggle("on", on);
  b.classList.toggle("primary", !on);
  b.innerHTML = on ? `${ICON.check} Added to compare` : `${CMP_PLUS} Add to compare`;
  const open = $("#details .cmp-open");
  open.hidden = n === 0;
  open.textContent = `Open compare (${n})`;
}

/** Everything that mirrors the compare list: tab badge, bottom tray, buttons, map outlines, the table. */
function refreshCmp() {
  const list = cmpList();
  const badge = $("#cmp-count");
  badge.hidden = !list.length;
  badge.textContent = list.length;
  if (map.getSource("counties")) for (const g of list) setState(g, { cmp: true });
  $$(".cmp-chk").forEach((b) => {
    const on = cmpHas(b.dataset.geoid);
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    b.innerHTML = on ? ICON.check : CMP_PLUS;
  });
  syncCmpCard();
  const tray = $("#cmp-tray");
  tray.hidden = !list.length || ui.panel === "compare";
  tray.innerHTML = list.length ? `<span class="t-lab">Compare</span>
    <span class="t-chips">${list.map((g) => `<span class="t-chip">${esc(splitName(names[g])[0].replace(/ (County|Parish|Borough|city)$/, ""))}<button type="button" data-rm="${g}" aria-label="Remove ${esc(names[g])}">${ICON.x}</button></span>`).join("")}</span>
    ${cmpMsg ? `<span class="t-msg">${esc(cmpMsg)}</span>` : ""}
    <button type="button" class="btn sm primary" data-open ${list.length < 2 ? "disabled" : ""}>${list.length < 2 ? "Pick 1 more" : `Compare ${list.length}`}</button>` : "";
  if (ui.panel === "compare") renderCompare();
}

$("#cmp-tray").addEventListener("click", (e) => {
  const rm = e.target.closest("[data-rm]");
  if (rm) cmpToggle(rm.dataset.rm);
  else if (e.target.closest("[data-open]")) showPanel("compare");
});

/** Short name for one measure in a multi-measure row; the full name only when two short ones would match. */
function partTag(c, p) {
  const short = (q) => HS.SHORT[q.metric] || q.label.split(/[,(]/)[0].trim();
  if (c.parts.filter((q) => short(q) === short(p)).length < 2) return short(p);
  const qual = p.label.split(/[,(]/).slice(1).join(" ").replace(/[()]/g, " ").trim().split(/\s+/).slice(0, 2).join(" ");
  return qual ? `${short(p)} (${qual})` : p.label;
}
const CMP_LEVEL = { low: "Low", med: "Med", high: "High", must: "Required" };

function renderCompare() {
  const el = $("#cmp-body");
  const list = cmpList();
  if (!list.length) {
    el.innerHTML = `<div class="cmp-empty"><b>Nothing to compare yet</b>
      <p>Open a county and press <b>Add to compare</b>, or tick the <b>+</b> next to counties in Results. Pick 2 to ${CMP_MAX}.</p>
      <button type="button" class="btn primary" data-go="rank">Go to Results</button></div>`;
    $("[data-go]", el).addEventListener("click", () => showPanel("rank"));
    return;
  }
  const cols = list.map((g) => ({ g, r: results[g], county: counties[g], nm: splitName(names[g]) }));
  const only = !!ui.cmpDiff;
  // The best value in a row gets a highlight, but only when the counties actually differ.
  const bestOf = (vals) => {
    const v = vals.filter((x) => x !== null && x !== undefined);
    return v.length > 1 && Math.max(...v) > Math.min(...v) ? Math.max(...v) : null;
  };
  const cell = (inner, best, cls = "") => `<div class="cc ${best ? "best " : ""}${cls}">${inner}</div>`;
  const row = (label, cells, cls = "") => `<div class="cg ${cls}">${label}${cells.join("")}</div>`;

  const totals = cols.map(({ r }) => r.total);
  const bt = bestOf(totals);
  const summary = [
    row(`<div class="cc lab"><b>Match score</b><small>out of 100</small></div>`,
      cols.map(({ r }) => cell(r.total === null ? `<span class="muted">not enough data</span>` : mapBadge(r.total), bt !== null && r.total === bt)), "sum"),
    row(`<div class="cc lab"><b>Rank</b></div>`,
      cols.map(({ g, r }) => cell(r.passes && ranks[g] ? `#${fmtInt(ranks[g])}<small> of ${fmtInt(ranked.length)}</small>` : `<span class="muted">Not ranked</span>`, false))),
    row(`<div class="cc lab"><b>Your filters</b></div>`,
      cols.map(({ g, r }) => { const m = missList(g); return cell(r.passes ? `<span class="tag pass">Pass all</span>`
        : m.length ? `<span class="tag fail">Misses ${m.length}</span><small>${esc(m.slice(0, 2).map((x) => x.label).join(", "))}${m.length > 2 ? "…" : ""}</small>`
        : `<span class="tag fail">Filtered out</span>`, false); })),
  ].join("");

  const sections = HS.THEMES.filter((t) => t.id !== "location").map((t) => {
    const crits = settings.criteria.filter((c) => c.theme === t.id && !c.filterOnly)
      .sort((a, b) => Number(HS.isPreferred(b)) - Number(HS.isPreferred(a)));
    const rows = crits.map((c) => {
      // One line per measure; yes/no measures use the map legend's words ("No state income tax").
      const lines = cols.map(({ county }) => c.parts.map((p) => {
        const v = county.raw[p.metric];
        const val = p.categorical && p.mode === "bool" && v !== null && v !== undefined
          ? (p.categories || ["No state income tax", "Has a state income tax"])[v ? 1 : 0] : fmtValue(p, v);
        return (c.parts.length > 1 ? `${partTag(c, p)}: ` : "") + val;
      }));
      const texts = lines.map((l) => l.join(" | "));
      if (only && texts.every((x) => x === texts[0])) return "";
      const subs = cols.map(({ r }) => r.subs[c.id]);
      const best = bestOf(subs);
      const on = HS.isPreferred(c);
      const lab = `<div class="cc lab"><b>${esc(c.label)}</b>${on ? `<small class="lv">${CMP_LEVEL[HS.levelOf(c)] || ""} priority</small>` : ""}</div>`;
      return row(lab, cols.map((_, i) => {
        const s = subs[i];
        const bar = s === null || s === undefined ? "" : `<span class="cbar"><i style="width:${s}%;background:${scoreColors(s)[0]}"></i></span>`;
        return cell(`<span class="cv">${lines[i].map((t) => `<span class="ln">${esc(t)}</span>`).join("")}</span>${bar}`, best !== null && s === best, on ? "" : "dim");
      }), on ? "" : "off");
    }).filter(Boolean);
    if (!rows.length) return "";
    const closed = ui.cmpClosed?.[t.id];
    return `<details class="cmp-sec th" data-theme="${t.id}" ${closed ? "" : "open"}><summary>${esc(t.label)}<span>${rows.length} ${rows.length === 1 ? "row" : "rows"}</span></summary>${rows.join("")}</details>`;
  }).join("");

  el.innerHTML = `<div class="cmp-bar">
      <label class="cmp-diff"><input type="checkbox" id="cmp-diff" ${only ? "checked" : ""}> Show only differences</label>
      <span class="cmp-bar-btns"><button type="button" class="btn sm" id="cmp-share">Copy link</button><button type="button" class="btn sm" id="cmp-clear">Clear all</button></span></div>
    ${cmpMsg ? `<div class="cmp-note">${esc(cmpMsg)}</div>` : ""}
    ${list.length < 2 ? `<div class="cmp-note">Add at least one more county to compare.</div>` : ""}
    <div class="cmp-scroll"><div class="cmp-grid" style="--n:${cols.length}">
      <div class="cg cmp-head"><div class="cc lab"></div>${cols.map(({ g, nm }) => `<div class="cc hd">
        <button type="button" class="x" data-rm="${g}" aria-label="Remove ${esc(names[g])}">${ICON.x}</button>
        <button type="button" class="nm" data-zoom="${g}" title="Show on the map">${esc(nm[0])}<small>${esc(nm[1])}</small></button></div>`).join("")}</div>
      ${summary}${sections}</div></div>
    <p class="cmp-key">Purple outline on the map = counties in this comparison. Highlighted cell = best of the group for that row. The bar is each county's 0-100 score for that criterion (full bar is best); priorities you turned on come first in each group, others are dimmed.</p>`;
  $("#cmp-diff", el).addEventListener("change", (e) => { ui.cmpDiff = e.target.checked; saveUi(); renderCompare(); });
  $("#cmp-share", el).addEventListener("click", copyShare);
  $("#cmp-clear", el).addEventListener("click", () => { for (const g of ui.cmp || []) if (map.getSource("counties")) setState(g, { cmp: false }); ui.cmp = []; saveUi(); refreshCmp(); });
  $$("[data-rm]", el).forEach((b) => b.addEventListener("click", () => cmpToggle(b.dataset.rm)));
  $$("[data-zoom]", el).forEach((b) => b.addEventListener("click", () => zoomTo(b.dataset.zoom)));
  $$("details.cmp-sec", el).forEach((d) => d.addEventListener("toggle", () => {
    ui.cmpClosed = ui.cmpClosed || {};
    if (d.open) delete ui.cmpClosed[d.dataset.theme]; else ui.cmpClosed[d.dataset.theme] = true;
    saveUi();
  }));
}

// ---------- county inspector ----------

function zoomTo(g) {
  const pad = window.innerWidth > 820 ? { top: 80, bottom: 80, left: 80, right: 460 } : 40;
  // Close enough to read town names; small counties stop just short of the auto-satellite zoom.
  map.fitBounds(bboxes[g], { padding: pad, maxZoom: 9.5 });
  select(g);
}

/** Fly into a county close enough for aerial photos (turning satellite on if it was off). */
function satelliteView(g) {
  if (satStart() === null) { ui.basemap = "auto"; saveUi(); $("#basemap").value = "auto"; applyBasemap(); }
  const pad = window.innerWidth > 820 ? { top: 80, bottom: 80, left: 80, right: 460 } : 40;
  const [[w, s], [e, n]] = bboxes[g];
  const fit = map.cameraForBounds(bboxes[g], { padding: pad }).zoom;
  // padding keeps the county's middle in the open part of the map, not under the inspector.
  map.flyTo({ center: [(w + e) / 2, (s + n) / 2], zoom: Math.max(fit, satStart() + 0.75), padding: pad });
}

function select(geoid) {
  if (geoid) endFirstRun();
  if (geoid && selectedState) clearState();
  if (selectedId && map.getSource("counties")) setState(selectedId, { selected: false });
  selectedId = geoid;
  if (geoid) setState(geoid, { selected: true });
  renderDetails(geoid);
  $$("#top-list li").forEach((li) => li.classList.toggle("sel", li.dataset.geoid === geoid));
}

function ring(score) {
  const r = 27, c = 2 * Math.PI * r, s = score ?? 0;
  const [color] = scoreColors(score);
  return `<svg class="ring" viewBox="0 0 64 64" aria-hidden="true">
    <circle class="track" cx="32" cy="32" r="${r}" fill="none" stroke-width="6"/>
    <circle cx="32" cy="32" r="${r}" fill="none" stroke="${color}" stroke-width="6" stroke-linecap="round"
      stroke-dasharray="${(c * s) / 100} ${c}" transform="rotate(-90 32 32)"/>
    <text x="32" y="38" text-anchor="middle">${score === null ? "–" : Math.round(score)}</text></svg>`;
}

/** Card header: what this county is best and worst at for YOU (same rule as the Results rows). */
function highlightsHtml(r) {
  if (r.total === null) return "";
  const ex = HS.explain(settings, r);
  const ups = ex.filter((e) => e.sub >= HS.STRONG).slice(0, 3).map((e) => `<span class="chip up">${esc(e.crit.label)}</span>`);
  const downs = ex.filter((e) => e.sub <= HS.WEAK).sort((a, b) => a.delta - b.delta).slice(0, 2).map((e) => `<span class="chip down">${esc(e.crit.weakLabel || e.crit.label)}</span>`);
  if (!ups.length && !downs.length) return "";
  return `<div class="insp-hl">${ups.join("")}${downs.join("")}</div>`;
}

/** Card banner: what this county misses, on every tab, so a high score never hides a failed filter. */
function missBannerHtml(geoid) {
  if (results[geoid].passes) return "";
  const miss = missList(geoid);
  if (!miss.length) return "";
  return `<div class="miss-banner"><b>Misses ${miss.length === 1 ? "1 filter" : `${miss.length} filters`}</b>
    ${miss.slice(0, 3).map((m) => `<div>${esc(m.label)}: ${esc(m.text)}</div>`).join("")}
    ${miss.length > 3 ? `<div class="muted">and ${miss.length - 3} more, see the Match tab</div>` : ""}</div>`;
}

function renderDetails(geoid) {
  const el = $("#details");
  if (!geoid) { el.hidden = true; return; }
  const county = counties[geoid], r = results[geoid];
  const [cname, st] = splitName(names[geoid]);
  // A county that misses filters says so once, in the red "Misses" box below, not here as well.
  const status = r.passes
    ? `<span class="status ok">${ICON.check} Passes every filter</span>`
    : missList(geoid).length ? ""
    : `<span class="status bad">${ICON.ban} Filtered out</span>`;
  const meta = r.total === null ? `<b>Not enough data</b><span class="muted small">${r.nScores} of ${r.needed} scores needed</span>`
    : `<b>${r.passes ? `#${fmtInt(ranks[geoid])} of ${fmtInt(ranked.length)}` : "Not ranked"}</b><span class="muted small">match score out of 100</span>`;

  el.dataset.kind = "county";
  el.classList.toggle("wide", !!ui.cardWide);
  const tab = ["overview", "match", "data"].includes(ui.cardTab) ? ui.cardTab : "overview";
  el.innerHTML = `<div class="insp-head">
      <div class="insp-tools">
        ${r.passes ? `<button class="icon-btn sm nav-prev" aria-label="Previous match" title="Previous match (up the list)">${ICON.chev}</button><button class="icon-btn sm nav-next" aria-label="Next match" title="Next match (down the list)">${ICON.chev}</button>` : ""}
        <button class="icon-btn sm expand" aria-label="${ui.cardWide ? "Collapse" : "Expand"}" title="${ui.cardWide ? "Collapse (Esc)" : "Expand"}">${ui.cardWide ? ICON.collapse : ICON.expand}</button>
        <button class="icon-btn sm close" aria-label="Close">${ICON.x}</button></div>
      <h2>${esc(cname)}</h2><div class="state">${esc(st)}</div>
      <div class="insp-actions"><button class="btn sm cmp-btn" data-geoid="${geoid}"></button>
        <button class="btn sm cmp-open" hidden></button>
        <button class="btn sm zoom-btn">Zoom to county</button>
        <button class="btn sm sat-btn">Satellite view</button>
        ${stateData?.[st] ? `<button class="btn sm state-btn">${esc(stateData[st].name)} overview</button>` : ""}</div>
      <div class="insp-score">${ring(r.total)}<div class="meta">${meta}${status}</div></div>
      ${highlightsHtml(r)}
      ${missBannerHtml(geoid)}
      <div class="seg card-tabs" role="tablist">
        <button role="tab" data-tab="overview" class="${tab === "overview" ? "on" : ""}">Overview</button>
        <button role="tab" data-tab="match" class="${tab === "match" ? "on" : ""}">Match</button>
        <button role="tab" data-tab="data" class="${tab === "data" ? "on" : ""}">All data</button></div>
    </div>
    <div class="insp-body" data-tab="${tab}">
      <div class="col col-over">${overviewHtml(geoid, county)}</div>
      <div class="col col-match">${reqStatusHtml(geoid)}${matchHtml(county, r)}</div>
      <div class="col col-data">${allDataHtml(county, st)}</div>
    </div>`;
  $(".close", el).addEventListener("click", () => select(null));
  $(".cmp-btn", el).addEventListener("click", () => cmpToggle(geoid));
  $(".cmp-open", el).addEventListener("click", () => showPanel("compare"));
  syncCmpCard();
  $(".expand", el).addEventListener("click", () => setCardWide(!ui.cardWide));
  // Step through the matches in list order (the state-limited list when one is chosen).
  const step = (d) => {
    const list = visibleRanked().some(([g]) => g === geoid) ? visibleRanked() : ranked;
    const i = list.findIndex(([g]) => g === geoid);
    const next = list[(i + d + list.length) % list.length];
    if (next) zoomTo(next[0]);
  };
  $(".nav-prev", el)?.addEventListener("click", () => step(-1));
  $(".nav-next", el)?.addEventListener("click", () => step(1));
  $(".zoom-btn", el).addEventListener("click", () => zoomTo(geoid));
  $(".sat-btn", el).addEventListener("click", () => satelliteView(geoid));
  $(".state-btn", el)?.addEventListener("click", () => { select(null); selectState(st); });
  $$(".card-tabs button", el).forEach((b) => b.addEventListener("click", () => {
    ui.cardTab = b.dataset.tab; saveUi();
    $$(".card-tabs button", el).forEach((x) => x.classList.toggle("on", x === b));
    $(".insp-body", el).dataset.tab = b.dataset.tab;
  }));
  $$(".m-head", el).forEach((b) => b.addEventListener("click", () => {
    const row = b.closest(".m-row");
    row.classList.toggle("open");
    b.setAttribute("aria-expanded", row.classList.contains("open"));
  }));
  el.hidden = false;
}

function setCardWide(on) {
  ui.cardWide = on; saveUi();
  if (selectedId) {
    const top = $("#details .insp-body")?.parentElement.scrollTop || 0;
    renderDetails(selectedId);
    $("#details").scrollTop = top;
  }
}

// ---------- county card helpers ----------

// ---------- county overview: facts, stand-outs, bio ----------

/**
 * bios.json (pipeline/sources/wiki.py) holds, per county, facts from structured sources
 * (Census population and towns, Wikidata seat/founding/namesake) and up to 2 sentences per
 * labeled section picked from the county's Wikipedia article (CC BY-SA 4.0). It is a few MB, so
 * it loads the first time a county card opens instead of with the map.
 */
let bios = null, biosLoading = false;
function ensureBios() {
  if (bios || biosLoading) return;
  biosLoading = true;
  fetch("data/bios.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
    .then((b) => { bios = b; if (selectedId && !$("#details").hidden && $("#details").dataset.kind === "county") renderDetails(selectedId); });
}

/** Measures where landing in the national top or bottom 5% says something; [metric, high, low, tone high, tone low]. */
const STANDOUT = [
  ["ghi_annual", "Sunny", "Cloudy", "warm", "cool"], ["frost_free_days", "Long growing season", "Short growing season", "green", "cool"],
  ["precip_in", "Wet", "Dry", "cool", "warm"], ["july_high_f", "Hot summers", "Cool summers", "warm", "cool"],
  ["jan_low_f", "Mild winters", "Cold winters", "warm", "cool"], ["july_dewpoint_f", "Humid summers", "Dry summers", "warm", "neutral"],
  ["density_per_sqmi", "Densely populated", "Sparsely populated", "neutral", "neutral"],
  ["pop_change_pct", "Fast-growing", "Shrinking", "green", "warm"], ["home_value_now", "Expensive homes", "Inexpensive homes", "warm", "green"],
  ["median_age", "Older population", "Younger population", "neutral", "neutral"], ["median_income", "High incomes", "Low incomes", "green", "warm"],
  ["pct_bachelors", "Many college graduates", null, "neutral"], ["pct_public_land", "Lots of public land", null, "green"],
  ["relief_m", "Rugged terrain", "Flat terrain", "neutral", "neutral"], ["pm25_sat", "Hazy air", "Clean air", "warm", "green"],
  ["small_farms_per_1k", "Many small farms", null, "green"], ["pct_water", "Lots of water", null, "cool"],
];

/** Up to 4 chips for the county's most extreme national percentiles, plus its named water. */
function standoutHtml(county) {
  const hits = [];
  for (const [m, hi, lo, th, tl] of STANDOUT) {
    const p = county.pct?.[m];
    if (p === null || p === undefined) continue;
    if (p >= 95 && hi) hits.push([100 - p, hi, `top ${Math.max(1, Math.round(100 - p))}%`, th]);
    else if (p <= 5 && lo) hits.push([p, lo, `bottom ${Math.max(1, Math.round(p))}%`, tl]);
  }
  const water = ["ocean_name", "great_lake_name", "lake_name", "river_name"].map((f) => county.raw[f]).filter(Boolean);
  const chips = hits.sort((a, b) => a[0] - b[0]).slice(0, 4).map(([, t, rank, tone]) => `<span class="so ${tone}">${esc(t)}<small>${rank}</small></span>`);
  if (water.length) chips.push(`<span class="so cool">${ICON.wave}On ${esc(water.slice(0, 2).join(" and "))}</span>`);
  return chips.length ? `<div class="standout">${chips.join("")}</div>` : "";
}

/** 44 -> "44 min", 135 -> "2 h 15 min". */
const fmtDuration = (m) => (m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)} h${Math.round(m % 60) ? ` ${Math.round(m % 60)} min` : ""}`);

const BIO_SECTIONS = [["known", "Known for", "star"], ["history", "History", "clock"], ["economy", "Economy", "work"], ["land", "Land and water", "mount"]];

/**
 * "Look around" links: plain outbound links, no embeds, no API keys. They send the other
 * site only a place name or a point. Street View opens in the county's biggest town (Census
 * Gazetteer point), because a county's middle is often a field with no imagery; counties with no
 * Census town fall back to the middle. Photos are offered for the county and for its biggest town,
 * since a small county's own name may find little.
 */
function lookAroundHtml(geoid, county, b) {
  const bb = bboxes[geoid];
  if (!bb) return "";
  const ll = (la, ln) => `${(+la).toFixed(5)},${(+ln).toFixed(5)}`;
  const mid = ll((bb[0][1] + bb[1][1]) / 2, (bb[0][0] + bb[1][0]) / 2);
  const q = encodeURIComponent(b?.title || county.name);
  // Maps shows the county's outline when searched by its full name ("Rutherford County, Tennessee");
  // short titles like "Manhattan" use the Census name ("New York County, NY") instead.
  const gq = encodeURIComponent(b?.title?.includes(",") ? b.title : county.name);
  const big = (b?.facts?.towns || [])[0];
  const st = /, ([A-Z]{2})$/.exec(county.name)?.[1] || "";
  const hasPt = big && big[2] !== null && big[2] !== undefined;
  const links = [
    ["Google Maps", `https://www.google.com/maps/search/?api=1&query=${gq}`],
    [big ? `Street View in ${big[0]}` : "Street View", `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${hasPt ? ll(big[2], big[3]) : mid}`],
    ["County photos", `https://www.google.com/search?tbm=isch&q=${q}`],
    ...(big ? [[`Photos of ${big[0]}`, `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(`${big[0]}, ${st}`)}`]] : []),
  ];
  return `<div class="ov-look"><span class="lbl">Look around</span>
    ${links.map(([t, u]) => `<a class="look" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(t)}</a>`).join("")}</div>`;
}

function overviewHtml(geoid, county) {
  ensureBios();
  const b = bios?.[geoid];
  const stand = standoutHtml(county);
  if (!bios) return `<div class="ov">${stand}<p class="muted small">Loading county overview...</p></div>`;
  if (!b) return `<div class="ov">${stand}<p class="muted small">No overview for this county yet.</p></div>`;
  const f = b.facts || {};
  const tile = (label, value, sub = "") => `<div class="ov-tile"><span class="lbl">${label}</span><b>${value ?? "–"}</b>${sub ? `<span class="sub">${sub}</span>` : ""}</div>`;
  const change = f.pop_change === null || f.pop_change === undefined ? ""
    : `<span class="${f.pop_change >= 0 ? "up" : "down"}">${f.pop_change >= 0 ? "+" : "−"}${Math.abs(f.pop_change).toFixed(1)}%</span> since 2020`;
  const towns = f.towns || [];
  const [big, ...rest] = towns;
  const bigTile = big ? tile("Biggest town", esc(big[0]),
    `${fmtInt(big[1])} people${f.pop ? ` · ${Math.round((big[1] / f.pop) * 100)}% of the county` : ""}`) : tile("Biggest town", null);
  // Nearest city of 250k+ by road (drive-time data); "in the county" when it is the county's own city.
  const city = county.raw.city_250k, mins = county.raw.drive_min_250k;
  const cityTile = city ? tile("Nearest major city", esc(city.replace(/, [A-Z]{2}$/, "")),
    mins !== null && mins !== undefined ? (mins < 12 ? "250k+ people · in or next to the county" : `250k+ people · ${fmtDuration(mins)} drive`) : "250k+ people") : "";
  const maxTown = Math.max(1, ...rest.map((t) => t[1]));
  const others = rest.length ? `<div class="ov-tile wide"><span class="lbl">Other towns</span>
      ${rest.map(([n, p]) => `<div class="town"><span>${esc(n)}</span><span class="bar"><i style="width:${Math.max(3, (p / maxTown) * 100)}%"></i></span><span class="num">${fmtInt(p)}</span></div>`).join("")}</div>` : "";
  const secs = BIO_SECTIONS.filter(([k]) => b.sections?.[k]?.length).map(([k, label, icon]) => `<section class="ov-sec ${k}">
      <h4>${ICON[icon]}${label}</h4><p>${esc(b.sections[k].join(" "))}</p></section>`).join("");
  const link = b.title ? `https://en.wikipedia.org/wiki/${encodeURIComponent(b.title.replace(/ /g, "_"))}` : "";
  return `<div class="ov">${stand}
    <div class="ov-facts">
      ${tile("Population", f.pop ? fmtInt(f.pop) : null, change)}
      ${bigTile}
      ${tile("County seat", f.seat ? esc(f.seat) : null)}
      ${cityTile || tile("Founded", f.founded)}
      ${cityTile ? tile("Founded", f.founded) : ""}
      ${tile("Named for", f.named ? esc(f.named) : null)}
      ${others}
    </div>
    ${lookAroundHtml(geoid, county, b)}
    ${secs || `<p class="muted small">Wikipedia's article on this county has little beyond the facts above.</p>`}
    <div class="muted small ov-src">Population and towns: Census Bureau 2025 estimates. Nearest city: OpenStreetMap drive times. Seat, founding and namesake: Wikidata.
      ${b.title ? `Text: sentences selected from Wikipedia, <a href="${link}" target="_blank" rel="noopener">${esc(b.title)}</a>${b.seat_title
        ? ` and <a href="https://en.wikipedia.org/wiki/${encodeURIComponent(b.seat_title.replace(/ /g, "_"))}" target="_blank" rel="noopener">${esc(b.seat_title)}</a> ("It" or "The city" replaced by the city's name)` : ""}
      (<a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>).` : ""}</div>
  </div>`;
}

/** National median of a metric over all counties (cached; numbers only). */
const medianCache = {};
function usMedian(metric) {
  if (metric in medianCache) return medianCache[metric];
  const vals = Object.values(counties).map((c) => c.raw[metric]).filter((v) => typeof v === "number").sort((a, b) => a - b);
  medianCache[metric] = vals.length ? vals[Math.floor(vals.length / 2)] : null;
  return medianCache[metric];
}

/** Plain position among counties: "higher than 72% of counties" or "lower than 99% of counties". */
function cmpText(part, county) {
  const p = county.pct?.[part.metric];
  if (p === null || p === undefined || part.mode === "bool" || part.categorical) return "";
  const n = (x) => Math.max(1, Math.min(99, Math.round(x)));
  return p >= 50 ? `higher than ${n(p)}% of counties` : `lower than ${n(100 - p)}% of counties`;
}

/** How a part counts toward its criterion: "counts double", "reference only", or "". */
function mixText(crit, part) {
  if (crit.parts.length < 2) return "";
  if (!part.mix) return "reference only, not scored";
  const total = crit.parts.reduce((a, p) => a + (p.mix || 0), 0);
  return `${Math.round((100 * part.mix) / total)}% of this criterion`;
}

/**
 * Match tab: every criterion in one list. Scored ones first, by how much they move the
 * match score; then the ones that are off, greyed, with their values. A row shows weight and
 * share of the score, its 0-100 score with an "average county" mark at 50, the points it adds
 * or takes away, and labeled values; clicking it opens per-measure detail.
 */
function matchHtml(county, r) {
  const deltas = Object.fromEntries(HS.explain(settings, r).map((e) => [e.crit.id, e.delta]));
  const shares = HS.shares(settings);
  const crits = settings.criteria.filter((c) => !c.filterOnly);
  const scored = crits.filter((c) => HS.isPreferred(c)).sort((a, b) => Math.abs(deltas[b.id] ?? 0) - Math.abs(deltas[a.id] ?? 0));
  const off = crits.filter((c) => !HS.isPreferred(c));
  const levelName = { off: "Off", low: "Low", med: "Med", high: "High", must: "Required" };

  const row = (c) => {
    const s = r.subs[c.id], d = deltas[c.id];
    const on = HS.isPreferred(c);
    const [bg] = scoreColors(s);
    const weight = on ? `${levelName[HS.levelOf(c)]} · ${fmtPct(shares[c.id])} of score` : "Not scored";
    const delta = on ? (d === undefined ? `<span class="m-delta">no data</span>`
      : `<span class="m-delta ${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : "−"}${Math.abs(d).toFixed(1)}</span>`) : "";
    const vals = c.parts.map((p) => (c.parts.length > 1 && HS.SHORT[p.metric] ? `${HS.SHORT[p.metric]} ` : "") + fmtValue(p, county.raw[p.metric])).join(" · ");
    const main = c.parts.find((p) => p.mix) || c.parts[0];
    const cmp = cmpText(main, county);
    const sized = c.parts.find((p) => p.sizeOptions);
    const extra = sized ? (county.raw[sized.metric.replace("drive_min_", "city_")] ? `to ${county.raw[sized.metric.replace("drive_min_", "city_")]}` : "")
      : (c.extra || []).map((x) => county.raw[x.field]).filter((x) => x !== null && x !== undefined && typeof x !== "number").join(" · ");
    const reqs = c.parts.map((p, i) => [p, HS.reqKey(c, i)]).filter(([p]) => HS.isActive(p));
    const detail = `<table class="m-parts"><colgroup><col class="c1"><col class="c2"><col class="c3"><col class="c4"></colgroup><thead><tr><th>Measure</th><th>County</th><th>Median</th><th>Pctile</th></tr></thead><tbody>
      ${c.parts.map((p) => {
        const pc = county.pct?.[p.metric];
        const med = usMedian(p.metric);
        const how = [p.mode === "band" ? HS.describePart(p) : p.mode === "higher" ? "more is better" : p.mode === "lower" ? "less is better"
          : p.mode === "bool" ? (p.good === false ? "better without" : "better with") : "", mixText(c, p)].filter(Boolean).join(" · ");
        return `<tr><td>${esc(p.label)}${how ? `<div class="muted small">${esc(how)}</div>` : ""}</td>
          <td class="num">${valHtml(p, county.raw[p.metric])}</td>
          <td class="num muted">${med === null || p.mode === "bool" ? "–" : valHtml(p, med)}</td>
          <td class="num">${pc === null || pc === undefined || p.mode === "bool" ? "–" : pctBar(pc)}</td></tr>`;
      }).join("")}</tbody></table>
      ${reqs.map(([p, key]) => `<div class="m-req">${r.fails.includes(key) ? `<span class="tag fail">Fails</span>` : r.unknown.includes(key) ? `<span class="tag unk">No data</span>` : `<span class="tag pass">Pass</span>`}
        <span>Filter: ${esc(HS.describeRequire(p).replace(/^Must be: /, ""))}</span></div>`).join("")}
      <p class="m-help">${esc(c.help || "")}</p>`;
    return `<div class="m-row ${on ? "" : "off"}">
      <button class="m-head" aria-expanded="false">
        <span class="m-name">${esc(c.label)}${ICON.chev}</span><span class="m-weight">${weight}</span>${delta}</button>
      <div class="m-score"><span class="m-track"><span class="fill" style="width:${s === null ? 0 : s}%;background:${bg}"></span><span class="mid"></span></span>
        <b>${s === null ? "–" : Math.round(s)}</b></div>
      <div class="m-vals">${esc(vals)}${extra ? ` · ${esc(extra)}` : ""}${cmp ? `<span class="m-cmp"> · ${esc(cmp)}</span>` : ""}</div>
      <div class="m-detail">${detail}</div></div>`;
  };
  const why = r.total === null ? "" : `<p class="note">Every county starts at 50, an average county. Each preference moves it up or down by how far its own score (0-100, the bar) is from 50, times its share of the score. The points add up to ${r.total.toFixed(1)}. Click a row for each measure, the U.S. median, and the source.</p>`;
  return `<div class="insp-sec"><h3>How it matches</h3>${why}${scored.map(row).join("") || `<p class="note">No preferences on.</p>`}</div>
    ${off.length ? `<div class="insp-sec"><h3>Not in your score (${off.length})</h3>
      <p class="note">Turned off in your preferences; shown for reference.</p>${off.map(row).join("")}</div>` : ""}`;
}

/** A small percentile bar with its label ("72nd"). */
function pctBar(pc) {
  return `<span class="pct"><span class="pct-track"><span style="width:${pc}%"></span></span>${ordinal(Math.round(pc))}</span>`;
}

/** Numbers that belong to no criterion part, with labels (All data tab). */
const DATA_EXTRAS = [
  { theme: "access", label: "Nearest 10k+ town (straight line)", fields: ["nearest_town", "miles_to_town"], fmt: (t, m) => (t ? `${t}, ${fmtNum(Math.round(m))} mi` : null) },
  { theme: "land", label: "Land area", metric: "land_area_sqmi", unit: "sq mi", digits: 0 },
  // climate and air are averaged where people live; these are the whole-county averages.
  { theme: "climate", label: "Frost-free days, whole-county average", metric: "frost_free_days_area", unit: "days", digits: 0 },
  { theme: "climate", label: "Annual precipitation, whole-county average", metric: "precip_in_area", unit: "in", digits: 1 },
  { theme: "climate", label: "July average high, whole-county average", metric: "july_high_f_area", unit: "°F", digits: 0 },
  { theme: "climate", label: "July dew point, whole-county average", metric: "july_dewpoint_f_area", unit: "°F", digits: 0 },
  { theme: "climate", label: "January average low, whole-county average", metric: "jan_low_f_area", unit: "°F", digits: 0 },
  { theme: "climate", label: "Annual sun, whole-county average", metric: "ghi_annual_area", unit: "kWh/m²/day", digits: 2 },
  { theme: "environment", label: "PM2.5 satellite, whole-county average", metric: "pm25_sat_area", unit: "µg/m³", digits: 1 },
  { theme: "land", label: "All public land, any access (share of county)", metric: "pct_public_land", unit: "%", digits: 1 },
  { theme: "safety", label: "Population covered by crime reporting", metric: "crime_coverage_pct", unit: "%", digits: 0 },
  { theme: "cost", label: "Home value source", fields: ["home_value_src"], fmt: (x) => x },
  { theme: "water", label: "Named water nearby", fields: ["ocean_name", "great_lake_name", "lake_name", "river_name"],
    fmt: (...xs) => xs.filter(Boolean).join(" · ") || "none" },
];

/**
 * All data tab: every number we have for the county, grouped like the Preferences panel,
 * each with the U.S. median and its national percentile. Includes measures not used in any
 * score (reference parts, drive times to every city size, land area, data coverage).
 */
function allDataHtml(county, st) {
  const line = (label, val, part, note = "") => {
    const pc = part ? county.pct?.[part.metric] : null;
    const med = part && part.mode !== "bool" ? usMedian(part.metric) : null;
    return `<tr><td>${esc(label)}${note ? `<div class="muted small">${esc(note)}</div>` : ""}</td><td class="num">${val}</td>
      <td class="num muted">${med === null ? "–" : valHtml(part, med)}</td>
      <td class="num">${pc === null || pc === undefined || part.mode === "bool" ? "–" : pctBar(pc)}</td></tr>`;
  };
  const groups = HS.THEMES.filter((t) => t.id !== "location").map((t) => {
    const rows = [];
    for (const c of settings.criteria.filter((x) => x.theme === t.id && !x.filterOnly)) {
      for (const p of c.parts) {
        if (p.sizeOptions) {   // drive time: every city size, with the city's name
          for (const [m, size] of Object.entries(p.sizeOptions)) {
            const city = county.raw[m.replace("drive_min_", "city_")];
            rows.push(line(`Drive to the nearest ${size} city`, valHtml(p, county.raw[m]), { ...p, metric: m }, city || ""));
          }
          continue;
        }
        rows.push(line(c.parts.length > 1 ? `${c.label}: ${p.label}` : p.label, valHtml(p, county.raw[p.metric]), p,
          (c.extra || []).filter((x) => p === c.parts[0] && typeof county.raw[x.field] === "string").map((x) => `${x.label}: ${county.raw[x.field]}`).join(" · ")));
      }
    }
    for (const x of DATA_EXTRAS.filter((d) => d.theme === t.id)) {
      if (x.metric) rows.push(line(x.label, valHtml(x, county.raw[x.metric]), x));
      else { const v = x.fmt(...x.fields.map((f) => county.raw[f])); if (v) rows.push(line(x.label, esc(v), null)); }
    }
    if (t.id === "people") for (const l of HS.INFO_LAYERS) for (const p of l.parts) rows.push(line(`${p.label} (race/ethnicity)`, valHtml(p, county.raw[p.metric]), p));
    return rows.length ? `<tbody><tr class="grp"><th colspan="4">${esc(t.label)}</th></tr>${rows.join("")}</tbody>` : "";
  }).join("");
  return `<div class="insp-sec"><h3>All data</h3>
    <p class="note">Every measure we have for this county, scored or not. Median: the middle of all 3,109 counties. Pctile: share of counties with a lower value (higher is not always better).</p>
    <table class="data-table"><colgroup><col class="c1"><col class="c2"><col class="c3"><col class="c4"></colgroup><thead><tr><th>Measure</th><th>County</th><th>Median</th><th>Pctile</th></tr></thead>${groups}</table></div>`;
}

/** Every active must-have for this county: passes, fails (by how much), or can't check. */
function reqStatusHtml(geoid) {
  if (!analysis.reqs.length) return "";
  const r = results[geoid];
  const rows = analysis.reqs.map((q) => {
    const status = r.fails.includes(q.key) ? `<span class="tag fail" title="${esc(missText(q.part, counties[geoid]))}">Fails</span>`
      : r.unknown.includes(q.key) ? `<span class="tag unk">No data</span>` : `<span class="tag pass">Pass</span>`;
    const detail = r.fails.includes(q.key) ? `<div class="muted small">${esc(missText(q.part, counties[geoid]))}</div>` : "";
    return `<div class="req-row"><span>${esc(HS.describeRequire(q.part))}${detail}</span>${status}</div>`;
  }).join("");
  return `<div class="insp-sec"><h3>Your filters</h3>${rows}</div>`;
}

// ---------- "Describe what you want" search ----------

let lastQuery = null;   // { text, actions, unmatched, chips } while the current settings come from a search

/** Rebuild settings from the search's actions (all of them, or minus the ones the user removed). */
function applySearch() {
  const { settings: next, chips } = HS.applyQuery(lastQuery.actions, settings);
  settings = next;
  lastQuery.chips = chips;
  view = null;
  mustSignature = null;
  buildCriteriaUI();
  syncModeControls();
  showPanel("criteria");
  schedule();
  renderUnderstood();
}

/** "Here's what I understood": removable chips, and any words the search didn't recognize. */
function renderUnderstood() {
  const el = $("#understood");
  if (!lastQuery) { el.innerHTML = ""; return; }
  const chips = lastQuery.chips || [];
  const chipText = (t) => t.replace(/^must-have: /, "Filter: ").replace(/, must-have: /, " + filter: ")
    .replace(/^Filter: Must be: /, "Filter: ").replace(/: nice to have (\d+)/, (m, n) => ` · preference ${n}/10`);
  el.innerHTML = `<div class="understood">
    <div class="u-head">${ICON.spark}<span>${chips.length ? "Here's what I understood" : "I couldn't match anything"}</span>
      <button class="btn ghost sm" id="u-clear" title="Hide this box. Filters and priorities stay as they are.">Hide</button></div>
    ${chips.length ? `<div class="chips">${chips.map((c, i) => `<span class="chip ${/must-have/.test(c.text) ? "must" : ""}" title="From &quot;${esc(c.phrase)}&quot;">
        ${esc(chipText(c.text))}
        <button type="button" class="cx" data-i="${i}" aria-label="Undo this">${ICON.x}</button></span>`).join("")}</div>`
      : `<div class="miss">Try words like sunny, good soil, cheap, low property tax, rural, near a major city, on a lake, low crime, East Coast, Tennessee, under $250k, within 45 minutes.</div>`}
    ${lastQuery.unmatched.length ? `<div class="miss">Didn't catch: ${lastQuery.unmatched.map((u) => `"${esc(u)}"`).join(", ")}</div>` : ""}
  </div>`;
  $$(".cx", el).forEach((b) => b.addEventListener("click", () => {
    // Chips line up with the merged actions applyQuery used; drop the matching action(s) and re-apply.
    const chip = lastQuery.chips[Number(b.dataset.i)];
    lastQuery.actions = lastQuery.actions.filter((a) => !chip.phrase.split(", ").includes(a.phrase) && a.phrase !== chip.phrase);
    applySearch();
  }));
  $("#u-clear", el).addEventListener("click", () => { lastQuery = null; $("#search-text").value = ""; renderUnderstood(); });
}

$("#search").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#search-text").value.trim();
  if (!text) return;
  const { actions, unmatched } = HS.parseQuery(text);
  lastQuery = { text, actions, unmatched };
  applySearch();
});

// ---------- presets and settings ----------

function buildPresets() {
  const el = $("#presets");
  el.innerHTML = HS.PRESETS.map((p) => `<button class="preset" data-preset="${p.id}"><span class="dot"></span>${esc(p.label)}</button>`).join("");
  $$("[data-preset]", el).forEach((b) => b.addEventListener("click", () => {
    // Replaces weights and must-haves; keeps color, top-N, and missing-data choices.
    settings = HS.applyPreset(b.dataset.preset, settings);
    lastQuery = null;
    renderUnderstood();
    view = null;
    mustSignature = null;
    syncModeControls();
    buildCriteriaUI();
    schedule();
  }));
}

// ---------- your own profiles: up to 3, saved in this browser's localStorage ----------

const PROFILES_KEY = "countywise.profiles.v1";
const MAX_PROFILES = 3;
let profiles = loadProfiles();     // [{ id, name, settings }]
let namingProfile = false;         // the inline "name it" form is open

function loadProfiles() {
  try {
    const a = JSON.parse(localStorage.getItem(PROFILES_KEY));
    return Array.isArray(a) ? a.filter((p) => p && typeof p.id === "string" && typeof p.name === "string" && p.settings).slice(0, MAX_PROFILES) : [];
  } catch { return []; }
}
function saveProfiles() {
  try { localStorage.setItem(PROFILES_KEY, JSON.stringify(profiles)); } catch { /* storage blocked: profiles last until reload */ }
}

/** Apply a saved profile: its weights, must-haves and states; keeps this browser's color, top-N and missing-data choices. */
function loadProfile(id) {
  const p = profiles.find((x) => x.id === id);
  if (!p) return;
  const next = HS.mergeSettings(JSON.parse(JSON.stringify(p.settings)));
  next.colorScale = settings.colorScale; next.topN = settings.topN; next.missing = settings.missing;
  next.preset = `mine:${id}`;
  settings = next;
  lastQuery = null;
  renderUnderstood();
  view = null;
  mustSignature = null;
  syncModeControls();
  buildCriteriaUI();
  schedule();
}

function renderProfiles() {
  const el = $("#my-profiles");
  if (!el) return;
  const rows = profiles.map((p) => `<div class="mp-row${settings.preset === `mine:${p.id}` ? " on" : ""}" data-id="${esc(p.id)}">
      <button class="mp-load" title="Use this profile"><span class="dot"></span>${esc(p.name)}</button>
      <button class="mp-update btn sm" title="Replace this profile with the settings you have now">Update</button>
      <button class="mp-del icon-btn sm" aria-label="Delete ${esc(p.name)}" title="Delete this profile">${ICON.x}</button></div>`).join("");
  const add = profiles.length >= MAX_PROFILES ? `<p class="muted small">You have 3 profiles, the most you can save. Delete one to save another.</p>`
    : namingProfile ? `<form class="mp-form"><input class="mp-name" maxlength="24" placeholder="Name it, e.g. Our dream home" aria-label="Profile name" autocomplete="off">
        <button class="btn sm primary" type="submit">Save</button><button class="btn sm mp-cancel" type="button">Cancel</button></form>`
    : `<button class="mp-add">+ Save my current settings as a profile</button>`;
  const typed = $(".mp-name", el)?.value || "";   // keep half-typed text if something re-renders
  el.innerHTML = rows + add;
  if (typed && $(".mp-name", el)) $(".mp-name", el).value = typed;
  $$(".mp-row", el).forEach((row) => {
    const id = row.dataset.id;
    $(".mp-load", row).addEventListener("click", () => loadProfile(id));
    $(".mp-update", row).addEventListener("click", () => {
      const p = profiles.find((x) => x.id === id);
      p.settings = JSON.parse(JSON.stringify(settings)); p.settings.preset = `mine:${id}`;
      settings.preset = `mine:${id}`; saveProfiles(); saveSettings(); syncPresets();
    });
    $(".mp-del", row).addEventListener("click", () => {
      const p = profiles.find((x) => x.id === id);
      if (!confirm(`Delete the profile "${p.name}"?`)) return;
      profiles = profiles.filter((x) => x.id !== id);
      saveProfiles(); renderProfiles();
    });
  });
  $(".mp-add", el)?.addEventListener("click", () => { namingProfile = true; renderProfiles(); $(".mp-name", el)?.focus(); });
  $(".mp-cancel", el)?.addEventListener("click", () => { namingProfile = false; renderProfiles(); });
  $(".mp-form", el)?.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = ($(".mp-name", el).value.trim() || `My profile ${profiles.length + 1}`).slice(0, 24);
    const id = `p${Date.now().toString(36)}`;
    const snap = JSON.parse(JSON.stringify(settings)); snap.preset = `mine:${id}`;
    profiles.push({ id, name, settings: snap });
    settings.preset = `mine:${id}`;
    namingProfile = false; saveProfiles(); saveSettings(); syncPresets();
  });
}

/** Highlight the profile the current settings started from, and say what it does. */
function syncPresets() {
  $$("[data-preset]").forEach((b) => b.classList.toggle("on", b.dataset.preset === settings.preset));
  const p = HS.PRESETS.find((x) => x.id === settings.preset);
  const mine = profiles.find((x) => settings.preset === `mine:${x.id}`);
  $("#preset-blurb").textContent = p ? p.blurb : settings.preset === "search" ? "From your search. Change anything below."
    : mine ? `Your profile "${mine.name}". Changes you make below are not saved to it until you press Update.` : "";
  renderProfiles();
}

/** Put the settings popover controls in step with settings (on load and after reset). */
function syncModeControls() {
  syncPresets();
  $("#color-scale").value = settings.colorScale;
  $("#top-n").value = settings.topN;
  $("#missing").value = settings.missing;
}
$("#missing").addEventListener("change", (e) => { settings.missing = e.target.value; schedule(); });
$("#basemap").value = ui.basemap || "auto";
$("#basemap").addEventListener("change", (e) => { ui.basemap = e.target.value; saveUi(); applyBasemap(); });
$("#color-scale").addEventListener("change", (e) => { settings.colorScale = e.target.value; schedule(); });
$("#top-n").addEventListener("change", (e) => {
  const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
  settings.topN = n; e.target.value = n; schedule();
});
$("#reset").addEventListener("click", () => {
  settings = HS.defaultSettings();
  lastQuery = null;
  renderUnderstood();
  view = null;
  mustSignature = null;
  syncModeControls();
  buildCriteriaUI();
  schedule();
});
buildPresets();
syncModeControls();

// ---------- hover + click ----------

function setUpMapInteraction() {
  const tooltip = $("#tooltip");
  let hoveredId = null, hoveredSt = null;
  // One hover handler for both targets: the county under the mouse tells us its state too.
  const hover = (county, st) => {
    if (hoveredId !== county) { if (hoveredId) setState(hoveredId, { hover: false }); if (county) setState(county, { hover: true }); hoveredId = county; }
    if (hoveredSt !== st) { if (hoveredSt) setStateFs(hoveredSt, { hover: false }); if (st) setStateFs(st, { hover: true }); hoveredSt = st; }
  };
  map.on("mousemove", "county-fill", (e) => {
    const id = e.features[0].id, st = names[id]?.slice(-2);
    if (clickTarget() === "state") {
      hover(null, st);
      const n = (stateCounties[st] || []).filter((g) => results[g]?.passes).length;
      tooltip.innerHTML = `<div class="name">${esc(stateData[st]?.name || st)}</div>
        <div class="sub">${fmtInt(n)} of ${fmtInt(stateCounties[st]?.length || 0)} counties match · click for the overview</div>`;
    } else {
      hover(id, null);
      tooltip.innerHTML = `<div class="name">${esc(names[id])}</div><div class="sub">${tooltipText(id)}</div>`;
    }
    const rect = map.getContainer().getBoundingClientRect();
    tooltip.style.left = `${rect.left + e.point.x + 14}px`;
    tooltip.style.top = `${rect.top + e.point.y + 14}px`;
    tooltip.hidden = false;
    map.getCanvas().style.cursor = "pointer";
  });
  // Hide the label and hover outline. The layer's own mouseleave misses several cases (leaving over
  // the panel or legend, zooming under a still cursor, switching tabs or windows), so every one of
  // those calls this too; the next mouse move over a county shows the label again.
  const hideHover = () => {
    hover(null, null);
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  };
  map.on("mouseleave", "county-fill", hideHover);
  map.on("mousemove", (e) => {
    if (!tooltip.hidden && !map.queryRenderedFeatures(e.point, { layers: ["county-fill"] }).length) hideHover();
  });
  map.on("movestart", hideHover);
  map.on("zoomstart", hideHover);
  map.on("dragstart", hideHover);
  map.getCanvas().addEventListener("mouseout", hideHover);
  map.getContainer().addEventListener("mouseleave", hideHover);
  window.addEventListener("blur", hideHover);
  document.addEventListener("visibilitychange", () => { if (document.hidden) hideHover(); });
  map.on("click", "county-fill", (e) => {
    const id = e.features[0].id;
    if (clickTarget() === "state") selectState(names[id].slice(-2)); else select(id);
  });
  map.on("zoomend", updateClickMode);
  $$("#click-mode button").forEach((b) => b.addEventListener("click", () => {
    ui.clickMode = b.dataset.mode; saveUi(); updateClickMode();
  }));
  $("#click-row").hidden = !stateData;
  updateClickMode();
}

function tooltipText(id) {
  const r = results[id];
  if (!r) return "";
  if (view) {
    const crit = viewDef();
    if (view.part === "score") { const s = r.subs[view.crit]; return `${esc(crit.label)} score: ${s === null ? "no data" : Math.round(s)}`; }
    const part = crit.parts.find((p) => p.metric === view.part);
    return `${esc(part.label)}: ${esc(fmtValue(part, counties[id].raw[view.part]))}`;
  }
  if (!r.passes) return `Filtered out by ${r.fails.length > 1 ? `${r.fails.length} filters` : "a filter"}`;
  return r.total === null ? "Not enough data"
    : `Score ${Math.round(r.total)} · #${fmtInt(ranks[id])} of ${fmtInt(ranked.length)}`;
}
