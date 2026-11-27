// Homestead Scout map (M2): color counties by weighted total score; click for details.
//
// The pipeline ships raw values and 0-100 sub-scores per county. The browser
// only does the weighted average, so changing weights (M4) is instant.

// One entry per criterion, in SPEC order. `weight` is the SPEC default (0-5).
// Each raw entry: field in the data, label, unit, decimals (or a custom fmt).
const CRITERIA = [
  { id: "solar", label: "Solar", score: "solar_score", weight: 5, raw: [
    { field: "ghi_winter", label: "Winter sun (Dec-Feb)", unit: "kWh/m²/day", digits: 2 },
    { field: "ghi_annual", label: "Annual sun", unit: "kWh/m²/day", digits: 2 } ] },
  { id: "growing", label: "Growing season", score: "growing_score", weight: 4, raw: [
    { field: "frost_free_days", label: "Frost-free days", unit: "days", digits: 0 } ] },
  { id: "rain", label: "Rainfall", score: "rain_score", weight: 4, raw: [
    { field: "precip_in", label: "Annual precipitation", unit: "in", digits: 1 } ] },
  { id: "soil", label: "Soil", score: "soil_score", weight: 4, raw: [
    { field: "pct_lcc_1_3", label: "Capability class I-III", unit: "% of land", digits: 0 },
    { field: "pct_prime", label: "Prime farmland", unit: "% of land", digits: 0 } ] },
  { id: "terrain", label: "Terrain", score: "terrain_score", weight: 3, raw: [
    { field: "pct_gentle_slope", label: "Land under 15% slope", unit: "%", digits: 0 },
    { field: "relief_m", label: "Relief (P10-P90)", unit: "m", digits: 0 } ] },
  { id: "rural", label: "Rural and private", score: "rural_score", weight: 4, raw: [
    { field: "density_per_sqmi", label: "Density", unit: "people/sq mi", digits: 0 },
    { field: "rucc_2023", label: "Rural-urban code (1 metro - 9 rural)", unit: "", digits: 0 } ] },
  { id: "remote", label: "Not too remote", score: "remote_score", weight: 3, raw: [
    { field: "miles_to_town", label: "Typical miles to a 10k+ town", unit: "mi", digits: 1 },
    { field: "nearest_town", label: "Nearest town", unit: "", text: true } ] },
  { id: "migration", label: "Low in-migration", score: "migration_score", weight: 3, raw: [
    { field: "pop_change_pct", label: "Population change 2020-2025", unit: "%", digits: 1 } ] },
  { id: "cost", label: "Low cost", score: "cost_score", weight: 4, raw: [
    { field: "home_value", label: "Median home value", unit: "", money: true },
    { field: "farmland_value_acre", label: "Farmland value", unit: "/acre", money: true } ] },
  { id: "hazard", label: "Natural hazards", score: "hazard_score", weight: 3, raw: [
    { field: "loss_rate_pct", label: "Yearly building loss rate", unit: "% of value", digits: 3 } ] },
  { id: "community", label: "Homesteading community", score: "community_score", weight: 2, raw: [
    { field: "small_farms_per_1k", label: "Small farms (1-179 ac)", unit: "per 1,000 people", digits: 1 } ] },
  { id: "tax", label: "No state income tax", score: "tax_score", weight: 2, raw: [
    { field: "has_income_tax", label: "State income tax", unit: "", yesno: true } ] },
];

// A county needs at least this many sub-scores for a total (SPEC: missing data).
const MIN_SCORES = 8;

// Light-to-dark green, one color per class (ColorBrewer "Greens", 5 classes).
const COLORS = ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"];

// geoid -> original properties. MapLibre returns copies of properties on events
// (with nulls dropped), so the click panel reads from here instead.
const propsById = new Map();

/**
 * Weighted average of the sub-scores that exist. A missing sub-score is
 * skipped and its weight shared among the rest (SPEC: missing data).
 */
function totalScore(props) {
  if ((props.n_scores ?? 0) < MIN_SCORES) return null;
  let sum = 0, weights = 0;
  for (const c of CRITERIA) {
    const s = props[c.score];
    if (s === null || s === undefined || c.weight === 0) continue;
    sum += c.weight * s;
    weights += c.weight;
  }
  return weights > 0 ? sum / weights : null;
}

