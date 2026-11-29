// Homestead Scout map and controls.
//
// Data flow: metrics.json (raw values + percentiles) -> HS.scoreCounty with the
// user's settings (scoring.js) -> per-county results -> MapLibre feature state
// -> fill color. County shapes come from counties.pmtiles (vector tiles); the
// two are joined by geoid. Every control change re-runs that loop; with ~3,100
// counties it takes a few milliseconds, so the map recolors instantly.
//
// Two map modes:
//   total view  - your match score (greens); counties failing a requirement are gray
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
let analysis = null;      // HS.analyze: what each requirement removes
let ranks = {};           // geoid -> national rank among counties that meet the requirements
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

// Which theme sections are open. Only a convenience, so it lives apart from settings.
const UI_KEY = "homestead-scout-ui";
let ui = (() => { try { return JSON.parse(localStorage.getItem(UI_KEY)) || { open: {} }; } catch { return { open: {} }; } })();
function saveUi() { try { localStorage.setItem(UI_KEY, JSON.stringify(ui)); } catch { /* ignore */ } }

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
  counties = HS.prepareCounties(metrics.counties);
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
  analysis = HS.analyze(settings, results);
  const ranked = Object.entries(results).filter(([, r]) => r.passes && r.total !== null).sort((a, b) => b[1].total - a[1].total);
  ranks = Object.fromEntries(ranked.map(([g], i) => [g, i + 1]));
  ranks.n = ranked.length;
  if (view) paintSingle(); else paintTotal();
  renderTopList();
  renderRemaining();
  renderMustHaves();
  renderCutting();
  updateCards();
  if (selectedId) renderDetails(selectedId);
}

const ABSOLUTE_BREAKS = [40, 55, 70, 85];       // fixed bands for the "Absolute" color option
const FADED = "#f6f6f6";                        // passing, but outside "highlight top N"

/** Total view: match score of counties meeting every requirement; color scale and "highlight top N". */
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
  // Quantile groups are meaningless for a handful of counties, so fall back to fixed bands.
  const absolute = settings.colorScale === "absolute" || shown.length < 10;
  const breaks = absolute ? ABSOLUTE_BREAKS : shown.length ? quantileBreaks(shown, TOTAL_COLORS.length) : [20, 40, 60, 80];
  const color = stepOn("total", TOTAL_COLORS, breaks);
  map.setPaintProperty("county-fill", "fill-color", ["case",
    ["boolean", ["feature-state", "filtered"], false], GRAY_FILTERED,
    ["boolean", ["feature-state", "nodata"], false], GRAY_NODATA,
    ["boolean", ["feature-state", "faded"], false], FADED,
    color]);

  const el = document.getElementById("legend");
  if (!shown.length) { el.innerHTML = "<div class='title'>No counties left: relax a requirement</div>"; return; }
  const lo = absolute ? 0 : Math.min(...shown), hi = absolute ? 100 : Math.max(...shown);
  const edges = [lo, ...breaks, hi];
  const rows = TOTAL_COLORS.map((c, i) => legendRow(c, `${Math.round(edges[i])} to ${Math.round(edges[i + 1])}`)).join("");
  const title = `Match score (0-100), ${absolute ? "fixed bands" : "5 equal groups"}`;
  const fewNote = settings.colorScale !== "absolute" && shown.length < 10
    ? `<div class="hint">Only ${shown.length} counties left, so fixed bands are used.</div>` : "";
  el.innerHTML = `<div class="title">${title}</div>${fewNote}${rows}` +
    (topIds ? legendRow(FADED, `Passes, but outside your top ${settings.topN}`) : "") +
    legendRow(GRAY_FILTERED, "Ruled out by a requirement") +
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
      <button class="small" id="back-total">Back to match score</button>`;
    document.getElementById("back-total").addEventListener("click", () => setView(null));
    return;
  }
  if (view.part === "score") {
    colors = HS.RAMPS.score;
    breaks = [1, 2, 3, 4, 5, 6].map((i) => (100 * i) / 7);
    labels = classLabels([0, ...breaks, 100], (x) => Math.round(x));
  } else if (part.categorical) {
    colors = part.catColors || ["#4daf4a", "#bdbdbd"]; // default: 0 = false/none (green), 1 = true (gray)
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
    <div class="hint">${note} Requirements are not applied in this view.${view.info ? " Information only: never scored." : ""}</div>
    <button class="small" id="back-total">Back to match score</button>`;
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
  for (const theme of HS.THEMES) root.appendChild(themeSection(theme));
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

/**
 * One collapsible theme: header with a summary and a "Prefer all" slider that
 * sets every criterion in the theme at once; the criterion cards inside.
 */
