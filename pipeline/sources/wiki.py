"""County bios: 4-6 sentences picked from each county's English Wikipedia article.

Nothing is written by us or by an AI: every sentence is copied from the article. We only choose
which sentences to show. The article's opening is often boilerplate ("X County is a county in Y.
As of the 2020 census, the population was N. Its county seat is Z."), so sentences are taken from
the opening plus the History, Economy, Geography and attractions/culture sections, scored for how
much they say about this particular place (named places, "known for", "home to", industries,
landmarks), and the best few are shown in the article's own order.

Sources:
  - Wikidata (CC0), one SPARQL query: the FIPS county code (property P882) of every item and its
    English Wikipedia article. This finds parishes, Virginia's independent cities and
    Connecticut's planning regions without guessing titles.
  - English Wikipedia (text CC BY-SA 4.0), MediaWiki API, plain-text extract of each article,
    one request per county, cached in data/raw/wiki/articles/<geoid>.json.
The bios file (web/data/bios.json) is therefore CC BY-SA 4.0; the county card links each bio to
its article and names the license. Requests identify themselves with a generic User-Agent.
"""

import json
import logging
import re
import time

import requests
from sqlalchemy import Engine, text

from pipeline.download import RAW_DIR
from pipeline.sources import places

log = logging.getLogger(__name__)

DIR = RAW_DIR / "wiki"
INDEX = DIR / "fips_articles.json"
ARTICLES = DIR / "articles"
SEAT_INDEX = DIR / "seat_articles.json"   # FIPS -> county seat's article (Wikidata P36 sitelink)
SEAT_INTROS = DIR / "seat_intros.json"    # seat article title -> opening section text
OUT = RAW_DIR.parent.parent / "web" / "data" / "bios.json"
UA = {"User-Agent": "Countywise-data-pipeline/0.1 (open-data county map; low request rate)"}
SPARQL = "https://query.wikidata.org/sparql"
API = "https://en.wikipedia.org/w/api.php"
WIKI = "https://en.wikipedia.org/wiki/"

# Consolidated governments with no county seat in Wikidata: label them honestly, not "Independent city".
SEAT_OVERRIDE = {"36005": "New York City (borough)", "36047": "New York City (borough)",
                 "36061": "New York City (borough)", "36081": "New York City (borough)",
                 "36085": "New York City (borough)", "11001": "Washington, D.C.",
                 "08014": "Broomfield (city and county)"}
PER_SECTION = 2          # sentences per labeled section
SECTION_CHARS = 430      # characters per labeled section
FACT_PROPS = {"seat": "P36", "founded": "P571", "named": "P138"}   # Wikidata: capital, inception, named after


# ---------- download ----------

def download_index() -> dict[str, str]:
    """FIPS code -> article title, from Wikidata (cached)."""
    if not INDEX.exists():
        query = ("SELECT ?fips ?article WHERE { ?item wdt:P882 ?fips . ?article schema:about ?item ; "
                 "schema:isPartOf <https://en.wikipedia.org/> . }")
        resp = requests.get(SPARQL, params={"query": query}, timeout=120,
                            headers={**UA, "Accept": "application/sparql-results+json"})
        resp.raise_for_status()
        rows = [(b["fips"]["value"], b["article"]["value"].removeprefix(WIKI)) for b in resp.json()["results"]["bindings"]]
        DIR.mkdir(parents=True, exist_ok=True)
        INDEX.write_text(json.dumps(rows))
        log.info("Saved %s (%d FIPS-article pairs)", INDEX, len(rows))
    index: dict[str, str] = {}
    for fips, title in json.loads(INDEX.read_text()):
        # A few codes have two items (e.g. a former county). Prefer the title that names a
        # county-type unit; otherwise keep the first.
        if fips not in index or re.search(r"County|Parish|Planning_Region", title) and not re.search(r"County|Parish|Planning_Region", index[fips]):
            index[fips] = title
    return index


