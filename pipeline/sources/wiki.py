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

log = logging.getLogger(__name__)

DIR = RAW_DIR / "wiki"
INDEX = DIR / "fips_articles.json"
ARTICLES = DIR / "articles"
OUT = RAW_DIR.parent.parent / "web" / "data" / "bios.json"
UA = {"User-Agent": "Countywise-data-pipeline/0.1 (open-data county map; low request rate)"}
SPARQL = "https://query.wikidata.org/sparql"
API = "https://en.wikipedia.org/w/api.php"
WIKI = "https://en.wikipedia.org/wiki/"

MAX_SENTENCES = 6
MAX_CHARS = 950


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

KEEP = re.compile(r"^(History|Economy|Geography|Tourism|Attractions|Tourist attractions|Points of interest|Culture|Arts"
                  r"|Arts and culture|Recreation|Parks and recreation|Landmarks|In popular culture|Natural features"
                  r"|National protected areas|Protected areas?|Etymology|Name|Industry|Agriculture)\b", re.I)
BOILER = re.compile(
    r"as of the \d{4} (census|estimate)|population was|statistical area|total area|according to the (u\.s\. )?census"
    r"|square miles|inhabitants per|adjacent count|is (a|the) (county|parish|borough|independent city|planning region|consolidated)"
    r"|is one of \d+ counties|^(the )?(county|parish) (is|was) (bordered|located)|\bzip code|area code", re.I)
GOOD = re.compile(
    r"known (for|as)|famous|home to|best[- ]known|nicknamed|named (for|after|in honor)|largest|oldest|first|only\b|most visited"
    r"|birthplace|national (park|forest|monument|wildlife|seashore|lakeshore|recreation)|state park|festival|distill|brew|winer"
    r"|resort|touris|attraction|industr|mining|coal|timber|lumber|ranch|cattle|farm|agricultur|manufactur|universit|college"
    r"|lake|river|mountain|canyon|island|coast|bay\b|battle|civil war|revolution|historic|settl|founded|railroad|port\b|oil|gas\b", re.I)
DANGLING = re.compile(r"^(It|Its|This|These|Those|They|Their|He|She|His|Her|However|In addition|Additionally|Also|The following|There|Today|Later|Such)\b")
# "Hull would be honored ..." names someone introduced earlier in the article.
UNINTRODUCED = re.compile(r"^[A-Z][a-z]+ (would|had|later|then)\b")
FOUNDING = re.compile(r"\b(created|formed|established|organized|erected)\b.*\b1[6-9]\d\d\b|\b1[6-9]\d\d\b.*\b(created|formed|established|organized)\b", re.I)
ABBREV = re.compile(r"\b(U\.S|St|Mt|Ft|Jr|Sr|Dr|Inc|Co|No|Gen|Col|Lt|Capt|Rev|Gov|Sen|Rep|vs|ca|Pres|Hon|Bros|[A-Z])\.")
STOP = {"The", "A", "An", "In", "On", "At", "Of", "And", "U.S.", "County", "Parish", "January", "February", "March", "April",
        "May", "June", "July", "August", "September", "October", "November", "December"}


def clean(s: str) -> str:
    """Drop pronunciations, foreign-name glosses and metric conversions; tidy spaces."""
    s = re.sub(r"\s*\((?:[^()]*?[ɐ-ʯˈˌ][^()]*|\s*(listen|pronounced)[^()]*)\)", "", s)
    s = re.sub(r"\s*\((French|Spanish|German|Dutch|Cherokee|Navajo|Lakota|Hawaiian|Ojibwe|[A-Z][a-z]+ language)\b[^()]*\)", "", s)
    s = re.sub(r"\s*\(\s*[\d,.]+\s?(km2|km²|km|m|ha|°C|kg|mm|cm)\)", "", s)
    s = re.sub(r"\(\s*\)", "", s)
    return re.sub(r"\s+", " ", s).strip()


def sections(extract: str):
    """Yield (top-level section name, paragraph) pairs; the opening is section ''. """
    top = ""
    for block in re.split(r"\n(?==+ )", extract):
        m = re.match(r"(=+) ?(.+?) ?=+\n?", block)
        if m:
            if len(m.group(1)) == 2:
                top = m.group(2)
            elif not KEEP.match(top) or re.search(r"adjacent|highway|road|communit|demograph", m.group(2), re.I):
                continue
            block = block[m.end():]
        if top and not KEEP.match(top):
            continue
        for para in block.split("\n"):
            para = para.strip()
            if len(para) >= 60 and para.endswith((".", '."', ".)")) and not para.endswith(":"):
                yield top, para