function themeSection(theme) {
  const crits = settings.criteria.filter((c) => c.theme === theme.id);
  const sec = document.createElement("div");
  sec.className = "theme";
  sec.dataset.theme = theme.id;
  sec.innerHTML = `
    <div class="theme-bar">
      <button class="theme-head" aria-expanded="false">
        <span class="toggle" aria-hidden="true"></span>
        <span class="tname">${theme.label}</span>
        <span class="tsum"></span>
        <span class="tlist">${crits.map((c) => c.label).join(" · ")}</span>
      </button>
      ${crits.every((c) => c.filterOnly) ? "" : `<div class="theme-levels"><span class="lbl">Set all</span>
        <span class="levels small" role="group" aria-label="Set every ${theme.label} criterion">${HS.LEVELS.filter(([id]) => id !== "must")
          .map(([id, label]) => `<button type="button" class="lv lv-${id}" data-level="${id}">${label}</button>`).join("")}</span>
        <span class="share tshare"></span></div>`}
      ${theme.note ? `<div class="hint tnote">${theme.note}</div>` : ""}
    </div>
    <div class="theme-body"></div>`;
  const body = sec.querySelector(".theme-body");
  crits.forEach((crit) => body.appendChild(criterionCard(crit)));
  const head = sec.querySelector(".theme-head");
  const setOpen = (open) => {
    body.hidden = !open;
    sec.classList.toggle("open", open);
    head.setAttribute("aria-expanded", String(open));
    sec.querySelector(".toggle").textContent = open ? "\u25BE" : "\u25B8";
  };
  setOpen(!!ui.open[theme.id]);
  // The whole header bar toggles; the "Set all" buttons below it don't.
  head.addEventListener("click", () => { ui.open[theme.id] = body.hidden; setOpen(body.hidden); saveUi(); });
  sec.querySelectorAll(".theme-levels .lv").forEach((b) => b.addEventListener("click", () => {
    for (const c of crits) { HS.setLevel(c, b.dataset.level); rerenderParts(c); }
    schedule();
  }));
  return sec;
}

/** Theme headers: how many criteria are preferred/required, the theme's share, and the slider. */
function updateThemes() {
  const shares = HS.shares(settings);
  for (const theme of HS.THEMES) {
    const sec = document.querySelector(`.theme[data-theme="${theme.id}"]`);
    if (!sec) continue;
    const crits = settings.criteria.filter((c) => c.theme === theme.id);
    const nPref = crits.filter(HS.isPreferred).length;
    const nReq = crits.reduce((a, c) => a + c.parts.filter(HS.isActive).length, 0);
    const share = crits.reduce((a, c) => a + shares[c.id], 0);
    if (crits.every((c) => c.filterOnly)) {   // Location: just say whether it's limiting anything
      sec.querySelector(".tsum").textContent = nReq ? HS.describeRequire(crits[0].parts[0]) : "anywhere";
      sec.classList.toggle("has-req", nReq > 0);
      continue;
    }
    const level = HS.levelOf(crits[0]);
    const same = crits.every((c) => HS.levelOf(c) === level);
    sec.querySelectorAll(".theme-levels .lv").forEach((b) => b.classList.toggle("on", same && b.dataset.level === level));
    sec.querySelector(".tshare").textContent = share > 0 ? `${fmtPct(share)} of score` : "not scored";
    sec.querySelector(".tsum").textContent = nReq ? `${nReq} must-have${nReq > 1 ? "s" : ""}` : "";
    sec.classList.toggle("has-req", nReq > 0);
    sec.classList.toggle("all-off", nPref === 0 && nReq === 0);
  }
}

/** The Location card: pick a region, or tick individual states. */
function locationCard(crit) {
  const part = crit.parts[0];
  const card = document.createElement("div");
  card.className = "crit loc";
  card.dataset.id = crit.id;
  card.innerHTML = `
    <div class="crit-head"><span class="name">${crit.label}</span><span class="state"></span></div>
    <div class="row"><label>Region <select class="loc-region"><option value="">Anywhere</option>
      ${Object.entries(HS.REGIONS).map(([id, r]) => `<option value="${id}">${r.label}</option>`).join("")}
      <option value="custom">States I pick below</option></select></label></div>
    <div class="reqs"></div>
    <details class="more"><summary>Pick states</summary>
      <div class="help">${crit.help}</div>
      <div class="state-grid">${HS.STATES.map((s) => `<label><input type="checkbox" value="${s}"> ${s}</label>`).join("")}</div>
    </details>`;
  card.querySelector(".loc-region").addEventListener("change", (e) => {
    const v = e.target.value;
    if (v === "") HS.setLocation(settings, null, []);
    else if (v !== "custom") HS.setLocation(settings, v);
    else HS.setLocation(settings, null, part.require.states);
    schedule();
  });
  card.querySelectorAll(".state-grid input").forEach((box) => box.addEventListener("change", () => {
    const picked = [...card.querySelectorAll(".state-grid input")].filter((b) => b.checked).map((b) => b.value);
    HS.setLocation(settings, null, picked);
    schedule();
  }));
  return card;
}

/** Keep the Location card's region menu and state boxes in step with settings. */
function updateLocationCard(crit, card, byKey) {
  const r = crit.parts[0].require;
  const sel = card.querySelector(".loc-region");
  if (document.activeElement !== sel) sel.value = !HS.isActive(crit.parts[0]) ? "" : r.region || "custom";
  card.querySelectorAll(".state-grid input").forEach((b) => { b.checked = HS.isActive(crit.parts[0]) && r.states.includes(b.value); });
  const q = byKey[HS.reqKey(crit, 0)];
  card.classList.toggle("off", !q);
  card.querySelector(".state").textContent = q ? "must-have" : "anywhere";
  card.querySelector(".state").className = `state ${q ? "require" : "ignore"}`;
  card.querySelector(".reqs").innerHTML = q
    ? `<div class="cut">${HS.describeRequire(crit.parts[0])}: ${r.states.join(", ")} · removes ${q.removes.toLocaleString()}</div>` : "";
}

