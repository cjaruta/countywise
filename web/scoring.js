// Countywise scoring engine (runs in the browser). Model: SPEC "Scoring model".
//
// Inputs per county (from web/data/metrics.json):
//   raw: the measured values (inches of rain, miles to town, ...)
//   pct: percentile rank of each raw value, 0-100, LOW to HIGH, among loaded counties
//
// Each criterion has one or more parts (measurements). The user decides, per criterion:
//   Prefer:  weight 1-10 (0 = not preferred). The match score is the weighted
//            average of preferred criteria's 0-100 sub-scores. Each step up DOUBLES
//            a criterion's pull (effective weight 2^(weight-1)), so a 10 counts 32x a 5:
//            maxing one criterion makes it about three-quarters of the score.
//   Require: per part, a hard limit in REAL units (min and/or max; for yes/no
//            parts, "must be the good answer"). Counties outside it are ruled out.
//   Neither: the criterion is ignored.
//
// Part scoring modes (how a measurement becomes a 0-100 sub-score):
//   "higher": score = percentile                 (more is better)
//   "lower":  score = 100 - percentile           (less is better)
//   "band":   score from a curve of [value, score] points, straight lines in
//             between, flat beyond the ends      (an ideal range)
//   "bool":   score = 100 if value === good, else 0
// A criterion's sub-score is the mix-weighted average of its parts that have data.
// sql/scores.sql computes the same default sub-scores in the pipeline.

const HS = {};

HS.SETTINGS_VERSION = 7;   // 7: Location must-have; older saves reset once
HS.MIN_SHARE = 2 / 3;      // share of preferred criteria a county needs data for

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
  haze:     ["#f4f6e6", "#e4e9b2", "#d3d67c", "#bfae56", "#a18340", "#7d5a33", "#4e3524"],   // clean (pale) to smoggy (brown)
  dry:      ["#ffffe5", "#fff7bc", "#fee391", "#fec44f", "#fe9929", "#d95f0e", "#993404"],
  temp:     ["#313695", "#4575b4", "#abd9e9", "#ffffbf", "#fdae61", "#f46d43", "#a50026"],   // cold blue to hot red
  muggy:    ["#f7fcf0", "#e0f3db", "#ccebc5", "#a8ddb5", "#7bccc4", "#4eb3d3", "#08589e"],
  money:    ["#f7fcf0", "#e0f3db", "#ccebc5", "#a8ddb5", "#7bccc4", "#43a2ca", "#0868ac"],
};

// Themes group criteria in the panel (SPEC table). Order = display order.
HS.THEMES = [
  { id: "location", label: "Location", note: "a filter only: limits where to look, never changes scores" },
  { id: "climate", label: "Climate" },
  { id: "land", label: "Land" },
  { id: "water", label: "Water", note: "off by default: pick what you want" },
  { id: "cost", label: "Cost, taxes and jobs" },
  { id: "rural", label: "Rural life" },
  { id: "access", label: "Access" },
  { id: "safety", label: "Safety" },
  { id: "environment", label: "Environment" },
  { id: "people", label: "People", note: "off by default: personal preferences" },
];

// City sizes for "Near a city", by 2020 urban-area population. Tiers sit at natural gaps:
// 50k small city, 100k city, 250k mid-size city, 400k regional hub (Boise, Spokane, Reno),
// 1M major metro (cutoff 900k so Oklahoma City, Louisville, New Orleans count), 2M big metro
// (Denver, Portland, St. Louis), 5M the nine largest (NYC, LA, Chicago, Dallas, Houston, ...).
const DRIVE_SIZES = { drive_min_50k: "50k+", drive_min_100k: "100k+", drive_min_250k: "250k+", drive_min_400k: "400k+",
  drive_min_1m: "1M+", drive_min_2m: "2M+", drive_min_5m: "5M+" };
HS.CITY_TIERS = { drive_min_50k: "small city", drive_min_100k: "city", drive_min_250k: "mid-size city",
  drive_min_400k: "regional hub", drive_min_1m: "major metro", drive_min_2m: "big metro", drive_min_5m: "largest metros" };

// Regions as explicit state lists (CONUS + DC), shown in the app so they can be checked and edited.
// Colloquial regions overlap on purpose ("South" contains "Gulf Coast")..
HS.STATES = ["AL", "AR", "AZ", "CA", "CO", "CT", "DC", "DE", "FL", "GA", "IA", "ID", "IL", "IN", "KS", "KY", "LA",
  "MA", "MD", "ME", "MI", "MN", "MO", "MS", "MT", "NC", "ND", "NE", "NH", "NJ", "NM", "NV", "NY", "OH", "OK", "OR",
  "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VA", "VT", "WA", "WI", "WV", "WY"];
HS.REGIONS = {
  east_coast:    { label: "East Coast", states: ["ME", "NH", "VT", "MA", "RI", "CT", "NY", "NJ", "PA", "DE", "MD", "DC", "VA", "NC", "SC", "GA", "FL"] },
  west_coast:    { label: "West Coast", states: ["WA", "OR", "CA"] },
  pacific_nw:    { label: "Pacific Northwest", states: ["WA", "OR", "ID"] },
  northeast:     { label: "Northeast", states: ["ME", "NH", "VT", "MA", "RI", "CT", "NY", "NJ", "PA"] },
  new_england:   { label: "New England", states: ["ME", "NH", "VT", "MA", "RI", "CT"] },
  mid_atlantic:  { label: "Mid-Atlantic", states: ["NY", "NJ", "PA", "DE", "MD", "DC"] },
  southeast:     { label: "Southeast", states: ["VA", "WV", "NC", "SC", "GA", "FL", "AL", "MS", "TN", "KY"] },
  south:         { label: "South", states: ["DE", "MD", "DC", "VA", "WV", "NC", "SC", "GA", "FL", "KY", "TN", "AL", "MS", "AR", "LA", "OK", "TX"] },
  gulf_coast:    { label: "Gulf Coast", states: ["TX", "LA", "MS", "AL", "FL"] },
  midwest:       { label: "Midwest", states: ["OH", "IN", "IL", "MI", "WI", "MN", "IA", "MO", "ND", "SD", "NE", "KS"] },
  great_plains:  { label: "Great Plains", states: ["ND", "SD", "NE", "KS", "OK"] },
  mountain_west: { label: "Mountain West", states: ["MT", "ID", "WY", "CO", "UT", "NV", "AZ", "NM"] },
  southwest:     { label: "Southwest", states: ["AZ", "NM", "NV", "TX", "OK"] },
  // Search-only names: whole states standing in for cultural regions.
  west:          { label: "The West", states: ["WA", "OR", "CA", "ID", "NV", "MT", "WY", "UT", "CO", "AZ", "NM"] },
  ozarks:        { label: "Ozarks", states: ["AR", "MO", "OK"] },
  appalachia:    { label: "Appalachia (core states)", states: ["PA", "OH", "WV", "KY", "TN", "VA", "NC"] },
  deep_south:    { label: "Deep South", states: ["LA", "MS", "AL", "GA", "SC"] },
};

/** Counties carry their state in the name ("Sevier County, TN"); expose it as raw.state for the Location filter. */
HS.prepareCounties = (counties) => {
  for (const c of Object.values(counties)) c.raw.state = c.name.split(", ").pop();
  return counties;
};