def download_facts() -> dict[str, dict]:
    """FIPS code -> {seat, founded, named} from Wikidata, one small query per property (cached).

    One combined query timed out (HTTP 502), so each property is asked for separately.
    """
    facts: dict[str, dict] = {}
    for key, prop in FACT_PROPS.items():
        path = DIR / f"facts_{prop}.json"
        if not path.exists():
            query = (f"SELECT ?fips ?v ?vLabel WHERE {{ ?item wdt:P882 ?fips ; wdt:{prop} ?v . "
                     "SERVICE wikibase:label { bd:serviceParam wikibase:language \"en\". } }")
            for attempt in range(4):
                resp = requests.get(SPARQL, params={"query": query}, timeout=120,
                                    headers={**UA, "Accept": "application/sparql-results+json"})
                if resp.ok:
                    break
                log.info("  Wikidata %s: HTTP %d, retrying", prop, resp.status_code)
                time.sleep(10 * (attempt + 1))
            resp.raise_for_status()
            rows = [(b["fips"]["value"], b.get("vLabel", b["v"])["value"]) for b in resp.json()["results"]["bindings"]]
            path.write_text(json.dumps(rows))
            log.info("Saved %s (%d rows)", path, len(rows))
        for fips, v in json.loads(path.read_text()):
            f = facts.setdefault(fips, {})
            if key == "founded":
                year = int(v[:4]) if re.match(r"\d{4}-", v) else None
                if year and (f.get("founded") is None or year < f["founded"]):
                    f["founded"] = year
            elif key not in f and not re.fullmatch(r"Q\d+", v):   # unlabeled items come back as Q-ids
                f[key] = v
    return facts


def download_seat_intros() -> tuple[dict[str, str], dict[str, str]]:
    """County seat articles and their opening sections.

    A county article is often about the county government, while what the place is famous for
    is in its main town's article (Nashville, Memphis). Openings only, 20 per request, cached.
    """
    if not SEAT_INDEX.exists():
        query = ("SELECT ?fips ?article WHERE { ?item wdt:P882 ?fips ; wdt:P36 ?seat . ?article schema:about ?seat ; "
                 "schema:isPartOf <https://en.wikipedia.org/> . }")
        resp = requests.get(SPARQL, params={"query": query}, timeout=120, headers={**UA, "Accept": "application/sparql-results+json"})
        resp.raise_for_status()
        rows = {b["fips"]["value"]: b["article"]["value"].removeprefix(WIKI).replace("_", " ")
                for b in resp.json()["results"]["bindings"]}
        SEAT_INDEX.write_text(json.dumps(rows))
        log.info("Saved %s (%d seats)", SEAT_INDEX, len(rows))
    return json.loads(SEAT_INDEX.read_text()), (json.loads(SEAT_INTROS.read_text()) if SEAT_INTROS.exists() else {})


def fetch_seat_intros(titles: list[str], intros: dict[str, str]) -> dict[str, str]:
    """Fetch the openings not cached yet, 20 titles per request; saves after each batch."""
    from urllib.parse import unquote
    todo = sorted({t for t in titles if t and t not in intros})
    for i in range(0, len(todo), 20):
        batch = todo[i:i + 20]
        params = {"action": "query", "prop": "extracts", "exintro": 1, "explaintext": 1, "exlimit": 20, "redirects": 1,
                  "format": "json", "formatversion": 2, "titles": "|".join(unquote(t) for t in batch)}
        for attempt in range(5):
            resp = requests.get(API, params=params, headers=UA, timeout=60)
            try:
                resp.raise_for_status()
                data = resp.json()["query"]
                break
            except (requests.HTTPError, ValueError, KeyError):
                time.sleep(10 * (attempt + 1))
        else:
            log.warning("Seat openings: giving up for now; rerun to resume")
            break
        back = {n["to"]: n["from"] for n in data.get("normalized", []) + data.get("redirects", [])}
        for page in data["pages"]:
            t = page["title"]
            while t in back:   # map the final title back to the one we asked for
                t = back[t]
            intros[t] = page.get("extract", "")
        for t in batch:
            intros.setdefault(unquote(t), "")
        SEAT_INTROS.write_text(json.dumps(intros))
        time.sleep(0.5)
    return intros


def download_articles(geoids: list[str], index: dict[str, str]) -> None:
    """Fetch the plain-text article for each county not yet cached (about 2 per second)."""
    ARTICLES.mkdir(parents=True, exist_ok=True)
    todo = [g for g in geoids if g in index and not (ARTICLES / f"{g}.json").exists()]
    log.info("Wikipedia articles: %d cached, %d to fetch", len(geoids) - len(todo), len(todo))
    for i, g in enumerate(todo, 1):
        params = {"action": "query", "prop": "extracts", "explaintext": 1, "redirects": 1, "format": "json",
                  "formatversion": 2, "titles": index[g].replace("_", " ")}
        page = None
        for attempt in range(5):   # throttling shows up as 429, 5xx, or a non-JSON page: wait and retry
            resp = requests.get(API, params=params, headers=UA, timeout=60)
            try:
                resp.raise_for_status()
                page = resp.json()["query"]["pages"][0]
                break
            except (requests.HTTPError, ValueError, KeyError):
                log.info("  retrying %s in %d s (HTTP %d)", g, 10 * (attempt + 1), resp.status_code)
                time.sleep(10 * (attempt + 1))
        if page is None:
            log.warning("Giving up for now on %s; rerun to resume", g)
            return
        (ARTICLES / f"{g}.json").write_text(json.dumps({"title": page["title"], "extract": page.get("extract", "")}))
        if i % 100 == 0:
            log.info("  %d of %d", i, len(todo))
        time.sleep(0.5)