function criterionCard(crit) {
  if (crit.filterOnly) return locationCard(crit);
  const card = document.createElement("div");
  card.className = "crit";
  card.dataset.id = crit.id;
  card.innerHTML = `
    <div class="crit-head">
      <span class="name">${crit.label}</span>
      <span class="must-badge" hidden>must-have</span>
      <span class="share" title="Share of your match score"></span>
      <button class="view-btn" title="Show only ${crit.label} on the map" aria-label="Map ${crit.label}">Map</button>
    </div>
    <div class="levels" role="group" aria-label="How much ${crit.label} matters">${HS.LEVELS.map(([id, label]) => `<button type="button" class="lv lv-${id}" data-level="${id}">${label}</button>`).join("")}</div>
    <div class="plain"></div>
    <div class="reqs"></div>
    <details class="more"><summary>details</summary>
      <div class="help">${crit.help}</div>
      <div class="dirs">${crit.parts.map((p, i) => `<div class="dir"><span class="dl">${crit.parts.length > 1 ? p.label : "What counts as better"}</span>
        <select class="dirsel" data-slot="${i}" aria-label="${p.label}: what counts as better"></select></div>`).join("")}</div>
      <div class="crit-weight"><span class="lbl">Exact weight</span>
        <input type="range" class="weight" min="0" max="10" step="1" value="${crit.weight}" aria-label="${crit.label} exact weight, 0 to 10">
        <span class="w"></span></div>
      <div class="hint">Off 0 · Low 3 · Med 5 · High 8 · Must 10 (also a must-have). Each step doubles the pull.</div>
      <div class="parts"></div>
    </details>`;
  card.querySelectorAll(".levels .lv").forEach((b) => b.addEventListener("click", () => {
    HS.setLevel(crit, b.dataset.level);
    rerenderParts(crit);
    schedule();
  }));
  card.querySelector(".weight").addEventListener("input", (e) => {
    HS.setWeight(crit, Number(e.target.value));
    rerenderParts(crit);
    schedule();
  });
  card.querySelector(".view-btn").addEventListener("click", () => {
    setView(view && view.crit === crit.id ? null : { crit: crit.id, part: crit.parts[0].metric });
  });
  const parts = card.querySelector(".parts");
  crit.parts.forEach((part, i) => parts.appendChild(partControls(crit, part, i)));
  card.querySelectorAll(".dirsel").forEach((sel) => sel.addEventListener("change", () => {
    const i = Number(sel.dataset.slot), part = crit.parts[i];
    if (part.mode === "bool") part.good = sel.value === "true";
    else {
      part.mode = sel.value;
      if (part.mode === "band" && !part.curve) part.curve = HS.defaultCurve(Object.values(counties).map((c) => c.raw[part.metric]));
    }
    card.querySelector(`.part[data-slot="${i}"]`)._render();   // show or hide the curve editor
    schedule();
  }));
  return card;
}

/** Always-visible line at the top: how many counties match, the best one, and a link to the Top 25. */
function renderResultsBar() {
  const el = document.getElementById("results-bar");
  const best = Object.entries(results).filter(([, r]) => r.passes && r.total !== null).sort((a, b) => b[1].total - a[1].total);
  const n = best.length, all = Object.keys(results).length;
  el.innerHTML = n
    ? `<b>${n.toLocaleString()}</b> of ${all.toLocaleString()} counties match · Best: <a href="#" class="rb-best">${names[best[0][0]]}</a>
       (${Math.round(best[0][1].total)}) · <a href="#" class="rb-top">see Top 25</a>`
    : `<b>No counties match.</b> Loosen a must-have below.`;
  el.querySelector(".rb-best")?.addEventListener("click", (e) => {
    e.preventDefault();
    map.fitBounds(bboxes[best[0][0]], { padding: 120, maxZoom: 7.5 });
    select(best[0][0]);
  });
  el.querySelector(".rb-top")?.addEventListener("click", (e) => {
    e.preventDefault();
    document.querySelector('.tab[data-tab="top"]').click();
  });
}

/** "N of 3,109 counties meet your requirements" above the criteria. */
function renderRemaining() {
  renderResultsBar();
  const all = Object.values(results);
  const left = all.filter((r) => r.passes && r.total !== null).length;
  const nReq = analysis.reqs.length;
  const unknown = all.filter((r) => r.passes && r.unknown.length).length;
  document.getElementById("remaining").textContent = nReq
    ? `${left.toLocaleString()} of ${all.length.toLocaleString()} counties have all ${nReq} must-have${nReq > 1 ? "s" : ""}` +
      (unknown && settings.missing === "keep" ? ` (${unknown.toLocaleString()} kept with missing data)` : "")
    : `All ${all.length.toLocaleString()} counties in play. Add a must-have to narrow them down.`;
}

/** Refresh what depends on settings: shares, summaries, on/off look, active map button. */
function updateInfoButtons() {
  document.querySelectorAll("[data-info]").forEach((b) => b.classList.toggle("on", !!view && view.info && view.crit === b.dataset.info));
}

// ---------- "What's cutting": funnel, per-requirement table, near misses ----------

const NEAR_MISS_SHOWN = 10;

/** Does this county fail requirement `key` under the current missing-data policy? */
const failsReq = (r, key) => r.fails.includes(key) || (settings.missing === "drop" && r.unknown.includes(key));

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

