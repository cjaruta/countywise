// Homestead Scout scoring engine (runs in the browser).
//
// Inputs per county (from web/data/metrics.json):
//   raw: the measured values (inches of rain, miles to town, ...)
//   pct: percentile rank of each raw value, 0-100, LOW to HIGH, among loaded counties
// Settings (the user's, starting from SPEC defaults below) say how to turn
// those into 0-100 sub-scores, how much each criterion counts, and which
// counties to filter out. sql/scores.sql computes the same defaults in the
// pipeline; a browser test checks the two agree.
//
// Part modes:
//   "higher": score = percentile                 (more is better)
//   "lower":  score = 100 - percentile           (less is better)
//   "band":   score from a curve of [value, score] points, straight lines in
//             between, flat beyond the ends      (an ideal range)
//   "bool":   score = 100 if value === good, else 0
// A criterion's sub-score is the mix-weighted average of its parts that have data.
//
// Combining criteria:
//   importance 1-10, and each step DOUBLES the pull: effective weight = 2^(importance-1).
//   So 10 is extreme (one criterion at 10 vs eleven at 5 drives ~74% of the total),
//   while 1 barely matters. A criterion switched off has weight 0 and is ignored
//   entirely. "Must-have" drops counties whose sub-score is below a minimum.
// Total = effective-weighted average of the switched-on sub-scores that exist,
// if the county has data for at least 2/3 of the switched-on criteria.

const HS = {};

HS.MIN_SHARE = 2 / 3;      // share of switched-on criteria a county needs data for
HS.MUST_DEFAULT = 60;      // default "must score at least" bar
HS.effectiveWeight = (crit) => (crit.enabled ? 2 ** (crit.importance - 1) : 0);

// Color ramps (light = low value, dark = high), 7 classes, mostly ColorBrewer.
HS.RAMPS = {
  sun:      ["#ffffd4", "#fee391", "#fec44f", "#fe9929", "#ec7014", "#cc4c02", "#8c2d04"],
  fertile:  ["#8c510a", "#bf812d", "#dfc27d", "#d9f0a3", "#addd8e", "#41ab5d", "#006837"],
  water:    ["#eff3ff", "#c6dbef", "#9ecae1", "#6baed6", "#4292c6", "#2171b5", "#084594"],
  earth:    ["#fff7e6", "#f6e0b5", "#e0b77a", "#c49052", "#9c6b30", "#6e4a1f", "#3e2a12"],
  gentle:   ["#a6611a", "#c9955a", "#e3c99a", "#e8f0c9", "#b5d98c", "#6fb35a", "#2f7d32"],
  mountain: ["#1a9850", "#91cf60", "#d9ef8b", "#fee08b", "#d8b365", "#a6611a", "#6b3b1f"],
  people:   ["#f2f0f7", "#dadaeb", "#bcbddc", "#9e9ac8", "#807dba", "#6a51a3", "#4a1486"],
  distance: ["#f0f9f8", "#c7e9e5", "#97d3cc", "#5fb8b0", "#2f9a93", "#137a75", "#00524f"],
  change:   ["#2166ac", "#67a9cf", "#d1e5f0", "#f7f7f7", "#fddbc7", "#ef8a62", "#b2182b"],
  price:    ["#f1eef6", "#d4b9da", "#c994c7", "#df65b0", "#e7298a", "#ce1256", "#91003f"],
  danger:   ["#fee5d9", "#fcbba1", "#fc9272", "#fb6a4a", "#ef3b2c", "#cb181d", "#99000d"],
  farms:    ["#edf8fb", "#ccece6", "#99d8c9", "#66c2a4", "#41ae76", "#238b45", "#005824"],
  score:    ["#d73027", "#fc8d59", "#fee08b", "#ffffbf", "#d9ef8b", "#91cf60", "#1a9850"],
  net:      ["#f7fcfd", "#e0ecf4", "#bfd3e6", "#9ebcda", "#8c96c6", "#8c6bb1", "#6e016b"],
  health:   ["#f7fcf5", "#e5f5e0", "#c7e9c0", "#a1d99b", "#74c476", "#31a354", "#006d2c"],
  haze:     ["#f7f7f7", "#d9d9d9", "#bdbdbd", "#969696", "#737373", "#525252", "#252525"],
  dry:      ["#ffffe5", "#fff7bc", "#fee391", "#fec44f", "#fe9929", "#d95f0e", "#993404"],
  money:    ["#f7fcf0", "#e0f3db", "#ccebc5", "#a8ddb5", "#7bccc4", "#43a2ca", "#0868ac"],
};