// Default weights are linear (1-10). Every part gets require: { on: false, min: null, max: null }
// in HS.defaultSettings(); a few parts list default requirement values so that
// switching "Require" on starts from a sensible limit (the old filters' values).
HS.DEFAULT_CRITERIA = [
  { id: "location", label: "Location", theme: "location", weight: 0, filterOnly: true,
    help: "Limit the search to a region or to states you pick. A filter only: it never changes scores.",
    parts: [{ metric: "state", label: "State", unit: "", mode: "set", mix: 0, categorical: true }] },
  { id: "solar", label: "Solar", theme: "climate", weight: 0,
    help: "Average daily sunlight (GHI). Winter sun matters most for off-grid power. Averaged where the county's people live (Census 2020 block groups), not over empty mountains or desert; the whole-county average is in All data.",
    parts: [
      { metric: "ghi_winter", ramp: "sun", label: "Winter sun (Dec-Feb)", unit: "kWh/m²/day", digits: 2, mode: "higher", mix: 2,
        reqDefault: { min: 2.4 } },
      { metric: "ghi_annual", ramp: "sun", label: "Annual sun", unit: "kWh/m²/day", digits: 2, mode: "higher", mix: 1 },
    ] },
  { id: "growing", label: "Growing season", theme: "climate", weight: 0,
    help: "Median days between the last spring and first fall freeze (32°F), 1991-2020. Averaged where the county's people live (Census 2020 block groups), not over empty mountains or desert; the whole-county average is in All data.",
    parts: [
      { metric: "frost_free_days", ramp: "fertile", label: "Frost-free days", unit: "days", digits: 0, mode: "higher", mix: 1,
        reqDefault: { min: 150 } },
    ] },
  { id: "rain", label: "Rainfall", theme: "climate", weight: 0,
    help: "Average annual precipitation. Too dry means irrigation; too wet means mud and disease. Averaged where the county's people live (Census 2020 block groups), not over empty mountains or desert; the whole-county average is in All data.",
    parts: [
      { metric: "precip_in", ramp: "water", label: "Annual precipitation", unit: "in", digits: 1, mode: "band", mix: 1,
        curve: [[10, 0], [20, 20], [25, 60], [30, 100], [55, 100], [80, 50], [110, 0]], reqDefault: { min: 25, max: 60 } },
    ] },
  { id: "drought", label: "Low drought", weakLabel: "Frequent drought", theme: "climate", weight: 3,
    help: "Average share of the county in severe-or-worse drought (D2+), weekly 2001-2025 (U.S. Drought Monitor).",
    parts: [{ metric: "drought_pct", label: "Area in severe drought (avg 2001-2025)", unit: "%", digits: 1, mode: "lower", mix: 1, ramp: "dry",
      reqDefault: { max: 10 } }] },
  // Everyday comfort: off by default; the general-home presets and the search turn them on.
  { id: "summer", label: "Comfortable summers", theme: "climate", weight: 4,
    help: "Average July high and July dew point, 1991-2020 (PRISM). Full marks for highs of 76-86°F. Dew point is how sticky the air feels: under 55°F is dry, 65°F is humid, over 70°F is muggy. Averaged where the county's people live (Census 2020 block groups), not over empty mountains or desert; the whole-county average is in All data.",
    parts: [
      { metric: "july_high_f", ramp: "temp", label: "July average high", unit: "°F", digits: 0, mode: "band", mix: 2,
        curve: [[60, 40], [70, 85], [76, 100], [86, 100], [92, 55], [100, 15], [108, 0]], reqDefault: { max: 90 } },
      { metric: "july_dewpoint_f", ramp: "muggy", label: "July dew point (mugginess)", unit: "°F", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 65 } },
    ] },
  { id: "winter", label: "Mild winters", theme: "climate", weight: 4,
    help: "Average January low, 1991-2020 (PRISM). Warmer is better by default. Pick ideal range under details for real but not brutal winters (full marks for lows of 12-28°F). Averaged where the county's people live (Census 2020 block groups), not over empty mountains or desert; the whole-county average is in All data.",
    parts: [
      { metric: "jan_low_f", ramp: "temp", label: "January average low", unit: "°F", digits: 0, mode: "higher", mix: 1,
        curve: [[-15, 0], [0, 40], [12, 100], [28, 100], [38, 50], [50, 20]], reqDefault: { min: 20 } },
    ] },
  { id: "soil", label: "Soil", theme: "land", weight: 0,
    help: "Share of land suited to cultivation (capability class I-III) and rated prime farmland.",
    parts: [
      { metric: "pct_lcc_1_3", ramp: "earth", label: "Capability class I-III", unit: "% of land", digits: 0, mode: "higher", mix: 1,
        reqDefault: { min: 30 } },
      { metric: "pct_prime", ramp: "earth", label: "Prime farmland", unit: "% of land", digits: 0, mode: "higher", mix: 1 },
    ] },
  { id: "terrain", label: "Terrain", theme: "land", weight: 0,
    help: "Gentle land you can work, and some hills for character and drainage.",
    parts: [
      { metric: "pct_gentle_slope", ramp: "gentle", label: "Land under 15% slope", unit: "%", digits: 0, mode: "higher", mix: 1,
        reqDefault: { min: 50 } },
      { metric: "relief_m", ramp: "mountain", label: "Relief (P10-P90 elevation)", unit: "m", digits: 0, mode: "band", mix: 1,
        curve: [[0, 50], [60, 100], [400, 100], [800, 50], [1500, 0]] },
    ] },
  // Public land: off by default. More is better (hunting, hiking, no neighbors on that side);
  // switch to "less is better" under details if you want more land in private hands to buy.
  { id: "public_land", label: "Public land", theme: "land", weight: 0,
    help: "Share of the county owned by federal, state or local government and open to the public (USGS PAD-US 4.1): national forests, BLM land, parks, state forests and wildlife areas. Federal land share is a second measure you can mix in or filter on. Tribal and private conservation land are not counted.",
    parts: [
      { metric: "pct_public_open", ramp: "farms", label: "Public land open to visitors (share of county)", unit: "%", digits: 1, mode: "higher", mix: 1,
        reqDefault: { min: 10 } },
      { metric: "pct_federal_land", ramp: "farms", label: "Federal land (share of county)", unit: "%", digits: 1, mode: "higher", mix: 0,
        reqDefault: { min: 10 } },
    ] },
  // Water: personal preferences, so off (weight 0) by default. Yes/no criteria color blue for "yes".
  { id: "coast", label: "On the ocean coast", theme: "water", weight: 0,
    help: "Census coastline (2025) within 1 km of the county. Counts open ocean and tidal bays and estuaries the Census treats as coast (Chesapeake, Puget Sound, the tidal Potomac); a few inner bays, such as most of San Francisco Bay, are not included.",
    parts: [{ metric: "on_ocean", label: "Ocean or bay shoreline", unit: "", mode: "bool", good: true, mix: 1, categorical: true,
      categories: ["Inland", "On the coast"], catColors: ["#d9d9d9", "#2171b5"] }],
    extra: [{ field: "ocean_name", label: "Coast" }] },
  { id: "great_lake", label: "On a Great Lake", theme: "water", weight: 0,
    help: "Census Great Lakes shoreline within 1 km of the county.",
    parts: [{ metric: "on_great_lake", label: "Great Lakes shoreline", unit: "", mode: "bool", good: true, mix: 1, categorical: true,
      categories: ["Not on a Great Lake", "On a Great Lake"], catColors: ["#d9d9d9", "#2171b5"] }],
    extra: [{ field: "great_lake_name", label: "Lake" }] },
  { id: "lake", label: "Large lake or reservoir", theme: "water", weight: 0,
    help: "At least 5 sq km (about 1,200 acres) of one lake or reservoir inside the county, from HydroLAKES (every lake of 10+ hectares) and Natural Earth combined. About a third of counties qualify; the Great Lakes are counted separately.",
    parts: [{ metric: "has_lake", label: "Large lake", unit: "", mode: "bool", good: true, mix: 1, categorical: true,
      categories: ["No large lake", "Has a large lake"], catColors: ["#d9d9d9", "#2171b5"] }],
    extra: [{ field: "lake_name", label: "Largest lake" }] },
  { id: "river", label: "Major river", theme: "water", weight: 0,
    help: "At least 5 km of a major river (Natural Earth's top rivers: the Mississippi down to the Susquehanna and Connecticut) in or along the county.",
    parts: [{ metric: "has_river", label: "Major river", unit: "", mode: "bool", good: true, mix: 1, categorical: true,
      categories: ["No major river", "On a major river"], catColors: ["#d9d9d9", "#2171b5"] }],
    extra: [{ field: "river_name", label: "River" }] },
  { id: "water_area", label: "Lots of water", theme: "water", weight: 0,
    help: "Share of the county's total area that is water (Census). Includes lakes, rivers, bays, and the county's share of the ocean or Great Lakes inside its legal line; half of counties are under 1.1%.",
    parts: [{ metric: "pct_water", label: "Water area", unit: "%", digits: 1, mode: "higher", mix: 1, ramp: "water",
      reqDefault: { min: 5 } }] },
  { id: "cost", label: "Low cost", weakLabel: "High cost", theme: "cost", weight: 5,
    help: "Typical home value today and farmland value per acre today. Home value is Zillow's Home Value Index (ZHVI, data from Zillow) where Zillow covers the county; elsewhere the Census ACS 2020-2024 median brought forward with FHFA's county price growth. Farmland is the 2022 Census of Agriculture county value brought forward with the state's growth in USDA's 2026 Land Values survey. The ACS median and the 2022 farmland value are kept for comparison (mix 0).",
    parts: [
      { metric: "home_value_now", ramp: "price", label: "Typical home value, current", unit: "$", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 300000 } },
      { metric: "farmland_value_now", ramp: "price", label: "Farmland value, current", unit: "$/acre", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 5000 } },
      { metric: "home_value", ramp: "price", label: "Median home value, owner-reported (ACS 2020-2024)", unit: "$", digits: 0, mode: "lower", mix: 0,
        reqDefault: { max: 300000 } },
      { metric: "farmland_value_acre", ramp: "price", label: "Farmland value, 2022 Census of Agriculture", unit: "$/acre", digits: 0, mode: "lower", mix: 0,
        reqDefault: { max: 5000 } },
    ],
    extra: [{ field: "home_value_src", label: "Home value source" }] },
  { id: "property_tax", label: "Low property tax", weakLabel: "High property tax", theme: "cost", weight: 4,
    help: "Median real-estate tax paid divided by median home value (ACS 2020-2024): an effective yearly tax rate.",
    parts: [{ metric: "property_tax_pct", label: "Effective property tax", unit: "% of value/yr", digits: 2, mode: "lower", mix: 1, ramp: "price",
      reqDefault: { max: 1 } }] },
  { id: "tax", label: "No state income tax", weakLabel: "Has state income tax", theme: "cost", weight: 2,
    help: "Whether the state has a broad personal income tax.",
    parts: [
      { metric: "has_income_tax", label: "State income tax", unit: "", mode: "bool", good: false, mix: 1, categorical: true },
    ] },
  { id: "rent", label: "Low rent", weakLabel: "High rent", theme: "cost", weight: 0,
    help: "Two sources, blended: median gross rent of all renters (ACS 2020-2024), and HUD's FY2026 Fair Market Rent for a 2-bedroom, what a newcomer pays now (40th percentile of recent movers). Both include utilities.",
    parts: [
      { metric: "median_rent", ramp: "price", label: "Median gross rent, all renters (ACS)", unit: "$/month", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 1200 } },
      { metric: "fmr_2br", ramp: "price", label: "2-bedroom fair market rent, FY2026 (HUD)", unit: "$/month", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 1400 } },
    ] },
  { id: "jobs", label: "Low unemployment", weakLabel: "High unemployment", theme: "cost", weight: 4,
    help: "Share of the labor force without a job and looking for one. Two sources, blended: the official BLS 2025 annual rate (counts double: it is current) and the ACS 2020-2024 average.",
    parts: [
      { metric: "unemployment_bls", ramp: "danger", label: "Unemployment rate, 2025 (BLS)", unit: "%", digits: 1, mode: "lower", mix: 2,
        reqDefault: { max: 6 } },
      { metric: "unemployment_pct", ramp: "danger", label: "Unemployment rate, 2020-2024 average (ACS)", unit: "%", digits: 1, mode: "lower", mix: 1,
        reqDefault: { max: 6 } },
    ] },
  { id: "rural", label: "Rural and private", theme: "rural", weight: 0,
    help: "Fewer people per square mile, and a more rural county type.",
    parts: [
      { metric: "density_per_sqmi", ramp: "people", label: "Population density", unit: "people/sq mi", digits: 0, mode: "lower", mix: 1,
        reqDefault: { max: 50 } },
      { metric: "rucc_2023", ramp: "people", reverse: true, label: "How rural (USDA code: 1 metro, 9 most rural)", unit: "", digits: 0, mode: "higher", mix: 1,
        reqDefault: { min: 4 } },
    ] },
  { id: "remote", label: "Town for errands", theme: "access", weight: 0,
    help: "Typical drive from where the county's people live to the nearest town of 10,000+ (groceries, hardware, school). Full marks within 20 min, none past an hour. OpenStreetMap roads, no traffic; rural drive times tend to run long.",
    parts: [
      { metric: "drive_min_10k", ramp: "distance", label: "Drive to a 10k+ town", unit: "min", digits: 0, mode: "band", mix: 1,
        curve: [[0, 100], [20, 100], [40, 50], [60, 0]], reqDefault: { max: 30 } },
    ],
    extra: [{ field: "city_10k", label: "Nearest 10k+ town" }] },
  { id: "migration", label: "Low in-migration", weakLabel: "High in-migration", theme: "rural", weight: 0,
    help: "Population change since 2020. Fast growth usually means rising prices and crowding; fast decline often means closing schools and stores. Ideal: about steady.",
    parts: [
      { metric: "pop_change_pct", ramp: "change", diverging: true, label: "Population change 2020-2025", unit: "%", digits: 1, mode: "band", mix: 1,
        curve: [[-15, 20], [-3, 100], [5, 100], [20, 0]], reqDefault: { max: 5 } },
    ] },
  { id: "community", label: "Homesteading community", theme: "rural", weight: 0,
    help: "Small farms (1-179 acres) per 1,000 residents.",
    parts: [
      { metric: "small_farms_per_1k", ramp: "farms", label: "Small farms", unit: "per 1,000 people", digits: 1, mode: "higher", mix: 1,
        reqDefault: { min: 10 } },
    ] },
  { id: "near_city", label: "Near a city", weakLabel: "Far from a city", theme: "access", weight: 5,
    help: "Typical drive from where the county's people live to the nearest city of the size you pick: 50k+ small city, 100k+ city, 250k+ mid-size city, 400k+ regional hub (Boise, Spokane), 1M+ major metro (includes Oklahoma City, Louisville, New Orleans, just under 1M), 2M+ big metro (Denver, Portland), 5M+ the nine largest (New York, LA, Chicago, Dallas, Houston, Miami, Philadelphia, DC, Atlanta). Sizes are Census 2020 urban areas. Closer is better: full marks within 20 min, 40 at an hour, none past 2 hours. OpenStreetMap roads, no traffic; rural drive times tend to run long.",
    parts: [
      { metric: "drive_min_100k", label: "Drive to a city", unit: "min", digits: 0, mode: "band", mix: 1, ramp: "distance",
        sizeOptions: DRIVE_SIZES, curve: [[0, 100], [20, 100], [30, 85], [60, 40], [90, 10], [120, 0]], reqDefault: { max: 60 } },
    ],
    extra: [{ field: "city_50k", label: "Nearest 50k+" }, { field: "city_100k", label: "Nearest 100k+" }, { field: "city_250k", label: "Nearest 250k+" },
      { field: "city_1m", label: "Nearest 1M+" }] },
  { id: "internet", label: "Internet access", weakLabel: "Weaker internet", theme: "access", weight: 4,
    help: "Two measures, equal weight: the share of homes where providers report 100/20 Mbps internet available by wire or fixed wireless (FCC National Broadband Map, June 2026; satellite left out because it is reported nearly everywhere), and the share of households that actually subscribe to broadband (County Health Rankings 2025, from ACS). Fiber availability is shown for reference (mix 0).",
    parts: [
      { metric: "pct_bb_100_20", label: "Homes with 100/20 Mbps available (FCC)", unit: "%", digits: 1, mode: "higher", mix: 1, ramp: "net",
        reqDefault: { min: 90 } },
      { metric: "pct_broadband", label: "Households with broadband", unit: "%", digits: 0, mode: "higher", mix: 1, ramp: "net",
        reqDefault: { min: 80 } },
      { metric: "pct_fiber", label: "Homes with fiber available (FCC)", unit: "%", digits: 0, mode: "higher", mix: 0, ramp: "net",
        reqDefault: { min: 50 } },
    ] },
  { id: "healthcare", label: "Healthcare access", weakLabel: "Less healthcare", theme: "access", weight: 5,
    help: "Two measures: primary care physicians per 100,000 residents (County Health Rankings 2025), and typical drive minutes from where the county's people live to the nearest hospital with emergency care (general acute care or critical access; FEMA/HIFLD hospital list, OpenStreetMap roads, no traffic).",
    parts: [
      { metric: "primary_care_per_100k", label: "Primary care doctors", unit: "per 100k", digits: 0, mode: "higher", mix: 1, ramp: "health",
        reqDefault: { min: 40 } },
      { metric: "drive_min_hospital", label: "Drive to the nearest hospital", unit: "min", digits: 0, mode: "lower", mix: 1, ramp: "distance",
        reqDefault: { max: 30 } },
    ] },
  { id: "crime", label: "Low crime", weakLabel: "Higher crime", theme: "safety", weight: 5,
    help: "Crimes reported to city and county police per 100,000 people they serve, pooled over 2022-2025 (FBI Return A). Violent crime counts double. No data where reporting agencies cover under half the county.",
    parts: [
      { metric: "violent_per_100k", label: "Violent crime", unit: "per 100k", digits: 0, mode: "lower", mix: 2, ramp: "danger",
        reqDefault: { max: 300 } },
      { metric: "property_per_100k", label: "Property crime", unit: "per 100k", digits: 0, mode: "lower", mix: 1, ramp: "danger",
        reqDefault: { max: 1500 } },
    ],
    extra: [{ field: "crime_coverage_pct", label: "Population covered by reporting agencies (%)" }] },
  { id: "hazard", label: "Natural hazards", weakLabel: "Higher hazard risk", theme: "safety", weight: 4,
    help: "Expected share of building value lost to natural hazards per year (FEMA).",
    parts: [
      { metric: "loss_rate_pct", ramp: "danger", label: "Yearly building loss rate", unit: "% of value", digits: 3, mode: "lower", mix: 1,
        reqDefault: { max: 0.15 } },
    ] },
  { id: "air", label: "Clean air", weakLabel: "Poorer air", theme: "environment", weight: 3,
    help: "Average fine particulate pollution (PM2.5), two estimates: a satellite-based 2022-2024 average where the county's people live (WashU SatPM2.5 V6.GL.03: satellite aerosol data plus a chemistry model, calibrated to ground monitors; counts double) and County Health Rankings 2025 (CDC/EPA model fused with monitors, 2020 data, which includes that year's West Coast wildfire smoke). EPA's annual health standard is 9 µg/m³.",
    parts: [
      { metric: "pm25_sat", label: "PM2.5, satellite 2022-2024", unit: "µg/m³", digits: 1, mode: "lower", mix: 2, ramp: "haze",
        reqDefault: { max: 9 } },
      { metric: "pm25", label: "PM2.5 (County Health Rankings, 2020)", unit: "µg/m³", digits: 1, mode: "lower", mix: 1, ramp: "haze",
        reqDefault: { max: 9 } },
    ] },
  { id: "water", label: "Safe drinking water", weakLabel: "Drinking-water violations", theme: "environment", weight: 3,
    help: "Share of people on public water whose community water system had a health-based violation (a contaminant over its limit, or a required treatment step missed) at any time in 2023-2025 (EPA SDWIS). People on private wells are not covered. The County Health Rankings yes/no flag (any violation in the county) is kept as a second measure (mix 0).",
    parts: [
      { metric: "pct_pop_water_violation", label: "People on a system with a health-based violation, 2023-2025", unit: "%", digits: 1, mode: "lower", mix: 1,
        ramp: "danger", reqDefault: { max: 5 } },
      { metric: "water_violation", label: "Any health-based violation in the county (CHR)", unit: "", mode: "bool", good: false, mix: 0, categorical: true,
        categories: ["No violation", "Health-based violation"] },
    ] },
  // People: personal preferences, so weight 0 (ignored) by default.
  { id: "age", label: "Median age", theme: "people", weight: 0,
    help: "Median age of residents (ACS 2020-2024). Default: the middle half of counties (39-44.5); pick your own range or direction.",
    parts: [{ metric: "median_age", label: "Median age", unit: "years", digits: 1, mode: "band", mix: 1, ramp: "people",
      curve: [[33, 40], [39, 100], [44.5, 100], [51.5, 40]] }] },
  { id: "income", label: "Household income", theme: "people", weight: 0,
    help: "Median household income (ACS 2020-2024). Default: the middle half of counties ($56k-$76k); pick your own range or direction.",
    parts: [{ metric: "median_income", label: "Median household income", unit: "$", digits: 0, mode: "band", mix: 1, ramp: "money",
      curve: [[44000, 40], [56000, 100], [76000, 100], [101000, 40]] }] },
  { id: "education", label: "Education", theme: "people", weight: 0,
    help: "Adults 25+ with a bachelor's degree or higher (ACS 2020-2024). Default: the middle half of counties (17.5-29.5%); pick your own range or direction.",
    parts: [{ metric: "pct_bachelors", label: "Bachelor's or higher", unit: "%", digits: 0, mode: "band", mix: 1, ramp: "net",
      curve: [[12.5, 40], [17.5, 100], [29.5, 100], [46, 40]] }] },
  { id: "children", label: "Families with children", theme: "people", weight: 0,
    help: "Households with anyone under 18 (ACS 2020-2024). Default: the middle half of counties (25-31.5%); pick your own range or direction.",
    parts: [{ metric: "pct_with_children", label: "Households with children", unit: "%", digits: 0, mode: "band", mix: 1, ramp: "health",
      curve: [[20, 40], [25, 100], [31.5, 100], [38, 40]] }] },
];

