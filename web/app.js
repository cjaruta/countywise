// Homestead Scout map and controls.
//
// Data flow: metrics.json (raw values + percentiles) -> HS.scoreCounty with the
// user's settings (scoring.js) -> per-county results -> MapLibre feature state
// -> fill color. County shapes come from counties.pmtiles (vector tiles); the
// two are joined by geoid. Every control change re-runs that loop; with ~3,100
// counties it takes a few milliseconds, so the map recolors instantly.
//
// Two map modes:
//   total view  - your weighted total score (greens), with filters and must-haves
//   single view - one criterion over the whole country: a measured value in a
//                 themed color ramp, or that criterion's 0-100 score (red-green)

const TOTAL_COLORS = ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"]; // ColorBrewer Greens
const GRAY_FILTERED = "#ececec";
const GRAY_NODATA = "#b5b5b5";
const STORAGE_KEY = "homestead-scout-settings";

let settings = loadSettings();
let counties = {};        // geoid -> { name, bbox, raw, pct, ref } from metrics.json
let names = {};           // geoid -> "Sevier County, TN"
let bboxes = {};          // geoid -> [[minLng, minLat], [maxLng, maxLat]]
let results = {};         // geoid -> HS.scoreCounty result
let selectedId = null;
let view = null;          // null = total view; else { crit: id, part: metric | "score" }

const SRC = { source: "counties", sourceLayer: "counties" }; // feature-state target in the tiles

// Let MapLibre read "pmtiles://" URLs: one static file, fetched by byte ranges.
const pmtilesProtocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", pmtilesProtocol.tile);
const setState = (id, state) => map.setFeatureState({ ...SRC, id }, state);
const critById = (id) => settings.criteria.find((c) => c.id === id);
/** What a single-criterion view is showing: a scored criterion or an unscored info layer. */
const viewDef = () => (view.info ? HS.INFO_LAYERS.find((l) => l.id === view.crit) : critById(view.crit));

// ---------- settings persistence (per browser; safe if storage is blocked) ----------

function loadSettings() {
  try { return HS.mergeSettings(JSON.parse(localStorage.getItem(STORAGE_KEY))); }
  catch { return HS.defaultSettings(); }
}
function saveSettings() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch { /* private mode etc. */ }
}

// ---------- formatting ----------

function fmtValue(part, v) {
  if (v === null || v === undefined) return "no data";
  if (part.mode === "bool" || typeof v === "boolean") return v ? "yes" : "none";
  if (typeof v === "string") return v;
  const n = Number(v).toLocaleString(undefined, { maximumFractionDigits: part.digits ?? 2, minimumFractionDigits: 0 });
  if (part.unit === "$") return "$" + n;
  if (part.unit === "$/acre") return "$" + n + "/acre";
  return part.unit ? `${n} ${part.unit}` : n;
}
const fmtScore = (s) => (s === null || s === undefined ? "no data" : Math.round(s));
const fmtPct = (x) => (x >= 0.995 ? "100%" : x < 0.005 && x > 0 ? "<1%" : `${Math.round(x * 100)}%`);

// ---------- map ----------

const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/positron", // free, no API key
  center: [-95, 39],
  zoom: 3.6,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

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