function renderCutting() {
  const el = document.getElementById("cutting");
  const reqs = analysis.reqs;
  if (!reqs.length) { el.innerHTML = ""; return; }
  const entries = Object.entries(results);
  // Funnel: apply requirements biggest-first, counting what is left after each.
  const order = [...reqs].sort((a, b) => b.removes - a.removes);
  let left = entries;
  const steps = order.map((q) => {
    left = left.filter(([, r]) => !failsReq(r, q.key));
    return { q, left: left.length };
  });
  const n = entries.length;
  const bar = (count) => `<span class="fbar"><span style="width:${(100 * count) / n}%"></span></span>`;
  const funnel = `<div class="frow"><span class="flabel">All counties</span>${bar(n)}<span class="fnum">${n.toLocaleString()}</span></div>` +
    steps.map(({ q, left: c }) => `<div class="frow"><span class="flabel">${HS.describeRequire(q.part)}</span>${bar(c)}<span class="fnum">${c.toLocaleString()}</span></div>`).join("");
  // Near misses: best match scores first, since those are the ones worth relaxing for.
  const misses = analysis.nearMisses
    .map((m) => ({ ...m, total: results[m.geoid].total }))
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
  const reqByKey = Object.fromEntries(reqs.map((q) => [q.key, q]));
  const missRows = misses.slice(0, NEAR_MISS_SHOWN).map((m) => {
    const q = reqByKey[m.key];
    return `<li data-geoid="${m.geoid}"><b>${names[m.geoid]}</b> <span class="score">${m.total === null ? "-" : Math.round(m.total)}</span>
      <div class="hint">${q.crit.label}: ${missText(q.part, counties[m.geoid])}</div></li>`;
  }).join("");
  el.innerHTML = `<div class="cut-panel">
    <div class="cut-title">How your must-haves narrow it down</div>
    <div class="funnel">${funnel}</div>
    ${misses.length ? `<details class="near"><summary>Near misses: ${misses.length.toLocaleString()} counties fail exactly one must-have</summary>
      <ol class="near-list">${missRows}</ol>
      ${misses.length > NEAR_MISS_SHOWN ? `<p class="hint">Showing the ${NEAR_MISS_SHOWN} best-scoring.</p>` : ""}</details>` : ""}
  </div>`;
  const near = el.querySelector("details.near");
  if (near) {
    near.open = !!ui.nearOpen;
    near.addEventListener("toggle", () => { ui.nearOpen = near.open; saveUi(); });
  }
  el.querySelectorAll(".near-list li").forEach((li) => li.addEventListener("click", () => {
    const g = li.dataset.geoid;
    map.fitBounds(bboxes[g], { padding: 120, maxZoom: 7.5 });
    select(g);
  }));
}

const STATE_LABEL = { ignore: "ignored", prefer: "nice to have", require: "must-have", both: "must-have + ranked" };

