// Homestead Scout map (M1): color counties by one metric, hover for details.

const METRIC = "land_area_sqmi";
// Light-to-dark green, one color per class (ColorBrewer "Greens", 5 classes).
const COLORS = ["#edf8e9", "#bae4b3", "#74c476", "#31a354", "#006d2c"];

const map = new maplibregl.Map({
  container: "map",
  // OpenFreeMap: free vector basemap, no API key needed.
  style: "https://tiles.openfreemap.org/styles/positron",
  center: [-86.3, 35.8], // Tennessee
  zoom: 6.3,
});
map.addControl(new maplibregl.NavigationControl(), "top-right");

// Quantile breaks: each color holds about the same number of counties,
// so the map shows rank order instead of being dominated by a few outliers.
function quantileBreaks(values, classes) {
  const sorted = [...values].sort((a, b) => a - b);
  const breaks = [];
  for (let i = 1; i < classes; i++) {
    breaks.push(sorted[Math.floor((i / classes) * sorted.length)]);
  }
  return breaks;
}

// MapLibre "step" expression: COLORS[0] below breaks[0], COLORS[1] below breaks[1], ...
function stepExpression(breaks) {
  const expr = ["step", ["get", METRIC], COLORS[0]];
  breaks.forEach((b, i) => expr.push(b, COLORS[i + 1]));
  return expr;
}

function renderLegend(values, breaks) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const edges = [min, ...breaks, max];
  const fmt = (v) => Math.round(v).toLocaleString();
  document.getElementById("legend").innerHTML = COLORS.map((c, i) =>
    `<div class="legend-row"><span class="legend-swatch" style="background:${c}"></span>` +
    `${fmt(edges[i])} to ${fmt(edges[i + 1])}</div>`
  ).join("");
}

map.on("load", async () => {
  const data = await (await fetch("data/counties.geojson")).json();
  const values = data.features.map((f) => f.properties[METRIC]);
  const breaks = quantileBreaks(values, COLORS.length);
  renderLegend(values, breaks);

  // promoteId makes each county's geoid its feature id, which hover state needs.
  map.addSource("counties", { type: "geojson", data, promoteId: "geoid" });
  // Insert our layers below the basemap's first label layer, so city names stay readable.
  const firstLabel = map.getStyle().layers.find((l) => l.type === "symbol")?.id;
  map.addLayer({
    id: "county-fill",
    type: "fill",
    source: "counties",
    paint: { "fill-color": stepExpression(breaks), "fill-opacity": 0.8 },
  }, firstLabel);
  map.addLayer({
    id: "county-line",
    type: "line",
    source: "counties",
    paint: {
      "line-color": ["case", ["boolean", ["feature-state", "hover"], false], "#000", "#fff"],
      "line-width": ["case", ["boolean", ["feature-state", "hover"], false], 2.5, 0.6],
    },
  }, firstLabel);

  // Fit the view to whatever states were exported.
  const bounds = new maplibregl.LngLatBounds();
  data.features.forEach((f) => f.geometry.coordinates.flat(2).forEach((c) => bounds.extend(c)));
  map.fitBounds(bounds, { padding: 40, duration: 0 });

  setUpHover();
});

function setUpHover() {
  const tooltip = document.getElementById("tooltip");
  let hoveredId = null;

  map.on("mousemove", "county-fill", (e) => {
    const f = e.features[0];
    if (hoveredId !== f.id) {
      if (hoveredId !== null) map.setFeatureState({ source: "counties", id: hoveredId }, { hover: false });
      hoveredId = f.id;
      map.setFeatureState({ source: "counties", id: hoveredId }, { hover: true });
    }
    const p = f.properties;
    tooltip.innerHTML =
      `<div class="name">${p.full_name}, ${p.state_abbr}</div>` +
      `<div>Land area: ${Math.round(p.land_area_sqmi).toLocaleString()} sq mi</div>` +
      `<div>FIPS ${p.geoid}</div>`;
    tooltip.style.left = `${e.point.x + 14}px`;
    tooltip.style.top = `${e.point.y + 14}px`;
    tooltip.hidden = false;
    map.getCanvas().style.cursor = "pointer";
  });

  map.on("mouseleave", "county-fill", () => {
    if (hoveredId !== null) map.setFeatureState({ source: "counties", id: hoveredId }, { hover: false });
    hoveredId = null;
    tooltip.hidden = true;
    map.getCanvas().style.cursor = "";
  });
}