// Information layers: shown in county details and as Map views, never scored or
// used to rule out counties (fair-housing "steering" concern).
HS.INFO_LAYERS = [
  { id: "race", label: "Race and ethnicity (ACS 2020-2024)", parts: [
    { metric: "pct_white", label: "White, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_black", label: "Black, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_hispanic", label: "Hispanic or Latino", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_asian", label: "Asian, non-Hispanic", unit: "%", digits: 0, ramp: "people" },
    { metric: "pct_native", label: "American Indian / Alaska Native", unit: "%", digits: 0, ramp: "people" },
  ] },
];

/** Deep copy of plain data (settings are plain objects and arrays). */
// Short names for the parts of multi-part criteria, so the county card can say which number
// is which ("100/20 available 6.9% · subscribe 78% · fiber 4%"), not just "6.9% · 78% · 4%".
HS.SHORT = {
  ghi_winter: "winter", ghi_annual: "annual", july_high_f: "July high", july_dewpoint_f: "dew point",
  pct_lcc_1_3: "class I-III", pct_prime: "prime", pct_gentle_slope: "gentle land", relief_m: "relief",
  pct_public_open: "open to public", pct_federal_land: "federal",
  home_value_now: "home today", farmland_value_now: "farmland today", home_value: "ACS home", farmland_value_acre: "farmland 2022",
  median_rent: "ACS rent", fmr_2br: "HUD 2-bed", unemployment_bls: "BLS 2025", unemployment_pct: "ACS",
  density_per_sqmi: "density", rucc_2023: "USDA code",
  pct_bb_100_20: "100/20 available", pct_broadband: "subscribe", pct_fiber: "fiber",
  primary_care_per_100k: "doctors", drive_min_hospital: "hospital", violent_per_100k: "violent", property_per_100k: "property",
  pm25_sat: "satellite", pm25: "CHR 2020", pct_pop_water_violation: "people affected", water_violation: "CHR flag",
};

HS.clone = (x) => JSON.parse(JSON.stringify(x));

/** Fresh default settings: every criterion preferred at its default weight, nothing required. */
HS.defaultSettings = () => {
  const criteria = HS.clone(HS.DEFAULT_CRITERIA);
  for (const crit of criteria) {
    for (const part of crit.parts) {
      const d = part.reqDefault || {};
      // auto: switched on by the slider reaching 10 (and switched off again when it leaves 10).
      part.require = { on: false, auto: false, min: d.min ?? null, max: d.max ?? null };
      if (part.mode === "set") Object.assign(part.require, { states: [], region: null });
      delete part.reqDefault;
    }
  }
  // missing: "drop" = a county with no data for a must-have is removed, like a car with unknown mileage under a mileage filter.
  return { version: HS.SETTINGS_VERSION, preset: "balanced", colorScale: "relative", topN: 0, missing: "drop", criteria };
};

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
    default: return null;   // "set" (Location) is a filter, never a score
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

// ---------- requirements ----------

/** Is this requirement actually limiting anything? (on, and has a bound or is yes/no) */
HS.isActive = (part) => !!(part.require && part.require.on &&
  (part.mode === "set" ? (part.require.states || []).length > 0
    : part.mode === "bool" || part.require.min !== null || part.require.max !== null));

/** Stable key for a requirement: criterion id + slot of the part (metric can change with city size). */
HS.reqKey = (crit, i) => `${crit.id}:${i}`;

/** Every active requirement as { key, crit, part }, in panel order. */
HS.requirements = (settings) => settings.criteria.flatMap((crit) =>
  crit.parts.map((part, i) => ({ key: HS.reqKey(crit, i), crit, part })).filter((r) => HS.isActive(r.part)));

/**
 * Check one requirement for one county, on the RAW value:
 * "pass", "fail", or "unknown" (no data). Yes/no parts must equal the good answer.
 */
HS.checkRequire = (part, county) => {
  const v = county.raw[part.metric];
  if (v === null || v === undefined) return "unknown";
  if (part.mode === "set") return part.require.states.includes(v) ? "pass" : "fail";
  if (part.mode === "bool") return v === part.good ? "pass" : "fail";
  const { min, max } = part.require;
  if (min !== null && v < min) return "fail";
  if (max !== null && v > max) return "fail";
  return "pass";
};

/** How far a failing value is from the limit, in the part's units (for near misses). */
HS.missBy = (part, county) => {
  if (part.mode === "set") return null;
  const v = county.raw[part.metric];
  if (typeof v !== "number") return null;
  const { min, max } = part.require;
  if (min !== null && v < min) return min - v;
  if (max !== null && v > max) return v - max;
  return 0;
};

// ---------- weights and the match score ----------

/** A criterion counts toward the match score when its weight is above 0. */
HS.isPreferred = (crit) => crit.weight > 0;

/** Effective weight: each slider step doubles the pull (1 -> 1, 5 -> 16, 10 -> 512). 0 = off. */
HS.effective = (crit) => (crit.weight > 0 ? 2 ** (crit.weight - 1) : 0);

// ---------- must-haves ----------

HS.MUST_AT = 10;   // a nice-to-have slider at 10 also makes the criterion a must-have

/** The measurement a criterion's must-have uses: the first one with a standard limit (or yes/no). -1 if none. */
HS.mustSlot = (crit) => crit.parts.findIndex((p) =>
  p.mode === "set" ? (p.require.states || []).length > 0 : p.mode === "bool" || p.require.min !== null || p.require.max !== null);

/** Set the Location filter to a region (or to a custom list of states when region is null). */
HS.setLocation = (settings, region, states) => {
  const part = settings.criteria.find((c) => c.id === "location").parts[0];
  const list = region ? HS.REGIONS[region].states : states;
  part.require = { ...part.require, on: list.length > 0, auto: false, region: region || null, states: [...new Set(list)].sort() };
};

/**
 * Set a criterion's nice-to-have weight. Reaching 10 switches on its standard
 * must-have (marked auto); leaving 10 switches off only must-haves the slider made.
 */
HS.setWeight = (crit, w) => {
  crit.weight = w;
  if (w >= HS.MUST_AT) {
    const slot = HS.mustSlot(crit);
    if (slot >= 0 && !crit.parts[slot].require.on) crit.parts[slot].require = { ...crit.parts[slot].require, on: true, auto: true };
  } else {
    for (const p of crit.parts) if (p.require.auto) p.require = { ...p.require, on: false, auto: false };
  }
};

/**
 * Make a criterion a must-have (on) or not (off). On uses its standard measurement;
 * `startLimit(part)` supplies a limit for measurements that have none yet.
 */
HS.setMust = (crit, on, startLimit) => {
  if (!on) {
    for (const p of crit.parts) p.require = { ...p.require, on: false, auto: false };
    if (crit.weight >= HS.MUST_AT) crit.weight = HS.MUST_AT - 1;   // a 10 always means must-have, so step back to 9
    return;
  }
  let slot = HS.mustSlot(crit);
  if (slot < 0) slot = 0;
  const part = crit.parts[slot];
  if (part.mode !== "bool" && part.require.min === null && part.require.max === null && startLimit) {
    Object.assign(part.require, startLimit(part));
  }
  part.require = { ...part.require, on: true, auto: false };
};

/** "ignore" | "prefer" | "require" | "both", for labels. */
HS.state = (crit) => {
  const req = crit.parts.some(HS.isActive);
  if (HS.isPreferred(crit)) return req ? "both" : "prefer";
  return req ? "require" : "ignore";
};

/** Each criterion's share of the total weight (0-1), keyed by id: effective weight / sum. */
HS.shares = (settings) => {
  const total = settings.criteria.reduce((a, c) => a + HS.effective(c), 0);
  return Object.fromEntries(settings.criteria.map((c) => [c.id, total ? HS.effective(c) / total : 0]));
};

/**
 * Score one county with the given settings.
 * Returns { subs, total, nScores, needed, passes, fails, unknown, points }.
 * - subs: every criterion's 0-100 sub-score (also ignored ones, so their map view works), or null.
 * - total: weighted average of preferred sub-scores that exist (missing ones' weight is
 *   shared out), or null with data for fewer than 2/3 of the preferred criteria.
 * - points: each preferred criterion's contribution to the total (sums to total).
 * - fails / unknown: requirement keys the county fails / can't be checked (no data).
 * - passes: no fails, and (if settings.missing === "drop") no unknowns.
 */
HS.scoreCounty = (settings, county) => {
  const subs = {}, points = {};
  const fails = [], unknown = [];
  let sum = 0, weights = 0, nScores = 0, nPref = 0;
  for (const crit of settings.criteria) {
    const s = HS.criterionScore(crit, county);
    subs[crit.id] = s;
    crit.parts.forEach((part, i) => {
      if (!HS.isActive(part)) return;
      const r = HS.checkRequire(part, county);
      if (r === "fail") fails.push(HS.reqKey(crit, i));
      else if (r === "unknown") unknown.push(HS.reqKey(crit, i));
    });
    if (!HS.isPreferred(crit)) continue;
    nPref++;
    if (s === null) continue;
    nScores++;
    sum += HS.effective(crit) * s;
    weights += HS.effective(crit);
  }
  const needed = Math.ceil(HS.MIN_SHARE * nPref);
  const total = nPref > 0 && nScores >= needed && weights > 0 ? sum / weights : null;
  if (total !== null) {
    for (const crit of settings.criteria) {
      if (HS.isPreferred(crit) && subs[crit.id] !== null) points[crit.id] = (HS.effective(crit) * subs[crit.id]) / weights;
    }
  }
  const passes = fails.length === 0 && (settings.missing !== "drop" || unknown.length === 0);
  return { subs, total, nScores, needed, passes, fails, unknown, points };
};

/**
 * Match score with some criteria left out: the weighted mean of the county's existing
 * criterion scores (result.subs) over the preferred criteria NOT in `skipIds`. Used to rank
 * counties that fail a filter by how well they do on everything else. Same data rule as the
 * real score: it needs scores for MIN_SHARE of the remaining preferred criteria, else null.
 */
HS.scoreWithout = (settings, result, skipIds) => {
  let sum = 0, weights = 0, nScores = 0, nPref = 0;
  for (const crit of settings.criteria) {
    if (!HS.isPreferred(crit) || skipIds.has(crit.id)) continue;
    nPref++;
    const s = result.subs[crit.id];
    if (s === null || s === undefined) continue;
    nScores++;
    sum += HS.effective(crit) * s;
    weights += HS.effective(crit);
  }
  return nPref > 0 && nScores >= Math.ceil(HS.MIN_SHARE * nPref) && weights > 0 ? sum / weights : null;
};

/**
 * Explain what the requirements are doing, given every county's scoreCounty result.
 * Returns { counties, passing, reqs: [{ key, crit, part, removes, onlyThis, unknown }], nearMisses }.
 * - removes:  counties that fail this requirement (whatever else they fail)
 * - onlyThis: counties that fail ONLY this one: they come back if it is relaxed
 * - unknown:  counties with no data for it (kept unless settings.missing === "drop")
 * - nearMisses: [{ geoid, key }] counties failing exactly one requirement
 */
HS.analyze = (settings, results) => {
  const reqs = HS.requirements(settings).map((r) => ({ ...r, removes: 0, onlyThis: 0, unknown: 0 }));
  const byKey = Object.fromEntries(reqs.map((r) => [r.key, r]));
  const nearMisses = [];
  let passing = 0, n = 0;
  for (const [geoid, r] of Object.entries(results)) {
    n++;
    if (r.passes) passing++;
    for (const k of r.fails) byKey[k].removes++;
    for (const k of r.unknown) byKey[k].unknown++;
    if (r.fails.length === 1) { byKey[r.fails[0]].onlyThis++; nearMisses.push({ geoid, key: r.fails[0] }); }
  }
  return { counties: n, passing, reqs, nearMisses };
};

/**
 * When no county passes, find the smallest groups of requirements that cannot all be true at once.
 * Why: "0 counties left" does not say whether one filter is impossible, two filters contradict each
 * other (Great Lake AND ocean coast), or many only fail together. Each county gets a bitmask of the
 * requirements it fails; a group S blocks everything when every county fails at least one of S
 * (mask & S !== 0). Tries size 1, then 2, then 3, and stops at the first size that finds any.
 * Returns null if some county passes, else { size, groups: [[key, ...]], best: { key, count } };
 * size 0 means "no small group found": the combination as a whole is the problem, and best is the
 * requirement whose removal brings back the most counties. Uses the same missing-data rule as the map.
 */
HS.findConflicts = (settings, results) => {
  const reqs = HS.requirements(settings).slice(0, 30);   // bitmasks hold 30 requirements
  if (!reqs.length) return null;
  const bit = Object.fromEntries(reqs.map((r, i) => [r.key, 1 << i]));
  const masks = new Set();
  for (const r of Object.values(results)) {
    let m = 0;
    for (const k of r.fails) m |= bit[k] || 0;
    if (settings.missing === "drop") for (const k of r.unknown) m |= bit[k] || 0;
    if (m === 0) return null;   // this county passes everything
    masks.add(m);
  }
  const list = [...masks];
  const blocks = (S) => list.every((m) => (m & S) !== 0);
  const n = reqs.length, found = [];
  const keyOf = (i) => reqs[i].key;
  for (let size = 1; size <= 3 && !found.length; size++) {
    const pick = (start, chosen, S) => {
      if (chosen.length === size) { if (blocks(S)) found.push(chosen.map(keyOf)); return; }
      for (let i = start; i < n; i++) pick(i + 1, [...chosen, i], S | (1 << i));
    };
    pick(0, [], 0);
    if (found.length) return { size, groups: found, best: null };
  }
  // No small conflict: report which single removal would bring back the most counties.
  let best = null;
  const total = Object.keys(results).length;
  for (let i = 0; i < n; i++) {
    const count = Object.values(results).filter((r) => {
      const fl = r.fails.filter((k) => k !== reqs[i].key);
      return fl.length === 0 && !(settings.missing === "drop" && r.unknown.some((k) => k !== reqs[i].key));
    }).length;
    if (!best || count > best.count) best = { key: reqs[i].key, count };
  }
  return { size: 0, groups: [reqs.map((r) => r.key)], best: best && best.count > 0 ? best : null, total };
};

/**
 * What the user asked for, in short: their filters as { key, label } and their three biggest categories
 * by share of the score. The Results tab shows this so the list explains itself.
 */
HS.summarizeSettings = (settings) => {
  const shares = HS.shares(settings);
  const filters = HS.requirements(settings).map((r) => ({ key: r.key, label: HS.describeRequire(r.part).replace(/^Must be: /, "") }));
  const byTheme = {};
  for (const c of settings.criteria) if (!c.filterOnly) byTheme[c.theme] = (byTheme[c.theme] || 0) + (shares[c.id] || 0);
  const priorities = Object.entries(byTheme).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([id, share]) => ({ id, label: HS.THEMES.find((t) => t.id === id).label, share }));
  return { filters, priorities };
};