HS.DEFAULT_CRITERIA = [
  { id: "solar", label: "Solar", importance: 6, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Average daily sunlight (GHI). Winter sun matters most for off-grid power.",
    parts: [
      { metric: "ghi_winter", ramp: "sun", label: "Winter sun (Dec-Feb)", unit: "kWh/m²/day", digits: 2, mode: "higher", mix: 2 },
      { metric: "ghi_annual", ramp: "sun", label: "Annual sun", unit: "kWh/m²/day", digits: 2, mode: "higher", mix: 1 },
    ] },
  { id: "growing", label: "Growing season", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Median days between the last spring and first fall freeze (32°F), 1991-2020.",
    parts: [
      { metric: "frost_free_days", ramp: "fertile", label: "Frost-free days", unit: "days", digits: 0, mode: "higher", mix: 1 },
    ] },
  { id: "rain", label: "Rainfall", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Average annual precipitation. Too dry means irrigation; too wet means mud and disease.",
    parts: [
      { metric: "precip_in", ramp: "water", label: "Annual precipitation", unit: "in", digits: 1, mode: "band", mix: 1,
        curve: [[10, 0], [20, 60], [30, 100], [55, 100], [80, 50], [110, 0]] },
    ] },
  { id: "soil", label: "Soil", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Share of land suited to cultivation (capability class I-III) and rated prime farmland.",
    parts: [
      { metric: "pct_lcc_1_3", ramp: "earth", label: "Capability class I-III", unit: "% of land", digits: 0, mode: "higher", mix: 1 },
      { metric: "pct_prime", ramp: "earth", label: "Prime farmland", unit: "% of land", digits: 0, mode: "higher", mix: 1 },
    ] },
  { id: "terrain", label: "Terrain", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Gentle land you can work, and some hills for character and drainage.",
    parts: [
      { metric: "pct_gentle_slope", ramp: "gentle", label: "Land under 15% slope", unit: "%", digits: 0, mode: "higher", mix: 1 },
      { metric: "relief_m", ramp: "mountain", label: "Relief (P10-P90 elevation)", unit: "m", digits: 0, mode: "band", mix: 1,
        curve: [[0, 50], [60, 100], [400, 100], [800, 50], [1500, 0]] },
    ] },
  { id: "rural", label: "Rural and private", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Fewer people per square mile, and a more rural county type.",
    parts: [
      { metric: "density_per_sqmi", ramp: "people", label: "Population density", unit: "people/sq mi", digits: 0, mode: "lower", mix: 1 },
      { metric: "rucc_2023", ramp: "people", reverse: true, label: "Rural-urban code (1 metro, 9 rural)", unit: "", digits: 0, mode: "higher", mix: 1 },
    ] },
  { id: "remote", label: "Not too remote", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "How far a typical spot in the county is from a town of 10,000+ (straight line).",
    parts: [
      { metric: "miles_to_town", ramp: "distance", label: "Typical miles to a 10k+ town", unit: "mi", digits: 1, mode: "band", mix: 1,
        curve: [[0, 30], [8, 100], [30, 100], [60, 50], [100, 0]] },
    ],
    extra: [{ field: "nearest_town", label: "Nearest town" }] },
  { id: "migration", label: "Low in-migration", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Population change since 2020. Fast growth usually means rising prices and crowding.",
    parts: [
      { metric: "pop_change_pct", ramp: "change", diverging: true, label: "Population change 2020-2025", unit: "%", digits: 1, mode: "lower", mix: 1 },
    ] },
  { id: "cost", label: "Low cost", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Median home value and farmland value per acre.",
    parts: [
      { metric: "home_value", ramp: "price", label: "Median home value", unit: "$", digits: 0, mode: "lower", mix: 1 },
      { metric: "farmland_value_acre", ramp: "price", label: "Farmland value", unit: "$/acre", digits: 0, mode: "lower", mix: 1 },
    ] },
  { id: "hazard", label: "Natural hazards", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Expected share of building value lost to natural hazards per year (FEMA).",
    parts: [
      { metric: "loss_rate_pct", ramp: "danger", label: "Yearly building loss rate", unit: "% of value", digits: 3, mode: "lower", mix: 1 },
    ] },
  { id: "community", label: "Homesteading community", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Small farms (1-179 acres) per 1,000 residents.",
    parts: [
      { metric: "small_farms_per_1k", ramp: "farms", label: "Small farms", unit: "per 1,000 people", digits: 1, mode: "higher", mix: 1 },
    ] },
  { id: "tax", label: "No state income tax", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Whether the state has a broad personal income tax.",
    parts: [
      { metric: "has_income_tax", label: "State income tax", unit: "", mode: "bool", good: false, mix: 1, categorical: true },
    ] },
];