# ---------- picking sentences ----------

# Every bio has the same labeled sections, filled from these article sections. "Known for" is
# stricter (see KNOWN): it takes sentences from anywhere in the article, but only ones that say
# what sets the place apart. A section with nothing worth showing is left out.
SECTIONS = [
    ("known", "Known for", r"Tourism|Attractions|Tourist attractions|Points of interest|Culture|Arts|Arts and culture"
                           r"|Recreation|Landmarks|In popular culture|Sports|Media"),
    ("history", "History", r"History|Etymology|Name|Naming"),
    ("economy", "Economy", r"Economy|Industry|Agriculture|Employment"),
    ("land", "Land and water", r"Geography|Natural features|National protected areas|Protected areas?|Parks|Parks and recreation|Geology"),
]
SECTION_OF = [(key, re.compile(rf"^({pat})\b", re.I)) for key, _, pat in SECTIONS]
BOILER = re.compile(
    r"as of the \d{4} (census|estimate)|population was|statistical area|total area|according to the (u\.s\. )?census"
    r"|square miles|inhabitants per|adjacent count|is (a|the) (county|parish|borough|independent city|planning region|consolidated)"
    r"|is one of \d+ counties|^(the )?(county|parish) (is|was) (bordered|located)|\bzip code|area code", re.I)
GOOD = re.compile(
    r"known (for|as)|famous|home to|best[- ]known|nicknamed|named (for|after|in honor)|largest|oldest|first|only\b|most visited"
    r"|birthplace|national (park|forest|monument|wildlife|seashore|lakeshore|recreation)|state park|festival|distill|brew|winer"
    r"|resort|touris|attraction|industr|mining|coal|timber|lumber|ranch|cattle|farm|agricultur|manufactur|universit|college"
    r"|lake|river|mountain|canyon|island|coast|bay\b|battle|civil war|revolution|historic|settl|founded|railroad|port\b|oil|gas\b", re.I)
# "Known for" needs a real sign of distinction (Caden: "is that REALLY what the county is known
# for"): fame words, superlatives about the place, landmarks, battles, parks, festivals.
SUPER = r"(largest|oldest|first|only|biggest|longest|highest|tallest|deepest|most visited|most popular|busiest|richest)"
US_STATES = ("Alabama|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Idaho|Illinois|Indiana|Iowa"
             "|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska"
             "|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania"
             "|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming")
SCOPE = rf"(the )?(United States|U\.S\.|country|nation|world|state|America|South|Southeast|Midwest|West|East|Northeast|Appalachia|{US_STATES})\b"
# Strong: the article itself says the place is notable. (Case-insensitive.)
KNOWN_STRONG = re.compile(
    r"\bknown for|(?<!what )\bis (also )?(widely |best |locally |commonly )?(known|referred to) as|\b(dubbed|nicknamed) |(?-i:famous)|renowned|best[- ]known|nicknamed|capital of the|birthplace"
    rf"|\bone of the (few |{SUPER[1:-1]}|bloodiest|most|best)|geographic(al)? cent(er|re)"
    r"|national (park|monument|forest|seashore|lakeshore|historic\w*|battlefield|wildlife refuge|recreation area)\b(?! service)"
    r"|battlefield|site of the [^.]{0,40}battle|tourist (attraction|destination)|major attraction|world'?s", re.I)
# Strong, case-sensitive: a superlative with a real scope ("the oldest college in Tennessee",
# "Tennessee's largest show cave"), and a battle fought in the county.
KNOWN_SCOPED = re.compile(
    rf"\b[Tt]he {SUPER}\b[^.]{{0,80}}\b(in|of) {SCOPE}|\b(?:{US_STATES}|[Tt]he (?:state|nation|country))'s {SUPER}\b"
    r"|Battle of [A-Z][\w ]+? (took place|was fought|occurred)")