/** Merge saved settings onto current defaults by id, so new criteria and fields still appear. */
HS.mergeSettings = (saved) => {
  const base = HS.defaultSettings();
  // Older versions used modes, importance, and filters: start fresh rather than guess.
  if (!saved || saved.version !== base.version) return base;
  if (["relative", "absolute"].includes(saved.colorScale)) base.colorScale = saved.colorScale;
  if (Number.isInteger(saved.topN) && saved.topN >= 0) base.topN = saved.topN;
  if (["keep", "drop"].includes(saved.missing)) base.missing = saved.missing;
  if (HS.PRESETS.some((p) => p.id === saved.preset) || /^mine:/.test(saved.preset || "")) base.preset = saved.preset;
  // a save that is still the untouched old (homestead) Balanced moves to the new defaults.
  const oldDefault = saved.preset === "balanced" && (saved.criteria || []).every((c) =>
    c.weight === (c.id in HOMESTEAD ? HOMESTEAD[c.id] : base.criteria.find((b) => b.id === c.id)?.weight));
  if (oldDefault) return base;
  for (const crit of base.criteria) {
    const s = (saved.criteria || []).find((c) => c.id === crit.id);
    if (!s) continue;
    if (typeof s.weight === "number") crit.weight = Math.max(0, Math.min(10, s.weight));
    crit.parts.forEach((part, i) => {
      const sp = (s.parts || [])[i];
      if (!sp) return;
      for (const k of ["mode", "mix", "curve", "good"]) if (sp[k] !== undefined) part[k] = sp[k];
      if (part.sizeOptions && sp.metric in part.sizeOptions) part.metric = sp.metric;
      if (sp.require && typeof sp.require === "object") {
        const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
        part.require = { on: !!sp.require.on, auto: !!sp.require.auto, min: num(sp.require.min), max: num(sp.require.max) };
        if (part.mode === "set") {
          part.require.states = (sp.require.states || []).filter((s) => HS.STATES.includes(s));
          part.require.region = sp.require.region in HS.REGIONS ? sp.require.region : null;
        }
      }
    });
  }
  return base;
};