/** Redraw a criterion's measurement boxes (Must-have checkbox and limit inputs) after a change elsewhere. */
function rerenderParts(crit) {
  document.querySelectorAll(`.part[data-crit="${crit.id}"]`).forEach((box) => box._render && box._render());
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

// ---------- Must-haves panel ----------

let mustSignature = "";   // rebuild the rows only when the set of must-haves changes (keeps focus while typing)

function mustLabel(q) {
  const size = q.part.sizeOptions ? ` (${q.part.sizeOptions[q.part.metric]})` : "";
  return q.crit.parts.length > 1 ? `${q.crit.label}: ${q.part.label}${size}` : `${q.crit.label}${size}`;
}

/** The inline editor for one must-have: "at most [ 300000 ] $", "[25] to [60] in", or the yes/no answer. */
function mustEditor(q) {
  const p = q.part, r = p.require;
  if (p.mode === "set") return `<select class="mregion">${Object.entries(HS.REGIONS)
    .map(([id, x]) => `<option value="${id}" ${id === r.region ? "selected" : ""}>${x.label}</option>`).join("")}
    ${r.region ? "" : `<option value="" selected>States you picked</option>`}</select>
    <span class="hint">${r.states.join(", ")}</span>`;
  if (p.mode === "bool") return `<span>${HS.describeRequire(p)}</span>`;
  const unit = `<span class="hint">${p.unit || ""}</span>`;
  const inp = (cls, v) => `<input type="number" step="any" class="${cls}" value="${v ?? ""}" placeholder="none">`;
  const size = p.sizeOptions ? ` to a <select class="msize">${Object.entries(p.sizeOptions)
    .map(([m, t]) => `<option value="${m}" ${m === p.metric ? "selected" : ""}>${t}</option>`).join("")}</select> city` : "";
  if (r.min !== null && r.max !== null) return `${inp("mmin", r.min)} to ${inp("mmax", r.max)} ${unit}${size}`;
  if (r.min !== null) return `at least ${inp("mmin", r.min)} ${unit}${size}`;
  return `at most ${inp("mmax", r.max)} ${unit}${size}`;
}

function renderMustHaves() {
  const el = document.getElementById("musthaves");
  const reqs = analysis.reqs;
  const sig = reqs.map((q) => `${q.key}:${q.part.metric}:${q.part.require.min === null}:${q.part.require.max === null}:` +
    `${q.part.require.region}:${(q.part.require.states || []).join("")}`).join("|");
  if (sig !== mustSignature) {
    mustSignature = sig;
    el.innerHTML = reqs.length ? reqs.map((q) => `<div class="must-row" data-key="${q.key}">
        <div class="mtop"><b>${mustLabel(q)}</b>${q.part.require.auto ? ` <span class="hint">(slider at 10)</span>` : ""}
          <button class="x" title="Remove this must-have" aria-label="Remove">\u00D7</button></div>
        <div class="medit">${mustEditor(q)}</div>
        <div class="mcount"></div></div>`).join("")
      : `<p class="hint">None yet. Click <b>Must-have</b> on any criterion, slide a nice-to-have to 10, or add one here.</p>`;
    el.querySelectorAll(".must-row").forEach((row) => {
      const q = reqs.find((x) => x.key === row.dataset.key);
      const rerender = () => { rerenderParts(q.crit); schedule(); };
      row.querySelector(".x").addEventListener("click", () => {
        q.part.require = { ...q.part.require, on: false, auto: false };
        if (q.crit.weight >= HS.MUST_AT) q.crit.weight = HS.MUST_AT - 1;   // a 10 always means must-have, so step back to 9
        rerender();
      });
      for (const [cls, key] of [[".mmin", "min"], [".mmax", "max"]]) {
        row.querySelector(cls)?.addEventListener("input", (e) => {
          const v = e.target.value.trim() === "" ? null : Number(e.target.value);
          if (v === null || Number.isFinite(v)) { q.part.require[key] = v; q.part.require.auto = false; rerender(); }
        });
      }
      row.querySelector(".msize")?.addEventListener("change", (e) => { q.part.metric = e.target.value; rerender(); });
      row.querySelector(".mregion")?.addEventListener("change", (e) => { if (e.target.value) { HS.setLocation(settings, e.target.value); rerender(); } });
    });
    buildAddMust();
  }
  for (const q of reqs) {
    const row = el.querySelector(`.must-row[data-key="${q.key}"]`);
    if (!row) continue;
    row.querySelector(".mcount").textContent = `removes ${q.removes.toLocaleString()}` +
      (q.onlyThis ? ` · ${q.onlyThis.toLocaleString()} only by this` : "") +
      (q.unknown ? ` · ${q.unknown.toLocaleString()} no data (${settings.missing === "drop" ? "removed" : "kept"})` : "");
    row.querySelector(".mcount").classList.toggle("strong", q.onlyThis > 0);
  }
}

/**
 * "+ Add a must-have": a type-to-filter list. Each option says exactly what it will add
 * ("Median home value at most $300,000"), so the limit is clear before clicking; it can be
 * edited in the Must-haves box afterwards.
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
  const q = document.getElementById("add-must-q").value.trim().toLowerCase();
  const list = document.getElementById("add-must-list");
  const words = q.split(/\s+/).filter(Boolean);
  // Every typed word must start a word in the option ("rain" finds rainfall, not terrain).
  const starts = (hay, w) => hay.split(/[^a-z0-9.$]+/).some((x) => x.startsWith(w));
  const hits = addOptions().filter((o) => words.every((w) => starts(`${o.text} ${o.words}`.toLowerCase(), w)));
  let lastTheme = "";
  list.innerHTML = hits.length ? hits.map((o) => {
    const head = o.theme !== lastTheme ? `<div class="add-theme">${o.theme}</div>` : "";
    lastTheme = o.theme;
    return `${head}<button type="button" class="add-opt" data-key="${o.key}">${o.text}</button>`;
  }).join("") : `<div class="hint">Nothing matches "${q}". Try: price, rain, frost, city, town, internet, doctors, crime, a region.</div>`;
  list.hidden = false;
  list.querySelectorAll(".add-opt").forEach((b) => b.addEventListener("mousedown", (e) => {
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
  const box = document.getElementById("add-must-q");
  box.value = "";
  box.blur();
  document.getElementById("add-must-list").hidden = true;
  schedule();
}

function buildAddMust() { /* options are built fresh each time the list opens */ }

{
  const box = document.getElementById("add-must-q");
  box.addEventListener("focus", renderAddList);
  box.addEventListener("input", renderAddList);
  box.addEventListener("blur", () => { document.getElementById("add-must-list").hidden = true; });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") box.blur();
    if (e.key === "Enter") {
      e.preventDefault();
      const first = document.querySelector("#add-must-list .add-opt");
      if (first) addMust(first.dataset.key);
    }
  });
}

