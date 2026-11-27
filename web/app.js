// Homestead Scout map and controls (M4).
//
// Data flow: metrics.json (raw values + percentiles) -> HS.scoreCounty with the
// user's settings (scoring.js) -> per-county total -> MapLibre feature state ->
// fill color. Every control change re-runs that loop; with ~3,000 counties it
// takes a few milliseconds, so the map recolors instantly.

const COLORS = ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"]; // ColorBrewer Greens
const GRAY_FILTERED = "#ececec";
const GRAY_NODATA = "#b5b5b5";
const STORAGE_KEY = "homestead-scout-settings";

let settings = loadSettings();
let counties = {};        // geoid -> { raw, pct, ref } from metrics.json
let names = {};           // geoid -> "Sevier County, TN"
let bboxes = {};          // geoid -> [[minLng, minLat], [maxLng, maxLat]]
let results = {};         // geoid -> { subs, total, nScores, passes }
let selectedId = null;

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

// ---------- map ----------

const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/positron", // free, no API key
  center: [-95, 39],
  zoom: 3.6,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

function fillExpression(breaks) {
  const step = ["step", ["coalesce", ["feature-state", "total"], 0], COLORS[0]];
  breaks.forEach((b, i) => step.push(b, COLORS[i + 1]));
  return ["case",
    ["boolean", ["feature-state", "filtered"], false], GRAY_FILTERED,
    ["boolean", ["feature-state", "nodata"], false], GRAY_NODATA,
    step];
}

function quantileBreaks(values, classes) {
  const sorted = [...values].sort((a, b) => a - b);
  const breaks = [];
  for (let i = 1; i < classes; i++) breaks.push(sorted[Math.floor((i / classes) * sorted.length)]);
  // MapLibre "step" needs strictly increasing stops.
  for (let i = 1; i < breaks.length; i++) if (breaks[i] <= breaks[i - 1]) breaks[i] = breaks[i - 1] + 1e-6;
  return breaks;
}

function geometryBounds(geom) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const polys = geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates;
  for (const poly of polys) for (const ring of poly) for (const [x, y] of ring) {
    if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }
  return [[minX, minY], [maxX, maxY]];
}

