// make check: the "describe what you want" search reads known sentences correctly.
// Each case runs a sentence through HS.parseQuery + HS.applyQuery (the same code the
// browser runs) and checks the settings it produces. Fast: no data files needed.
const fs = require("fs");
const vm = require("vm");

const ctx = {};
vm.createContext(ctx);
vm.runInContext(["scoring.js", "parse.js"].map((f) => fs.readFileSync(`web/${f}`, "utf8")).join("\n") + "\n;globalThis.HS_ = HS;", ctx);
const HS = ctx.HS_;

/** Settings for a sentence, plus helpers to read them. */
function run(text) {
  const { actions, unmatched } = HS.parseQuery(text);
  const { settings } = HS.applyQuery(actions);
  const crit = (id) => settings.criteria.find((c) => c.id === id);
  return {
    unmatched,
    weight: (id) => crit(id).weight,
    req: (id, slot = 0) => (crit(id).parts[slot] && HS.isActive(crit(id).parts[slot]) ? crit(id).parts[slot].require : null),
    mode: (id, slot = 0) => crit(id).parts[slot].mode,
    metric: (id) => crit(id).parts[0].metric,
    states: () => (HS.isActive(crit("location").parts[0]) ? crit("location").parts[0].require.states : []),
  };
}

const CASES = [
  ["East Coast, very close to a city, lots of sun, very low property tax", (r) =>
    r.states().length === 17 && r.weight("near_city") === 10 && r.req("near_city")?.max === 60 &&
    r.weight("solar") === 10 && r.req("solar")?.min === 2.4 && r.req("property_tax")?.max === 1],
  ["within an hour of a major city, median house under $300k", (r) =>
    r.req("near_city")?.max === 60 && r.metric("near_city") === "drive_min_1m" && r.req("cost", 0)?.max === 300000],
  ["homes under 250k", (r) => r.req("cost", 0)?.max === 250000],
  ["farmland under $4,000 an acre", (r) => r.req("cost", 1)?.max === 4000 && !r.req("cost", 0)],
  ["at least 40 inches of rain and 180 frost-free days", (r) => r.req("rain")?.min === 40 && r.req("growing")?.min === 180],
  ["within 20 minutes of a town for groceries", (r) => r.req("remote")?.max === 20 && !r.req("near_city")],
  ["somewhat sunny", (r) => r.weight("solar") === 6 && !r.req("solar")],
  ["sunny", (r) => r.weight("solar") === 7],
  ["I don't care about crime", (r) => r.weight("crime") === 0],
  ["fast internet for remote work", (r) => r.weight("internet") === 7 && r.weight("rural") === HS.defaultSettings().criteria.find((c) => c.id === "rural").weight],
  ["rural and quiet", (r) => r.weight("rural") === 7],
  ["far from any big city", (r) => r.weight("near_city") === 0 && r.weight("rural") >= 7],
  ["no income tax", (r) => r.weight("tax") === 7],
  ["must have no state income tax", (r) => r.weight("tax") === 10 && r.req("tax") !== null],
  ["low taxes", (r) => r.weight("property_tax") === 7 && r.weight("tax") === 7],
  ["Tennessee or Kentucky", (r) => r.states().join() === "KY,TN"],
  ["West Virginia", (r) => r.states().join() === "WV"],
  ["the Pacific Northwest", (r) => r.states().join() === "ID,OR,WA"],
  ["anywhere but Texas or California", (r) => r.states().length === HS.STATES.length - 2 && !r.states().includes("TX")],
  ["the South, not in Florida", (r) => r.states().length === 16 && !r.states().includes("FL")],
  ["near a small city", (r) => r.metric("near_city") === "drive_min_50k" && r.weight("near_city") === 7],
  ["good soil, long growing season, safe from floods", (r) =>
    r.weight("soil") === 8 && r.weight("growing") === 7 && r.weight("hazard") === 7 && r.weight("crime") !== 7],
  // Dictionary expansion
  ["low migration", (r) => r.weight("migration") === 7],
  ["not a lot of newcomers", (r) => r.weight("migration") === 7 && !r.req("migration")],
  ["great cell service", (r) => r.weight("internet") === 8],
  ["off-grid homestead", (r) => ["solar", "soil", "rain", "rural"].every((id) => r.weight(id) === 7)],
  ["pasture for cattle", (r) => r.weight("soil") === 7],
  ["low cost of living near a hospital", (r) => r.weight("cost") === 7 && r.weight("healthcare") === 7],
  ["flat land with good well water", (r) => r.weight("terrain") === 7 && r.weight("water") === 8 && r.weight("cost") !== 7],
  ["away from it all with dark skies", (r) => r.weight("rural") === 7 && r.unmatched.length === 0],
  ["short commute to jobs", (r) => r.weight("near_city") === 7 && r.unmatched.length === 0],
  ["retirement community", (r) => r.weight("age") === 7 && r.unmatched.length === 0],
  ["young families with good schools", (r) => r.weight("children") === 8 && r.unmatched.length === 0],
  ["important to have doctors nearby", (r) => r.weight("healthcare") === 8],
  ["peace and quiet, no hurricanes", (r) => r.weight("rural") === 7 && r.weight("hazard") === 7],
  ["close to an airport", (r) => r.weight("near_city") === 7 && r.unmatched.length === 0],   // airports are in cities
  // Not scored, so reported rather than guessed
  ["somewhere conservative", (r) => r.unmatched.join(" ").includes("conservative")],
  // Comfort measures
  ["four seasons", (r) => r.weight("winter") === 7 && r.mode("winter") === "band" && r.weight("summer") === 7],
  ["dry climate", (r) => r.weight("summer") === 7 && r.unmatched.length === 0],
  ["mild summers", (r) => r.weight("summer") === 7],
  ["January lows above 20 degrees", (r) => r.req("winter")?.min === 20],
  ["summer highs under 90", (r) => r.weight("summer") === 7],
  ["summers under 90 degrees, dew point below 65 degrees", (r) => r.req("summer")?.max === 90 && r.req("summer", 1)?.max === 65],
  ["I love snow", (r) => r.weight("winter") === 7 && r.mode("winter") === "lower"],
  ["no harsh winters", (r) => r.weight("winter") === 7 && r.mode("winter") === "higher" && r.weight("growing") !== 7],
  ["rent under $1,200", (r) => r.req("rent")?.max === 1200 && !r.req("cost")],
  ["unemployment under 5%", (r) => r.req("jobs")?.max === 5],
  ["good jobs nearby", (r) => r.weight("jobs") === 8],
  // Public land
  ["near a national forest", (r) => r.weight("public_land") === 7 && r.unmatched.length === 0],
  ["lots of BLM land", (r) => r.weight("public_land") === 10],
  ["at least 30% public land", (r) => r.req("public_land")?.min === 30],
  // Drinking water severity
  ["fewer than 5% water violations", (r) => r.req("water")?.max === 5],
  // Hospital drive time
  ["within 20 minutes of a hospital", (r) => r.req("healthcare", 1)?.max === 20 && !r.req("near_city")],
  ["minimal government", (r) => r.unmatched.join(" ").includes("government")],
  ["small town near Salt Lake City", (r) => r.weight("lake") === 0 && r.weight("remote") === 7 && r.unmatched.join(" ").includes("salt")],
  ["near Kansas City", (r) => r.states().length === 0],
  ["within 2 hours of a big metro, a Boise-sized city nearby", (r) => r.metric("near_city") === "drive_min_1m" && r.req("near_city")?.max === 120],
  ["a Denver-sized city within an hour", (r) => r.metric("near_city") === "drive_min_2m" && r.req("near_city")?.max === 60],
  ["house under $500k near a city of 500k", (r) => r.req("cost", 0)?.max === 500000 && r.metric("near_city") === "drive_min_400k"],
  // Water
  ["on the coast", (r) => r.weight("coast") === 7 && r.states().length === 0],
  ["beach house in Florida", (r) => r.weight("coast") === 7 && r.states().join() === "FL"],
  ["must be on a lake", (r) => r.weight("lake") === 10 && r.req("lake") !== null],
  ["Lake Michigan shoreline", (r) => r.weight("great_lake") === 7 && r.weight("coast") === 0],
  ["East Coast with a big river and good fishing", (r) =>
    r.states().length === 17 && r.weight("coast") === 0 && r.weight("river") === 7 && r.weight("water_area") === 8],
  ["waterfront, no hurricanes", (r) => r.weight("water_area") === 7 && r.weight("hazard") === 7],
  ["Gulf Coast, near the ocean", (r) => r.states().length === 5 && r.weight("coast") === 7],
];