map.on("load", async () => {
  // no-cache: re-check with the server each load, so new pipeline exports always show up.
  const metrics = await fetch("data/metrics.json", { cache: "no-cache" }).then((r) => r.json());
  counties = metrics.counties;
  for (const [g, c] of Object.entries(counties)) {
    names[g] = c.name;
    bboxes[g] = [[c.bbox[0], c.bbox[1]], [c.bbox[2], c.bbox[3]]];
  }
  document.getElementById("data-note").textContent =
    `Loaded: ${Object.keys(counties).length} counties. Data built ${metrics.generated}.`;

  const tilesUrl = new URL("data/counties.pmtiles", window.location.href).href;
  map.addSource("counties", { type: "vector", url: `pmtiles://${tilesUrl}`, promoteId: { counties: "geoid" } });
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer({ id: "county-fill", type: "fill", source: "counties", "source-layer": "counties",
    paint: { "fill-color": GRAY_NODATA, "fill-opacity": 0.85 } }, firstLabel);
  map.addLayer({ id: "county-line", type: "line", source: "counties", "source-layer": "counties",
    paint: {
      "line-color": ["case",
        ["boolean", ["feature-state", "selected"], false], "#d7301f",
        ["boolean", ["feature-state", "hover"], false], "#000", "#fff"],
      "line-width": ["case",
        ["boolean", ["feature-state", "selected"], false], 3,
        ["boolean", ["feature-state", "hover"], false], 2, 0.3],
    } }, firstLabel);

  const all = new maplibregl.LngLatBounds();
  Object.values(bboxes).forEach((b) => { all.extend(b[0]); all.extend(b[1]); });
  map.fitBounds(all, { padding: 30, duration: 0 });

  buildCriteriaUI();
  buildFiltersUI();
  setUpMapInteraction();
  recompute();
});

// ---------- scoring loop ----------

let pending = false;
/** Batch rapid slider moves into one recompute per animation frame. */
function schedule() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; recompute(); saveSettings(); });
}

function recompute() {
  for (const [geoid, county] of Object.entries(counties)) results[geoid] = HS.scoreCounty(settings, county);
  if (view) paintSingle(); else paintTotal();
  renderTopList();
  renderFilterCount();
  renderRemaining();
  updateCards();
  if (selectedId) renderDetails(selectedId);
}

const ABSOLUTE_BREAKS = [40, 55, 70, 85];       // fixed bands for the "Absolute" color option
const SURVIVOR_COLOR = "#31a354";               // eliminate mode: one color for "still in"
const FADED = "#f6f6f6";                        // passing, but outside "highlight top N"

const MODE_HELP = {
  rank: "Every county gets a weighted score; nothing is removed except by filters and must-haves.",
  eliminate: "Importance becomes a cutoff: 1 = none, each step +10, 10 = must score 90+. Counties below any cutoff are removed. No data never eliminates.",
  hybrid: "Cutoffs remove counties first (as in Eliminate), then the survivors are ranked by weighted score.",
};