// ---- Added in M4c (2026-11-27). Defaults mirror sql/scores.sql. ----
const DRIVE_SIZES = { drive_min_50k: "50k+", drive_min_100k: "100k+", drive_min_250k: "250k+" };
const NEW_CRITERIA = [
  { id: "near_city", label: "Near a city", importance: 5, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Typical drive time (OpenStreetMap roads, no live traffic) from where the county's people live to the nearest city of the size you pick.",
    parts: [
      { metric: "drive_min_100k", label: "Drive to a city", unit: "min", digits: 0, mode: "band", mix: 1, ramp: "distance",
        sizeOptions: DRIVE_SIZES, curve: [[0, 20], [15, 100], [60, 100], [120, 40], [180, 0]] },
    ],
    extra: [{ field: "city_50k", label: "Nearest 50k+" }, { field: "city_100k", label: "Nearest 100k+" }, { field: "city_250k", label: "Nearest 250k+" }] },
  { id: "internet", label: "Internet access", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Share of households with a broadband subscription (County Health Rankings 2025, from ACS).",
    parts: [{ metric: "pct_broadband", label: "Households with broadband", unit: "%", digits: 0, mode: "higher", mix: 1, ramp: "net" }] },
  { id: "healthcare", label: "Healthcare access", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Primary care physicians per 100,000 residents (County Health Rankings 2025).",
    parts: [{ metric: "primary_care_per_100k", label: "Primary care doctors", unit: "per 100k", digits: 0, mode: "higher", mix: 1, ramp: "health" }] },
  { id: "property_tax", label: "Low property tax", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Median real-estate tax paid divided by median home value (ACS 2020-2024): an effective yearly tax rate.",
    parts: [{ metric: "property_tax_pct", label: "Effective property tax", unit: "% of value/yr", digits: 2, mode: "lower", mix: 1, ramp: "price" }] },
  { id: "air", label: "Clean air", importance: 3, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Average fine particulate pollution, PM2.5 (County Health Rankings 2025).",
    parts: [{ metric: "pm25", label: "PM2.5", unit: "µg/m³", digits: 1, mode: "lower", mix: 1, ramp: "haze" }] },
  { id: "water", label: "Safe drinking water", importance: 3, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Whether any community water system in the county had a health-based violation (County Health Rankings 2025).",
    parts: [{ metric: "water_violation", label: "Water violation", unit: "", mode: "bool", good: false, mix: 1, categorical: true,
      categories: ["No violation", "Health-based violation"] }] },
  { id: "drought", label: "Low drought", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Average share of the county in severe-or-worse drought (D2+), weekly 2001-2025 (U.S. Drought Monitor).",
    parts: [{ metric: "drought_pct", label: "Area in severe drought (avg 2001-2025)", unit: "%", digits: 1, mode: "lower", mix: 1, ramp: "dry" }] },
  { id: "crime", label: "Low crime", importance: 4, enabled: true, must: { on: false, min: HS.MUST_DEFAULT },
    help: "Crimes reported to city and county police in 2025 per 100,000 people they serve (FBI Return A). Violent crime counts double. No data where reporting agencies cover under half the county.",
    parts: [
      { metric: "violent_per_100k", label: "Violent crime", unit: "per 100k", digits: 0, mode: "lower", mix: 2, ramp: "danger" },
      { metric: "property_per_100k", label: "Property crime", unit: "per 100k", digits: 0, mode: "lower", mix: 1, ramp: "danger" },
    ],
    extra: [{ field: "crime_coverage_pct", label: "Population covered by reporting agencies (%)" }] },
  // Demographics: personal preferences, so switched off by default. Pick a direction or ideal range.
  { id: "age", label: "Median age", importance: 3, enabled: false, must: { on: false, min: HS.MUST_DEFAULT }, group: "demographics",
    help: "Median age of residents (ACS 2020-2024). Default: ideal 35-50; change it to suit you.",
    parts: [{ metric: "median_age", label: "Median age", unit: "years", digits: 1, mode: "band", mix: 1, ramp: "people",
      curve: [[25, 40], [35, 100], [50, 100], [60, 40]] }] },
  { id: "income", label: "Household income", importance: 3, enabled: false, must: { on: false, min: HS.MUST_DEFAULT }, group: "demographics",
    help: "Median household income (ACS 2020-2024).",
    parts: [{ metric: "median_income", label: "Median household income", unit: "$", digits: 0, mode: "higher", mix: 1, ramp: "money" }] },
  { id: "education", label: "Education", importance: 3, enabled: false, must: { on: false, min: HS.MUST_DEFAULT }, group: "demographics",
    help: "Adults 25+ with a bachelor's degree or higher (ACS 2020-2024).",
    parts: [{ metric: "pct_bachelors", label: "Bachelor's or higher", unit: "%", digits: 0, mode: "higher", mix: 1, ramp: "net" }] },
  { id: "children", label: "Families with children", importance: 3, enabled: false, must: { on: false, min: HS.MUST_DEFAULT }, group: "demographics",
    help: "Households with anyone under 18 (ACS 2020-2024).",
    parts: [{ metric: "pct_with_children", label: "Households with children", unit: "%", digits: 0, mode: "higher", mix: 1, ramp: "health" }] },
];
HS.DEFAULT_CRITERIA.push(...NEW_CRITERIA);