# Weaker hints: worth showing when nothing stronger exists.
KNOWN_WEAK = re.compile(r"\bhome to\b|state park|festival|landmark|attractions such as|resort|distiller", re.I)


# "this park became ...", "the trial was ...": needs a sentence we are not showing.
CONTEXT = re.compile(
    r"\b(this|these|that|the same) (park|area|site|place|region|land|lake|river|community|town|city|trial|battle|event|breed|project|plant)\b"
    r"|\bof (these|them|those)\b|^(at the time|at that time|by then)\b|^(in \d{4}, )?(the|this|that) (?!county\b|parish\b|state\b)[a-z]+ (was|is|had|has|became)\b"
    r"|^[^.]{0,60}, it (is|was)\b", re.I)


def known_strength(s: str) -> int:
    return 6 if KNOWN_STRONG.search(s) or KNOWN_SCOPED.search(s) else 3 if KNOWN_WEAK.search(s) else 0


# ... and is not about forecasts, rankings by statistics, elections or government.
NOT_KNOWN = re.compile(
    r"project(s|ed|ion)|\bstudy\b|survey|estimate|expected to|will become|ranked|according to|percent|%|census|population of"
    r"|most populous|least populous|\bvoted\b|election|commission|sheriff|\bjail|school district|median|per capita|statistical"
    r"|lynch|executed|electrocution", re.I)   # dark history stays in the History section, not "Known for"
DANGLING = re.compile(r"^(It|Its|This|These|Those|They|Their|He|She|His|Her|However|In addition|Additionally|Also|The following|There|Today|Later|Such)\b")
# "Hull would be honored ..." names someone introduced earlier in the article.
UNINTRODUCED = re.compile(r"^[A-Z][a-z]+ (would|had|later|then)\b")
FOUNDING = re.compile(r"\b(created|formed|established|organized|erected)\b.*\b1[6-9]\d\d\b|\b1[6-9]\d\d\b.*\b(created|formed|established|organized)\b", re.I)
NAMED = re.compile(r"named (?:for|after|in hono[u]?r of) (?:the )?([A-Z][\w.'’-]*(?: (?:[A-Z][\w.'’-]*|de|van|von))*)")
ABBREV = re.compile(r"\b(U\.S|St|Mt|Ft|Jr|Sr|Dr|Inc|Co|No|Gen|Col|Lt|Capt|Rev|Gov|Sen|Rep|vs|ca|Pres|Hon|Bros|[A-Z])\.")
STOP = {"The", "A", "An", "In", "On", "At", "Of", "And", "U.S.", "County", "Parish", "January", "February", "March", "April",
        "May", "June", "July", "August", "September", "October", "November", "December"}


def clean(s: str) -> str:
    """Drop pronunciations, foreign-name glosses and metric conversions; tidy spaces."""
    s = re.sub(r"\s*\((?:[^()]*?[\u0250-\u02af\u02c8\u02cc][^()]*|\s*(listen|pronounced)[^()]*)\)", "", s)
    s = re.sub(r"\s*\((French|Spanish|German|Dutch|Cherokee|Navajo|Lakota|Hawaiian|Ojibwe|[A-Z][a-z]+ language)\b[^()]*\)", "", s)
    s = re.sub(r"\s*\(\s*[\d,.]+\s?(km2|km²|km|m|ha|°C|kg|mm|cm)\)", "", s)
    s = re.sub(r"\(\s*\)", "", s)
    return re.sub(r"\s+", " ", s).strip()


def section_key(top: str) -> str | None:
    """Which labeled section an article section feeds ('' = the opening -> Known for)."""
    if top == "":
        return "known"
    return next((key for key, rx in SECTION_OF if rx.match(top)), None)


def sections(extract: str):
    """Yield (labeled section key, article section name, paragraph) for the paragraphs we use."""
    top = ""
    for block in re.split(r"\n(?==+ )", extract):
        m = re.match(r"(=+) ?(.+?) ?=+\n?", block)
        if m:
            if len(m.group(1)) == 2:
                top = m.group(2)
            elif section_key(top) is None or re.search(r"adjacent|highway|road|communit|demograph|climate", m.group(2), re.I):
                continue
            block = block[m.end():]
        key = section_key(top)
        if key is None:
            continue
        for para in block.split("\n"):
            para = para.strip()
            if len(para) >= 60 and para.endswith((".", '."', ".)")):
                yield key, top, para