let failed = 0;
for (const [text, ok] of CASES) {
  let pass = false;
  try { pass = ok(run(text)); } catch (e) { pass = false; }
  if (!pass) failed++;
  console.log(`${pass ? "[ok]" : "[FAIL]"} search: "${text}"`);
}

// The realistic bank: share of sentences understood completely (every expectation
// holds and no word is left over). Misses are listed so they can be taught next.
const BANK = require("./search_bank.js");
const BANK_MIN = 0.95;
const defaults = Object.fromEntries(HS.defaultSettings().criteria.map((c) => [c.id, c.weight]));
function bankMiss(text, expect) {
  const r = run(text), why = [];
  for (const e of expect.split(/\s+/).filter(Boolean)) {
    if (e.startsWith("size:")) { if (r.metric("near_city") !== `drive_min_${e.slice(5)}`) why.push(`size ${r.metric("near_city").slice(10)} not ${e.slice(5)}`); }
    else if (e.startsWith("st:")) { if (r.states().join() !== e.slice(3)) why.push(`states ${r.states().join() || "none"}`); }
    else if (e.startsWith("st#")) { if (r.states().length !== Number(e.slice(3))) why.push(`${r.states().length} states`); }
    else if (e.startsWith("-")) { if (r.weight(e.slice(1)) !== 0) why.push(`${e.slice(1)} not off`); }
    else if (r.weight(e) === defaults[e] && !r.req(e) && !r.req(e, 1)) why.push(`${e} not set`);
  }
  if (r.unmatched.length) why.push(`didn't catch "${r.unmatched.join(" / ")}"`);
  return why;
}
const misses = BANK.map(([text, expect]) => [text, bankMiss(text, expect)]).filter(([, why]) => why.length);
const rate = 1 - misses.length / BANK.length;
for (const [text, why] of misses) console.log(`[miss] "${text}": ${why.join("; ")}`);
const bankOk = rate >= BANK_MIN;
console.log(`${bankOk ? "[ok]" : "[FAIL]"} search bank: ${BANK.length - misses.length} of ${BANK.length} understood (${(rate * 100).toFixed(1)}%, need ${BANK_MIN * 100}%)`);
if (!bankOk) failed++;

