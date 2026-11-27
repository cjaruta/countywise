// Homestead Scout map (M2): color counties by weighted total score; click for details.
//
// The pipeline ships raw values and 0-100 sub-scores per county. The browser
// only does the weighted average, so changing weights (M4) is instant.

// One entry per criterion. `weight` is the SPEC default (0-5).
const CRITERIA = [
  {
    id: "solar", label: "Solar", score: "solar_score", weight: 5,
    raw: [
      { field: "ghi_winter", label: "Winter sun (Dec-Feb)", unit: "kWh/m²/day", digits: 2 },
      { field: "ghi_annual", label: "Annual sun", unit: "kWh/m²/day", digits: 2 },
    ],
  },
  {
    id: "growing", label: "Growing season", score: "growing_score", weight: 4,
    raw: [{ field: "frost_free_days", label: "Frost-free days", unit: "days", digits: 0 }],
  },
  {
    id: "rain", label: "Rainfall", score: "rain_score", weight: 4,
    raw: [{ field: "precip_in", label: "Annual precipitation", unit: "in", digits: 1 }],
  },
];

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
    "Weights: " + CRITERIA.map((c) => `${c.label} ${c.weight}`).join(", ");
}

const fmtNum = (v, digits) => (v === null || v === undefined ? "no data" : v.toFixed(digits));

function renderDetails(props) {
  const total = props.total;
  const weightSum = CRITERIA.filter((c) => props[c.score] != null).reduce((a, c) => a + c.weight, 0);
  const rows = CRITERIA.map((c) => {
    const s = props[c.score];
    const raw = c.raw.map((r) =>
      `<div class="raw">${r.label}: <b>${fmtNum(props[r.field], r.digits)}</b> ${props[r.field] == null ? "" : r.unit}</div>`
    ).join("");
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
    <div class="total">Total score: <b>${fmtNum(total, 0)}</b> / 100</div>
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
