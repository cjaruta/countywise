// Homestead Scout: map, panels, and controls (UI rebuilt in).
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

const STORAGE_KEY = "homestead-scout-settings";
const UI_KEY = "homestead-scout-ui";

// Map colors per theme. Match score: brighter/greener = better on both basemaps.
const PALETTE = {
  light: {
    style: "https://tiles.openfreemap.org/styles/positron",
    total: ["#e8f2e1", "#bfdfb0", "#7fc18d", "#36986b", "#0b6a4c"],
    filtered: "#e3e6ea", nodata: "#b9c0c8", faded: "#f2f4f6", line: "#ffffff", hover: "#0f1720", selected: "#f97316", stateLine: "#4b5563",
  },
  dark: {
    style: "https://tiles.openfreemap.org/styles/dark",
    total: ["#1c3b34", "#1f5e4a", "#2b8c63", "#55bd78", "#aaeea0"],
    filtered: "#1e232a", nodata: "#3b434e", faded: "#171b21", line: "#0b0e12", hover: "#ffffff", selected: "#fb923c", stateLine: "#aab4c0",
  },
};
const ABSOLUTE_BREAKS = [40, 55, 70, 85];   // fixed bands for the "Absolute" color option
const NEAR_MISS_SHOWN = 10;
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
let counties = {};        // geoid -> { name, bbox, raw, pct, ref } from metrics.json
let names = {};           // geoid -> "Sevier County, TN"
let bboxes = {};          // geoid -> [[minLng, minLat], [maxLng, maxLat]]
let results = {};         // geoid -> HS.scoreCounty result
let analysis = null;      // HS.analyze: what each must-have removes
let ranks = {};           // geoid -> rank among counties that pass every must-have
let ranked = [];          // [[geoid, result]] best first
let selectedId = null;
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
  if (part.unit === "$") return "$" + n;
  if (part.unit === "$/acre") return "$" + n + "/acre";
  return part.unit ? `${n} ${part.unit}` : n;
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

const pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", pmtilesProtocol.tile);

const map = new maplibregl.Map({ container: "map", style: pal().style, center: [-96, 38.5], zoom: 3.8, minZoom: 2,
  attributionControl: { compact: true } });
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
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
        ["boolean", ["feature-state", "hover"], false], p.hover, p.line],
      // Zoom must be the outer expression: thin lines when zoomed out, a bit thicker up close.
      "line-width": ["interpolate", ["linear"], ["zoom"],
        3, ["case", ["boolean", ["feature-state", "selected"], false], 2.6, ["boolean", ["feature-state", "hover"], false], 1.6, 0.2],
        7, ["case", ["boolean", ["feature-state", "selected"], false], 3, ["boolean", ["feature-state", "hover"], false], 2, 0.8]],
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
});