// Conflict detection (HS.findConflicts): small made-up counties, so no data files are needed.
{
  const mk = (raw) => ({ raw });
  const counties = [mk({ on_ocean: true, on_great_lake: false, has_lake: false }), mk({ on_ocean: false, on_great_lake: true, has_lake: true }),
    mk({ on_ocean: false, on_great_lake: false, has_lake: true })];
  const run2 = (ids) => {
    const st = HS.defaultSettings();
    for (const id of ids) st.criteria.find((c) => c.id === id).parts[0].require = { on: true, auto: false, min: null, max: null };
    const res = Object.fromEntries(counties.map((c, i) => [i, HS.scoreCounty(st, c)]));
    return HS.findConflicts(st, res);
  };
  const keys = (c) => c && c.groups.map((g) => g.join("+")).join("|");
  const cases = [
    ["conflict: Great Lake + ocean coast is found as a pair", keys(run2(["great_lake", "coast"])) === "coast:0+great_lake:0" || keys(run2(["great_lake", "coast"])) === "great_lake:0+coast:0"],
    ["conflict: compatible filters (lake + Great Lake) give none", run2(["lake", "great_lake"]) === null],
    ["conflict: one filter alone is not a conflict when a county passes", run2(["coast"]) === null],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}`);
    if (!pass) failed++;
  }
}

// Clearing filters (HS.clearFilter / HS.clearAllFilters): every filter can be switched on and then fully removed.
{
  const turnOn = (st, c, i) => { const p = c.parts[i]; p.require = { ...p.require, on: true, auto: false, min: p.require.min ?? 1, max: p.require.max ?? null }; };
  const base = HS.defaultSettings();
  const leftover = [];
  for (const c of base.criteria) {
    if (c.filterOnly) continue;
    c.parts.forEach((_, i) => {
      const st = HS.defaultSettings(), cc = st.criteria.find((x) => x.id === c.id);
      turnOn(st, cc, i);
      cc.weight = HS.MUST_AT;
      HS.clearFilter(st, `${c.id}:${i}`);
      if (HS.requirements(st).length || cc.weight >= HS.MUST_AT) leftover.push(`${c.id}:${i}`);
    });
  }
  const st2 = HS.applyQuery(HS.parseQuery("within an hour of a major city, homes under 300k, at least 180 frost-free days, East Coast, no state income tax").actions).settings;
  const before = HS.requirements(st2).length;
  HS.clearAllFilters(st2);
  const cases = [
    ["clear: removing any single filter leaves nothing active and no importance of 10", leftover.length === 0],
    ["clear: Clear all removes every filter from a search (Location and distance included)", before >= 4 && HS.requirements(st2).length === 0],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}${pass ? "" : " " + leftover.join(",")}`);
    if (!pass) failed++;
  }
}