/** Total view: depends on mode, color scale, and "highlight top N". */
function paintTotal() {
  const survivors = Object.entries(results).filter(([, r]) => r.passes && r.total !== null);
  const topIds = settings.topN > 0
    ? new Set([...survivors].sort((a, b) => b[1].total - a[1].total).slice(0, settings.topN).map(([g]) => g))
    : null;
  for (const [geoid, r] of Object.entries(results)) {
    setState(geoid, {
      total: r.total ?? 0, nodata: r.total === null, filtered: !r.passes,
      faded: !!topIds && r.passes && r.total !== null && !topIds.has(geoid),
    });
  }
  const shown = survivors.filter(([g]) => !topIds || topIds.has(g)).map(([, r]) => r.total);
  const single = settings.mode === "eliminate";
  // Quantile groups are meaningless for a handful of counties, so fall back to fixed bands.
  const absolute = settings.colorScale === "absolute" || shown.length < 10;
  const breaks = absolute ? ABSOLUTE_BREAKS : shown.length ? quantileBreaks(shown, TOTAL_COLORS.length) : [20, 40, 60, 80];
  const color = single ? SURVIVOR_COLOR : stepOn("total", TOTAL_COLORS, breaks);
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "filtered"], false], GRAY_FILTERED,
    ["boolean", ["feature-state", "nodata"], false], GRAY_NODATA,
    ["boolean", ["feature-state", "faded"], false], FADED,
    color]);

  const el = document.getElementById("legend");
  if (!shown.length) { el.innerHTML = "<div class='title'>No counties left: loosen a cutoff, must-have, or filter</div>"; return; }
  let rows;
  if (single) {
    rows = legendRow(SURVIVOR_COLOR, `Survives every cutoff (${survivors.length})`);
  } else {
    const lo = absolute ? 0 : Math.min(...shown), hi = absolute ? 100 : Math.max(...shown);
    const edges = [lo, ...breaks, hi];
    rows = TOTAL_COLORS.map((c, i) => legendRow(c, `${Math.round(edges[i])} to ${Math.round(edges[i + 1])}`)).join("");
  }
  const title = single ? "Eliminate mode" :
    `${settings.mode === "hybrid" ? "Hybrid: survivors ranked" : "Your total score"} (0-100), ${absolute ? "fixed bands" : "5 equal groups"}`;
  const fewNote = settings.colorScale !== "absolute" && shown.length < 10
    ? `<div class="hint">Only ${shown.length} counties left, so fixed bands are used. Lower some importances or switch criteria off to see more.</div>` : "";
  el.innerHTML = `<div class="title">${title}</div>${fewNote}${rows}` +
    (topIds ? legendRow(FADED, `Passes, but outside your top ${settings.topN}`) : "") +
    legendRow(GRAY_FILTERED, settings.mode === "rank" ? "Ruled out by filters or must-haves" : "Eliminated (cutoffs, must-haves, filters)") +
    legendRow(GRAY_NODATA, "Not enough data");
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
  let colors, breaks, labels;
  if (!values.length) {
    // Nothing to show yet (e.g. drive times before the ORS run): everything gray.
    map.setPaintProperty("county-fill", "fill-color", GRAY_NODATA);
    document.getElementById("legend").innerHTML = `<div class="title">${crit.label}: no data loaded yet</div>
      <button class="small" id="back-total">Back to total score</button>`;
    document.getElementById("back-total").addEventListener("click", () => setView(null));
    return;
  }
  if (view.part === "score") {
    colors = HS.RAMPS.score;
    breaks = [1, 2, 3, 4, 5, 6].map((i) => (100 * i) / 7);
    labels = classLabels([0, ...breaks, 100], (x) => Math.round(x));
  } else if (part.categorical) {
    colors = ["#4daf4a", "#bdbdbd"]; // 0 = false/none (green), 1 = true (gray)
    breaks = [0.5];
    labels = part.categories || ["No state income tax", "Has a state income tax"];
  } else {
    colors = [...HS.RAMPS[part.ramp]];
    if (part.reverse) colors.reverse();
    breaks = part.diverging ? divergingBreaks(values) : quantileBreaks(values, colors.length);
    const edges = [Math.min(...values), ...breaks, Math.max(...values)];
    // Round inner edges for readability; keep the true minimum and maximum.
    const shown = edges.map((x, i) => (i === 0 || i === edges.length - 1 ? x : roundNice(x)));
    labels = classLabels(shown, (x) => fmtValue(part, x));
  }
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "vnull"], false], GRAY_NODATA,
    stepOn("v", colors, breaks)]);

  const partButtons = [...crit.parts.map((p) => [p.metric, p.label]), ...(view.info ? [] : [["score", "Score: bad to good"]])]
    .map(([id, label]) => `<button class="small ${view.part === id ? "on" : ""}" data-part="${id}">${label}</button>`).join("");
  const title = view.part === "score"
    ? `${crit.label}: your 0-100 score (red = bad, green = good)`
    : `${crit.label}: ${part.label}${part.sizeOptions ? ` (${part.sizeOptions[part.metric]})` : ""}`;
  const note = view.part === "score" ? "Uses your scoring settings for this criterion."
    : part.categorical ? "" : part.diverging ? "Blue = shrinking, red = growing." : "7 groups with about equal numbers of counties.";
  const el = document.getElementById("legend");
  el.innerHTML = `<div class="title">${title}</div>
    <div class="part-switch">${partButtons}</div>
    ${colors.map((c, i) => legendRow(c, labels[i])).join("")}
    ${legendRow(GRAY_NODATA, "No data")}
    <div class="hint">${note} Filters are not applied in this view.${view.info ? " Information only: never scored." : ""}</div>
    <button class="small" id="back-total">Back to total score</button>`;
  el.querySelectorAll("[data-part]").forEach((b) => b.addEventListener("click", () => { view.part = b.dataset.part; recompute(); }));
  el.querySelector("#back-total").addEventListener("click", () => setView(null));
}