function updateCards() {
  updateInfoButtons();
  const shares = HS.shares(settings);
  const byKey = Object.fromEntries(analysis.reqs.map((r) => [r.key, r]));
  for (const crit of settings.criteria) {
    const card = document.querySelector(`.crit[data-id="${crit.id}"]`);
    if (!card) continue;
    if (crit.filterOnly) { updateLocationCard(crit, card, byKey); continue; }
    const state = HS.state(crit);
    card.classList.toggle("off", state === "ignore");
    const level = HS.levelOf(crit);
    card.querySelectorAll(".levels .lv").forEach((b) => b.classList.toggle("on", b.dataset.level === level));
    card.querySelector(".must-badge").hidden = !crit.parts.some(HS.isActive);
    card.querySelector(".view-btn").classList.toggle("on", !!view && !view.info && view.crit === crit.id);
    card.querySelectorAll(".dirsel").forEach((sel) => {
      const part = crit.parts[Number(sel.dataset.slot)];
      const cur = part.mode === "bool" ? String(part.good) : part.mode;
      if (!sel.options.length) sel.innerHTML = HS.directionOptions(part).map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
      if (document.activeElement !== sel) sel.value = cur;
    });
    const slider = card.querySelector(".weight");
    if (document.activeElement !== slider) slider.value = crit.weight;
    card.querySelector(".w").textContent = crit.weight || "off";
    card.querySelector(".share").textContent = HS.isPreferred(crit) ? `${fmtPct(shares[crit.id])} of score` : "";
    const noData = crit.parts.every((p) => Object.values(counties).every((c) => c.raw[p.metric] == null));
    card.querySelector(".plain").textContent = HS.plainLine(crit) + (noData ? " · no data loaded yet" : "");
    // Active requirements, each with what it removes.
    card.querySelector(".reqs").innerHTML = crit.parts.map((part, i) => {
      const r = byKey[HS.reqKey(crit, i)];
      if (!r) return "";
      return `<div class="cut">${HS.describeRequire(part)} · removes ${r.removes.toLocaleString()}` +
        (r.onlyThis ? ` (${r.onlyThis.toLocaleString()} only by this)` : "") +
        (r.unknown ? ` · ${r.unknown.toLocaleString()} no data` : "") + `</div>`;
    }).join("");
  }
  document.querySelectorAll(".part[data-crit]").forEach((box) => {
    const part = critById(box.dataset.crit).parts[Number(box.dataset.slot)];
    box.querySelector(".hist").innerHTML = histHtml(part);
  });
  updateThemes();
}

// ---------- histograms ----------

const HIST_BINS = 40;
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

/** Small SVG histogram with the requirement drawn on it, plus "N counties outside". */
function histHtml(part) {
  const req = part.require;
  if (part.mode === "bool") {
    const vals = Object.values(counties).map((c) => c.raw[part.metric]).filter((x) => typeof x === "boolean");
    const yes = vals.filter(Boolean).length;
    const cats = part.categories || ["No state income tax", "Has a state income tax"];
    const bad = part.good === false ? yes : vals.length - yes;
    return `<div class="hist-note">${cats[0]}: ${(vals.length - yes).toLocaleString()} counties · ${cats[1]}: ${yes.toLocaleString()}.
      Requiring it rules out ${bad.toLocaleString()}${req.on ? "" : " (not required)"}.</div>`;
  }
  const h = histogram(part.metric);
  if (!h) return "<div class='hint'>No data loaded yet.</div>";
  const { min, max } = req;
  const hasLimit = min !== null || max !== null;
  const W = 240, H = 40, bw = W / HIST_BINS, peak = Math.max(...h.bins);
  const xOf = (val) => Math.max(0, Math.min(W, ((val - h.lo) / (h.hi - h.lo)) * W));
  const inside = (val) => (min === null || val >= min) && (max === null || val <= max);
  const outCls = req.on ? "out" : "out-preview";
  const bars = h.bins.map((c, i) => {
    if (!c) return "";
    const mid = h.lo + ((i + 0.5) * (h.hi - h.lo)) / HIST_BINS;
    const bh = Math.max(1.5, (c / peak) * (H - 2));
    return `<rect x="${(i * bw + 0.5).toFixed(1)}" y="${(H - bh).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${bh.toFixed(1)}"
      class="${!hasLimit || inside(mid) ? "in" : outCls}"><title>${c} counties</title></rect>`;
  }).join("");
  const lines = [min, max].filter((x) => x !== null)
    .map((x) => `<line x1="${xOf(x)}" x2="${xOf(x)}" y1="0" y2="${H}" class="limit ${req.on ? "" : "preview"}"/>`).join("");
  const outside = h.values.filter((v) => !inside(v)).length;
  const short = (x) => fmtValue({ ...part, digits: Math.min(part.digits ?? 2, 2) }, roundNice(x));
  const note = !hasLimit ? "Set a minimum or maximum to see what it removes."
    : `${outside.toLocaleString()} of ${h.values.length.toLocaleString()} counties are outside this range` + (req.on ? "." : " (preview: not required yet).");
  return `<svg class="hist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img"
      aria-label="Distribution of ${part.label} across counties">${bars}${lines}</svg>
    <div class="hist-axis"><span>${short(h.lo)} or less</span><span>${short(h.hi)} or more</span></div>
    <div class="hist-note">${note}</div>`;
}