/**
 * Only what differs from the defaults, so a shared link stays short. HS.fromShareDelta rebuilds full
 * settings from it (through mergeSettings, which also cleans anything odd in a hand-edited link).
 */
HS.shareDelta = (settings) => {
  const base = HS.defaultSettings(), d = { v: HS.SETTINGS_VERSION };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const k of ["preset", "colorScale", "topN", "missing"]) if (settings[k] !== base[k]) d[k] = settings[k];
  const c = {};
  for (const crit of settings.criteria) {
    const b = base.criteria.find((x) => x.id === crit.id);
    if (!b) continue;
    const e = {}, parts = {};
    if (crit.weight !== b.weight) e.w = crit.weight;
    crit.parts.forEach((p, i) => {
      const bp = b.parts[i], pe = {};
      if (!bp) return;
      for (const k of ["mode", "mix", "curve", "good", "metric", "require"]) if (!same(p[k], bp[k])) pe[k] = p[k];
      if (Object.keys(pe).length) parts[i] = pe;
    });
    if (Object.keys(parts).length) e.p = parts;
    if (Object.keys(e).length) c[crit.id] = e;
  }
  if (Object.keys(c).length) d.c = c;
  return d;
};

/** Full settings from a share delta, or null when it is missing, malformed or from another settings version. */
HS.fromShareDelta = (d) => {
  if (!d || typeof d !== "object" || d.v !== HS.SETTINGS_VERSION) return null;
  const s = HS.defaultSettings();
  for (const k of ["preset", "colorScale", "topN", "missing"]) if (d[k] !== undefined) s[k] = d[k];
  for (const [id, e] of Object.entries(d.c && typeof d.c === "object" ? d.c : {})) {
    const crit = s.criteria.find((x) => x.id === id);
    if (!crit || !e || typeof e !== "object") continue;
    if (e.w !== undefined) s.criteria.find((x) => x.id === id).weight = e.w;
    for (const [i, pe] of Object.entries(e.p && typeof e.p === "object" ? e.p : {})) {
      if (crit.parts[i] && pe && typeof pe === "object") Object.assign(crit.parts[i], pe);
    }
  }
  return HS.mergeSettings(s);
};