def split_sentences(para: str) -> list[str]:
    """Sentence split that leaves 'U.S. state', 'St. Louis' and initials alone."""
    protected = ABBREV.sub(lambda m: m.group(0).replace(".", "\x00"), para)
    parts = re.split(r"(?<=[.!?])[\"']?\s+(?=[A-Z\"'(])", protected)
    return [p.replace("\x00", ".").strip() for p in parts if p.strip()]


def score(s: str, opening: bool, name_words: set[str]) -> float:
    """How much a sentence says about this particular place."""
    if BOILER.search(s) or s.endswith(":") or len(s) < 25 or (re.search(r"county seat is", s) and len(s) < 70):
        return -99
    words = re.findall(r"(?<!^)(?<![.!?] )\b[A-Z][a-zA-Z'\-]+", s)
    proper = {w for w in words if w not in STOP and w not in name_words}
    v = min(len(proper), 5) * 1.5
    v += 3 * min(len(GOOD.findall(s)), 2)
    v += 3 if re.search(r"named (for|after|in honor)", s) else 0   # the name's origin is a real identifier
    v += 2 if opening else 0
    v -= 4 if len(s) > 320 else 0
    v -= 2 if len(re.findall(r"\d[\d,.]*", s)) > 3 else 0
    v -= 3 if DANGLING.match(s) else 0
    return v


def bio(title: str, extract: str, seat_intro: str = "", seat_name: str = "") -> dict[str, list[str]]:
    """Up to 2 of the article's most place-specific sentences per labeled section, in article order.

    The county seat's opening (if given) can add to "Known for" only, marked by article section
    SEAT; at most one such sentence when the county article has its own.
    """
    name_words = set(re.findall(r"[A-Z][a-z]+", title))
    cands = []   # (index, labeled key, article section, sentence, score)
    for key, top, para in sections(extract):
        for s in split_sentences(clean(para)):
            cands.append((len(cands), key, top, s, score(s, top == "", name_words)))
    city = re.sub(r",.*$", "", seat_name or "")
    for para in seat_intro.split("\n"):
        if len(para.strip()) >= 60:
            for s in split_sentences(clean(para.strip())):
                m = re.match(r"(It|The city) (?=[a-z])", s) if city else None
                if m:
                    s = city + s[len(m.group(1)):]   # keeps the space before the verb   # "It is ... Music City" -> "Nashville is ..." (noted in the credit line)
                cands.append((len(cands), "seat", SEAT, s, score(s, False, name_words) - 1))
    out = pick(cands, floor=3)
    if sum(map(len, out.values())) < 3:   # thin article: accept plainer sentences rather than show almost nothing
        out = pick(cands, floor=0)
    return out


SEAT = "@seat"


def pick(cands: list, floor: float) -> dict[str, list[str]]:
    """Best sentences per labeled section; a sentence starting "It ..." brings the one before it.

    "Known for" is chosen first, from the whole article, and its sentences are not reused in the
    other sections. The opening paragraph only ever feeds "Known for".
    """
    out, used, founding_used = {}, set(), False

    def eligible_known(c):
        _, key, top, s, _ = c
        # Founding dates and namesakes are in the facts row; "It ..." sentences need context.
        if NOT_KNOWN.search(s) or FOUNDING.search(s) or re.search(r"named (for|after|in hono)", s) or (DANGLING.match(s) and not s.startswith("Its county seat")) or CONTEXT.search(s):
            return False
        return known_strength(s) > 0

    for key, _, _ in SECTIONS:
        if key == "known":
            mine = [c for c in cands if eligible_known(c)]
            if any(known_strength(c[3]) == 6 for c in mine):
                mine = [c for c in mine if known_strength(c[3]) == 6]   # weak hints only when nothing stronger exists
            county_has_own = any(c[2] != SEAT for c in mine)
        else:
            mine = [c for c in cands if c[0] not in used and (c[1] == key and c[2] != ""
                    # the opening's founding / namesake sentence can serve as History
                    or key == "history" and c[2] == "" and (FOUNDING.search(c[3]) or re.search(r"named (for|after|in hono)", c[3])))]
        if key == "known":   # how strong the sign of distinction is comes first, then the usual score
            mine.sort(key=lambda c: (-known_strength(c[3]), c[2] == SEAT, -c[4]))
        else:
            mine.sort(key=lambda c: -c[4])
        chosen, chars = [], 0
        for i, _, _, s, v in mine:
            if (v < floor and key != "known") or v == -99 or len(chosen) >= PER_SECTION or chars + len(s) > SECTION_CHARS or UNINTRODUCED.match(s):
                continue
            if key == "known" and cands[i][2] == SEAT and county_has_own and any(cands[j][2] == SEAT for j in chosen):
                continue   # one sentence from the seat's article when the county's has its own
            if any(similar(s, cands[j][3]) for j in chosen):
                continue   # some articles repeat a sentence almost word for word
            if FOUNDING.search(s):
                if founding_used or (floor > 0 and len(s) < 100):   # a bare founding date is already in the facts row
                    continue
                founding_used = True
            chosen.append(i); chars += len(s)
        keep = set(chosen)
        for i in sorted(chosen):
            if key != "known" and DANGLING.match(cands[i][3]) and (i - 1) not in keep:
                prev = cands[i - 1] if i > 0 else None
                if prev and prev[2] == cands[i][2] and prev[4] > -99 and prev[0] not in used and len(keep) <= PER_SECTION:
                    keep.add(i - 1)
                else:
                    keep.discard(i)
        if keep:
            out[key] = [cands[i][3] for i in sorted(keep)]
            used |= keep
    return out