/** Round a class edge to 2 significant digits so the legend reads cleanly. */
function roundNice(x) {
  if (x === 0 || !Number.isFinite(x)) return x;
  const mag = 10 ** (Math.floor(Math.log10(Math.abs(x))) - 1);
  return Math.round(x / mag) * mag;
}
function classLabels(edges, fmt) {
  return edges.slice(0, -1).map((e, i) => `${fmt(e)} to ${fmt(edges[i + 1])}`);
}
const legendRow = (color, text) =>
  `<div class="legend-row"><span class="legend-swatch" style="background:${color}"></span>${text}</div>`;

function setView(next) {
  view = next;
  recompute();
}

// ---------- criterion cards ----------

function buildCriteriaUI() {
  const root = document.getElementById("criteria");
  root.innerHTML = "";
  settings.criteria.filter((c) => !c.group).forEach((crit) => root.appendChild(criterionCard(crit)));
  const demo = document.createElement("h3");
  demo.className = "group-head";
  demo.innerHTML = "Demographics <span class='hint'>(off by default: check the ones you care about)</span>";
  root.appendChild(demo);
  settings.criteria.filter((c) => c.group === "demographics").forEach((crit) => root.appendChild(criterionCard(crit)));
  const info = document.createElement("div");
  info.className = "info-layers";
  info.innerHTML = `<h3 class="group-head">Data layers <span class="hint">(view only, never scored)</span></h3>` +
    HS.INFO_LAYERS.map((layer) => `<div class="crit info"><div class="crit-head"><span class="name">${layer.label}</span>
      <button class="view-btn" data-info="${layer.id}">Map</button></div>
      <div class="summary">${layer.parts.map((p) => p.label).join(", ")}. Shown in county details too.</div></div>`).join("");
  info.querySelectorAll("[data-info]").forEach((b) => b.addEventListener("click", () => {
    const layer = HS.INFO_LAYERS.find((l) => l.id === b.dataset.info);
    setView(view && view.info && view.crit === layer.id ? null : { crit: layer.id, part: layer.parts[0].metric, info: true });
  }));
  root.appendChild(info);
}

function criterionCard(crit) {
  const card = document.createElement("div");
  card.className = "crit";
  card.dataset.id = crit.id;
  card.innerHTML = `
    <div class="crit-head">
      <input type="checkbox" class="enabled" ${crit.enabled ? "checked" : ""}
        title="Uncheck if this doesn't matter to you" aria-label="${crit.label} on/off">
      <span class="name">${crit.label}</span>
      <button class="view-btn" title="Show only ${crit.label} on the map" aria-label="Map ${crit.label}">Map</button>
    </div>
    <div class="crit-weight">
      <span class="lbl">Importance</span>
      <input type="range" class="importance" min="1" max="10" step="1" value="${crit.importance}" aria-label="${crit.label} importance">
      <span class="w"></span>
      <span class="share" title="Share of your total score"></span>
    </div>
    <div class="summary"></div>
    <details><summary>How it's scored</summary>
      <div class="help">${crit.help}</div>
      <div class="must row"><label><input type="checkbox" class="must-on" ${crit.must.on ? "checked" : ""}>
        Must-have: score at least</label>
        <input type="number" class="must-min" min="0" max="100" step="5" value="${crit.must.min}"></div>
      <div class="parts"></div>
    </details>`;
  card.querySelector(".enabled").addEventListener("change", (e) => { crit.enabled = e.target.checked; schedule(); });
  card.querySelector(".importance").addEventListener("input", (e) => { crit.importance = Number(e.target.value); schedule(); });
  card.querySelector(".view-btn").addEventListener("click", () => {
    setView(view && view.crit === crit.id ? null : { crit: crit.id, part: crit.parts[0].metric });
  });
  card.querySelector(".must-on").addEventListener("change", (e) => { crit.must.on = e.target.checked; schedule(); });
  card.querySelector(".must-min").addEventListener("change", (e) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) { crit.must.min = Math.max(0, Math.min(100, v)); schedule(); }
  });
  const parts = card.querySelector(".parts");
  crit.parts.forEach((part) => parts.appendChild(partControls(crit, part)));
  return card;
}