/** A default ideal-range curve for a metric that has none: 100 between its 25th and 75th percentiles. */
HS.defaultCurve = (values) => {
  const v = values.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))];
  return [[q(0.05), 0], [q(0.25), 100], [q(0.75), 100], [q(0.95), 0]];
};

const fmtNum = (x) => Number(x).toLocaleString(undefined, { maximumFractionDigits: 3 });

/** One-line plain-English description of how a part is scored. */
HS.describePart = (part) => {
  switch (part.mode) {
    case "higher": return "More is better (percentile)";
    case "lower": return "Less is better (percentile)";
    case "bool": return part.good === false ? "Better without it" : "Better with it";
    case "band": {
      const pts = [...part.curve].sort((a, b) => a[0] - b[0]);
      const full = pts.filter(([, y]) => y >= 100).map(([x]) => x);
      if (!full.length) return "Custom curve";
      const lo = Math.min(...full), hi = Math.max(...full);
      const money = part.unit === "$" || part.unit === "$/acre";
      const v = (x) => (money ? `$${fmtNum(x)}` : fmtNum(x));
      const u = money ? (part.unit === "$/acre" ? "/acre" : "") : part.unit ? ` ${part.unit}` : "";
      // Closer-is-better curves read "best at 20 min or less"; open-ended tops read "best at X or more".
      if (lo === pts[0][0]) return `Best at ${v(hi)}${u} or less`;
      if (hi === pts[pts.length - 1][0]) return `Best at ${v(lo)}${u} or more`;
      return `Ideal: ${v(lo)} to ${v(hi)}${u}`;
    }
    default: return "";
  }
};

/** Options for a part's direction chip: [value, label]. Yes/no parts pick the good answer. */
HS.directionOptions = (part) => (part.mode === "bool"
  ? [["false", "Better without it"], ["true", "Better with it"]]
  : [["higher", "More is better"], ["lower", "Less is better"], ["band", "Ideal range"]]);

// Words people type when looking for a criterion in "+ Add a must-have" (matched at word starts).
HS.KEYWORDS = {
  solar: "sun sunny sunshine solar light winter", growing: "growing season frost freeze garden warm days",
  rain: "rain rainfall precipitation wet water inches", drought: "drought dry",
  soil: "soil farmland farming crops fertile prime pasture", terrain: "terrain flat slope hills relief mountains steep",
  cost: "price prices cost cheap afford affordable home house housing land farmland acre value money",
  property_tax: "property tax taxes rate", tax: "income tax taxes state",
  rural: "rural density people crowded quiet private remote country", remote: "town errands groceries drive minutes stores",
  migration: "migration growth population newcomers change", community: "community farms homestead neighbors",
  near_city: "city cities metro urban drive minutes commute airport", internet: "internet broadband wifi fiber online",
  healthcare: "doctors doctor health healthcare hospital medical", crime: "crime safe safety violent theft",
  hazard: "hazard disaster flood hurricane tornado fire wildfire storm", air: "air pollution smog pm2.5",
  water: "water drinking violation well", age: "age old young retire retirees", income: "income money wealthy",
  education: "education college degree", children: "children kids families schools",
  coast: "coast coastal ocean beach sea shore bay saltwater atlantic pacific gulf water", great_lake: "great lakes lake michigan superior huron erie ontario shore water",
  lake: "lake lakes reservoir lakefront boating fishing water", river: "river rivers riverfront fishing water",
  water_area: "water waterfront boating fishing",
};