// "Add a dealbreaker" search (HS.matchFilterOption): everyday words find the right filters.
{
  const opts = [];
  for (const c of HS.defaultSettings().criteria) {
    if (c.filterOnly) continue;
    const theme = HS.THEMES.find((t) => t.id === c.theme).label;
    c.parts.forEach((p, i) => opts.push({ key: `${c.id}:${i}`, theme, crit: c.label, part: p.label, help: c.help || "", text: HS.describeRequire(p) }));
  }
  const find = (q) => opts.filter((o) => HS.matchFilterOption(q, o)).map((o) => o.key);
  const cases = [
    ["add search: 'lake' finds the large-lake and Great Lake filters", ["lake:0", "great_lake:0"].every((k) => find("lake").includes(k))],
    ["add search: 'tax' finds income tax and property tax", ["tax:0", "property_tax:0"].every((k) => find("tax").includes(k))],
    ["add search: 'cheap' finds the cost filters", find("cheap").includes("cost:0")],
    ["add search: 'hurricane' finds natural hazards", find("hurricane").includes("hazard:0")],
    ["add search: nonsense finds nothing", find("xyzzy").length === 0],
    ["add search: every popular filter exists", HS.POPULAR_FILTERS.every((f) => opts.some((o) => o.key === f.key))],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}`);
    if (!pass) failed++;
  }
}

// Priorities rows: every criterion has a short description, and the line reads "what it measures · which way is better".
{
  const crits = HS.defaultSettings().criteria.filter((c) => !c.filterOnly);
  const missing = crits.filter((c) => !HS.SHORT[c.id]).map((c) => c.id);
  const tooLong = crits.filter((c) => (HS.SHORT[c.id] || "").length > 46).map((c) => c.id);
  const tax = HS.shortLine(crits.find((c) => c.id === "tax")), cost = HS.shortLine(crits.find((c) => c.id === "cost"));
  const cases = [
    ["rows: every criterion has a short description" + (missing.length ? ` (missing ${missing.join(",")})` : ""), missing.length === 0],
    ["rows: short descriptions stay under 46 characters" + (tooLong.length ? ` (${tooLong.join(",")})` : ""), tooLong.length === 0],
    ["rows: yes/no and less-is-better lines carry their direction", tax === "State income tax · better without" && cost === "Home and farmland prices · less is better"],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}`);
    if (!pass) failed++;
  }
}

// Results summary (HS.summarizeSettings): the line that says what the user asked for.
{
  const st = HS.applyQuery(HS.parseQuery("must be on a lake, homes under 300k, East Coast").actions).settings;
  const sum = HS.summarizeSettings(st);
  const none = HS.summarizeSettings(HS.defaultSettings());
  const cases = [
    ["summary: filters from a search are listed with plain labels", sum.filters.length >= 3 && sum.filters.every((f) => f.key && f.label && !/^Must be/.test(f.label))],
    ["summary: no filters on the defaults, three priorities by share", none.filters.length === 0 && none.priorities.length === 3 && none.priorities[0].share >= none.priorities[2].share],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}`);
    if (!pass) failed++;
  }
}
// Share links (HS.shareDelta / HS.fromShareDelta): the delta round-trips and stays small.
{
  const def = HS.defaultSettings();
  const st = HS.applyQuery(HS.parseQuery("must be on a lake, homes under 300k, East Coast, low crime").actions).settings;
  st.criteria.find((c) => c.id === "solar").weight = 8;
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const back = HS.fromShareDelta(JSON.parse(JSON.stringify(HS.shareDelta(st))));
  const none = HS.shareDelta(def);
  const cases = [
    ["share: untouched defaults give an almost empty delta", Object.keys(none).length === 1 && same(HS.fromShareDelta(none), def)],
    ["share: a customized setup round-trips exactly", same(back, HS.mergeSettings(JSON.parse(JSON.stringify(st))))],
    ["share: the delta is far smaller than the full settings", JSON.stringify(HS.shareDelta(st)).length < JSON.stringify(st).length / 10],
    ["share: a wrong version, junk or null is rejected", HS.fromShareDelta({ v: -1 }) === null && HS.fromShareDelta(null) === null && HS.fromShareDelta("x") === null],
    ["share: out-of-range values from a hand-edited link are clamped", HS.fromShareDelta({ v: HS.SETTINGS_VERSION, c: { solar: { w: 99 } } }).criteria.find((c) => c.id === "solar").weight === 10],
  ];
  for (const [label, pass] of cases) {
    console.log(`${pass ? "[ok]" : "[FAIL]"} ${label}`);
    if (!pass) failed++;
  }
}
if (failed) {
  console.log(`${failed} search check(s) failed.`);
  process.exit(1);
}