map.once("load", async () => {
  // no-cache: re-check with the server each load, so new pipeline exports always show up.
  const [metrics, states] = await Promise.all([
    fetch("data/metrics.json", { cache: "no-cache" }).then((r) => r.json()),
    // The state overview is optional: if states.json is missing, clicks just open counties.
    fetch("data/states.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  counties = HS.prepareCounties(metrics.counties);
  for (const [g, c] of Object.entries(counties)) {
    names[g] = c.name;
    bboxes[g] = [[c.bbox[0], c.bbox[1]], [c.bbox[2], c.bbox[3]]];
    (stateCounties[c.name.slice(-2)] ||= []).push(g);
  }
  if (states) { stateData = states.states; rankStates(); }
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
});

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
  syncPresets();
  if (selectedId) renderDetails(selectedId);
  if (selectedState) renderStateCard(selectedState);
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
  const shown = ranked.filter(([g]) => !topIds || topIds.has(g)).map(([, r]) => r.total);
  // Quantile groups are meaningless for a handful of counties, so fall back to fixed bands.
  const absolute = settings.colorScale === "absolute" || shown.length < 10;
  const breaks = absolute ? ABSOLUTE_BREAKS : shown.length ? quantileBreaks(shown, p.total.length) : [20, 40, 60, 80];
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "filtered"], false], p.filtered,
    ["boolean", ["feature-state", "nodata"], false], p.nodata,
    ["boolean", ["feature-state", "faded"], false], p.faded,
    stepOn("total", p.total, breaks)]);

  const el = $("#legend");
  if (!shown.length) {
    el.innerHTML = `<div class="title">No counties left</div><div class="sub">Loosen a must-have to bring some back.</div>`;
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
      ${legendRow(p.filtered, "Removed by a must-have")}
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
  let colors, breaks, labels, ramp = false;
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
    breaks = part.diverging ? divergingBreaks(values) : quantileBreaks(values, colors.length);
    const edges = [Math.min(...values), ...breaks, Math.max(...values)];
    // Round inner edges for readability; keep the true minimum and maximum.
    const shown = edges.map((x, i) => (i === 0 || i === edges.length - 1 ? x : roundNice(x)));
    labels = shown.slice(0, -1).map((e, i) => `${fmtValue(part, e)} to ${fmtValue(part, shown[i + 1])}`);
  }
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "vnull"], false], pal().nodata,
    stepOn("v", colors, breaks)]);
  const title = view.part === "score" ? `${crit.label} score` : part.label;
  const sub = view.part === "score" ? "Your 0-100 score for this criterion"
    : part.categorical ? "" : part.diverging ? "Blue = shrinking, red = growing" : "7 groups with equal numbers of counties";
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
  if (!n) { el.innerHTML = `<span class="none">No counties match</span><span class="muted">Loosen a must-have</span>`; return; }
  const [g, r] = ranked[0];
  el.innerHTML = `<span><span class="big">${fmtInt(n)}</span> of ${fmtInt(all)} counties match</span>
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
}
$$(".rail-btn").forEach((b) => b.addEventListener("click", () => showPanel(b.dataset.panel)));
showPanel(ui.panel || "criteria");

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
  if (e.key === "Escape" && !typing) {
    if (selectedId) select(null);
    else if (selectedState) selectState(null);
    else if (view) setView(null);
  }
});

// ---------- Priorities panel: theme groups and criterion rows ----------

const levelButtons = (label) => `<div class="seg" role="group" aria-label="How much ${esc(label)} matters">${HS.LEVELS
  .map(([id, text]) => `<button type="button" class="lv-${id}" data-level="${id}">${text}</button>`).join("")}</div>`;

function buildCriteriaUI() {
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
}

/** One theme: a sticky header (collapse, summary, share of score, "set all") over its criterion rows. */
function groupSection(theme) {
  const crits = settings.criteria.filter((c) => c.theme === theme.id);
  const sec = document.createElement("section");
  sec.className = "group";
  sec.dataset.theme = theme.id;
  // Themes that are off by default (People, Water) start collapsed until opened once.
  const closedByDefault = crits.every((c) => c.weight === 0);
  const closed = theme.id in ui.closed ? ui.closed[theme.id] : closedByDefault;
  sec.classList.toggle("closed", closed);
  sec.innerHTML = `
    <div class="group-head">
      <button class="group-toggle" aria-expanded="${!closed}">${ICON.chev}
        <span class="group-name">${esc(theme.label)}</span><span class="group-sum"></span></button>
      <span class="group-share"></span>
      <select class="group-set" aria-label="Set every ${esc(theme.label)} criterion">
        <option value="">Set all</option>${HS.LEVELS.filter(([id]) => id !== "must").map(([id, t]) => `<option value="${id}">${t}</option>`).join("")}
      </select>
    </div>
    <div class="group-body"></div>`;
  const body = $(".group-body", sec);
  crits.forEach((crit) => body.appendChild(criterionRow(crit)));
  $(".group-toggle", sec).addEventListener("click", () => {
    const now = !sec.classList.contains("closed");
    sec.classList.toggle("closed", now);
    $(".group-toggle", sec).setAttribute("aria-expanded", String(!now));
    ui.closed[theme.id] = now;
    saveUi();
  });
  $(".group-set", sec).addEventListener("change", (e) => {
    if (!e.target.value) return;
    for (const c of crits) { HS.setLevel(c, e.target.value); rerenderParts(c); }
    e.target.value = "";
    schedule();
  });
  return sec;
}

function criterionRow(crit) {
  const row = document.createElement("div");
  row.className = "crit";
  row.dataset.id = crit.id;
  row.classList.toggle("open", !!ui.open[crit.id]);
  row.innerHTML = `
    <div class="crit-row">
      <button class="crit-main" aria-expanded="${!!ui.open[crit.id]}" title="Show details">
        <span class="crit-name">${esc(crit.label)}<span class="share"></span><span class="pill must" hidden>Must</span><span class="pill nodata" hidden>No data</span></span>
      </button>
      ${levelButtons(crit.label)}
      <span class="crit-desc"></span>
    </div>
    <div class="crit-details">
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
  $(".crit-row", row).addEventListener("click", (e) => { if (!e.target.closest(".seg, .crit-main")) $(".crit-main", row).click(); });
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
  $(".map-btn", row).addEventListener("click", () => {
    setView(view && !view.info && view.crit === crit.id ? null : { crit: crit.id, part: crit.parts[0].metric });
  });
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
    $(".crit-desc", row).textContent = HS.plainLine(crit);
    $(".map-btn", row).classList.toggle("on", !!view && !view.info && view.crit === crit.id);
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
    $(".group-sum", sec).textContent = `${on} of ${crits.length} on` + (must ? ` · ${must} must-have${must > 1 ? "s" : ""}` : "");
    $(".group-share", sec).textContent = share > 0 ? `${fmtPct(share)} of score` : "";
  }
}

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
      ? `<div class="row"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Must-have: ${esc(HS.describeRequire(part).replace("Must be: ", ""))}</label></div>`
      : `<div class="row"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Must-have</label>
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
      $(cls, box)?.addEventListener("input", (e) => {
        const v = e.target.value.trim() === "" ? null : Number(e.target.value);
        if (v === null || Number.isFinite(v)) { req[key] = v; schedule(); }
      });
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
function histHtml(part) {
  const req = part.require;
  if (part.mode === "bool") {
    const vals = Object.values(counties).map((c) => c.raw[part.metric]).filter((x) => typeof x === "boolean");
    const yes = vals.filter(Boolean).length;
    const cats = part.categories || ["No state income tax", "Has a state income tax"];
    const bad = part.good === false ? yes : vals.length - yes;
    return `<div class="hist-note">${esc(cats[0])}: <b>${fmtInt(vals.length - yes)}</b> counties · ${esc(cats[1])}: <b>${fmtInt(yes)}</b>.
      As a must-have it removes ${fmtInt(bad)}${req.on ? "" : " (not on)"}.</div>`;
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
    : `<b>${fmtInt(outside)}</b> of ${fmtInt(h.values.length)} counties are outside this range` + (req.on ? "." : " (preview: not a must-have yet).");
  return `<svg class="hist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
      aria-label="Distribution of ${esc(part.label)} across counties">${bars}${lines}</svg>
    <div class="hist-axis"><span>${short(h.lo)} or less</span><span>${short(h.hi)} or more</span></div>
    <div class="hist-note">${note}</div>`;
}

// ---------- Must-haves panel ----------

/** Does this county fail must-have `key` under the current missing-data policy? */
const failsReq = (r, key) => r.fails.includes(key) || (settings.missing === "drop" && r.unknown.includes(key));

/** Top card: how many counties are left, and a funnel applying must-haves biggest-first. */
function renderFunnel() {
  const el = $("#funnel");
  const reqs = analysis.reqs;
  const entries = Object.entries(results);
  const n = entries.length;
  if (!reqs.length) {
    el.innerHTML = `<div class="funnel-card"><div class="funnel-top"><span class="big">${fmtInt(n)}</span><span>counties, no must-haves yet</span></div>
      <div class="muted small">Pick a region below, add a must-have, or press <b>Must</b> on any priority.</div></div>`;
    return;
  }
  const order = [...reqs].sort((a, b) => b.removes - a.removes);
  let left = entries;
  const steps = order.map((q) => { left = left.filter(([, r]) => !failsReq(r, q.key)); return { q, left: left.length }; });
  const bar = (count) => `<span class="fbar"><span style="width:${(100 * count) / n}%"></span></span>`;
  const unknown = entries.filter(([, r]) => r.passes && r.unknown.length).length;
  el.innerHTML = `<div class="funnel-card">
    <div class="funnel-top"><span class="big">${fmtInt(ranked.length)}</span><span>of ${fmtInt(n)} counties pass ${reqs.length > 1 ? `all ${reqs.length} must-haves` : "your must-have"}</span></div>
    <div class="frow first"><span class="flabel">All counties</span>${bar(n)}<span class="fnum">${fmtInt(n)}</span></div>
    ${steps.map(({ q, left: c }) => `<div class="frow"><span class="flabel" title="${esc(HS.describeRequire(q.part))}">${esc(HS.describeRequire(q.part))}</span>${bar(c)}<span class="fnum">${fmtInt(c)}</span></div>`).join("")}
    ${unknown && settings.missing === "keep" ? `<div class="muted small" style="margin-top:6px">${fmtInt(unknown)} kept despite missing data.</div>` : ""}
  </div>`;
}

/** "Where": a region menu plus a state grid. Region = Location must-have (filter only). */
function buildWhere() {
  const crit = settings.criteria.find((c) => c.filterOnly);
  const el = $("#where");
  el.innerHTML = `<div class="where">
    <div class="where-head"><b>Where</b><span class="muted where-sum"></span></div>
    <select class="loc-region" aria-label="Region"><option value="">Anywhere in the lower 48</option>
      ${Object.entries(HS.REGIONS).map(([id, r]) => `<option value="${id}">${esc(r.label)}</option>`).join("")}
      <option value="custom">States I pick</option></select>
    <details><summary>Pick states</summary>
      <div class="state-grid">${HS.STATES.map((s) => `<label data-st="${s}"><input type="checkbox" value="${s}">${s}</label>`).join("")}</div>
    </details></div>`;
  $(".loc-region", el).addEventListener("change", (e) => {
    const v = e.target.value;
    const loc = settings.criteria.find((c) => c.filterOnly);
    if (v === "") HS.setLocation(settings, null, []);
    else if (v !== "custom") HS.setLocation(settings, v);
    else { HS.setLocation(settings, null, loc.parts[0].require.states); $("details", el).open = true; }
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
  const sel = $(".loc-region", el);
  if (document.activeElement !== sel) sel.value = !on ? "" : r.region || "custom";
  $$(".state-grid label", el).forEach((lab) => {
    const checked = on && r.states.includes(lab.dataset.st);
    lab.classList.toggle("on", checked);
    $("input", lab).checked = checked;
  });
  el.classList.toggle("active", on);
  const q = analysis.reqs.find((x) => x.part === part);
  $(".where-sum", el).textContent = on ? `${r.states.length} states · removes ${fmtInt(q ? q.removes : 0)}` : "no limit";
}

let mustSignature = "";   // rebuild the rows only when the set of must-haves changes (keeps focus while typing)

function mustLabel(q) {
  const size = q.part.sizeOptions ? ` (${q.part.sizeOptions[q.part.metric]})` : "";
  return q.crit.parts.length > 1 ? `${q.crit.label}: ${q.part.label}${size}` : `${q.crit.label}${size}`;
}

/** The inline editor for one must-have: "at most [300000] $", "[25] to [60] in", or the yes/no answer. */
function mustEditor(q) {
  const p = q.part, r = p.require;
  if (p.mode === "bool") return `<span>${esc(HS.describeRequire(p))}</span>`;
  const unit = `<span>${esc(p.unit || "")}</span>`;
  const inp = (cls, v) => `<input type="number" step="any" class="${cls}" value="${v ?? ""}" placeholder="none">`;
  const size = p.sizeOptions ? `<span>to a</span><select class="msize">${Object.entries(p.sizeOptions)
    .map(([m, t]) => `<option value="${m}" ${m === p.metric ? "selected" : ""}>${t}</option>`).join("")}</select><span>city</span>` : "";
  if (r.min !== null && r.max !== null) return `${inp("mmin", r.min)}<span>to</span>${inp("mmax", r.max)}${unit}${size}`;
  if (r.min !== null) return `<span>at least</span>${inp("mmin", r.min)}${unit}${size}`;
  return `<span>at most</span>${inp("mmax", r.max)}${unit}${size}`;
}

function renderMustHaves() {
  const el = $("#musthaves");
  const reqs = analysis.reqs.filter((q) => q.part.mode !== "set");   // Location has its own "Where" card
  const sig = reqs.map((q) => `${q.key}:${q.part.metric}:${q.part.require.min === null}:${q.part.require.max === null}`).join("|");
  if (sig !== mustSignature) {
    mustSignature = sig;
    el.innerHTML = reqs.length ? reqs.map((q) => `<div class="must-row" data-key="${q.key}">
        <div class="mtop"><b>${esc(mustLabel(q))}</b>${q.part.require.auto ? `<span class="auto">from Must</span>` : ""}
          <button class="icon-btn sm x" title="Remove this must-have" aria-label="Remove">${ICON.x}</button></div>
        <div class="medit">${mustEditor(q)}</div>
        <div class="mcount"></div></div>`).join("")
      : `<div class="must-empty">No must-haves yet. Add one below, or press <b>Must</b> on a priority.</div>`;
    $$(".must-row", el).forEach((row) => {
      const q = reqs.find((x) => x.key === row.dataset.key);
      const rerender = () => { rerenderParts(q.crit); schedule(); };
      $(".x", row).addEventListener("click", () => {
        q.part.require = { ...q.part.require, on: false, auto: false };
        if (q.crit.weight >= HS.MUST_AT) q.crit.weight = HS.MUST_AT - 1;   // a 10 always means must-have, so step back to 9
        rerender();
      });
      for (const [cls, key] of [[".mmin", "min"], [".mmax", "max"]]) {
        $(cls, row)?.addEventListener("input", (e) => {
          const v = e.target.value.trim() === "" ? null : Number(e.target.value);
          if (v === null || Number.isFinite(v)) { q.part.require[key] = v; q.part.require.auto = false; rerender(); }
        });
      }
      $(".msize", row)?.addEventListener("change", (e) => { q.part.metric = e.target.value; rerender(); });
    });
  }
  for (const q of reqs) {
    const row = $(`.must-row[data-key="${q.key}"]`, el);
    if (!row) continue;
    const c = $(".mcount", row);
    c.textContent = `Removes ${fmtInt(q.removes)}` + (q.onlyThis ? ` · ${fmtInt(q.onlyThis)} only by this one` : "") +
      (q.unknown ? ` · ${fmtInt(q.unknown)} have no data (${settings.missing === "drop" ? "removed" : "kept"})` : "");
    c.classList.toggle("strong", q.onlyThis > 0);
  }
}

/**
 * "Add a must-have": a type-to-filter list. Each option says exactly what it will add
 * ("Median home value at most $300,000"), so the limit is clear before clicking; it can be
 * edited afterwards.
 */
function addOptions() {
  const opts = Object.entries(HS.REGIONS).map(([id, r]) => ({
    key: `region:${id}`, theme: "Location", text: `In the ${r.label}`, words: `location region state ${r.label} ${r.states.join(" ")}`,
  }));
  for (const c of settings.criteria) {
    if (c.filterOnly) continue;
    const theme = HS.THEMES.find((t) => t.id === c.theme).label;
    c.parts.forEach((p, i) => {
      if (HS.isActive(p)) return;
      const limits = p.mode === "bool" || p.require.min !== null || p.require.max !== null ? {} : startingLimit(p);
      const preview = { ...p, require: { ...p.require, ...limits } };
      opts.push({ key: `${c.id}:${i}`, theme, text: HS.describeRequire(preview),
        words: `${theme} ${c.label} ${p.label} ${HS.KEYWORDS[c.id] || ""}`.toLowerCase() });
    });
  }
  return opts;
}

function renderAddList() {
  const q = $("#add-must-q").value.trim().toLowerCase();
  const list = $("#add-must-list");
  const words = q.split(/\s+/).filter(Boolean);
  // Every typed word must start a word in the option ("rain" finds rainfall, not terrain).
  const starts = (hay, w) => hay.split(/[^a-z0-9.$]+/).some((x) => x.startsWith(w));
  const hits = addOptions().filter((o) => words.every((w) => starts(`${o.text} ${o.words}`.toLowerCase(), w)));
  let lastTheme = "";
  list.innerHTML = hits.length ? hits.map((o) => {
    const head = o.theme !== lastTheme ? `<div class="add-theme">${esc(o.theme)}</div>` : "";
    lastTheme = o.theme;
    return `${head}<button type="button" class="add-opt" data-key="${o.key}">${esc(o.text)}</button>`;
  }).join("") : `<div class="muted small" style="padding:8px">Nothing matches "${esc(q)}". Try price, rain, frost, city, lake, internet, doctors, crime, or a region.</div>`;
  list.hidden = false;
  $$(".add-opt", list).forEach((b) => b.addEventListener("mousedown", (e) => {
    e.preventDefault();   // keep focus so the list doesn't close before the click lands
    addMust(b.dataset.key);
  }));
}

function addMust(key) {
  const [cid, slot] = key.split(":");
  if (cid === "region") HS.setLocation(settings, slot);
  else {
    const crit = critById(cid), part = crit.parts[Number(slot)];
    if (part.mode !== "bool" && part.require.min === null && part.require.max === null) Object.assign(part.require, startingLimit(part));
    part.require = { ...part.require, on: true, auto: false };
    rerenderParts(crit);
  }
  const box = $("#add-must-q");
  box.value = "";
  box.blur();
  $("#add-must-list").hidden = true;
  schedule();
}

{
  const box = $("#add-must-q");
  box.addEventListener("focus", renderAddList);
  box.addEventListener("input", renderAddList);
  box.addEventListener("blur", () => { $("#add-must-list").hidden = true; });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") box.blur();
    if (e.key === "Enter") {
      e.preventDefault();
      const first = $("#add-must-list .add-opt");
      if (first) addMust(first.dataset.key);
    }
  });
}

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
  el.innerHTML = `<details class="near"><summary>Near misses <span>${fmtInt(misses.length)} counties fail exactly one must-have</span></summary>
    <ol class="near-list">${rows}</ol></details>`;
  const near = $("details.near", el);
  near.open = !!ui.nearOpen;
  near.addEventListener("toggle", () => { ui.nearOpen = near.open; saveUi(); });
  $$(".near-list li", el).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
}

// ---------- Rankings panel ----------

function renderTopList() {
  const top = ranked.slice(0, TOP_N_LIST);
  $("#rank-sub").textContent = ranked.length
    ? `Top ${Math.min(TOP_N_LIST, ranked.length)} of ${fmtInt(ranked.length)} counties that pass every must-have. Click one to zoom.`
    : "No counties pass your must-haves.";
  const list = $("#top-list");
  list.innerHTML = top.map(([g, r], i) => {
    const [county, st] = splitName(names[g]);
    const ex = HS.explain(settings, r);
    const ups = ex.filter((e) => e.sub >= HS.STRONG).slice(0, 2).map((e) => `<span class="up">▲ ${esc(e.crit.label)}</span>`);
    const downs = ex.filter((e) => e.sub <= HS.WEAK).sort((a, b) => a.delta - b.delta).slice(0, 1).map((e) => `<span class="down">▼ ${esc(e.crit.label)}</span>`);
    return `<li data-geoid="${g}" class="${g === selectedId ? "sel" : ""}"><span class="rk">${i + 1}</span>
      <span class="nm">${esc(county)}<span>${esc(st)}</span></span>${badge(r.total)}
      <span class="why">${[...ups, ...downs].join(" &nbsp; ") || "Balanced across your priorities"}</span></li>`;
  }).join("");
  $$("li", list).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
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
  ["frost_free_days", "longest", "shortest", "growing season"],
  ["precip_in", "wettest", "driest", ""],
  ["ghi_annual", "sunniest", "cloudiest", ""],
  ["median_age", "oldest", "youngest", "population"],
  ["pct_bachelors", "most", "fewest", "college grads"],
  ["violent_per_100k", "most", "least", "violent crime"],
  ["rep_pct", "most", null, "Republican vote (2024)"],
  ["dem_pct", "most", null, "Democratic vote (2024)"],
];
const STANDOUT_TOP = 3;   // a fact is a "stand out" if the state is in the top or bottom 3
const PARTY = { R: "Republican", D: "Democratic", Split: "Split (no majority)", Nonpartisan: "Nonpartisan" };

/** Rank every fact among the 48 states once, high to low (ties share a rank). */
function rankStates() {
  const sts = Object.keys(stateData).filter((s) => s !== "DC");
  for (const [key] of STATE_FACTS) {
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

/** How the state does under the user's current settings (updates live). */
function stateForYou(st) {
  const gs = stateCounties[st] || [];
  const pass = gs.filter((g) => results[g]?.passes && results[g].total !== null);
  const best = pass.sort((a, b) => results[b].total - results[a].total).slice(0, 3);
  const avg = pass.length ? pass.reduce((t, g) => t + results[g].total, 0) / pass.length : null;
  const share = gs.length ? (100 * pass.length) / gs.length : 0;
  return `<div class="insp-sec"><h3>For you</h3>
    <div class="sf-big"><b>${fmtInt(pass.length)}</b> of ${fmtInt(gs.length)} counties match your must-haves</div>
    <div class="sf-bar"><span style="width:${share}%"></span></div>
    ${avg === null ? "" : `<p class="note">Average match score of those: <b>${Math.round(avg)}</b></p>`}
    ${best.length ? `<ol class="sf-best">${best.map((g) => `<li data-geoid="${g}">${badge(results[g].total)}
      <span>${esc(splitName(names[g])[0])}</span><span class="muted small">#${fmtInt(ranks[g])} in the U.S.</span></li>`).join("")}</ol>` : ""}
  </div>`;
}

const stRow = (label, value, sub = "") => `<tr><td><div class="cn">${label}</div>${sub ? `<div class="cv">${sub}</div>` : ""}</td><td class="sv">${value}</td></tr>`;

function renderStateCard(st) {
  const d = stateData[st], el = $("#details");
  const chips = standouts(st);
  const rural = d.pct_pop_rural, ruralLand = d.pct_land_rural;
  const vote = [["r", d.rep_pct, "R"], ["d", d.dem_pct, "D"], ["o", d.other_pct, "Other"]];
  const water = [d.n_ocean && `${d.n_ocean} on the ocean`, d.n_great_lake && `${d.n_great_lake} on a Great Lake`,
    d.n_lake && `${d.n_lake} with a large lake`, d.n_river && `${d.n_river} on a major river`].filter(Boolean);
  const income = d.top_income_pct === 0 ? "None" : `${d.top_income_pct.toFixed(2)}% top rate`;
  const legislature = d.senate ? `House ${d.house}, Senate ${d.senate}` : st === "NE" ? "One nonpartisan chamber" : `Council ${d.house}`;

  el.innerHTML = `<div class="insp-head">
      <button class="icon-btn sm close" aria-label="Close">${ICON.x}</button>
      <h2>${esc(d.name)}</h2><div class="state">State overview · ${fmtInt(d.n_counties)} ${d.n_counties === 1 ? "county" : "counties"}</div>
      <div class="insp-actions"><button class="btn sm primary explore-btn">Explore its counties</button></div>
    </div>
    ${chips.length ? `<div class="insp-sec"><h3>Stands out for</h3><div class="chips">${chips.map((c) =>
      `<span class="chip stand">${esc(c.text)}</span>`).join("")}</div>
      ${st === "DC" ? "" : `<p class="note" style="margin:8px 0 0">Ranked among the 48 lower states.</p>`}</div>` : ""}
    ${stateForYou(st)}
    <div class="insp-sec"><h3>People and places</h3><table class="crit-table st-table">
      ${stRow("Population", fmtPop(d.pop), `${fmtSigned(d.pop_change_pct)} since 2020 · ${rankNote("pop_change_pct", st, "fastest growth")}`)}
      ${stRow("People per sq mi", fmtInt(Math.round(d.density_per_sqmi)), rankNote("density_per_sqmi", st, "most crowded"))}
      </table>
      <div class="ru"><div class="ru-row"><span>People</span><div class="ru-bar"><span class="u" style="width:${100 - rural}%"></span><span class="r" style="width:${rural}%"></span></div></div>
        <div class="ru-row"><span>Land</span><div class="ru-bar"><span class="u" style="width:${100 - ruralLand}%"></span><span class="r" style="width:${ruralLand}%"></span></div></div>
        <div class="ru-key"><span><i class="u"></i>Metro counties</span><span><i class="r"></i>Rural / small-town counties</span></div>
        <p class="note" style="margin:4px 0 0">${Math.round(rural)}% of people and ${Math.round(ruralLand)}% of land are outside metro areas; ${Math.round(d.pct_pop_big_metro)}% live in a 1M+ metro and ${Math.round(d.pct_pop_near_city)}% within an hour's drive of a 100k city.</p></div>
      <div class="cities"><div class="cn">Biggest cities</div><ol>${d.cities.map((c) => `<li><span>${esc(c.name)}</span><span>${fmtPop(c.pop)}</span></li>`).join("")}</ol></div>
    </div>
    <div class="insp-sec"><h3>Taxes and costs</h3><table class="crit-table st-table">
      ${stRow("State income tax", income, d.income_note ? esc(d.income_note) : d.top_income_pct ? rankNote("top_income_pct", st) : "")}
      ${stRow("Sales tax", fmtRate(d.combined_sales_pct, 2), `${fmtRate(d.state_sales_pct, 2)} state + ${fmtRate(d.avg_local_sales_pct, 2)} average local`)}
      ${stRow("Property tax", fmtRate(d.property_tax_pct, 2), `of home value per year · ${rankNote("property_tax_pct", st)}`)}
      ${stRow("Typical home value", fmtMoney(d.home_value), rankNote("home_value", st))}
      ${stRow("Typical household income", fmtMoney(d.median_income), rankNote("median_income", st))}
      ${stRow("Farmland per acre", fmtMoney(d.farmland_value_acre), rankNote("farmland_value_acre", st, "priciest"))}
    </table></div>
    <div class="insp-sec"><h3>Politics</h3>
      <div class="cn small-label">2024 presidential vote</div>
      <div class="vote">${vote.map(([c, v]) => `<span class="${c}" style="width:${v}%"></span>`).join("")}</div>
      <div class="vote-key">${vote.map(([c, v, l]) => `<span><i class="${c}"></i>${l} ${v.toFixed(1)}%</span>`).join("")}</div>
      <table class="crit-table st-table" style="margin-top:8px">
        ${stRow(st === "DC" ? "Mayor" : "Governor", PARTY[d.governor] || d.governor)}
        ${stRow("Legislature", legislature)}
      </table>
      <p class="note" style="margin:6px 0 0">Party control as of Oct 2026 (NCSL); winners of the Nov 2026 elections take office in January. Shown for context, never scored.</p>
    </div>
    <div class="insp-sec"><h3>Land and climate</h3><table class="crit-table st-table">
      ${stRow("Growing season", `${Math.round(d.frost_free_days)} days`, `${Math.round(d.frost_free_min)} to ${Math.round(d.frost_free_max)} across counties`)}
      ${stRow("Rain and snow", `${Math.round(d.precip_in)} in/yr`, `${Math.round(d.precip_min)} to ${Math.round(d.precip_max)} across counties · ${rankNote("precip_in", st, "wettest")}`)}
      ${stRow("Sun", `${d.ghi_annual.toFixed(2)} kWh/m²/day`, rankNote("ghi_annual", st, "sunniest"))}
      ${stRow("Water", water.length ? `${water.length} kinds` : "None major", water.length ? `Counties: ${water.join(", ")}` : "")}
    </table></div>
    <div class="insp-sec"><h3>Daily life</h3><table class="crit-table st-table">
      ${stRow("Typical age", `${d.median_age.toFixed(1)}`, rankNote("median_age", st, "oldest"))}
      ${stRow("Bachelor's degree", fmtRate(d.pct_bachelors), rankNote("pct_bachelors", st))}
      ${stRow("Home broadband", fmtRate(d.pct_broadband), "")}
      ${stRow("Violent crime", d.violent_per_100k === null ? "no data" : `${Math.round(d.violent_per_100k)} per 100k`, rankNote("violent_per_100k", st))}
    </table>
    <p class="note" style="margin:8px 0 0">County numbers combined: totals summed, shares and "typical" values averaged by population, climate by land area. Rural = USDA nonmetro counties. Taxes: Tax Foundation, Jan 2026. Vote: MIT Election Lab.</p></div>`;
  $(".close", el).addEventListener("click", () => selectState(null));
  $(".explore-btn", el).addEventListener("click", () => exploreState(st));
  $$(".sf-best li", el).forEach((li) => li.addEventListener("click", () => zoomTo(li.dataset.geoid)));
  el.hidden = false;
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

function renderDetails(geoid) {
  const el = $("#details");
  if (!geoid) { el.hidden = true; return; }
  const county = counties[geoid], r = results[geoid];
  const [cname, st] = splitName(names[geoid]);
  const status = r.passes
    ? `<span class="status ok">${ICON.check} Passes every must-have</span>`
    : `<span class="status bad">${ICON.ban} Removed: fails ${r.fails.length || "a"} must-have${r.fails.length === 1 ? "" : "s"}</span>`;
  const meta = r.total === null ? `<b>Not enough data</b><span class="muted small">${r.nScores} of ${r.needed} scores needed</span>`
    : `<b>${r.passes ? `#${fmtInt(ranks[geoid])} of ${fmtInt(ranked.length)}` : "Not ranked"}</b><span class="muted small">match score out of 100</span>`;

  const crits = settings.criteria.filter((c) => !c.filterOnly);
  const rowsFor = (list) => list.map((c) => {
    const s = r.subs[c.id];
    const vals = c.parts.map((p) => fmtValue(p, county.raw[p.metric])).join(" · ");
    const extra = (c.extra || []).map((x) => county.raw[x.field]).filter((x) => x !== null && x !== undefined).join(" · ");
    const [bg] = scoreColors(s);
    return `<tr class="${HS.isPreferred(c) ? "" : "off"}"><td><div class="cn">${esc(c.label)}</div><div class="cv">${esc(vals)}${extra ? ` · ${esc(extra)}` : ""}</div></td>
      <td class="sc"><span class="mini-bar"><span style="width:${s === null ? 0 : s}%;background:${bg}"></span></span><b>${s === null ? "–" : Math.round(s)}</b></td></tr>`;
  }).join("");
  const on = crits.filter(HS.isPreferred), off = crits.filter((c) => !HS.isPreferred(c));

  el.innerHTML = `<div class="insp-head">
      <button class="icon-btn sm close" aria-label="Close">${ICON.x}</button>
      <h2>${esc(cname)}</h2><div class="state">${esc(st)}</div>
      <div class="insp-actions"><button class="btn sm zoom-btn">Zoom to county</button>
        <button class="btn sm sat-btn">Satellite view</button>
        ${stateData?.[st] ? `<button class="btn sm ghost state-btn">${esc(stateData[st].name)} overview</button>` : ""}</div>
      <div class="insp-score">${ring(r.total)}<div class="meta">${meta}${status}</div></div>
    </div>
    ${whyHtml(r)}
    ${reqStatusHtml(geoid)}
    <div class="insp-sec"><h3>Your priorities</h3>
      ${on.length ? `<table class="crit-table">${rowsFor(on)}</table>` : `<p class="note">No priorities on.</p>`}</div>
    <div class="insp-sec"><details><summary class="muted small" style="cursor:pointer">Everything else (${off.length} not scored, plus reference data)</summary>
      <table class="crit-table" style="margin-top:6px">${rowsFor(off)}
      ${HS.INFO_LAYERS.map((l) => `<tr class="off"><td colspan="2"><div class="cn">${esc(l.label)}</div><div class="cv">${l.parts
        .map((p) => `${esc(p.label)} ${esc(fmtValue(p, county.raw[p.metric]))}`).join(" · ")}</div></td></tr>`).join("")}
      </table></details></div>`;
  $(".close", el).addEventListener("click", () => select(null));
  $(".zoom-btn", el).addEventListener("click", () => zoomTo(geoid));
  $(".sat-btn", el).addEventListener("click", () => satelliteView(geoid));
  $(".state-btn", el)?.addEventListener("click", () => { select(null); selectState(st); });
  el.hidden = false;
}

/**
 * "Why this score": the match score as 50 (an average county) plus what each
 * priority adds or subtracts. The deltas sum exactly to the score.
 */
function whyHtml(r) {
  const ex = HS.explain(settings, r);
  if (!ex.length) return "";
  const maxAbs = Math.max(...ex.map((e) => Math.abs(e.delta)), 0.001);
  const row = (e) => `<div class="why-row"><span class="wl">${esc(e.crit.label)}</span>
      <span class="wbar"><span class="${e.delta >= 0 ? "up" : "down"}" style="width:${(50 * Math.abs(e.delta)) / maxAbs}%;
        ${e.delta >= 0 ? "left:50%" : "right:50%"}"></span></span>
      <span class="wv">${e.delta >= 0 ? "+" : "−"}${Math.abs(e.delta).toFixed(1)}</span></div>`;
  return `<div class="insp-sec"><h3>Why this score</h3>
    <p class="note">Starts at 50, an average county. Each priority pushes it up or down by how far its score is from 50, times its weight.</p>
    ${ex.map(row).join("")}
    <div class="why-row total"><span class="wl">Match score</span><span></span><span class="wv">${r.total.toFixed(1)}</span></div></div>`;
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
  return `<div class="insp-sec"><h3>Must-haves</h3>${rows}</div>`;
}

// ---------- "Describe what you want" search ----------

let lastQuery = null;   // { text, actions, unmatched, chips } while the current settings come from a search

/** Rebuild settings from the search's actions (all of them, or minus the ones the user removed). */
function applySearch() {
  const { settings: next, chips } = HS.applyQuery(lastQuery.actions, settings);
  settings = next;
  lastQuery.chips = chips;
  view = null;
  mustSignature = "";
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
  const chipText = (t) => t.replace(/^must-have: /, "").replace(/: nice to have (\d+)/, (m, n) => ` · weight ${n}`);
  el.innerHTML = `<div class="understood">
    <div class="u-head">${ICON.spark}<span>${chips.length ? "Here's what I understood" : "I couldn't match anything"}</span>
      <button class="btn ghost sm" id="u-clear">Clear</button></div>
    ${chips.length ? `<div class="chips">${chips.map((c, i) => `<span class="chip ${/^must-have/.test(c.text) || /must-have/.test(c.text) ? "must" : ""}">
        <span class="cphrase">"${esc(c.phrase)}"</span> → ${esc(chipText(c.text))}
        <button type="button" class="cx" data-i="${i}" aria-label="Undo this">${ICON.x}</button></span>`).join("")}</div>`
      : `<div class="miss">Try words like sunny, good soil, cheap, low property tax, rural, near a city, on a lake, low crime, East Coast, Tennessee, under $250k, within 45 minutes.</div>`}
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
    mustSignature = "";
    syncModeControls();
    buildCriteriaUI();
    schedule();
  }));
}

/** Highlight the profile the current settings started from, and say what it does. */
function syncPresets() {
  $$("[data-preset]").forEach((b) => b.classList.toggle("on", b.dataset.preset === settings.preset));
  const p = HS.PRESETS.find((x) => x.id === settings.preset);
  $("#preset-blurb").textContent = p ? p.blurb : settings.preset === "search" ? "From your search. Change anything below." : "";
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
  mustSignature = "";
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
  map.on("mouseleave", "county-fill", () => {
    hover(null, null);
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  });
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
  if (!r.passes) return `Removed by ${r.fails.length > 1 ? `${r.fails.length} must-haves` : "a must-have"}`;
  return r.total === null ? "Not enough data"
    : `Score ${Math.round(r.total)} · #${fmtInt(ranks[id])} of ${fmtInt(ranked.length)}`;
}
