// Countywise: "describe what you want" search.
//
// Turns a short sentence into settings changes, entirely in the browser: no AI
// service, no download, works on a phone. It is a phrase matcher, not a language
// model, so it is predictable and honest: every change it makes is listed as a
// chip the user can undo, and words it didn't recognize are reported, not guessed.
//
// How it reads "a county on the East Coast that is very close to a city, gets a
// lot of sun for solar, and has a very low property tax rate":
//   1. Split into clauses at commas, "and", "that", "with", ... so strength words
//      apply to their own clause ("very close", "a lot of sun").
//   2. In each clause find, in this order: places (regions, states, exclusions),
//      numbers with units ("under $300k", "within 45 minutes"), then criteria by
//      vocabulary. Each match is blanked out so it can't match twice.
//   3. Strength: "very / a lot of / must / need" -> 10 (which also makes it a
//      must-have at its standard limit, like the slider); "somewhat / ideally" -> 6;
//      plain -> 7; "don't care about" -> 0.
// HS.applyQuery then starts from Balanced and applies the actions, so the same
// sentence always gives the same result.

(() => {
  // Strength words, strongest first. "very / must" = 10 (also a must-have at the standard limit, like the
  // slider); "important / good" = 8; plain mention = 7; "somewhat / ideally" = 6; "don't care" = 0.
  const IGNORE = /\b(don'?t care|do not care|doesn'?t matter|does not matter|not important|no preference|whatever|indifferent|don'?t mind)\b/;
  const STRONG = /\b(very|really|extremely|super|highly|incredibly|ultra|lots of|a lot of|plenty of|tons of|loads of|abundant|must|needs?|has to|have to|required|requirement|essential|non-?negotiable|absolutely|definitely|top priority|deal[- ]?breaker|crucial|critical|at all costs|no matter what|as (much|many|close|cheap|low|little|few|safe|quiet) as possible|the (most|best|lowest|cheapest|closest|safest)|maximum|max)\b/;
  const HIGH = /\b(important|priority|good|great|excellent|strong|solid|reliable|plenty|high[- ]quality|top[- ]notch|lots|a must)\b/;
  const MILD = /\b(somewhat|a bit|a little|slightly|fairly|kind of|kinda|sort of|ideally|preferably|prefer|preferred|nice to have|would be nice|bonus|if possible|maybe|a plus|not essential|optional|some)\b/;
  const W = { strong: 10, high: 8, plain: 7, mild: 6, ignore: 0 };

  // Criteria vocabulary, most specific first (every match is blanked, so later patterns can't reuse it).
  // Pseudo-ids: "taxes" = both tax criteria; "far_city" = away from cities (rural up, city off);
  // "offgrid" = solar + soil + rain + rural; "age_old"/"age_young"/"rich"/"educated"/"families" set a
  // People criterion with a direction.
  const LEX = [
    // Water. Region names ("East Coast", "Gulf Coast") are matched and blanked before this list.
    ["great_lake", /great lakes?( shore(line)?| coast)?|lake (michigan|superior|huron|erie|ontario)( shore(line)?)?/],
    ["coast", /\bcoast(al|line)?\b|\bbeach(es|front|y)?\b|\bocean(front|side|s)?\b|\bsea(side|shore|coast)?\b|\bshore(line)?\b|salt ?water|\bbay\b/],
    ["lake", /\blakes?\b|lake(front|side|shore)|reservoirs?|\bponds?\b/],
    ["river", /\brivers?\b|river(front|side)|\bcreeks?\b|\bstreams?\b|\bbrooks?\b|\bsprings?\b|running water|year[- ]round water/],
    ["water_area", /waterfront|water ?front|near (the |some )?water|on the water|lots of water|boat(s|ing)?|fishing|\bfish\b|kayak\w*|canoe\w*|water ?sports?|swimming|paddl\w*/],
    ["property_tax", /property tax(es)?( rates?| bills?)?|real estate tax(es)?|millage( rates?)?|tax(es)? on (homes?|property|land)/],
    ["tax", /(state )?income tax(es)?|no state tax(es)?|tax[- ]free states?|no income tax|state tax(es)?/],
    ["taxes", /tax[- ]friendly|tax burden|tax havens?|\b(low|lower|lowest|no|cheap|minimal) tax(es)?\b|\btax(es|ed|ing)?\b|\bpaying taxes\b/],
    ["internet", /internet|broadband|wi-?fi|fiber|fibre|high[- ]speed|starlink|cell(ular|phone)? (service|signal|coverage|reception)|phone (service|signal)|work (from|at) home|work(ing)? remotely|remote(ly)? work(ing|er|ers)?|remote jobs?|\bwfh\b|telework\w*|telecommut\w*|connectivity|stay(ing)? connected|online|streaming|zoom calls?/],
    ["community", /homestead(ing|er)?s? (culture|scene|movement|network|neighbors)|homestead(ing|er)?s? community|small farms|farming community|farm community|agricultural community|rural community|like[- ]minded( people| neighbors| folks)?|other homesteaders|farmers'? markets?|amish|mennonite|co-?ops?|neighbors who farm|self[- ]sufficient neighbors/],
    ["offgrid", /off[- ]?the[- ]?grid|off[- ]grid|self[- ]sufficien\w*|self[- ]reliant|homestead(ing|er)?s?|live off the land|grow (all )?(my|our) own food/],
    // "small town feel" is about character (rural), not errands; read it before "town".
    ["rural", /small[- ]town (feel|vibe|life|living|charm|atmosphere|values|america)/],
    ["remote", /not (too |very |so |that )?(remote|isolated|far out|cut off)|\bstores?\b|\bshops?\b|close to (a |the )?(small )?towns?|near (a |the )?(small )?towns?|\btowns?\b|errands|grocer(y|ies)|supermarkets?|hardware stores?|feed stores?|shopping|walmart|amenities|supplies|restaurants?|gas stations?|services nearby|post office/],
    ["far_city", /(far|away) from (the )?(urban sprawl|sprawl|traffic|suburbs|the rat race|rat race|hustle( and bustle)?|noise|crowds)|\bno traffic\b|(far|away) from (a |the |any |big |major |large |huge )*(city|cities|metros?|urban areas?|crowds|civilization|people)|not (near|close to|by) (a |the |any )?(big |major |large |huge )*(city|cities|metros?|metropolitan( areas?)?|urban areas?)|avoid(ing)? (big |the )?(city|cities|crowds)|no (big )?cit(y|ies)( nearby)?|not near (a |any )?(big )?cit(y|ies)|middle of nowhere|get away from it all/],
    // Jobs: read before "near a city" so "jobs" means the job market, not just a city.
    ["jobs", /job market|\bjobs?\b|employment|unemploy\w*|hiring|careers?|good economy|strong economy|\beconomy\b|work opportunit\w*|employers?/],
    ["near_city", /\b(city|cities|metros?|metropolitan|urban|downtown|airports?|suburbs?|suburban|commut\w*|work in town|nightlife|culture|museums?|entertainment)\b/],
    ["solar", /\b(sun|suns|sunny|sunshine|sunlight|solar|panels?|photovoltaic|pv|bright|clear skies|lots of light)\b/],
    // Climate comfort. Most specific first: "four seasons" and "I love snow" before plain winter words.
    ["four_seasons", /(four|4) (distinct |real |true |full )?seasons|real winters?|actual winters?|some (snow|winter)|a little (snow|winter)|changing seasons|seasons change|fall colou?rs?|fall foliage|autumn leaves/],
    ["cold_ok", /(love|like|enjoy|want|prefer)s? (the |a |real |lots of )?(snow|cold|winter|winters)\b|snowy winters? (are|is) (fine|ok|okay|great)|cold winters? (are|is) (fine|ok|okay|great)|winter sports|skiing|snowmobil\w*/],
    ["winter", /(no|not|without|avoid|less|fewer)( too| very| so)? (harsh|cold|long|brutal|bitter|snowy|severe|freezing|icy|gray|grey)( and \w+)? winters?|not too cold|(mild|warm|short|easy|gentle) winters?|(cold|harsh|brutal|long|snowy|bitter|severe|icy) winters?|\bwinters?\b|\bsnow(y|fall)?\b|\bfreezing\b|\bcold\b|sub[- ]?zero|below zero|ice storms?|snow ?birds?|january( lows?| temps?| temperatures?)?|\blows\b/],
    ["summer", /dew ?points?|\bmuggy\b|\bhumid(ity)?\b|\bsticky\b|swampy|dry (climate|air|heat|weather)|low humidity|(mild|cool|cooler|comfortable|pleasant|hot|scorching|sweltering|brutal|long) summers?|\bsummers?\b|(not too |not very |not so )?\bhot\b|heat ?waves?|extreme heat|\bheat\b|air condition\w*|comfortable (weather|temperatures|temps?|climate)|pleasant (weather|climate)|moderate (climate|temperatures|temps?|weather)|temperate( climate)?|july( highs?| temps?| temperatures?)?|\bhighs\b|\btemperatures?\b|\btemps?\b/],
    ["growing", /(growing|hardiness|planting|usda|garden(ing)?) zones?( \d+[ab]?)?|\bzone \d+[ab]?\b|\bwarmer\b|growing season|frost[- ]free( days)?|frost|long season|year[- ]round (growing|gardening|warmth)|year[- ]round|vineyards?|\bvines?\b|grapes?|citrus|mild (climate|weather)|warm(er)? (climate|weather)|\bwarm\b|gardening|\bgardens?\b|grow(ing)? (my |our |your )?(own )?(food|vegetables|veggies|fruit)|vegetables|veggies|orchards?|fruit trees|year[- ]round growing|tropical|subtropical|southern climate/],
    ["drought", /droughts?|dry spells?|water shortages?|water security|reliable water|water scarcity|wildfire smoke/],
    ["rain", /\b(rain|rains|rainfall|rainy|precipitation|moisture|green|lush|wet|desert|deserts|arid)\b|irrigat\w*|not (too )?dry|well[- ]watered|water for (crops|gardens?|livestock)|enough water|plenty of water/],
    // Public land: before "soil" and "rural" so "BLM land" and "state forest" aren't read as farmland or woods.
    ["public_land", /public lands?|national forests?|state forests?|national (parks?|grasslands?|wildlife refuges?)|state (parks?|lands?|game lands?)|\bblm\b|bureau of land management|forest service|wildlife (management )?areas?|game lands?|federal lands?|wilderness areas?|land to (hike|explore|hunt on)|hunting access|places to (hike|hunt|camp)|hiking|trails?|camping|recreation|outdoor(s| recreation| activities)?/],
    ["soil", /prime (farm)?land|(rich|black|dark|deep|healthy|loamy) (top)?soils?|\bsoils?\b|fertile|farmland|\bfields?\b|farming|\bfarms?\b|good land|\bcrops?\b|cropland|agricultur\w*|arable|tillable|pastures?|grazing|livestock|cattle|cows?|goats?|chickens?|horses?|ranch(ing|es)?|\bhay\b|topsoil|\bdirt\b|loam|productive land|grain|sheep|pigs?|hogs?|poultry|ducks?|bees|beekeeping|alpacas?|llamas?|homegrown|crop land|row crops/],
    ["terrain", /\bflat\b|level (land|ground)|terrain|\bhills?\b|hilly|rolling|slopes?|gentle|mountains?|mountainous|valleys?|steep|buildable|not steep|views?/],
    // Wanting growth is the other direction of the same criterion (more in-migration is better).
    ["boom", /up[- ]and[- ]coming|fast[- ]growing|growing (area|town|community|region|city|economy|place)|booming (area|town|economy|place)?/],
    ["migration", /(people|folks|everyone|newcomers|transplants|outsiders|city folks?)( are| aren'?t| not| keep)? (flooding|pouring|moving|flocking|rushing) (in|here)|population growth|growing population|in-?migration|out-?migration|\bmigration\b|overcrowd(ed|ing)|not (growing|booming|changing) (too )?fast|stable (population|community|town)|boom ?towns?|newcomers|transplants|gentrif\w*|not (getting )?(crowded|overrun|developed)|sprawl|over-?development|developers|slow(er)? growth|low growth|not growing|stays? the same|hasn'?t changed|influx/],
    ["rent", /\brent(s|al|als|ing|ers?)?\b|apartments?|leases?|landlords?/],
    ["cost", /on an? (\w+ )?(salary|budget|income|pension|paycheck)|fixed income|can'?t afford|afford(able|ability)?|expensive|overpriced|pricey|price[ds]? out|\b(cheap|cheaper|cheapest|affordable|inexpensive|low[- ]cost( of living)?|cost of living|budget|bargain|deals?|reasonabl[ey]( priced)?|low prices?|underpriced|good value)( land| homes?| houses?| property| acreage)?\b|(median |average )?\b(home|house|housing|land|property|acreage)s? (prices?|values?|costs?)\b|real estate|mortgage/],
    ["healthcare", /doctors?|health ?care|hospitals?|\bva\b|veterans affairs|medical|clinics?|physicians?|nurses?|urgent care|emergency room|\ber\b|dentists?|pharmac(y|ies)|specialists?/],
    ["hazard", /\bsafe from\b|hazards?|disasters?|flooding|floods?|flood ?plains?|tornado alley|hurricanes?|tornado(es)?|wildfires?|\bfires?\b|earthquakes?|\bstorms?\b|severe weather|natural disasters?|climate risk|\bhail\b|blizzards?|landslides?|insurance/],
    ["crime", /crime|\bsafe\b(?! from)|safety|dangerous|violence|violent|theft|burglar\w*|break[- ]ins?|\bpolice\b|\bsecure\b|feel safe|drugs?/],
    ["air", /air quality|clean air|pollution|polluted|smog|fresh air|breathe|\bsmoke\b|\bhaze\b|industr(y|ial)|factories|pm2\.?5/],
    ["water", /(drinking )?water (violations?|quality violations?)|(clean |safe |good |fresh )?(drinking|tap|well) water|water quality|clean water|safe water|tap water|well water|good water|contaminat\w*|\bwells?\b/],
    ["rural", /\brural\b|countryside|country living|the country\b|\bremote\b|isolated|privacy|\bprivate\b|secluded|seclusion|\bquiet\b|peace and quiet|peaceful|tranquil|serene|calm|few (people|neighbors)|no neighbors|low (population )?density|sparse(ly populated)?|not crowded|uncrowded|off the beaten path|wilderness|elbow room|acreage|\bacres?\b|spread out|wide open( spaces?)?|open spaces?|land to roam|\bnature\b|away from it all|solitude|dark skies|stars|small[- ]town feel|wildlife|woods|forest|wooded|timber(land)?|trees|\bhunt(ing|ers?)?\b|\bcabins?\b|\bhoa\b|no hoa|land to roam|room to roam|space to breathe|wide open( spaces?)?|open spaces?|dark (night )?sk(y|ies)|night sk(y|ies)|stargazing|light pollution/],
    ["age_old", /retir(ement|ees|ee|ed|ing|e)|older (people|crowd|community|folks|residents|population)|seniors?/],
    ["age_young", /young (people|crowd|community|professionals|population|residents|adults)|younger/],
    ["families", /famil(y|ies)|\bkids\b|children|schools?/],
    ["rich", /wealthy|affluent|well[- ]off|prosperous|high[- ]income/],
    ["educated", /educated|education|college|degrees?|universit(y|ies)/],
    // Last: "water" on its own ("water on the land") after every more specific water phrase had its turn.
    ["water_area", /water (on|for) (the )?(land|property)|\bwater\b/],
  ];

  const FAR_CITY = LEX.find(([id]) => id === "far_city")[1];

  // People words set a demographic criterion with an explicit direction (they're off by default).
  const PEOPLE = { cold_ok: ["winter", "lower"], boom: ["migration", "higher"], age_old: ["age", "higher"], age_young: ["age", "lower"], families: ["children", "higher"],
    rich: ["income", "higher"], educated: ["education", "higher"] };

  const REGION_WORDS = [
    ["pacific_nw", /pacific northwest|\bpnw\b|\bnorthwest\b/],
    ["ozarks", /\bozarks?\b/],
    ["appalachia", /\bappalachia(n)?( mountains)?\b|\bappalachians\b/],
    ["deep_south", /\bdeep south\b/],
    ["west", /\bout west\b|\bthe west\b|\bwestern (us|u s|states)\b/],
    ["east_coast", /east(ern)? coast|eastern seaboard|atlantic coast|back east/],
    ["west_coast", /west coast|pacific coast/],
    ["new_england", /new england/],
    ["mid_atlantic", /mid[- ]?atlantic/],
    ["northeast", /\bnorth ?east(ern)?\b/],
    ["southeast", /\bsouth ?east(ern)?\b/],
    ["gulf_coast", /\bgulf( coast)?\b/],
    ["southwest", /\bsouth ?west(ern)?\b/],
    ["mountain_west", /mountain west|rocky mountains|\brock(y|ies)\b|intermountain/],
    ["great_plains", /great plains|\bplains\b|heartland/],
    ["midwest", /\bmid ?west(ern)?\b/],
    ["south", /\bsouth(ern)?\b|\bdixie\b/],
  ];

  // Full state names (longest first so "west virginia" wins over "virginia").
  const STATE_NAMES = Object.entries({
    "washington dc": "DC", "washington d c": "DC", "district of columbia": "DC", "west virginia": "WV",
    "north carolina": "NC", "south carolina": "SC", "north dakota": "ND", "south dakota": "SD", "new hampshire": "NH",
    "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "rhode island": "RI", "washington state": "WA",
    alabama: "AL", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT", delaware: "DE",
    florida: "FL", georgia: "GA", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY",
    louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
    mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", ohio: "OH", oklahoma: "OK",
    oregon: "OR", pennsylvania: "PA", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
    washington: "WA", wisconsin: "WI", wyoming: "WY",
    "the carolinas": ["NC", "SC"], carolinas: ["NC", "SC"], "the dakotas": ["ND", "SD"], dakotas: ["ND", "SD"],
  }).sort((a, b) => b[0].length - a[0].length);
  const DIRECTION_STATE = new RegExp(String.raw`\b(northern|southern|eastern|western|central|north|south|east|west|upstate|downstate|northeast|northwest|southeast|southwest|northeastern|northwestern|southeastern|southwestern|rural|coastal|inland)\s+(${STATE_NAMES.map(([n]) => n).join("|")})\b`, "g");
  // Big cities by urban-area population (2020), for "<city>-sized": each tier's population in words.
  const CITY_TIERS = {
    "5 million": ["new york", "nyc", "los angeles", "chicago", "miami", "houston", "dallas", "philadelphia", "philly", "atlanta"],
    "2 million": ["boston", "phoenix", "detroit", "seattle", "san francisco", "san diego", "minneapolis", "tampa", "denver",
      "baltimore", "las vegas", "st louis", "saint louis", "portland"],
    "1 million": ["san antonio", "sacramento", "orlando", "san jose", "austin", "pittsburgh", "cleveland", "indianapolis",
      "cincinnati", "kansas city", "columbus", "charlotte", "milwaukee", "providence", "jacksonville", "salt lake city",
      "nashville", "raleigh", "richmond", "memphis", "oklahoma city", "louisville", "new orleans", "buffalo"],
    "400k": ["tucson", "el paso", "omaha", "birmingham", "albuquerque", "tulsa", "fresno", "rochester", "charleston", "dayton",
      "colorado springs", "baton rouge", "grand rapids", "knoxville", "des moines", "wichita", "toledo", "madison", "spokane",
      "reno", "boise", "little rock"],
  };
  const NAMED_CITY = Object.fromEntries(Object.entries(CITY_TIERS).flatMap(([pop, names]) => names.map((n) => [n.replace(/[^a-z]/g, ""), pop])));
  const CITY_ALT = Object.values(CITY_TIERS).flat().sort((a, b) => b.length - a.length).join("|");
  const NAMED_SIZE = new RegExp(String.raw`\b(${CITY_ALT})[- ]?(?:sized?|size|like|type|style)\b|\b(?:the size of|as big as|like|similar to)\s+(?:a\s+)?(${CITY_ALT})\b`, "g");
  const BARE_CITY = new RegExp(String.raw`\b(${[...Object.values(CITY_TIERS).flat().filter((n) => n !== "new york"),
    "new york city", "palm springs", "hot springs", "virginia beach", "lake charles", "lake havasu city"]
    .sort((a, b) => b.length - a.length).join("|")})\b`, "g");
  const EXCLUDE = /\b(not( in)?|outside( of)?|except( for)?|excluding|other than|no)\s+$/;

  // Words that carry no meaning on their own; anything else left over is reported as "didn't catch".
  const STOP = new Set(("looking look looks want wanted wants i i'm im id i'd we a an the county counties place places area areas " +
    "region somewhere spot that which where who is are be being been has have had with and or but to of in on for " +
    "near nearby close closer gets get getting good great nice lot lots plenty very really low lower lowest high higher " +
    "highest some more less most least best decent rate rates level levels amount enough it its my our would like prefer " +
    "please also as well not too much by from at within under over about around live living move moving find me us can " +
    "could should so there thing things access quality small big large major minutes minute hour hours mins min hr hrs " +
    "mile miles out from able go going will just only fairly pretty kind sort type types lots of tons loads ideally " +
    "something anywhere everywhere state states also yet still even all any many few etc ok okay think need needs must " +
    "has have having fast quick land speed reliable acre acres per excluding except outside other than but " +
    "home homes house houses housing median average price prices value property properties buy buying build building " +
    "lot lots plot plots parcel parcels feel vibe kind life lifestyle raise raising family's want somewhere " +
    "access good great nice decent ok okay plenty enough lots tons little bit sure community young old short long " +
    "close nearby within distance drive driving reach easy quick weather climate land's " +
    // filler seen in the realistic test bank
    "bordering borders border adjacent adjoining next don't dont do not hate love loved loving enjoy avoid avoiding paying pay fine okay room one two three four soon possible away " +
    "neighbors neighbours neighborhood neighbourhood friendly communities country risk risks zone zones alley prone " +
    "people folks regional local nearby really truly definitely probably maybe somewhere someplace anywhere area region spot location setting " +
    "ideal perfect dream dreaming hoping hope wish looking searching need want wanting prefer would rather " +
    "both either neither than then also plus too own owning buy purchase acreage property properties " +
    "kind kinds sort sorts place cheap-ish ish lot nice nicer better best good great decent solid strong " +
    "far near nearer close closest around about roughly approximately upper lower couple husband wife spouse partner " +
    "kids' wants wanted wanting needs needed work job jobs career " +
    // everyday function words and verbs that never carry a criterion on their own
    "i me my mine myself we us our ours ourselves you your he she they them their his her its this these those " +
    "am is are was were be been being do does did doing done have has had having can could will would shall should " +
    "may might must ought get gets got getting give make makes made take takes took see seen know think thinking " +
    "go goes went gone come comes came use used using try trying keep stay staying settle settling settle-down " +
    "start starting begin moving relocate relocating relocation retire? next soon now currently eventually someday " +
    "year years month months week weeks day time times life lives future plan plans planning dream retirement-age " +
    "if when while because since so such that this what which who whom whose where why how all each every both " +
    "some any no none nothing something anything everything other another same different own just only very " +
    "mostly mainly especially particularly preferably reasonably relatively fairly quite rather somewhat pretty " +
    "a an the and or nor but yet of to in on at by for with without from into onto over under above below between " +
    "among through during before after against toward towards upon off out up down here there everywhere " +
    "sized size type style feel vibe vibes kind sort spot areas land's lands acres acre ").split(/\s+/));

  const CLAUSE_SPLIT = /,(?!\d{3})|;|\.(?!\d)|\band\b|\bbut\b|\bthat\b|\bwhich\b|\bwhere\b|\bwith\b|\bplus\b|\balso\b/;

  /** Turn "$300k", "300,000", "1.5 million" into a number. */
  function money(numText, unit) {
    let v = Number(numText.replace(/,/g, ""));
    if (/^(k|thousand|grand)$/.test(unit || "")) v *= 1000;
    if (/^(m|mil|million)$/.test(unit || "")) v *= 1e6;
    return v;
  }

  const MAXW = /(under|below|less than|at most|max(imum)?|no more than|up to|within|cheaper than|lower than|tops)\s*$/;
  const MINW = /(at least|over|above|more than|minimum|min|no less than|upwards of)\s*$/;
  const bound = (before) => (MINW.test(before) ? "min" : MAXW.test(before) ? "max" : null);

  /** Numbers with units in a clause -> [{ kind, value, side, span }]. */
  function findNumbers(clause) {
    const out = [];
    const add = (m, kind, value, side) => out.push({ kind, value, side, span: [m.index, m.index + m[0].length] });
    for (const m of clause.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|m|mil|million)?\b|\b(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|grand|million)\b(?!\+? ?(city|people|pop))/g)) {
      add(m, "money", money(m[1] || m[3], m[2] || m[4]), bound(clause.slice(0, m.index)) || "max");
    }
    for (const m of clause.matchAll(/\b(half an|an|a|one|two|three|\d+(?:\.\d+)?)\s*(minutes?|mins?|hours?|hrs?)\b/g)) {
      const n = { "half an": 0.5, an: 1, a: 1, one: 1, two: 2, three: 3 }[m[1]] ?? Number(m[1]);
      add(m, "minutes", /^h/.test(m[2]) ? n * 60 : n, bound(clause.slice(0, m.index)) || "max");
    }
    for (const m of clause.matchAll(/\b(\d+(?:\.\d+)?)\s*("|in\b|inch(es)?)/g)) add(m, "inches", Number(m[1]), bound(clause.slice(0, m.index)) || "min");
    for (const m of clause.matchAll(/(?:^|[^\w.])(-?\d+(?:\.\d+)?)\s*(degrees?|deg|f)\b/g)) add(m, "degrees", Number(m[1]), bound(clause.slice(0, m.index + 1)));
    for (const m of clause.matchAll(/\b(\d+)\s*(frost[- ]free |growing )?days\b/g)) add(m, "days", Number(m[1]), bound(clause.slice(0, m.index)) || "min");
    for (const m of clause.matchAll(/\b(\d+(?:\.\d+)?)\s*(%|percent)/g)) add(m, "percent", Number(m[1]), bound(clause.slice(0, m.index)) || "max");
    return out;
  }

  // ---------- city size ----------
  // Tiers match the drive-time classes in scoring.js: the biggest tier whose threshold the
  // number reaches ("400k city" -> 400k+, "half a million" -> 400k+, "a million" -> 1M+ major metro).
  const SIZE_STEPS = [[5e6, "drive_min_5m"], [2e6, "drive_min_2m"], [9e5, "drive_min_1m"], [4e5, "drive_min_400k"],
    [2.5e5, "drive_min_250k"], [1e5, "drive_min_100k"], [0, "drive_min_50k"]];
  const sizeFor = (n) => SIZE_STEPS.find(([t]) => n >= t)[1];
  const CITYW = String.raw`(?:people|persons?|residents|inhabitants|pop(?:ulation)?|city|cities|metro(?:politan)?(?: areas?)?|metros|urban areas?|towns?)`;
  const NUMW = String.raw`(?:(\d+(?:\.\d+)?)\s*(k|,000|thousand|million|mill|mil|m)\b|(half a|a|one|two|three|five) million|(million))`;
  const NUM_THEN_CITY = new RegExp(String.raw`\b${NUMW}\s*(?:\+|plus)?\s*(?:or (?:more|bigger|larger)\s+)?(?:-?(?:person|people|sized?|size)\s+)?(?:(?:pop(?:ulation)?|people|residents)\s+)?${CITYW}`);
  const CITY_THEN_NUM = new RegExp(String.raw`\b${CITYW}\s+(?:(?:of|with|over|above|around|about|having|that has|bigger than|larger than|more than|at least|population|pop|size|of at least|of over|of about|of around|of more than|with over|with at least|with more than)\s+){1,3}${NUMW}\s*(?:\+|plus)?`);
  const MILLION = { "half a": 5e5, a: 1e6, one: 1e6, two: 2e6, three: 3e6, five: 5e6 };
  const sizeNumber = (m) => {
    if (m[4]) return 1e6;                                            // "million+ metro"
    if (m[3]) return MILLION[m[3]];
    const n = Number(m[1]), u = m[2];
    return /^(m|mil|mill|million)$/.test(u) ? n * 1e6 : n * 1000;
  };
  // Size words, biggest first (each needs a city/metro word after it).
  const SIZE_WORDS = [
    ["drive_min_5m", /\b(largest|biggest|top|mega|huge major|world[- ]class|global|giant major|top (5|10|ten|five)|nyc[- ]size|new york[- ]size)\s+(us |u\.?s\.? |american )?(cit(y|ies)|metros?|metropolitan( areas?)?|metro areas?|megacit(y|ies))\b|\bmegacit(y|ies)\b|\bmajor major (cit(y|ies)|metros?)\b|\bbig big cit(y|ies)\b/],
    ["drive_min_2m", /\b(huge|giant|massive|enormous|very big|really big|very large|really large|super big|big major|large major|sprawling)\s+(cit(y|ies)|metros?|metropolitan( areas?)?|metro areas?|urban areas?)\b/],
    ["drive_min_1m", /\b(major|big|large|larger|bigger|real|proper|serious|significant|important)\s+(metro(politan)?( areas?)?|metros|urban (areas?|centers?))\b|\bmajor (cit(y|ies)|urban areas?)\b|\bmetropolis\b/],
    ["drive_min_400k", /\b(big|large|larger|bigger|real|proper|sizable|sizeable|decent[- ]sized?|good[- ]sized?|bigger sized|large[- ]sized?)\s+(cit(y|ies)|towns?)\b|\bregional (hubs?|centers?|cit(y|ies))\b/],
    ["drive_min_250k", /\b(mid[- ]?sized?|medium[- ]sized?|medium|moderate[- ]sized?|moderate|middle[- ]sized?)\s+(cit(y|ies)|metros?|towns?)\b/],
    ["drive_min_50k", /\b(small|smaller|little|tiny|modest|small[- ]sized?)\s+(cit(y|ies)|metros?)\b|\bcollege towns?\b|\buniversity towns?\b/],
  ];

  /**
   * City size words in a text -> { metric, span } for "Near a city" (null = keep the default 100k+).
   * The span is blanked by the caller so "a city of 500k" isn't also read as a $500k home price.
   */
  function citySize(text) {
    let metric = null;
    const spans = [];
    for (const re of [NUM_THEN_CITY, CITY_THEN_NUM]) {
      const m = text.match(re);   // NUMW's groups are 1-4 in both patterns
      if (m) { metric = sizeFor(sizeNumber(m)); spans.push([m.index, m.index + m[0].length]); break; }
    }
    for (const [tier, re] of SIZE_WORDS) {
      const m = text.match(re);
      if (m) { metric = metric || tier; spans.push([m.index, m.index + m[0].length]); }
    }
    return metric ? { metric, spans } : null;
  }

  const blank = (s, a, b) => s.slice(0, a) + " ".repeat(b - a) + s.slice(b);

  /**
   * The user's own words around a match, for the chip label: up to 4 words before it, stopping at
   * anything another match already used (`cur` has those blanked) so labels don't borrow words.
   */
  function snippet(raw, start, end, cur = raw) {
    const words = cur.slice(0, start).split(/(\s{2,})/);   // a run of 2+ spaces marks a blanked match
    const tail = words[words.length - 1].trim().split(/\s+/).filter(Boolean).slice(-4).join(" ");
    return `${tail} ${raw.slice(start, end).trim()}`.trim().replace(/\s+/g, " ");
  }

  /**
   * Parse a sentence. Returns { actions, unmatched }.
   * Action kinds: { kind: "weight", crit, weight, metric?, phrase }
   *               { kind: "limit", crit, slot, side, value, metric?, phrase }
   *               { kind: "place", include: [states], exclude: [states], region?, phrase }
   */
  HS.parseQuery = (text) => {
    const actions = [], unmatched = [];
    let listExcluded = false;   // "not in Texas, California or Florida": the exclusion carries along a list of places
    const lower = ` ${text.toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9$%,.;'"+\- ]/g, " ")} `
      // "but" splits clauses, so keep these exclusions attached to their places.
      .replace(/\banywhere (but|except)\b/g, "excluding").replace(/\bbut not\b/g, ", not")
      // "Lake Michigan" is a Great Lake, not the state.
      .replace(/\blake (michigan|superior|huron|erie|ontario)\b/g, "great lakes")
      // "an hour and a half" would be split at "and"; say it in minutes first.
      .replace(/\b(an?|one) hour and a half\b|\ban hour and half\b|\b1\.5 hours?\b|\bhour and a half\b/g, "90 minutes")
      .replace(/\btwo and a half hours?\b|\b2\.5 hours?\b/g, "150 minutes")
      // "east Tennessee", "upstate New York": the state is what we can filter on.
      .replace(DIRECTION_STATE, (m, dir, st) => (STATE_NAMES.some(([n]) => n === `${dir} ${st}`) ? m : ` ${st}`))
      // "an Atlanta-sized city", "a city the size of Denver": a size, said with a name. (A bare
      // "near Nashville" is reported as not understood: we route to the nearest city of a size,
      // not to a named city.)
      .replace(NAMED_SIZE, (m, a, b) => ` ${NAMED_CITY[(a || b).replace(/[^a-z]/g, "")]} people `)
      // Any other city name stays a name: "Salt Lake City" isn't a lake, "Kansas City" isn't Kansas.
      // Underscores keep its words from matching; it is then reported as not understood.
      .replace(BARE_CITY, (m) => m.replace(/ /g, "_"));
    // City size said anywhere applies to the whole sentence ("a major metro, within 90 minutes").
    const sentenceSize = citySize(lower)?.metric || null;
    for (let clause of lower.split(CLAUSE_SPLIT)) {
      if (!clause.trim()) continue;
      const raw = clause, original = clause.trim();
      // "not a lot of newcomers" / "not too many people" is a preference, not an intensifier.
      // "Great Lakes" and "Great Plains" are names, not "great" as in important.
      const forStrength = clause.replace(/\bnot (a lot of|lots of|many|much|too( much| many)?|that|very|so)\b/g, " ")
        .replace(/\bgreat (lakes?|plains)\b/g, " ");
      const strength = IGNORE.test(clause) ? "ignore" : STRONG.test(forStrength) ? "strong" : MILD.test(forStrength) ? "mild"
        : HIGH.test(forStrength) ? "high" : "plain";

      // 1. Places: find regions and state names (blanking each so "west virginia" can't also be
      //    "virginia"), then read them in sentence order. "not in / outside / except / anywhere but"
      //    before a place excludes it, and the exclusion carries along a list ("Texas or California").
      const hits = [];
      for (const [region, re] of REGION_WORDS) {
        const m = clause.match(re);
        if (m) { hits.push({ m, states: HS.REGIONS[region].states, region }); clause = blank(clause, m.index, m.index + m[0].length); }
      }
      for (const [name, abbr] of STATE_NAMES) {
        const m = clause.match(new RegExp(`\\b${name}\\b`));
        if (m) { hits.push({ m, states: [].concat(abbr), region: null }); clause = blank(clause, m.index, m.index + m[0].length); }
      }
      hits.sort((a, b) => a.m.index - b.m.index);
      const place = { include: [], exclude: [], region: null, phrases: [] };
      let lastEnd = 0;
      for (const { m, states, region } of hits) {
        const gap = raw.slice(lastEnd, m.index);
        const excluded = EXCLUDE.test(raw.slice(0, m.index)) || (listExcluded && /^\s*(or|nor)?\s*$/.test(gap));
        listExcluded = excluded;
        lastEnd = m.index + m[0].length;
        (excluded ? place.exclude : place.include).push(...states);
        if (!excluded && region) place.region = place.region === null ? region : "mixed";
        place.phrases.push((excluded ? "not " : "") + m[0].trim());
      }
      if (!hits.length) listExcluded = false;
      if (place.phrases.length) actions.push({ kind: "place", include: place.include, exclude: place.exclude,
        region: typeof place.region === "string" && place.region !== "mixed" ? place.region : null, phrase: place.phrases.join(", ") });

      // 2. City size first ("a city of 500k" is a size, not a price), then numbers with units,
      //    read before vocabulary so "180 frost-free days" stays whole.
      // "not near any major metro" is about distance, not size: leave it to the far-from-city words.
      const sized = FAR_CITY.test(clause) ? null : citySize(clause);
      const size = sized?.metric || sentenceSize;
      for (const [a, b] of sized?.spans || []) clause = blank(clause, a, b);
      const sizeOnly = !!sized;   // a size alone ("a 1 million+ metro") still means near a city
      const numbers = findNumbers(clause).map((n) => ({ ...n, text: snippet(raw, n.span[0], n.span[1]) }));
      for (const n of numbers) clause = blank(clause, n.span[0], n.span[1]);

      // 3. Criteria by vocabulary. Every match of a pattern is consumed, so "internet for remote
      //    work" can't also count as "remote" (rural), and "town ... errands" is read once.
      const found = [];
      for (const [id, re] of LEX) {
        const all = [...clause.matchAll(new RegExp(re.source, "g"))];
        if (!all.length) continue;
        found.push({ id, text: snippet(raw, all[0].index, all[0].index + all[0][0].length, clause) });
        for (const m of all) clause = blank(clause, m.index, m.index + m[0].length);
      }

      // 4. Numbers become exact must-have limits on the matching criterion.
      if (sizeOnly && !found.some((f) => f.id === "near_city" || f.id === "far_city")) found.push({ id: "near_city", text: original });
      const ids = found.map((f) => f.id);
      for (const n of numbers) {
        const t = n.text;
        let target = null;
        if (n.kind === "money") target = ids.includes("rent") ? ["rent", 0] : /acre|farmland|land/.test(original) ? ["cost", 1] : ["cost", 0];
        else if (n.kind === "degrees") {
          // Winter numbers are lows (default: at least); summer numbers are highs or dew points (default: at most).
          const winter = ids.includes("winter") || ids.includes("cold_ok") || /\b(winter|january|lows?|cold)\b/.test(original);
          target = winter ? ["winter", 0] : /\bdew/.test(original) ? ["summer", 1] : ["summer", 0];
          if (!n.side) n.side = winter ? "min" : "max";
        }
        else if (n.kind === "minutes") target = ids.includes("healthcare") && /hospital|\ber\b|emergency/.test(original) ? ["healthcare", 1]
          : ids.includes("remote") ? ["remote", 0] : ["near_city", 0];
        else if (n.kind === "inches") target = ["rain", 0];
        else if (n.kind === "days") target = ["growing", 0];
        else if (n.kind === "percent") {
          target = ids.includes("internet") ? ["internet", 0] : ids.includes("drought") ? ["drought", 0] : ids.includes("jobs") ? ["jobs", 0]
            : ids.includes("public_land") ? ["public_land", 0] : ids.includes("water") ? ["water", 0]
            : ids.includes("property_tax") || ids.includes("taxes") ? ["property_tax", 0] : null;
        }
        if (!target) continue;
        const side = target[0] === "near_city" && /\b(from|away)\b/.test(original) && n.side === "min" ? "min" : n.side;
        actions.push({ kind: "limit", crit: target[0], slot: target[1], side, value: n.value,
          metric: target[0] === "near_city" ? size : null, phrase: t });
        // A number stands in for the bare criterion word ("homes under $300k" needs no extra "cost" weight).
        const i = found.findIndex((f) => f.id === target[0]);
        if (i >= 0) found[i].covered = true;
        // "farmland under $4,000" is about price, not soil.
        if (target[0] === "cost" && target[1] === 1) found.forEach((f) => { if (f.id === "soil" && /farmland|land/.test(f.text)) f.covered = true; });
      }

      // 5. Criteria weights from strength words.
      for (const f of found) {
        if (f.covered && strength !== "strong") continue;
        const w = W[strength];
        const phrase = f.text;
        if (f.id === "taxes") {
          actions.push({ kind: "weight", crit: "property_tax", weight: w, phrase }, { kind: "weight", crit: "tax", weight: Math.min(w, 9), phrase });
        } else if (f.id === "far_city") {
          actions.push({ kind: "weight", crit: "near_city", weight: 0, phrase }, { kind: "weight", crit: "rural", weight: Math.max(w, 7), phrase });
        } else if (f.id === "four_seasons") {
          actions.push({ kind: "weight", crit: "winter", weight: w, mode: "band", phrase }, { kind: "weight", crit: "summer", weight: Math.min(w, 7), phrase });
        } else if (f.id === "offgrid") {
          // Off-grid living leans on sun for power, soil and rain for food, and room to do it.
          const v = Math.min(w, 8);
          for (const c of ["solar", "soil", "rain", "rural"]) actions.push({ kind: "weight", crit: c, weight: v, phrase });
        } else if (PEOPLE[f.id]) {
          const [crit, mode] = PEOPLE[f.id];
          actions.push({ kind: "weight", crit, weight: Math.min(w, 8), mode, phrase });
        } else {
          actions.push({ kind: "weight", crit: f.id, weight: w, metric: f.id === "near_city" ? size : null, phrase });
        }
      }

      // 6. Whatever meaningful words are left: report them rather than guess.
      const leftover = clause.replace(new RegExp(STRONG.source, "g"), " ").replace(new RegExp(MILD.source, "g"), " ")
        .replace(new RegExp(HIGH.source, "g"), " ").replace(new RegExp(IGNORE.source, "g"), " ")
        .split(/[^a-z0-9']+/).filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w));
      if (leftover.length) unmatched.push(leftover.join(" "));
    }
    return { actions, unmatched };
  };

  /**
   * Apply parsed actions to fresh Balanced settings (keeping display choices from `keep`).
   * Returns { settings, chips: [{ phrase, text }] }, one chip per action, in order.
   */
  HS.applyQuery = (actions, keep = {}) => {
    const s = HS.applyPreset("balanced", keep);
    s.preset = "search";
    const crit = (id) => s.criteria.find((c) => c.id === id);
    const chips = [];
    // Places first, merged: includes are a union; exclusions remove (from everything if nothing was included).
    const places = actions.filter((a) => a.kind === "place");
    if (places.length) {
      const inc = new Set(places.flatMap((a) => a.include));
      const exc = new Set(places.flatMap((a) => a.exclude));
      const base = inc.size ? [...inc] : HS.STATES;
      const states = base.filter((st) => !exc.has(st));
      const regions = places.map((a) => a.region).filter(Boolean);
      const single = places.length === 1 && regions.length === 1 && !exc.size ? regions[0] : null;
      HS.setLocation(s, single, states);
      const part = crit("location").parts[0];
      chips.push({ phrase: places.map((a) => a.phrase).join(", "), text: `must-have: ${HS.describeRequire(part)}` });
    }
    const merged = [];
    for (const a of actions) {
      const prev = a.kind === "weight" && merged.find((m) => m.kind === "weight" && m.crit === a.crit);
      if (prev) {
        prev.phrase += `, ${a.phrase}`;
        prev.weight = a.weight === 0 || prev.weight === 0 ? 0 : Math.max(prev.weight, a.weight);
        prev.mode = prev.mode || a.mode;
      }
      else merged.push({ ...a });
    }
    // A criterion measures one thing at a time (one city size). When a sentence names two
    // ("within 2 hours of a big metro ... a Boise-sized city nearby"), the size attached to a
    // number wins, so the filter and its chip describe the same city size.
    const limitMetric = {};
    for (const a of merged) if (a.kind === "limit" && a.metric) limitMetric[a.crit] = a.metric;
    for (const a of merged) if (limitMetric[a.crit]) a.metric = limitMetric[a.crit];
    for (const a of merged) {
      if (a.kind === "weight") {
        const c = crit(a.crit);
        if (a.metric) c.parts[0].metric = a.metric;
        if (a.mode) c.parts[0].mode = a.mode;
        HS.setWeight(c, a.weight);
        const slot = HS.mustSlot(c);
        const size = c.parts[0].sizeOptions ? ` (${c.parts[0].sizeOptions[c.parts[0].metric]} city)` : "";
        const dir = a.mode ? ` (${a.mode === "higher" ? "more" : "less"} is better)` : "";
        chips.push({ phrase: a.phrase, text: a.weight === 0 ? `${c.label}: ignored`
          : `${c.label}${size}${dir}: nice to have ${a.weight}` + (a.weight >= HS.MUST_AT && slot >= 0 ? `, must-have: ${HS.describeRequire(c.parts[slot])}` : "") });
      } else if (a.kind === "limit") {
        const c = crit(a.crit), part = c.parts[a.slot];
        if (a.metric) part.metric = a.metric;
        part.require = { ...part.require, on: true, auto: false, min: a.side === "min" ? a.value : null, max: a.side === "max" ? a.value : null };
        const size = part.sizeOptions ? ` (${part.sizeOptions[part.metric]} city)` : "";
        chips.push({ phrase: a.phrase, text: `must-have: ${HS.describeRequire(part)}${size}` });
      }
    }
    // One phrase that set several criteria the same way (e.g. "off-grid") becomes one chip.
    const chipList = [];
    for (const c of chips) {
      const m = c.text.match(/^(.*): (nice to have \d+)$/);
      const prev = m && chipList.find((x) => x.phrase === c.phrase && x.tail === m[2]);
      if (prev) prev.text = prev.text.replace(/: nice to have \d+$/, `, ${m[1]}: ${m[2]}`);
      else chipList.push({ ...c, tail: m ? m[2] : null });
    }
    return { settings: s, chips: chipList.map(({ phrase, text }) => ({ phrase, text })) };
  };
})();