/** "N of 3,109 counties remain" under the mode controls. */
function renderRemaining() {
  const all = Object.values(results);
  const left = all.filter((r) => r.passes && r.total !== null).length;
  document.getElementById("remaining").textContent =
    `${left.toLocaleString()} of ${all.length.toLocaleString()} counties ${settings.mode === "rank" ? "in play" : "remain"}`;
  document.getElementById("mode-help").textContent = MODE_HELP[settings.mode];
}

/** How many counties each criterion's cutoff removes on its own (eliminate/hybrid). */
function cutCounts() {
  const counts = {};
  for (const c of settings.criteria) counts[c.id] = 0;
  for (const r of Object.values(results)) for (const id of r.cutFail) counts[id]++;
  return counts;
}

/** Refresh what depends on settings: shares, summaries, on/off look, active map button. */
function updateInfoButtons() {
  document.querySelectorAll("[data-info]").forEach((b) => b.classList.toggle("on", !!view && view.info && view.crit === b.dataset.info));
}

function updateCards() {
  updateInfoButtons();
  const shares = HS.shares(settings);
  const cutting = settings.mode !== "rank";
  const cuts = cutting ? cutCounts() : {};
  for (const crit of settings.criteria) {
    const card = document.querySelector(`.crit[data-id="${crit.id}"]`);
    if (!card) continue;
    card.classList.toggle("off", !crit.enabled);
    card.querySelector(".view-btn").classList.toggle("on", !!view && !view.info && view.crit === crit.id);
    card.querySelector(".w").textContent = crit.importance;
    card.querySelector(".share").textContent = crit.enabled ? `${fmtPct(shares[crit.id])} of total` : "off";
    const must = crit.must.on && crit.enabled ? ` Must score ${crit.must.min}+.` : "";
    card.querySelector(".summary").textContent =
      crit.parts.map((p) => (crit.parts.length > 1 ? `${p.label}: ` : "") + HS.describePart(p)).join("; ") + "." + must;
    const noData = crit.parts.every((p) => Object.values(counties).every((c) => c.raw[p.metric] == null));
    if (noData) card.querySelector(".summary").textContent += " No data loaded yet.";
    let cut = card.querySelector(".cut");
    if (!cut) { cut = document.createElement("div"); cut.className = "cut"; card.querySelector(".summary").after(cut); }
    cut.textContent = cutting && crit.enabled
      ? (HS.cutoff(crit) > 0
          ? (HS.isYesNo(crit) ? `Deal-breaker: removes ${cuts[crit.id].toLocaleString()} counties` :
             `Cutoff: must score ${HS.cutoff(crit)}+ · removes ${cuts[crit.id].toLocaleString()} counties on its own`)
          : HS.isYesNo(crit) ? `Cutoff: none until importance ${HS.BOOL_CUT_AT} (yes/no criterion)` : "Cutoff: none (importance 1)")
      : "";
  }
}