// ---------- importance levels (the Off / Low / Med / High / Must buttons) ----------

HS.LEVELS = [["off", "Off", 0], ["low", "Low", 3], ["med", "Med", 5], ["high", "High", 8], ["must", "Require", 10]];

/** Which button a weight falls under (presets and searches can set in-between weights like 4 or 7). */
HS.levelOf = (crit) => {
  const w = crit.weight;
  return w <= 0 ? "off" : w >= 10 ? "must" : w >= 7 ? "high" : w >= 4 ? "med" : "low";
};

/** Set a level. Must = weight 10 plus its standard must-have; Off also drops its must-haves. */
HS.setLevel = (crit, level) => {
  if (level === "off") { HS.setMust(crit, false); crit.weight = 0; return; }
  HS.setWeight(crit, HS.LEVELS.find((l) => l[0] === level)[2]);
};

/**
 * Fully remove one filter (key = "criterion:slot", as in HS.reqKey): switch the limit off, drop the
 * "from Require" mark, and step an importance of 10 back to 9 (a 10 always means a filter). The
 * criterion's importance is otherwise left alone. The Location filter is cleared through setLocation.
 * One function for the X button, Relax, and Clear all, so they can never disagree.
 */
HS.clearFilter = (settings, key) => {
  const [id, slot] = key.split(":");
  const crit = settings.criteria.find((c) => c.id === id);
  if (!crit) return;
  if (crit.filterOnly) { HS.setLocation(settings, null, []); return; }
  const part = crit.parts[Number(slot)];
  if (part) part.require = { ...part.require, on: false, auto: false };
  if (crit.weight >= HS.MUST_AT) crit.weight = HS.MUST_AT - 1;
};

/** One-tap filters offered first in "Add a dealbreaker": { key: criterion:slot, label: plain words }. */
HS.POPULAR_FILTERS = [
  { key: "cost:0", label: "Affordable homes" }, { key: "lake:0", label: "Large lake nearby" },
  { key: "coast:0", label: "On the ocean coast" }, { key: "tax:0", label: "No state income tax" },
  { key: "crime:0", label: "Low violent crime" }, { key: "near_city:0", label: "Near a city" },
  { key: "growing:0", label: "Long growing season" }, { key: "hazard:0", label: "Low disaster risk" },
];

/** Everyday words people type that the filter names do not contain: word -> other words that mean the same here. */
HS.FILTER_SYNONYMS = {
  cheap: ["low cost", "affordable"], afford: ["cost"], price: ["cost", "value"], expensive: ["cost"], house: ["home"], rent: ["rent"],
  hot: ["summer", "heat"], cold: ["winter"], warm: ["winter", "growing"], snow: ["winter"], humid: ["dew point"],
  flood: ["hazard"], hurricane: ["hazard", "coast"], tornado: ["hazard"], disaster: ["hazard"], fire: ["hazard"],
  safe: ["crime", "hazard"], violent: ["crime"], ocean: ["coast"], beach: ["coast"], sea: ["coast"], river: ["river"],
  school: ["education", "bachelor"], college: ["education", "bachelor"], doctor: ["healthcare", "care"], hospital: ["healthcare"],
  wifi: ["internet", "broadband"], fiber: ["internet"], farm: ["soil", "farmland", "growing"], garden: ["soil", "growing"],
  quiet: ["rural", "density"], crowd: ["density"], sun: ["solar"], rain: ["precipitation", "rainfall"], dry: ["drought", "precipitation"],
  job: ["unemployment"], work: ["unemployment"], income: ["income", "tax"], old: ["age"], young: ["age"], kid: ["children"], family: ["children"],
};

/**
 * Does a "Add a dealbreaker" option match what the user typed? Every typed word must appear somewhere in the
 * option's name, wording, topic or help text, or in a word that means the same (HS.FILTER_SYNONYMS).
 */
HS.matchFilterOption = (query, opt) => {
  const hay = `${opt.crit} ${opt.part || ""} ${opt.text} ${opt.theme} ${opt.help || ""}`.toLowerCase();
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.every((w) => hay.includes(w) ||
    Object.entries(HS.FILTER_SYNONYMS).some(([k, alts]) => (w.startsWith(k) || k.startsWith(w) && w.length >= 3) && alts.some((a) => hay.includes(a))));
};

/** Remove every filter, Location and distance included. */
HS.clearAllFilters = (settings) => {
  for (const r of HS.requirements(settings)) HS.clearFilter(settings, r.key);
};

/** Short, plain description of what each criterion measures (the direction is added by HS.shortLine). */
HS.SHORT = {
  solar: "Winter and yearly sunshine", growing: "Frost-free days for growing", rain: "Yearly rain and snow",
  drought: "How often the county is in severe drought", summer: "July heat and mugginess", winter: "January cold",
  soil: "Farm-quality soil and prime farmland", terrain: "Gentle slopes and local relief", public_land: "Public and federal land",
  coast: "Ocean or bay shoreline", great_lake: "Great Lakes shoreline", lake: "A large lake or reservoir", river: "A major river",
  water_area: "Share of the county that is water", cost: "Home and farmland prices", property_tax: "Yearly property tax",
  tax: "State income tax", rent: "Monthly rent", jobs: "Unemployment rate", rural: "Few people per square mile",
  remote: "Drive to a town for errands", migration: "Recent population growth", community: "Small farms per 1,000 people",
  near_city: "Drive time to a city", internet: "Fast home internet", healthcare: "Doctors and drive to a hospital",
  crime: "Violent and property crime", hazard: "Expected disaster losses", air: "Fine-particle air pollution",
  water: "Drinking-water violations", age: "Typical age of residents", income: "Typical household income",
  education: "Share with a bachelor's degree", children: "Households with children",
};

/** One short line for a criterion row: what it measures, and which way is better when all its parts agree. */
HS.shortLine = (crit) => {
  const dir = (p) => (p.mode === "higher" ? "more is better" : p.mode === "lower" ? "less is better"
    : p.mode === "band" ? HS.describePart(p).replace(/^Ideal: /, "ideal ").replace(/^Best/, "best")
    : p.mode === "bool" ? (p.good === false ? "better without" : "better with") : "");
  const dirs = crit.parts.map(dir);
  const same = dirs.every((d) => d === dirs[0]) && dirs[0];
  return `${HS.SHORT[crit.id] || crit.label}${same ? ` · ${dirs[0]}` : ""}`;
};

/** One plain-English line about what a criterion measures and which way is better. */
HS.plainLine = (crit) => {
  const dir = (p) => (p.mode === "higher" ? "more is better" : p.mode === "lower" ? "less is better"
    : p.mode === "band" ? HS.describePart(p).replace(/^Ideal: /, "ideal ").replace(/^Best/, "best")
    : p.mode === "bool" ? (p.good === false ? "better without" : "better with") : "");
  const dirs = crit.parts.map(dir);
  const short = (p) => p.label.split(" (")[0];
  const extra = crit.parts.length > 1 && crit.parts[0].mix > crit.parts[1].mix ? ` (${short(crit.parts[0]).toLowerCase()} counts double)` : "";
  if (dirs.every((d) => d === dirs[0])) return `${crit.parts.map(short).join(" and ")} · ${dirs[0]}${extra}`;
  return crit.parts.map((p, i) => `${short(p)}: ${dirs[i]}`).join(" · ");
};