def similar(a: str, b: str) -> bool:
    """True when two sentences share most of their words (Hardin TN states the Shiloh fact twice)."""
    wa, wb = set(re.findall(r"\w+", a.lower())), set(re.findall(r"\w+", b.lower()))
    return len(wa & wb) / max(1, min(len(wa), len(wb))) > 0.7


def namesake_from_text(extract: str) -> str | None:
    """'named in honor of General William Moore' -> 'General William Moore' (when Wikidata has none)."""
    m = NAMED.search(extract)
    return m.group(1).strip(" ,") if m else None


# ---------- pipeline stage ----------

def load(engine: Engine, states: list[str]) -> None:
    """Fetch (cached) and write web/data/bios.json for the given states, merged with what's there.

    Each county: {title, sections: {known, history, economy, land}, facts: {pop, pop_change,
    seat, founded, named, towns}}. Facts come from structured sources so every card has them.
    """
    with engine.connect() as conn:
        rows = conn.execute(text("""SELECT c.geoid, m.pop_2025, m.pop_change_pct FROM counties c
            LEFT JOIN county_metrics m USING (geoid) WHERE c.state_abbr = ANY(:s) ORDER BY c.geoid"""), {"s": states}).all()
    geoids = [r[0] for r in rows]
    index = download_index()
    missing = [g for g in geoids if g not in index]
    if missing:
        log.warning("No Wikipedia article found for %d counties: %s", len(missing), missing[:20])
    download_articles(geoids, index)
    facts = download_facts()
    seat_index, intros = download_seat_intros()
    intros = fetch_seat_intros([seat_index.get(g) for g in geoids if seat_index.get(g) != index.get(g, "").replace("_", " ")], intros)
    towns = places.largest_towns()
    out = json.loads(OUT.read_text()) if OUT.exists() else {}
    for g, pop, change in rows:
        f = ARTICLES / f"{g}.json"
        a = json.loads(f.read_text()) if f.exists() else {"title": None, "extract": ""}
        wd = facts.get(g, {})
        seat_title = seat_index.get(g)
        if seat_title == (a["title"] or ""):
            seat_title = None   # independent cities: the county article is the city article
        seat_intro = intros.get(seat_title, "") if seat_title else ""
        independent_city = a["title"] and not re.search(r"County|Parish|Planning Region|Borough", a["title"])
        out[g] = {
            "title": a["title"],
            "sections": (secs := bio(a["title"] or "", a["extract"], seat_intro, seat_title or "")),
            # credited only when a sentence actually came from the seat's article
            "seat_title": seat_title if any(x not in clean(a["extract"]) for x in secs.get("known", [])) else None,
            "facts": {
                "pop": int(pop) if pop is not None else None,
                "pop_change": round(change, 1) if change is not None else None,
                "seat": wd.get("seat") or SEAT_OVERRIDE.get(g) or ("Independent city" if independent_city else None),
                "founded": wd.get("founded"),
                "named": wd.get("named") or namesake_from_text(a["extract"]),
                "towns": towns.get(g, []),
            },
        }
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":"), sort_keys=True))
    mine = [out[g] for g in geoids]
    n_sent = sorted(sum(map(len, b["sections"].values())) for b in mine)
    have = {k: sum(b["facts"][k] not in (None, []) for b in mine) for k in ("pop", "seat", "founded", "named", "towns")}
    log.info("Wrote %s: %d counties; sentences per bio min %d, median %d; facts present %s",
             OUT, len(mine), n_sent[0], n_sent[len(n_sent) // 2], have)