map.on("load", async () => {
  const [geo, metrics] = await Promise.all([
    fetch("data/counties.geojson").then((r) => r.json()),
    fetch("data/metrics.json").then((r) => r.json()),
  ]);
  counties = metrics.counties;
  for (const f of geo.features) {
    names[f.properties.geoid] = `${f.properties.full_name}, ${f.properties.state_abbr}`;
    bboxes[f.properties.geoid] = geometryBounds(f.geometry);
  }
  document.getElementById("data-note").textContent =
    `Loaded: ${Object.keys(counties).length} counties in ${metrics.states.join(", ")}. Data built ${metrics.generated}.`;

  map.addSource("counties", { type: "geojson", data: geo, promoteId: "geoid" });
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer({ id: "county-fill", type: "fill", source: "counties",
    paint: { "fill-color": GRAY_NODATA, "fill-opacity": 0.85 } }, firstLabel);
  map.addLayer({ id: "county-line", type: "line", source: "counties",
    paint: {
      "line-color": ["case",
        ["boolean", ["feature-state", "selected"], false], "#d7301f",
        ["boolean", ["feature-state", "hover"], false], "#000", "#fff"],
      "line-width": ["case",
        ["boolean", ["feature-state", "selected"], false], 3,
        ["boolean", ["feature-state", "hover"], false], 2, 0.5],
    } }, firstLabel);

  const all = new maplibregl.LngLatBounds();
  Object.values(bboxes).forEach((b) => { all.extend(b[0]); all.extend(b[1]); });
  map.fitBounds(all, { padding: 40, duration: 0 });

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
  const shown = [];
  for (const [geoid, county] of Object.entries(counties)) {
    const r = HS.scoreCounty(settings, county);
    results[geoid] = r;
    map.setFeatureState({ source: "counties", id: geoid },
      { total: r.total ?? 0, nodata: r.total === null, filtered: !r.passes });
    if (r.passes && r.total !== null) shown.push(r.total);
  }
  const breaks = shown.length ? quantileBreaks(shown, COLORS.length) : [20, 40, 60, 80];
  map.setPaintProperty("county-fill", "fill-color", fillExpression(breaks));
  renderLegend(shown, breaks);
  renderTopList();
  renderFilterCount();
  updateSummaries();
  if (selectedId) renderDetails(selectedId);
}

function renderLegend(values, breaks) {
  const el = document.getElementById("legend");
  if (!values.length) { el.innerHTML = "<div class='title'>No counties pass the filters</div>"; return; }
  const edges = [Math.min(...values), ...breaks, Math.max(...values)];
  el.innerHTML = `<div class="title">Your score (0-100), 5 equal groups</div>` +
    COLORS.map((c, i) => `<div class="legend-row"><span class="legend-swatch" style="background:${c}"></span>` +
      `${Math.round(edges[i])} to ${Math.round(edges[i + 1])}</div>`).join("") +
    `<div class="legend-row"><span class="legend-swatch" style="background:${GRAY_FILTERED}"></span>Filtered out</div>` +
    `<div class="legend-row"><span class="legend-swatch" style="background:${GRAY_NODATA}"></span>Not enough data</div>`;
}

// ---------- scoring controls ----------

function buildCriteriaUI() {
  const root = document.getElementById("criteria");
  root.innerHTML = "";
  settings.criteria.forEach((crit) => root.appendChild(criterionCard(crit)));
}

function criterionCard(crit) {
  const card = document.createElement("div");
  card.className = "crit" + (crit.weight === 0 ? " off" : "");
  card.dataset.id = crit.id;
  card.innerHTML = `
    <div class="crit-head">
      <span class="name">${crit.label}</span>
      <input type="range" min="0" max="5" step="1" value="${crit.weight}" aria-label="${crit.label} weight">
      <span class="w">${crit.weight}</span>
    </div>
    <div class="summary"></div>
    <details><summary>How it's scored</summary><div class="help">${crit.help}</div><div class="parts"></div></details>`;
  const slider = card.querySelector("input[type=range]");
  slider.addEventListener("input", () => {
    crit.weight = Number(slider.value);
    card.querySelector(".w").textContent = crit.weight;
    card.classList.toggle("off", crit.weight === 0);
    schedule();
  });
  const parts = card.querySelector(".parts");
  crit.parts.forEach((part) => parts.appendChild(partControls(crit, part)));
  return card;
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

function updateSummaries() {
  for (const crit of settings.criteria) {
    const card = document.querySelector(`.crit[data-id="${crit.id}"] .summary`);
    if (card) card.textContent = crit.parts.map((p) => (crit.parts.length > 1 ? `${p.label}: ` : "") + HS.describePart(p)).join("; ");
  }
}

document.getElementById("reset").addEventListener("click", () => {
  settings = HS.defaultSettings();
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
    row.innerHTML = `<label><input type="checkbox" ${f.enabled ? "checked" : ""}> ${f.label}</label>` +
      (f.op === "is" ? "" : `<input type="number" step="any" value="${f.value}"> <span class="hint">${f.unit || ""}</span>`);
    row.querySelector("input[type=checkbox]").addEventListener("change", (e) => { f.enabled = e.target.checked; schedule(); });
    row.querySelector("input[type=number]")?.addEventListener("change", (e) => {
      const v = Number(e.target.value);
      if (Number.isFinite(v)) { f.value = v; schedule(); }
    });
    root.appendChild(row);
  }
}

function renderFilterCount() {
  const total = Object.keys(results).length;
  const passing = Object.values(results).filter((r) => r.passes).length;
  document.getElementById("filter-count").textContent = `${passing} of ${total} counties pass the active filters.`;
}

// ---------- top 20 ----------

function renderTopList() {
  const top = Object.entries(results)
    .filter(([, r]) => r.passes && r.total !== null)
    .sort((a, b) => b[1].total - a[1].total)
    .slice(0, 20);
  const list = document.getElementById("top-list");
  list.innerHTML = top.map(([g, r]) => `<li data-geoid="${g}">${names[g]}<span class="score">${Math.round(r.total)}</span></li>`).join("");
  list.querySelectorAll("li").forEach((li) => li.addEventListener("click", () => {
    const g = li.dataset.geoid;
    map.fitBounds(bboxes[g], { padding: 120, maxZoom: 7.5 });
    select(g);
  }));
}

// ---------- county details ----------

function select(geoid) {
  if (selectedId) map.setFeatureState({ source: "counties", id: selectedId }, { selected: false });
  selectedId = geoid;
  if (geoid) map.setFeatureState({ source: "counties", id: geoid }, { selected: true });
  renderDetails(geoid);
}

function renderDetails(geoid) {
  const el = document.getElementById("details");
  if (!geoid) { el.hidden = true; return; }
  const county = counties[geoid], r = results[geoid];
  const weightSum = settings.criteria.reduce((a, c) => a + (r.subs[c.id] !== null ? c.weight : 0), 0);
  const rows = settings.criteria.map((c) => {
    const s = r.subs[c.id];
    const points = s === null || weightSum === 0 || r.total === null ? null : (c.weight * s) / weightSum;
    const raws = c.parts.map((p) => `<div class="raw">${p.label}: <b>${fmtValue(p, county.raw[p.metric])}</b></div>`).join("") +
      (c.extra || []).map((x) => `<div class="raw">${x.label}: <b>${county.raw[x.field] ?? "no data"}</b></div>`).join("");
    return `<div class="drow">
      <div class="top"><span class="cname">${c.label}</span>
        <span class="nums">score ${fmtScore(s)} · weight ${c.weight} · ${points === null ? "-" : points.toFixed(1) + " pts"}</span></div>
      <div class="bar"><span style="width:${s === null ? 0 : Math.max(0, Math.min(100, s))}%"></span></div>
      ${raws}</div>`;
  }).join("");
  el.innerHTML = `<button class="close" aria-label="Close">×</button>
    <h2>${names[geoid]}</h2>
    <div class="total">Total: <b>${r.total === null ? `not enough data (${r.nScores} of 12)` : Math.round(r.total) + " / 100"}</b></div>
    ${r.passes ? "" : `<div class="filtered">Filtered out by your current filters.</div>`}
    ${rows}
    <p class="hint">Bar = 0-100 sub-score. Points = its share of the total. Percentile scores are relative to the counties loaded.</p>`;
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
      if (hoveredId !== null) map.setFeatureState({ source: "counties", id: hoveredId }, { hover: false });
      hoveredId = id;
      map.setFeatureState({ source: "counties", id }, { hover: true });
    }
    const r = results[id];
    const status = !r ? "" : !r.passes ? "filtered out" : r.total === null ? "not enough data" : `score ${Math.round(r.total)}`;
    tooltip.innerHTML = `<div class="name">${names[id]}</div><div>${status}</div>`;
    const rect = map.getContainer().getBoundingClientRect();
    tooltip.style.left = `${rect.left + e.point.x + 14}px`;
    tooltip.style.top = `${rect.top + e.point.y + 14}px`;
    tooltip.hidden = false;
    map.getCanvas().style.cursor = "pointer";
  });
  map.on("mouseleave", "county-fill", () => {
    if (hoveredId !== null) map.setFeatureState({ source: "counties", id: hoveredId }, { hover: false });
    hoveredId = null;
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  });
  map.on("click", "county-fill", (e) => select(e.features[0].id));
}

// ---------- tabs ----------

document.querySelectorAll(".tab").forEach((btn) => btn.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b === btn));
  document.querySelectorAll(".tab-body").forEach((s) => (s.hidden = s.id !== `tab-${btn.dataset.tab}`));
}));