/** Plain-English requirement, e.g. "Annual precipitation 25 to 60 in". */
HS.describeRequire = (part) => {
  if (part.mode === "set") {
    const r = part.require;
    if (r.region) return `In the ${HS.REGIONS[r.region].label} (${r.states.length} states)`;
    return r.states.length <= 4 ? `In ${r.states.join(", ")}` : `In ${r.states.length} states you picked`;
  }
  if (part.mode === "bool") {
    const cats = part.categories || ["No state income tax", "Has a state income tax"];
    return `Must be: ${part.good === false ? cats[0] : cats[1]}`;
  }
  const { min, max } = part.require;
  // Dollar amounts read "$200,000" and "$5,000/acre"; other units go after the number.
  const dollars = (part.unit || "").startsWith("$");
  const f = (x) => (dollars ? `$${fmtNum(x)}${part.unit.slice(1)}` : part.unit === "°F" ? `${fmtNum(x)}°F`
    : `${fmtNum(x)}${part.unit ? ` ${part.unit}` : ""}`);
  const bare = (x) => (dollars ? `$${fmtNum(x)}` : fmtNum(x));
  if (min !== null && max !== null) return `${part.label} ${bare(min)} to ${f(max)}`;
  if (min !== null) return `${part.label} at least ${f(min)}`;
  if (max !== null) return `${part.label} at most ${f(max)}`;
  return `${part.label}: no limit set`;
};

// ---------- explanations ----------

/**
 * Why a county scored what it did. The match score equals 50 plus the sum of each
 * preferred criterion's "delta": weight x (sub-score - 50) / total weight. A criterion
 * scoring above 50 pushes the county up, below 50 pulls it down, in proportion to its weight.
 * Returns [{ crit, sub, delta }] sorted from biggest help to biggest hurt (empty without a total).
 */
HS.explain = (settings, result) => {
  if (result.total === null) return [];
  const used = settings.criteria.filter((c) => HS.isPreferred(c) && result.subs[c.id] !== null);
  const w = used.reduce((a, c) => a + HS.effective(c), 0);
  return used.map((c) => ({ crit: c, sub: result.subs[c.id], delta: (HS.effective(c) * (result.subs[c.id] - 50)) / w }))
    .sort((a, b) => b.delta - a.delta);
};

HS.STRONG = 80;   // sub-score at or above: a strength worth naming
HS.WEAK = 30;     // sub-score at or below: a weakness worth naming

/** Short reason line for a ranked county: up to 2 strengths and 1 weakness that moved its score most. */
HS.reasons = (settings, result) => {
  const ex = HS.explain(settings, result);
  const strong = ex.filter((e) => e.sub >= HS.STRONG).slice(0, 2);
  const weak = ex.filter((e) => e.sub <= HS.WEAK).sort((a, b) => a.delta - b.delta).slice(0, 1);
  const fmt = (list) => list.map((e) => `${e.crit.label} ${Math.round(e.sub)}`).join(", ");
  return [strong.length ? `Strong: ${fmt(strong)}` : "", weak.length ? `Weak: ${fmt(weak)}` : ""].filter(Boolean).join(" · ");
};

// ---------- presets ----------
// Each preset starts from the defaults, then sets weights (unlisted criteria keep their
// default weight) and switches requirements on. Requirement values are in real units.
// Presets use the button values (High 8, Med 5, Low 3) so what they emphasize is visible on the cards.
// The homestead-leaning defaults from before Countywise's general default. The Homestead
// preset is exactly these; the other land presets start from them too.
const HOMESTEAD = { solar: 4, growing: 5, rain: 5, drought: 4, summer: 0, winter: 0, soil: 5, terrain: 3,
  jobs: 0, rural: 5, remote: 3, migration: 3, community: 3, healthcare: 4, near_city: 4 };
HS.HOMESTEAD_WEIGHTS = HOMESTEAD;

HS.PRESETS = [
  { id: "balanced", label: "Balanced",
    blurb: "Everyday living: cost, safety, jobs, healthcare, comfortable weather, a city in reach. No requirements." },
  { id: "homestead", label: "Homestead",
    blurb: "Land and self-reliance: sun, rain, soil, growing season, rural and affordable. No requirements.",
    weights: { ...HOMESTEAD } },
  { id: "offgrid", label: "Off-grid homestead",
    blurb: "Sun for solar, rain and soil for food, rural and affordable. Requires 120+ frost-free days, 20+ in of rain, under 50 people/sq mi.",
    weights: { ...HOMESTEAD, solar: 8, rain: 8, soil: 8, rural: 8, growing: 5, drought: 5, cost: 5, terrain: 5, community: 5,
      near_city: 3, remote: 3, internet: 3, healthcare: 3, air: 3 },
    requires: [
      { crit: "growing", slot: 0, min: 120, max: null },
      { crit: "rain", slot: 0, min: 20, max: null },
      { crit: "rural", slot: 0, min: null, max: 50 },
    ] },
  { id: "smallfarm", label: "Small farm near town",
    blurb: "Good soil and season within reach of a city, with internet and doctors. Requires a 50k+ city within 45 min, 100/20 Mbps for 75%+ of homes, 40+ doctors per 100k.",
    weights: { ...HOMESTEAD, soil: 8, growing: 8, near_city: 3, internet: 5, rain: 5, community: 5, healthcare: 5, crime: 5,
      remote: 5, solar: 3, rural: 5, cost: 8, property_tax: 3, tax: 3, migration: 3 },
    requires: [
      { crit: "near_city", slot: 0, metric: "drive_min_50k", min: null, max: 45 },
      { crit: "internet", slot: 0, min: 75, max: null },
      { crit: "healthcare", slot: 0, min: 40, max: null },
    ] },
  { id: "cheap", label: "Cheap and low-tax",
    blurb: "Lowest home and land prices and taxes, safe and low-hazard. Requires no state income tax and a median home under $200,000.",
    weights: { ...HOMESTEAD, cost: 8, property_tax: 8, tax: 5, crime: 5, hazard: 5, rural: 5, growing: 5, rain: 5,
      solar: 3, soil: 3, near_city: 3 },
    requires: [
      { crit: "tax", slot: 0, min: null, max: null },
      { crit: "cost", slot: 0, min: null, max: 200000 },
    ] },
  // General homes: homestead criteria (soil, solar, rain, community...) are switched off.
  { id: "family", label: "Family home",
    blurb: "Safe, good for kids, near a city with jobs and doctors, affordable. Requires a 100k+ city within an hour.",
    weights: { crime: 8, children: 8, education: 5, healthcare: 5, near_city: 5, jobs: 5, cost: 5, internet: 5, hazard: 5,
      remote: 5, property_tax: 3, air: 3, water: 3, summer: 3, winter: 3, drought: 0,
      solar: 0, growing: 0, rain: 0, soil: 0, terrain: 0, rural: 0, migration: 0, community: 0, tax: 3 },
    modes: { children: "higher", education: "higher" },
    requires: [{ crit: "near_city", slot: 0, metric: "drive_min_100k", min: null, max: 60 }] },
  { id: "remote", label: "Remote worker",
    blurb: "Fast internet, low cost, pleasant weather, a city in reach. Requires 100/20 Mbps available to 90%+ of homes.",
    weights: { internet: 8, cost: 8, summer: 5, winter: 5, healthcare: 5, crime: 5, property_tax: 5, near_city: 3, remote: 5,
      rural: 3, hazard: 3, air: 3, tax: 3, drought: 0, jobs: 0,
      solar: 0, growing: 0, rain: 0, soil: 0, terrain: 0, migration: 0, community: 0 },
    requires: [{ crit: "internet", slot: 0, min: 90, max: null }] },
  { id: "retire", label: "Retirement",
    blurb: "Mild winters, low taxes, good healthcare, safe and calm. Requires January lows above 25°F and 40+ doctors per 100k.",
    weights: { winter: 8, healthcare: 8, crime: 8, property_tax: 8, tax: 5, summer: 5, cost: 5, hazard: 5, air: 5, remote: 5,
      near_city: 3, age: 3, internet: 3, drought: 0, jobs: 0, rural: 3, migration: 3,
      solar: 0, growing: 0, rain: 0, soil: 0, terrain: 0, community: 0 },
    modes: { age: "higher" },
    requires: [
      { crit: "winter", slot: 0, min: 25, max: null },
      { crit: "healthcare", slot: 0, min: 40, max: null },
    ] },
];

/** Fresh settings for a preset (keeps the user's color, top-N and missing-data choices if given). */
HS.applyPreset = (id, keep = {}) => {
  const s = HS.defaultSettings();
  for (const k of ["colorScale", "topN", "missing"]) if (keep[k] !== undefined) s[k] = keep[k];
  const preset = HS.PRESETS.find((p) => p.id === id);
  if (!preset) return s;
  s.preset = id;
  for (const [cid, w] of Object.entries(preset.weights || {})) s.criteria.find((c) => c.id === cid).weight = w;
  for (const [cid, mode] of Object.entries(preset.modes || {})) s.criteria.find((c) => c.id === cid).parts[0].mode = mode;
  for (const r of preset.requires || []) {
    const part = s.criteria.find((c) => c.id === r.crit).parts[r.slot];
    if (r.metric) part.metric = r.metric;
    part.require = { on: true, auto: false, min: r.min, max: r.max };
  }
  return s;
};