function partControls(crit, part) {
  const box = document.createElement("div");
  box.className = "part";
  const render = () => {
    const modeOptions = part.mode === "bool"
      ? [["false", "Better without it"], ["true", "Better with it"]]
      : [["higher", "More is better"], ["lower", "Less is better"], ["band", "Ideal range"]];
    const current = part.mode === "bool" ? String(part.good) : part.mode;
    box.innerHTML = `
      <div><b>${part.label}</b></div>
      <div class="row"><label>Scoring</label>
        <select class="mode">${modeOptions.map(([v, t]) => `<option value="${v}" ${v === current ? "selected" : ""}>${t}</option>`).join("")}</select>
      </div>
      ${part.sizeOptions ? `<div class="row"><label>City size</label><select class="size">${Object.entries(part.sizeOptions)
        .map(([m, t]) => `<option value="${m}" ${m === part.metric ? "selected" : ""}>${t}</option>`).join("")}</select></div>` : ""}
      ${crit.parts.length > 1 ? `<div class="row"><label>Share of "${crit.label}"</label>
        <input class="mix" type="range" min="0" max="5" step="1" value="${part.mix}"><span class="mixv">${part.mix}</span></div>` : ""}
      ${part.mode === "band" ? curveEditor(part) : ""}`;
    box.querySelector(".mode").addEventListener("change", (e) => {
      if (part.mode === "bool") part.good = e.target.value === "true";
      else {
        part.mode = e.target.value;
        if (part.mode === "band" && !part.curve) {
          part.curve = HS.defaultCurve(Object.values(counties).map((c) => c.raw[part.metric]));
        }
      }
      render();
      schedule();
    });
    box.querySelector(".size")?.addEventListener("change", (e) => {
      part.metric = e.target.value;
      if (view && view.crit === crit.id && view.part !== "score") view.part = part.metric;
      schedule();
    });
    const mix = box.querySelector(".mix");
    if (mix) mix.addEventListener("input", () => {
      part.mix = Number(mix.value);
      box.querySelector(".mixv").textContent = part.mix;
      schedule();
    });
    box.querySelectorAll(".curve input").forEach((inp) => inp.addEventListener("change", () => {
      const i = Number(inp.dataset.i), j = Number(inp.dataset.j);
      const v = Number(inp.value);
      if (!Number.isFinite(v)) return;
      part.curve[i][j] = j === 1 ? Math.max(0, Math.min(100, v)) : v;
      part.curve.sort((a, b) => a[0] - b[0]);
      render();
      schedule();
    }));
    box.querySelector(".add-pt")?.addEventListener("click", () => {
      const last = part.curve[part.curve.length - 1];
      part.curve.push([last[0] * 1.5 || 1, last[1]]);
      render(); schedule();
    });
    box.querySelector(".del-pt")?.addEventListener("click", () => {
      if (part.curve.length > 2) { part.curve.pop(); render(); schedule(); }
    });
  };
  render();
  return box;
}

function curveEditor(part) {
  const rows = part.curve.map(([x, y], i) => `<tr>
      <td><input type="number" step="any" value="${x}" data-i="${i}" data-j="0" aria-label="value"></td>
      <td>${part.unit} &rarr;</td><td><input type="number" step="1" min="0" max="100" value="${y}" data-i="${i}" data-j="1" aria-label="score"></td>
      <td>points</td></tr>`).join("");
  return `<table class="curve">${rows}</table>
    <div class="row"><button class="small add-pt">+ point</button><button class="small del-pt">- point</button>
    <span class="hint">Straight lines between points; flat beyond the ends.</span></div>`;
}

/** Put the mode/color/top-N controls in sync with settings (on load and after reset). */
function syncModeControls() {
  document.getElementById("mode").value = settings.mode;
  document.getElementById("color-scale").value = settings.colorScale;
  document.getElementById("top-n").value = settings.topN;
}
document.getElementById("mode").addEventListener("change", (e) => { settings.mode = e.target.value; schedule(); });
document.getElementById("color-scale").addEventListener("change", (e) => { settings.colorScale = e.target.value; schedule(); });
document.getElementById("top-n").addEventListener("change", (e) => {
  const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
  settings.topN = n; e.target.value = n; schedule();
});
syncModeControls();