function partControls(crit, part, slot) {
  const box = document.createElement("div");
  box.className = "part";
  box.dataset.crit = crit.id;
  box.dataset.slot = slot;
  const render = () => {
    const req = part.require;
    const reqRow = part.mode === "bool"
      ? `<div class="row req"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Must-have: ${HS.describeRequire(part).replace("Must be: ", "")}</label></div>`
      : `<div class="row req"><label><input type="checkbox" class="req-on" ${req.on ? "checked" : ""}> Must-have</label>
          at least <input type="number" step="any" class="req-min" value="${req.min ?? ""}" placeholder="none">
          at most <input type="number" step="any" class="req-max" value="${req.max ?? ""}" placeholder="none">
          <span class="hint">${part.unit || ""}</span></div>`;
    box.innerHTML = `
      <div><b>${part.label}</b> <span class="hint">${HS.describePart(part)}</span></div>
      <div class="hist"></div>
      ${reqRow}
      ${part.sizeOptions ? `<div class="row"><label>City size</label><select class="size">${Object.entries(part.sizeOptions)
        .map(([m, t]) => `<option value="${m}" ${m === part.metric ? "selected" : ""}>${t}</option>`).join("")}</select></div>` : ""}
      ${crit.parts.length > 1 ? `<div class="row"><label>Share of "${crit.label}"</label>
        <input class="mix" type="range" min="0" max="5" step="1" value="${part.mix}"><span class="mixv">${part.mix}</span></div>` : ""}
      ${part.mode === "band" ? curveEditor(part) : ""}`;
    box.querySelector(".req-on").addEventListener("change", (e) => { req.on = e.target.checked; req.auto = false; schedule(); });
    for (const [cls, key] of [[".req-min", "min"], [".req-max", "max"]]) {
      box.querySelector(cls)?.addEventListener("input", (e) => {
        const v = e.target.value.trim() === "" ? null : Number(e.target.value);
        if (v === null || Number.isFinite(v)) { req[key] = v; schedule(); }
      });
    }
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
  box._render = render;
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

// ---------- "Describe what you want" search ----------

let lastQuery = null;   // { text, actions, unmatched } while the current settings come from a search

/** Rebuild settings from the search's actions (all of them, or minus the ones the user removed). */
function applySearch() {
  const { settings: next, chips } = HS.applyQuery(lastQuery.actions, settings);
  settings = next;
  lastQuery.chips = chips;
  view = null;
  syncModeControls();
  buildCriteriaUI();
  schedule();
  renderUnderstood();
}

/** "Here's what I understood" chips (each removable) and any words the search didn't recognize. */
function renderUnderstood() {
  const el = document.getElementById("understood");
  if (!lastQuery) { el.innerHTML = ""; return; }
  const chips = lastQuery.chips || [];
  el.innerHTML = (chips.length
      ? `<div class="u-title">Here's what I understood <span class="hint">(started from Balanced; adjust anything below)</span></div>
         <div class="chips">${chips.map((c, i) => `<span class="chip"><span class="cphrase">"${c.phrase}"</span>
           <span class="carrow">\u2192</span> ${c.text}<button type="button" class="cx" data-i="${i}" aria-label="Undo this">\u00D7</button></span>`).join("")}</div>`
      : `<div class="u-title">I couldn't match anything.</div>
         <div class="hint">Try words like: sunny, rain, good soil, cheap, low property tax, no income tax, rural, near a city,
           near a town, internet, doctors, low crime, East Coast, Tennessee, under $250k, within 45 minutes.</div>`) +
    (lastQuery.unmatched.length ? `<div class="hint">Didn't catch: ${lastQuery.unmatched.map((u) => `"${u}"`).join(", ")}</div>` : "");
  el.querySelectorAll(".cx").forEach((b) => b.addEventListener("click", () => {
    // Chips line up with the merged actions applyQuery used; drop the matching action(s) and re-apply.
    const chip = lastQuery.chips[Number(b.dataset.i)];
    lastQuery.actions = lastQuery.actions.filter((a) => !chip.phrase.split(", ").includes(a.phrase) && a.phrase !== chip.phrase);
    applySearch();
  }));
}

document.getElementById("search").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = document.getElementById("search-text").value.trim();
  if (!text) return;
  const { actions, unmatched } = HS.parseQuery(text);
  lastQuery = { text, actions, unmatched };
  applySearch();
});

// ---------- presets ----------

function buildPresets() {
  const el = document.getElementById("presets");
  el.innerHTML = HS.PRESETS.map((p) => `<button class="small preset" data-preset="${p.id}">${p.label}</button>`).join("");
  el.querySelectorAll("[data-preset]").forEach((b) => b.addEventListener("click", () => {
    // Replaces weights and requirements; keeps color, top-N, and missing-data choices.
    settings = HS.applyPreset(b.dataset.preset, settings);
    lastQuery = null;
    renderUnderstood();
    view = null;
    syncModeControls();
    buildCriteriaUI();
    schedule();
  }));
}

/** Highlight the preset the current settings started from, and say what it does. */
function syncPresets() {
  document.querySelectorAll("[data-preset]").forEach((b) => b.classList.toggle("on", b.dataset.preset === settings.preset));
  const p = HS.PRESETS.find((x) => x.id === settings.preset);
  document.getElementById("preset-blurb").textContent = p ? `${p.label}: ${p.blurb} Change anything below.`
    : settings.preset === "search" ? "Settings from your search. Change anything below." : "";
}

/** Put the color/top-N/missing-data controls in sync with settings (on load and after reset). */
function syncModeControls() {
  syncPresets();
  document.getElementById("color-scale").value = settings.colorScale;
  document.getElementById("top-n").value = settings.topN;
  document.getElementById("missing").value = settings.missing;
}
document.getElementById("missing").addEventListener("change", (e) => { settings.missing = e.target.value; schedule(); });
document.getElementById("color-scale").addEventListener("change", (e) => { settings.colorScale = e.target.value; schedule(); });
document.getElementById("top-n").addEventListener("change", (e) => {
  const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
  settings.topN = n; e.target.value = n; schedule();
});
buildPresets();
syncModeControls();

document.getElementById("reset").addEventListener("click", () => {
  settings = HS.defaultSettings();
  lastQuery = null;
  renderUnderstood();
  view = null;
  syncModeControls();
  buildCriteriaUI();
  schedule();
});

// ---------- top 25 ----------

const TOP_N_LIST = 25;