const map = new maplibregl.Map({
  container: "map",
  // OpenFreeMap: free vector basemap, no API key needed.
  style: "https://tiles.openfreemap.org/styles/positron",
  center: [-86.3, 35.8],
  zoom: 6.3,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

// Quantile breaks: each color holds about the same number of counties.
function quantileBreaks(values, classes) {
  const sorted = [...values].sort((a, b) => a - b);
  const breaks = [];
  for (let i = 1; i < classes; i++) breaks.push(sorted[Math.floor((i / classes) * sorted.length)]);
  return breaks;
}

// MapLibre expression: gray for no score, otherwise step through COLORS.
function fillExpression(breaks) {
  const step = ["step", ["get", "total"], COLORS[0]];
  breaks.forEach((b, i) => step.push(b, COLORS[i + 1]));
  return ["case", ["==", ["get", "total"], null], "#ccc", step];
}

function renderLegend(values, breaks) {
  const edges = [Math.min(...values), ...breaks, Math.max(...values)];
  const fmt = (v) => Math.round(v);
  document.getElementById("legend").innerHTML = COLORS.map((c, i) =>
    `<div class="legend-row"><span class="legend-swatch" style="background:${c}"></span>` +
    `${fmt(edges[i])} to ${fmt(edges[i + 1])}</div>`
  ).join("");
  document.getElementById("weights").textContent =
    "Default weights: " + CRITERIA.map((c) => `${c.label} ${c.weight}`).join(", ") + ". Gray = insufficient data.";
}

const fmtNum = (v, digits) => (v === null || v === undefined ? "no data" : v.toFixed(digits));

function fmtRaw(r, v) {
  if (v === null || v === undefined) return "no data";
  if (r.text) return v;
  if (r.yesno) return v ? "yes" : "none";
  if (r.money) return "$" + Math.round(v).toLocaleString() + (r.unit || "");
  return `${Number(v).toLocaleString(undefined, { maximumFractionDigits: r.digits, minimumFractionDigits: r.digits })} ${r.unit}`;
}

function renderDetails(props) {
  const total = props.total;
  const weightSum = CRITERIA.filter((c) => props[c.score] != null).reduce((a, c) => a + c.weight, 0);
  const rows = CRITERIA.map((c) => {
    const s = props[c.score];
    const raw = c.raw.map((r) => `<div class="raw">${r.label}: <b>${fmtRaw(r, props[r.field])}</b></div>`).join("");
    // Contribution = this criterion's share of the total score, in points.
    const contrib = s == null || weightSum === 0 ? null : (c.weight * s) / weightSum;
    return `<tr>
      <td><div class="crit">${c.label}</div>${raw}</td>
      <td class="num">${fmtNum(s, 0)}</td>
      <td class="num">${c.weight}</td>
      <td class="num">${fmtNum(contrib, 1)}</td>
    </tr>`;
  }).join("");
  document.getElementById("details").innerHTML = `
    <h2>${props.full_name}, ${props.state_abbr}</h2>
    <div class="total">Total score: <b>${total === null ? "insufficient data" : fmtNum(total, 0) + " / 100"}</b></div>
    <table>
      <thead><tr><th>Criterion</th><th>Score</th><th>Weight</th><th>Points</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="note">Score = 0-100 sub-score. Points = how much of the total it contributes.
    Percentile scores are relative to the counties currently loaded.</p>`;
  document.getElementById("details").hidden = false;
}

map.on("load", async () => {
  const data = await (await fetch("data/counties.geojson")).json();
  data.features.forEach((f) => {
    f.properties.total = totalScore(f.properties);
    propsById.set(f.properties.geoid, f.properties);
  });
  const totals = data.features.map((f) => f.properties.total).filter((v) => v !== null);
  const breaks = quantileBreaks(totals, COLORS.length);
  renderLegend(totals, breaks);

  map.addSource("counties", { type: "geojson", data, promoteId: "geoid" });
  // Insert our layers below the basemap's first label layer, so city names stay readable.
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer({
    id: "county-fill", type: "fill", source: "counties",
    paint: { "fill-color": fillExpression(breaks), "fill-opacity": 0.8 },
  }, firstLabel);
  map.addLayer({
    id: "county-line", type: "line", source: "counties",
    paint: {
      "line-color": ["case",
        ["boolean", ["feature-state", "selected"], false], "#d7301f",
        ["boolean", ["feature-state", "hover"], false], "#000", "#fff"],
      "line-width": ["case",
        ["boolean", ["feature-state", "selected"], false], 3,
        ["boolean", ["feature-state", "hover"], false], 2.5, 0.6],
    },
  }, firstLabel);

  const bounds = new maplibregl.LngLatBounds();
  data.features.forEach((f) => f.geometry.coordinates.flat(2).forEach((c) => bounds.extend(c)));
  // Extra left padding keeps the side panel from covering counties.
  const panelWidth = document.getElementById("panel").offsetWidth;
  map.fitBounds(bounds, { padding: { top: 40, bottom: 40, right: 40, left: panelWidth + 40 }, duration: 0 });

  setUpInteraction();
});

function setUpInteraction() {
  const tooltip = document.getElementById("tooltip");
  let hoveredId = null, selectedId = null;
  const setState = (id, state) => map.setFeatureState({ source: "counties", id }, state);

  map.on("mousemove", "county-fill", (e) => {
    const f = e.features[0];
    if (hoveredId !== f.id) {
      if (hoveredId !== null) setState(hoveredId, { hover: false });
      hoveredId = f.id;
      setState(hoveredId, { hover: true });
    }
    const p = propsById.get(f.id);
    const total = p.total === null ? "no data" : Math.round(p.total);
    tooltip.innerHTML = `<div class="name">${p.full_name}, ${p.state_abbr}</div><div>Score: ${total}</div>`;
    tooltip.style.left = `${e.point.x + 14}px`;
    tooltip.style.top = `${e.point.y + 14}px`;
    tooltip.hidden = false;
    map.getCanvas().style.cursor = "pointer";
  });

  map.on("mouseleave", "county-fill", () => {
    if (hoveredId !== null) setState(hoveredId, { hover: false });
    hoveredId = null;
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  });

  map.on("click", "county-fill", (e) => {
    const f = e.features[0];
    if (selectedId !== null) setState(selectedId, { selected: false });
    selectedId = f.id;
    setState(selectedId, { selected: true });
    renderDetails(propsById.get(f.id));
  });
}