document.getElementById("reset").addEventListener("click", () => {
  settings = HS.defaultSettings();
  view = null;
  syncModeControls();
  buildCriteriaUI();
  buildFiltersUI();
  schedule();
});

// ---------- filters ----------

function buildFiltersUI() {
  const root = document.getElementById("filters");
  root.innerHTML = "";
  for (const f of settings.filters) {
    const row = document.createElement("div");
    row.className = "filter";
    const valueInput = f.op === "is" ? ""
      : f.choices ? `<select class="fval">${f.choices.map((c) => `<option value="${c}" ${c === f.value ? "selected" : ""}>${c}</option>`).join("")}</select>`
      : `<input type="number" step="any" value="${f.value}">`;
    const sizeInput = f.sizeOptions ? ` of a <select class="fsize">${Object.entries(f.sizeOptions)
      .map(([m, t]) => `<option value="${m}" ${m === f.metric ? "selected" : ""}>${t}</option>`).join("")}</select> city` : "";
    row.innerHTML = `<label><input type="checkbox" ${f.enabled ? "checked" : ""}> ${f.label}</label>` +
      (f.op === "is" ? "" : `${valueInput} <span class="hint">${f.unit || ""}</span>${sizeInput}`);
    row.querySelector("input[type=checkbox]").addEventListener("change", (e) => { f.enabled = e.target.checked; schedule(); });
    row.querySelector("input[type=number], select.fval")?.addEventListener("change", (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v)) { f.value = v; schedule(); }
    });
    row.querySelector("select.fsize")?.addEventListener("change", (e) => { f.metric = e.target.value; schedule(); });
    root.appendChild(row);
  }
}

function renderFilterCount() {
  const total = Object.keys(results).length;
  const passing = Object.values(results).filter((r) => r.passes).length;
  const musts = settings.criteria.filter((c) => c.enabled && c.must.on).length;
  document.getElementById("filter-count").textContent =
    `${passing} of ${total} counties pass your filters` + (musts ? ` and ${musts} must-have(s).` : ".");
}

// ---------- top 20 ----------

function renderTopList() {
  const top = Object.entries(results)
    .filter(([, r]) => r.passes && r.total !== null)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 20);
  const list = document.getElementById("top-list");
  list.innerHTML = top.length
    ? top.map(([g, r]) => `<li data-geoid="${g}">${names[g]}<span class="score">${Math.round(r.total)}</span></li>`).join("")
    : "<p class='hint'>No counties pass your filters and must-haves.</p>";
  list.querySelectorAll("li").forEach((li) => li.addEventListener("click", () => {
    const g = li.dataset.geoid;
    map.fitBounds(bboxes[g], { padding: 120, maxZoom: 7.5 });
    select(g);
  }));
}

// ---------- county details ----------

function select(geoid) {
  if (selectedId) setState(selectedId, { selected: false });
  selectedId = geoid;
  if (geoid) setState(geoid, { selected: true });
  renderDetails(geoid);
}

