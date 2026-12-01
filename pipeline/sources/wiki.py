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
OUT = RAW_DIR.parent.parent / "web" / "data" / "bios.json"
UA = {"User-Agent": "Countywise-data-pipeline/0.1 (open-data county map; low request rate)"}
SPARQL = "https://query.wikidata.org/sparql"
API = "https://en.wikipedia.org/w/api.php"
WIKI = "https://en.wikipedia.org/wiki/"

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

# Every bio has the same labeled sections, filled from these article sections (the opening goes
# to "Known for"). A section with nothing worth showing is left out.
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
    r"|is one of \d+ counties|^(the )?(county|parish) (is|was) (bordered|located)|\bzip code|area code|county seat is", re.I)
GOOD = re.compile(
    r"known (for|as)|famous|home to|best[- ]known|nicknamed|named (for|after|in honor)|largest|oldest|first|only\b|most visited"
    r"|birthplace|national (park|forest|monument|wildlife|seashore|lakeshore|recreation)|state park|festival|distill|brew|winer"
    r"|resort|touris|attraction|industr|mining|coal|timber|lumber|ranch|cattle|farm|agricultur|manufactur|universit|college"
    r"|lake|river|mountain|canyon|island|coast|bay\b|battle|civil war|revolution|historic|settl|founded|railroad|port\b|oil|gas\b", re.I)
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
    if BOILER.search(s) or s.endswith(":") or len(s) < 25:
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


def bio(title: str, extract: str) -> dict[str, list[str]]:
    """Up to 2 of the article's most place-specific sentences per labeled section, in article order."""
    name_words = set(re.findall(r"[A-Z][a-z]+", title))
    cands = []   # (index, labeled key, article section, sentence, score)
    for key, top, para in sections(extract):
        for s in split_sentences(clean(para)):
            cands.append((len(cands), key, top, s, score(s, top == "", name_words)))
    out = pick(cands, floor=3)
    if sum(map(len, out.values())) < 3:   # thin article: accept plainer sentences rather than show almost nothing
        out = pick(cands, floor=0)
    return out


def pick(cands: list, floor: float) -> dict[str, list[str]]:
    """Best sentences per labeled section; a sentence starting "It ..." brings the one before it."""
    out, founding_used = {}, False
    for key, _, _ in SECTIONS:
        mine = sorted((c for c in cands if c[1] == key), key=lambda c: -c[4])
        chosen, chars = [], 0
        for i, _, _, s, v in mine:
            if v < floor or len(chosen) >= PER_SECTION or chars + len(s) > SECTION_CHARS or UNINTRODUCED.match(s):
                continue
            if FOUNDING.search(s):
                if founding_used or (floor > 0 and len(s) < 100):   # a bare founding date is already in the facts row
                    continue
                founding_used = True
            chosen.append(i); chars += len(s)
        keep = set(chosen)
        for i in sorted(chosen):
            if DANGLING.match(cands[i][3]) and (i - 1) not in keep:
                prev = cands[i - 1] if i > 0 else None
                if prev and prev[2] == cands[i][2] and prev[4] > -99 and len(keep) <= PER_SECTION:
                    keep.add(i - 1)
                else:
                    keep.discard(i)
        if keep:
            out[key] = [cands[i][3] for i in sorted(keep)]
    return out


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
    towns = places.largest_towns()
    out = json.loads(OUT.read_text()) if OUT.exists() else {}
    for g, pop, change in rows:
        f = ARTICLES / f"{g}.json"
        a = json.loads(f.read_text()) if f.exists() else {"title": None, "extract": ""}
        wd = facts.get(g, {})
        independent_city = a["title"] and not re.search(r"County|Parish|Planning Region|Borough", a["title"])
        out[g] = {
            "title": a["title"],
            "sections": bio(a["title"] or "", a["extract"]),
            "facts": {
                "pop": int(pop) if pop is not None else None,
                "pop_change": round(change, 1) if change is not None else None,
                "seat": wd.get("seat") or ("Independent city" if independent_city else None),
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