function renderTopList() {
  const top = Object.entries(results)
    .filter(([, r]) => r.passes && r.total !== null)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, TOP_N_LIST);
  const list = document.getElementById("top-list");
  list.innerHTML = top.length
    ? top.map(([g, r]) => `<li data-geoid="${g}">${names[g]}<span class="score">${Math.round(r.total)}</span>
        <div class="why">${HS.reasons(settings, r)}${r.unknown.length ? " · some requirements unchecked (no data)" : ""}</div></li>`).join("")
    : "<p class='hint'>No counties meet your requirements.</p>";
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
  const reqFor = (crit, keys) => crit.parts.map((p, i) => (keys.includes(HS.reqKey(crit, i)) ? p : null)).filter(Boolean);
  const rows = settings.criteria.map((c) => {
    const s = r.subs[c.id];
    const pts = r.points[c.id];
    const raws = c.parts.map((p) => `<div class="raw">${p.label}: <b>${fmtValue(p, county.raw[p.metric])}</b></div>`).join("") +
      (c.extra || []).map((x) => `<div class="raw">${x.label}: <b>${county.raw[x.field] ?? "no data"}</b></div>`).join("");
    const failed = reqFor(c, r.fails).map((p) => ` <span class="filtered">fails: ${HS.describeRequire(p)}</span>`).join("") +
      reqFor(c, r.unknown).map((p) => ` <span class="hint">can't check: no data</span>`).join("");
    const state = HS.state(c);
    return `<div class="drow ${state === "ignore" ? "off" : ""}">
      <div class="top"><span class="cname">${c.label}${failed}</span>
        <span class="nums">score ${fmtScore(s)} · ${HS.isPreferred(c)
          ? `weight ${c.weight} · ${pts === undefined ? "-" : pts.toFixed(1) + " pts"}` : STATE_LABEL[state]}</span></div>
      <div class="bar"><span style="width:${s === null ? 0 : Math.max(0, Math.min(100, s))}%"></span></div>
      ${raws}</div>`;
  }).join("");
  el.innerHTML = `<button class="close" aria-label="Close">×</button>
    <h2>${names[geoid]}</h2>
    <div class="total">Match score: <b>${r.total === null
      ? `not enough data (${r.nScores} of ${r.needed} needed)` : Math.round(r.total) + " / 100"}</b></div>
    ${r.passes ? "" : `<div class="filtered">Ruled out: fails ${r.fails.length || "missing-data"} requirement${r.fails.length === 1 ? "" : "s"}.</div>`}
    ${whyHtml(r)}
    ${reqStatusHtml(geoid)}
    <h3 class="group-head">All criteria</h3>
    ${rows}
    ${HS.INFO_LAYERS.map((l) => `<div class="drow info"><div class="top"><span class="cname">${l.label}</span>
      <span class="nums">not scored</span></div>${l.parts.map((p) =>
        `<div class="raw">${p.label}: <b>${fmtValue(p, county.raw[p.metric])}</b></div>`).join("")}</div>`).join("")}
    <p class="hint">Bar = 0-100 score for that criterion. Points = what it adds to the match score (they sum to the total).
    Percentile scores are relative to all loaded counties.</p>`;
  el.querySelector(".close").addEventListener("click", () => select(null));
  el.hidden = false;
}

/**
 * "Why this score": the match score as 50 (an average county) plus what each
 * preference adds or subtracts. The deltas sum exactly to the score.
 */
function whyHtml(r) {
  const ex = HS.explain(settings, r);
  if (!ex.length) return "";
  const maxAbs = Math.max(...ex.map((e) => Math.abs(e.delta)), 0.001);
  const row = (e) => `<div class="why-row"><span class="wl">${e.crit.label}</span>
      <span class="wbar"><span class="${e.delta >= 0 ? "up" : "down"}" style="width:${(50 * Math.abs(e.delta)) / maxAbs}%;
        ${e.delta >= 0 ? "left:50%" : "right:50%"}"></span></span>
      <span class="wv">${e.delta >= 0 ? "+" : "\u2212"}${Math.abs(e.delta).toFixed(1)}</span></div>`;
  return `<h3 class="group-head">Why this score</h3>
    <div class="hint">Starts at 50 (an average county). Each preference adds or subtracts by how far its score is from 50, times its weight.</div>
    ${ex.map(row).join("")}
    <div class="why-row total"><span class="wl">Match score</span><span></span><span class="wv">${r.total.toFixed(1)}</span></div>`;
}

/** Every active requirement for this county: passes, fails (by how much), or can't check. */
function reqStatusHtml(geoid) {
  if (!analysis.reqs.length) return "";
  const r = results[geoid];
  const rows = analysis.reqs.map((q) => {
    const status = r.fails.includes(q.key) ? `<span class="filtered">fails (${missText(q.part, counties[geoid])})</span>`
      : r.unknown.includes(q.key) ? `<span class="hint">can't check: no data</span>` : `<span class="pass">passes</span>`;
    return `<div class="req-row"><span>${HS.describeRequire(q.part)}</span>${status}</div>`;
  }).join("");
  return `<h3 class="group-head">Your must-haves</h3>${rows}`;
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
  if (!r.passes) return `ruled out (${r.fails.length || "missing data"})`;
  return r.total === null ? "not enough data"
    : `score ${Math.round(r.total)} · rank ${ranks[id].toLocaleString()} of ${ranks.n.toLocaleString()}`;
}

// ---------- tabs ----------

document.querySelectorAll(".tab").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
  document.querySelectorAll(".tab-body").forEach((s) => (s.hidden = s.id !== `tab-${btn.dataset.tab}`));
}));