def split_sentences(para: str) -> list[str]:
    """Sentence split that leaves 'U.S. state', 'St. Louis' and initials alone."""
    protected = ABBREV.sub(lambda m: m.group(0).replace(".", "\x00"), para)
    parts = re.split(r"(?<=[.!?])[\"']?\s+(?=[A-Z\"'(])", protected)
    return [p.replace("\x00", ".").strip() for p in parts if p.strip()]


def score(s: str, section: str, name_words: set[str]) -> float:
    """How much a sentence says about this particular place."""
    if BOILER.search(s) or s.endswith(":") or len(s) < 25:
        return -99
    words = re.findall(r"(?<!^)(?<![.!?] )\b[A-Z][a-zA-Z'\-]+", s)
    proper = {w for w in words if w not in STOP and w not in name_words}
    v = min(len(proper), 5) * 1.5
    v += 3 * min(len(GOOD.findall(s)), 2)
    v += 3 if re.search(r"named (for|after|in honor)", s) else 0   # the name's origin is a real identifier
    v += 2 if section == "" else 0
    v -= 4 if len(s) > 320 else 0
    v -= 2 if len(re.findall(r"\d[\d,.]*", s)) > 3 else 0
    v -= 3 if DANGLING.match(s) else 0
    return v


def bio(title: str, extract: str) -> str:
    """4-6 of the article's most place-specific sentences, in article order."""
    name_words = set(re.findall(r"[A-Z][a-z]+", title))
    cands = []
    for section, para in sections(extract):
        for s in split_sentences(clean(para)):
            cands.append((len(cands), section, s, score(s, section, name_words)))
    chosen = pick(cands, floor=3)
    if len(chosen) < 3:   # thin article: accept plainer sentences rather than show almost nothing
        chosen = pick(cands, floor=0, cap=4)
    return " ".join(cands[i][2] for i in sorted(chosen))


def pick(cands: list, floor: float, cap: int = 2) -> set[int]:
    """Best-scoring sentences within the limits; a sentence starting "It ..." brings the one before it."""
    chosen, per_section, chars = [], {}, 0
    for i, section, s, v in sorted(cands, key=lambda c: -c[3]):
        if v < floor or len(chosen) >= MAX_SENTENCES or chars + len(s) > MAX_CHARS:
            continue
        if per_section.get(section, 0) >= (3 if section == "" else cap):
            continue
        if UNINTRODUCED.match(s) or FOUNDING.search(s) and any(FOUNDING.search(cands[j][2]) for j in chosen):
            continue   # one founding sentence is enough
        chosen.append(i); per_section[section] = per_section.get(section, 0) + 1; chars += len(s)
    # A sentence starting "It ..." or "However ..." needs the one before it (same section, not
    # boilerplate); otherwise it is dropped.
    keep = set(chosen)
    for i in sorted(chosen):
        if DANGLING.match(cands[i][2]) and (i - 1) not in keep:
            prev = cands[i - 1] if i > 0 else None
            if prev and prev[1] == cands[i][1] and prev[3] > -99 and len(keep) < 7:
                keep.add(i - 1)
            else:
                keep.discard(i)
    return keep


# ---------- pipeline stage ----------

def load(engine: Engine, states: list[str]) -> None:
    """Fetch (cached) and write web/data/bios.json for the given states, merged with what's there."""
    with engine.connect() as conn:
        geoids = [r[0] for r in conn.execute(text("SELECT geoid FROM counties WHERE state_abbr = ANY(:s) ORDER BY geoid"), {"s": states})]
    index = download_index()
    missing = [g for g in geoids if g not in index]
    if missing:
        log.warning("No Wikipedia article found for %d counties: %s", len(missing), missing[:20])
    download_articles(geoids, index)
    out = json.loads(OUT.read_text()) if OUT.exists() else {}
    for g in geoids:
        f = ARTICLES / f"{g}.json"
        if f.exists():
            a = json.loads(f.read_text())
            out[g] = {"text": bio(a["title"], a["extract"]), "title": a["title"]}
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":"), sort_keys=True))
    sizes = [len(split_sentences(v["text"])) for g, v in out.items() if g in set(geoids)]
    log.info("Wrote %s: %d counties; sentences per bio min %d, median %d; %d under 2",
             OUT, len(out), min(sizes), sorted(sizes)[len(sizes) // 2], sum(s < 2 for s in sizes))