function renderDetails(geoid) {
  const el = document.getElementById("details");
  if (!geoid) { el.hidden = true; return; }
  const county = counties[geoid], r = results[geoid];
  const weightSum = settings.criteria.reduce((a, c) => a + (r.subs[c.id] !== null ? HS.effectiveWeight(c) : 0), 0);
  const rows = settings.criteria.map((c) => {
    const s = r.subs[c.id];
    const points = !c.enabled || s === null || weightSum === 0 || r.total === null
      ? null : (HS.effectiveWeight(c) * s) / weightSum;
    const raws = c.parts.map((p) => `<div class="raw">${p.label}: <b>${fmtValue(p, county.raw[p.metric])}</b></div>`).join("") +
      (c.extra || []).map((x) => `<div class="raw">${x.label}: <b>${county.raw[x.field] ?? "no data"}</b></div>`).join("");
    const failed = r.mustFail.includes(c.id) ? ` <span class="filtered">below must-have ${c.must.min}</span>`
      : r.cutFail.includes(c.id) ? ` <span class="filtered">below cutoff ${HS.cutoff(c)}</span>` : "";
    return `<div class="drow ${c.enabled ? "" : "off"}">
      <div class="top"><span class="cname">${c.label}${failed}</span>
        <span class="nums">score ${fmtScore(s)} · ${c.enabled
          ? `importance ${c.importance} · ${points === null ? "-" : points.toFixed(1) + " pts"}` : "off"}</span></div>
      <div class="bar"><span style="width:${s === null ? 0 : Math.max(0, Math.min(100, s))}%"></span></div>
      ${raws}</div>`;
  }).join("");
  el.innerHTML = `<button class="close" aria-label="Close">×</button>
    <h2>${names[geoid]}</h2>
    <div class="total">Total: <b>${r.total === null
      ? `not enough data (${r.nScores} of ${r.needed} needed)` : Math.round(r.total) + " / 100"}</b></div>
    ${r.passes ? "" : `<div class="filtered">Ruled out by your ${r.mustFail.length ? "must-haves" : r.cutFail.length ? "cutoffs" : "filters"}.</div>`}
    ${rows}
    ${HS.INFO_LAYERS.map((l) => `<div class="drow info"><div class="top"><span class="cname">${l.label}</span>
      <span class="nums">not scored</span></div>${l.parts.map((p) =>
        `<div class="raw">${p.label}: <b>${fmtValue(p, county.raw[p.metric])}</b></div>`).join("")}</div>`).join("")}
    <p class="hint">Bar = 0-100 score for that criterion. Points = its share of the total.
    Percentile scores are relative to all loaded counties.</p>`;
  el.querySelector(".close").addEventListener("click", () => select(null));
  el.hidden = false;
}

// ---------- hover + click ----------

function setUpMapInteraction() {
  const tooltip = document.getElementById("tooltip");
  let hoveredId = null;
  map.on("mousemove", "county-fill", (e) => {
    const id = e.features[0].id;
    if (hoveredId !== id) {
      if (hoveredId !== null) setState(hoveredId, { hover: false });
      hoveredId = id;
      setState(id, { hover: true });
    }
    tooltip.innerHTML = `<div class="name">${names[id]}</div><div>${tooltipText(id)}</div>`;
    const rect = map.getContainer().getBoundingClientRect();
    tooltip.style.left = `${rect.left + e.point.x + 14}px`;
    tooltip.style.top = `${rect.top + e.point.y + 14}px`;
    tooltip.hidden = false;
    map.getCanvas().style.cursor = "pointer";
  });
  map.on("mouseleave", "county-fill", () => {
    if (hoveredId !== null) setState(hoveredId, { hover: false });
    hoveredId = null;
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  });
  map.on("click", "county-fill", (e) => select(e.features[0].id));
}

function tooltipText(id) {
  const r = results[id];
  if (!r) return "";
  if (view) {
    const crit = viewDef();
    if (view.part === "score") return `${crit.label} score: ${fmtScore(r.subs[view.crit])}`;
    const part = crit.parts.find((p) => p.metric === view.part);
    return `${part.label}: ${fmtValue(part, counties[id].raw[view.part])}`;
  }
  if (!r.passes) return settings.mode === "rank" ? "ruled out" : "eliminated";
  return r.total === null ? "not enough data" : `score ${Math.round(r.total)}`;
}

// ---------- tabs ----------

document.querySelectorAll(".tab").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
  document.querySelectorAll(".tab-body").forEach((s) => (s.hidden = s.id !== `tab-${btn.dataset.tab}`));
}));