// Information layers: shown in county details and as Map views, never scored or
// used to eliminate counties (fair-housing "steering" concern).
HS.INFO_LAYERS = [
  { id: "race", label: "Race and ethnicity (ACS 2020-2024)", parts: [
    { metric: "pct_white", label: "White, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_black", label: "Black, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_hispanic", label: "Hispanic or Latino", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_asian", label: "Asian, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_native", label: "American Indian / Alaska Native", unit: "%", digits: 0, ramp: "people" },
  ] },
];

HS.DEFAULT_FILTERS = [
  { id: "noTax", label: "No state income tax only", metric: "has_income_tax", op: "is", value: false, enabled: false },
  { id: "minFrost", label: "Frost-free days at least", metric: "frost_free_days", op: "min", value: 150, unit: "days", enabled: false },
  { id: "maxDensity", label: "Density at most", metric: "density_per_sqmi", op: "max", value: 50, unit: "people/sq mi", enabled: false },
  { id: "maxLoss", label: "Hazard loss rate at most", metric: "loss_rate_pct", op: "max", value: 0.15, unit: "%/yr", enabled: false },
  { id: "maxHome", label: "Median home value at most", metric: "home_value", op: "max", value: 300000, unit: "$", enabled: false },
  { id: "cityWithin", label: "Drive to a city at most", metric: "drive_min_100k", op: "max", value: 60, unit: "min",
    sizeOptions: DRIVE_SIZES, choices: [20, 30, 45, 60, 90, 120, 180], enabled: false },
  { id: "cityAway", label: "Drive to a city at least", metric: "drive_min_100k", op: "min", value: 30, unit: "min",
    sizeOptions: DRIVE_SIZES, choices: [10, 20, 30, 45, 60, 90, 120], enabled: false },
];

/** Deep copy of plain data (settings are plain objects and arrays). */
HS.clone = (x) => JSON.parse(JSON.stringify(x));

// Scoring modes (all use the same sub-scores):
//   rank      - weighted total; every county stays on the map (the original system)
//   eliminate - importance sets a cutoff each county must clear: 1 = none,
//               +10 per step, 10 = must score 90+. Survivors are just "in".
//   hybrid    - eliminate first, then rank the survivors by weighted total
// A county with NO data for a criterion is not eliminated by it (nothing to judge).
// Yes/no criteria (income tax) score only 0 or 100, so ANY cutoff would remove
// every "no" county; they only cut at importance 8+ ("deal-breaker").
HS.MODES = ["rank", "eliminate", "hybrid"];
HS.BOOL_CUT_AT = 8;
HS.isYesNo = (crit) => crit.parts.every((p) => p.mode === "bool");
HS.cutoff = (crit) => {
  if (!crit.enabled) return 0;
  if (HS.isYesNo(crit)) return crit.importance >= HS.BOOL_CUT_AT ? 50 : 0;
  return 10 * (crit.importance - 1);
};

HS.defaultSettings = () => ({
  version: 2, mode: "rank", colorScale: "relative", topN: 0,
  criteria: HS.clone(HS.DEFAULT_CRITERIA), filters: HS.clone(HS.DEFAULT_FILTERS),
});

/** Straight-line interpolation through [x, y] points; flat beyond the ends. Same as SQL piecewise(). */
HS.piecewise = (x, curve) => {
  const pts = [...curve].sort((a, b) => a[0] - b[0]);
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
};

/** Score one part for one county, or null if the county has no data for it. */
HS.partScore = (part, county) => {
  const raw = county.raw[part.metric];
  if (raw === null || raw === undefined) return null;
  switch (part.mode) {
    case "higher": return county.pct[part.metric] ?? null;
    case "lower": { const p = county.pct[part.metric]; return p === undefined ? null : 100 - p; }
    case "band": return HS.piecewise(raw, part.curve);
    case "bool": return raw === part.good ? 100 : 0;
    default: return null;
  }
};

/** A criterion's 0-100 sub-score: mix-weighted average of parts with data. */
HS.criterionScore = (crit, county) => {
  let sum = 0, mix = 0;
  for (const part of crit.parts) {
    const s = HS.partScore(part, county);
    if (s === null || !(part.mix > 0)) continue;
    sum += part.mix * s;
    mix += part.mix;
  }
  return mix > 0 ? sum / mix : null;
};

/** Does the county pass every enabled filter? Missing data fails an enabled filter. */
HS.passesFilters = (filters, county) => filters.every((f) => {
  if (!f.enabled) return true;
  const v = county.raw[f.metric];
  if (v === null || v === undefined) return false;
  if (f.op === "is") return v === f.value;
  if (f.op === "min") return v >= f.value;
  if (f.op === "max") return v <= f.value;
  return true;
});

/** Each switched-on criterion's share of the total weight (0-1), keyed by id. */
HS.shares = (settings) => {
  const total = settings.criteria.reduce((a, c) => a + HS.effectiveWeight(c), 0);
  return Object.fromEntries(settings.criteria.map((c) => [c.id, total ? HS.effectiveWeight(c) / total : 0]));
};

/**
 * Score one county with the given settings.
 * Returns { subs, total, nScores, needed, passes, mustFail, cutFail }.
 * - subs: every criterion's 0-100 sub-score (also for switched-off ones, so
 *   their map view still works), or null for no data.
 * - total: effective-weighted average of switched-on sub-scores that exist
 *   (missing ones' weight is shared out), or null if the county has data for
 *   fewer than 2/3 of the switched-on criteria.
 * - passes: false if any filter, must-have, or (eliminate/hybrid mode) cutoff rules it out.
 */
HS.scoreCounty = (settings, county) => {
  const subs = {};
  const mustFail = [], cutFail = [];
  const cutting = settings.mode === "eliminate" || settings.mode === "hybrid";
  let sum = 0, weights = 0, nScores = 0, nOn = 0;
  for (const crit of settings.criteria) {
    const s = HS.criterionScore(crit, county);
    subs[crit.id] = s;
    if (!crit.enabled) continue;
    nOn++;
    if (crit.must && crit.must.on && (s === null || s < crit.must.min)) mustFail.push(crit.id);
    if (cutting && s !== null && s < HS.cutoff(crit)) cutFail.push(crit.id);
    if (s === null) continue;
    nScores++;
    const w = HS.effectiveWeight(crit);
    sum += w * s;
    weights += w;
  }
  const needed = Math.ceil(HS.MIN_SHARE * nOn);
  const total = nOn > 0 && nScores >= needed && weights > 0 ? sum / weights : null;
  const passes = mustFail.length === 0 && cutFail.length === 0 && HS.passesFilters(settings.filters, county);
  return { subs, total, nScores, needed, passes, mustFail, cutFail };
};

/** Merge saved settings onto current defaults by id, so new criteria/fields still appear. */
HS.mergeSettings = (saved) => {
  const base = HS.defaultSettings();
  if (!saved || saved.version !== base.version) return base;
  if (HS.MODES.includes(saved.mode)) base.mode = saved.mode;
  if (["relative", "absolute"].includes(saved.colorScale)) base.colorScale = saved.colorScale;
  if (Number.isInteger(saved.topN) && saved.topN >= 0) base.topN = saved.topN;
  for (const crit of base.criteria) {
    const s = (saved.criteria || []).find((c) => c.id === crit.id);
    if (!s) continue;
    if (typeof s.importance === "number") crit.importance = s.importance;
    if (typeof s.enabled === "boolean") crit.enabled = s.enabled;
    if (s.must && typeof s.must.min === "number") crit.must = { on: !!s.must.on, min: s.must.min };
    crit.parts.forEach((part, i) => {
      const sp = (s.parts || [])[i];
      if (!sp) return;
      for (const k of ["mode", "mix", "curve", "good"]) if (sp[k] !== undefined) part[k] = sp[k];
      if (part.sizeOptions && sp.metric in part.sizeOptions) part.metric = sp.metric;
    });
  }
  for (const f of base.filters) {
    const s = (saved.filters || []).find((x) => x.id === f.id);
    if (s) {
      f.enabled = !!s.enabled;
      if (s.value !== undefined) f.value = s.value;
      if (f.sizeOptions && s.metric in f.sizeOptions) f.metric = s.metric;
    }
  }
  return base;
};

/** A default ideal-range curve for a metric that has none: 100 between its 25th and 75th percentiles. */
HS.defaultCurve = (values) => {
  const v = values.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return [[q(0.05), 0], [q(0.25), 100], [q(0.75), 100], [q(0.95), 0]];
};

/** One-line plain-English description of how a part is scored. */
HS.describePart = (part) => {
  const fmt = (x) => Number(x).toLocaleString(undefined, { maximumFractionDigits: 3 });
  switch (part.mode) {
    case "higher": return "More is better (percentile)";
    case "lower": return "Less is better (percentile)";
    case "bool": return part.good === false ? "Better without it" : "Better with it";
    case "band": {
      const full = part.curve.filter(([, y]) => y >= 100).map(([x]) => x);
      return full.length ? `Ideal: ${fmt(Math.min(...full))} to ${fmt(Math.max(...full))} ${part.unit}` : "Custom curve";
    }
    default: return "";
  }
};
