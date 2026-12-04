# Countywise

**Find where you'd thrive, county by county.**

Countywise scores all 3,109 counties in the lower 48 U.S. states on what matters to you and shows the result on an interactive map. Cost of living, rent, jobs, climate and comfort, safety, healthcare, internet, drive time to cities, schools and families, land, water and public land are all covered: 34 criteria built from about 80 measures. Start from a profile (Balanced everyday living, Family home, Remote worker, Retirement, Homestead, Off-grid homestead, ...), describe what you want in plain words, or set every weight and filter yourself. Everything is built from free, public data, and every number links back to its source.

Formerly Homestead Scout: it started as a homesteading tool, and homesteading remains one of its profiles.

**Live site: https://cjaruta.github.io/homestead-scout/**

Covers the lower 48 states.

![Map of the counties that match a plain-English search, colored by match score, with the priorities panel](assets/map.png)

## What you can do
- **Weigh what matters.** Set each criterion to Off, Low, Med, High or Require. Require also makes it a filter (for example "homes under $300,000" or "within an hour of a 1M+ metro").
- **Describe it in words.** For example "a small town near a lake in the Southeast, under $250k, low crime, fast internet". The search shows exactly what it understood and what it didn't.
- **See why a county scores what it does.** Each criterion's weight, its 0-100 score, the points it adds or takes away, the real numbers behind it, the U.S. median and the source. Expand the card to read every measure for the county.
- **Compare counties side by side.** Add up to 4 counties with the Compare button on a county card (or the + in the Results list) and open the Compare tab: one column per county, every criterion with its real values, the best in each row highlighted, and a "show only differences" switch.
- **Share what you found.** The link button in the top bar copies a link that carries your priorities, filters and compared counties (it lives in the address, so nothing is stored on a server). Whoever opens it sees your view, with a one-click way back to their own settings.
- **Compare states.** Population, taxes, home prices, politics and land, with the best-matching counties in each state.

![Compare tab: four counties side by side, best value highlighted in each row](assets/compare.png)

![Expanded county card: how each criterion matches, and every measure with U.S. median and percentile](assets/county-card.png)

![State overview card in dark mode](assets/state-card.png)

## How it works

```mermaid
flowchart LR
  A["Public sources<br/>(Census, USDA, NOAA, PRISM, FCC,<br/>EPA, FBI, BLS, HUD, Zillow, ...)"] -->|download once, cache| B["data/raw/"]
  B --> C["Python loaders<br/>pipeline/sources/*.py"]
  C -->|one value per county| D[("PostGIS<br/>raw_values")]
  D -->|"sql/metrics.sql<br/>sql/percentiles.sql"| E[("county_metrics<br/>+ percentiles")]
  E --> F["make check<br/>(sanity and accuracy tests)"]
  E -->|export| G["web/data<br/>metrics.json + PMTiles"]
  G --> H["Browser: MapLibre map,<br/>scoring with your weights"]
```

- **Pipeline (Python + SQL):** each source has a loader that turns its data into one number per county. Rasters such as climate grids are averaged over each county's area; points such as hospitals are routed by road; tables are joined on the 5-digit county FIPS code. Values land in PostGIS, and SQL builds the metrics table and each metric's national percentile.
- **Two sources where possible:** independent sources are blended (rent: Census + HUD; unemployment: BLS + Census; internet: FCC availability + subscriptions; air: satellite + CDC/EPA). Otherwise one fills the other's gaps (home values: Zillow, else Census x FHFA growth).
- **Scoring in the browser:** the site is static (no server). It loads every county's numbers once and scores them as you change weights, so the map updates instantly. County shapes are PMTiles vector tiles built with tippecanoe.

## Run it locally
Requires Docker and [uv](https://docs.astral.sh/uv/).

Free API keys go in `.env` (see `.env.example`): `ORS_API_KEY` (openrouteservice, drive times), `DATA_GOV_API_KEY` (FBI agency locations), `BLS_API_KEY` (county unemployment), `NASS_API_KEY` (USDA Quick Stats, farmland value trend). Two inputs are downloaded by hand because their sites refuse scripts. The FCC county broadband summary from https://broadbandmap.fcc.gov/data-download (Fixed Broadband, Summary by Geography, the `bdc_us_fixed_broadband_summary_by_geography_*.zip`) saved into `data/raw/fcc/`; without it, internet access uses subscriptions only. The satellite PM2.5 annual files for 2022-2024 from https://www.satpm.org/v6-gl-03 (North America, 0.01 degree, `V6GL03.CNNPM25.NA.YYYY01-YYYY12.nc`) saved into `data/raw/acag/`; without them, clean air uses County Health Rankings only. And the county Zillow Home Value Index CSV from https://www.zillow.com/research/data/ (Home Values, "ZHVI All Homes (SFR, Condo/Co-op) Time Series, Smoothed, Seasonally Adjusted", Geography: County) saved into `data/raw/zillow/`. Without it, home values fall back to ACS x FHFA price growth.
```
make db-up
make pipeline STATES=ALL     # first run downloads ~10 GB and takes ~1 hour; later runs ~5 min
make check
make serve                   # http://localhost:8000
```

## Sources

| Criterion | Source | Vintage | Resolution | License |
|---|---|---|---|---|
| County boundaries | [Census cartographic boundary files](https://www2.census.gov/geo/tiger/GENZ2025/shp/) | 2025 (2020 for Connecticut crosswalk) | 1:500,000 | Public domain |
| 1 Solar | NSRDB PSM v3 multi-year GHI, via [Internet Archive copy](https://web.archive.org/web/20201017065555/https://www.nrel.gov/gis/assets/data/nsrdbv3_ghi.zip) of NREL's file; cite Sengupta et al. 2018 | 1998-2016 average | ~4 km | U.S. Government work |
| 1 Solar (cross-check) | [NASA POWER](https://power.larc.nasa.gov/) climatology | 2001-2025 | 1 degree | Public |
| 2 Growing season | [gridMET](https://www.climatologylab.org/gridmet.html) daily minimum temperature (Abatzoglou 2013) | 1991-2020 | ~4 km | CC0 |
| Climate validation (frost, rain, July high, January low) | [NOAA U.S. Climate Normals](https://www.ncei.noaa.gov/data/normals-annualseasonal/1991-2020/), annual/seasonal and [monthly](https://www.ncei.noaa.gov/data/normals-monthly/1991-2020/) | 1991-2020 | stations | Public domain |
| 3 Rainfall | [PRISM](https://prism.oregonstate.edu) 30-year normals, PRISM Group, Oregon State University, accessed Nov 2026 | 1991-2020 | 800 m | Free with attribution |
| Summer heat, mugginess, winter cold | [PRISM](https://prism.oregonstate.edu) monthly normals: July mean high (tmax), July mean dew point (tdmean), January mean low (tmin), accessed Nov 2026 | 1991-2020 | 800 m | Free with attribution |
| 4 Soil | [USDA NRCS SSURGO via Soil Data Access](https://sdmdataaccess.sc.egov.usda.gov/): county acreage tables, plus 400 sampled map points per county where the tables cover under half the land (96 counties; checked within 2 points of the tables on 25 counties) | current | county acreage / sampled map | Public domain |
| 5 Terrain | [USGS 3DEP](https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer) elevation | current | 60 m (resampled) | Public domain |
| 6, 8, 11 Population | [Census Population Estimates](https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/) | 2020-2025 | county | Public domain |
| 6 Rural-urban code | [USDA ERS Rural-Urban Continuum Codes](https://www.ers.usda.gov/data-products/rural-urban-continuum-codes) | 2023 | county | Public domain |
| 7 Towns | [Census urban areas](https://www2.census.gov/geo/tiger/GENZ2020/shp/) and [2020 urban area list](https://www2.census.gov/geo/docs/reference/ua/); [centers of population](https://www2.census.gov/geo/docs/reference/cenpop2020/county/) | 2020 | polygons | Public domain |
| Home values (current) | Home values: [Zillow ZHVI](https://www.zillow.com/research/data/) (Zillow Home Value Index, county, all homes, middle tier, smoothed, seasonally adjusted; data from Zillow, free for public use with attribution; downloaded by hand into `data/raw/zillow/`). Where Zillow has no county: ACS 2020-2024 median x [FHFA House Price Index for counties](https://www.fhfa.gov/data/hpi/datasets?tab=additional-data) growth to 2025 (public domain) | ZHVI latest month; FHFA 2025 | county | Zillow: free with attribution; FHFA: public domain |
| 9 Home value | [American Community Survey 5-year, table B25077](https://www2.census.gov/programs-surveys/acs/summary_file/2024/table-based-SF/) | 2020-2024 | county | Public domain |
| 9, 11 Farmland value, small farms | [USDA NASS Census of Agriculture](https://www.nass.usda.gov/datasets) | 2022 | county | Public domain |
| 9 Farmland value brought forward (state growth since 2022) | [USDA NASS Quick Stats](https://quickstats.nass.usda.gov/api), Land Values survey, "AG LAND, INCL BUILDINGS - ASSET VALUE, $ / ACRE" | 2022-2026 | state | Public domain |
| 10 Hazards | [FEMA National Risk Index](https://www.fema.gov/about/openfema/data-sets/national-risk-index-data) v1.20 | Dec 2025 | county | Public domain |
| 12 Income tax | Static table in `sql/income_tax.sql` | 2026 | state | n/a |
| Air quality, satellite PM2.5 (2022-2024 mean) | [WashU ACAG SatPM2.5 V6.GL.03](https://www.satpm.org/v6-gl-03) (Shen et al. 2024; North America annual files, downloaded by hand) | 2022-2024 | ~1 km | CC BY 4.0 |
| Broadband availability (homes with 100/20 Mbps by wire or fixed wireless; fiber) | [FCC National Broadband Map](https://broadbandmap.fcc.gov/data-download), Fixed Broadband Summary by Geography (downloaded by hand) | June 2026 data, released Nov 2026 | county (homes) | U.S. government data |
| Drive time to the nearest hospital with emergency care | Hospitals: FEMA [Hospitals RAPT](https://services.arcgis.com/XG15cJAlne2vxtgt/arcgis/rest/services/Hospitals_RAPT/FeatureServer) layer (from DHS HIFLD; open general acute care and critical access, validated to 2025); routes: [openrouteservice](https://openrouteservice.org/) | 2025 | hospital points | U.S. government data; ORS terms, OSM ODbL |
| Drinking water (people on systems with health-based violations, 2023-2025) | [EPA ECHO Safe Drinking Water Act downloads](https://echo.epa.gov/tools/data-downloads) (SDWIS, latest quarter) | 2023-2025 | water system, split to counties served | Public domain |
| Internet, healthcare, air, water | [County Health Rankings & Roadmaps](https://www.countyhealthrankings.org/) 2025, University of Wisconsin Population Health Institute | 2025 release | county | Free with attribution |
| Public land (federal, state, local; open access) | [USGS PAD-US 4.1](https://doi.org/10.5066/P96WBCHS) Fee layer, via the [source.coop GeoParquet mirror](https://source.coop/cboettig/padus) (USGS's ScienceBase blocks scripted downloads); checked against CRS R42346 state federal shares | 2023-2025 | parcels, gridded at 150 m | Public domain |
| Rent, current (2-bedroom Fair Market Rent) | [HUD Fair Market Rents FY2026](https://www.huduser.gov/portal/datasets/fmr.html), read from HUD eGIS's [Fair Market Rents layer](https://hudgis-hud.opendata.arcgis.com/) (HUD's download page blocks scripts) | FY2026 (from Oct 2025) | metro area / nonmetro county | Public domain |
| Unemployment, current | [BLS Local Area Unemployment Statistics](https://www.bls.gov/lau/) via the Public Data API v2 (free key) | 2025 annual average | county | Public domain |
| Rent (B25064), unemployment (B23025) | [ACS 5-year summary files](https://www2.census.gov/programs-surveys/acs/summary_file/2024/table-based-SF/) | 2020-2024 | county | Public domain |
| Property tax, demographics, race/ethnicity (view only) | [ACS 5-year summary files](https://www2.census.gov/programs-surveys/acs/summary_file/2024/table-based-SF/) | 2020-2024 | county | Public domain |
| Drought | [U.S. Drought Monitor](https://droughtmonitor.unl.edu/), National Drought Mitigation Center / USDA / NOAA | 2001-2025 weekly | county | Public domain (credit NDMC) |
| Crime | [FBI Crime Data Explorer](https://cde.ucr.cjis.gov/) Return A master files (`master_files/reta/reta-2022.zip` to `reta-2025.zip`, pooled over each county's well-reported years); agency locations from the CDE API (free api.data.gov key) | 2022-2025 | police agency, summed to county | Public domain (U.S. government work) |
| Water (coast, Great Lakes) | [Census TIGER/Line coastline](https://www2.census.gov/geo/tiger/TIGER2025/COASTLINE/) | 2025 | lines | Public domain |
| Water (lakes) | [HydroLAKES v1.0](https://www.hydrosheds.org/products/hydrolakes) (Messager et al. 2016, HydroSHEDS), combined with Natural Earth 1:10m lakes | v1.0 | lakes of 10+ ha | CC-BY 4.0 / public domain |
| Water (rivers) | [Natural Earth](https://www.naturalearthdata.com/) 1:10m rivers | v5 | 1:10,000,000 | Public domain |
| Water share | Census county ALAND / AWATER | 2025 | county | Public domain |
| Where people live (weights for climate and air) | [Census 2020 block group centers of population](https://www2.census.gov/geo/docs/reference/cenpop2020/blkgrp/) | 2020 | ~237,000 block groups | Public domain |
| Drive time | [openrouteservice](https://openrouteservice.org/) on OpenStreetMap roads | current | county start point | ORS terms; OSM data ODbL |
| County overview: largest towns | Census Bureau [Vintage 2025 subcounty population estimates](https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/sub-est2025.csv) (incorporated places; New England towns) | 2025 | city/town | Public domain |
| County overview: seat, founding year, namesake | [Wikidata](https://www.wikidata.org/) properties P36, P571, P138 (namesake falls back to the article's "named for" sentence) | fetched Dec 2026 | county | CC0 |
| County bios (sentences selected, not rewritten) | [English Wikipedia](https://en.wikipedia.org/) county articles (and the county seat's opening section for "Known for") via the MediaWiki API; articles matched by FIPS code from [Wikidata](https://www.wikidata.org/) (property P882) | fetched Dec 2026 | county | Text CC BY-SA 4.0 (bios file `web/data/bios.json` is CC BY-SA 4.0); Wikidata CC0 |
| Basemap | [OpenFreeMap](https://openfreemap.org/), OpenMapTiles, OpenStreetMap contributors | current | vector tiles | ODbL / CC-BY |
| Satellite imagery (zoomed in) | [USGS The National Map imagery](https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer) (USDA NAIP) | refreshed 2024 | ~1 m | Public domain |
| State outlines | [Census cartographic boundary states](https://www2.census.gov/geo/tiger/GENZ2025/shp/) | 2025 | 1:500,000 | Public domain |
| State: biggest cities | [Census city and town population estimates](https://www2.census.gov/programs-surveys/popest/datasets/2020-2025/cities/totals/) | 2025 | incorporated places | Public domain |
| State: 2024 presidential vote | [MIT Election Data and Science Lab](https://doi.org/10.7910/DVN/42MVDX), U.S. President 1976-2024 | 2024 | state | CC0 |
| State: income and sales tax | Tax Foundation 2026 [income tax](https://taxfoundation.org/data/all/state/state-income-tax-rates-2026/) and [sales tax](https://taxfoundation.org/data/all/state/sales-tax-rates/) tables, hand-entered in `sql/state_facts.sql` | Jan 1, 2026 | state | Facts, cited |
| State: party control | [NCSL State Partisan Composition](https://www.ncsl.org/about-state-legislatures/state-partisan-composition), hand-entered | Oct 2026 | state | Facts, cited |
| State: party control from January 2027 | [NCSL 2026 election results](https://www.ncsl.org/news/details/2026-state-legislative-elections-the-results-and-what-they-mean), hand-entered flips; unofficial until certified | Nov 19, 2026 | state | Facts, cited |

## How accuracy is checked
`make check` (a few seconds) tests the real outputs on every run, including:
- Where-people-live climate against each county's own NOAA stations (July high 0.58 F median error vs 0.66 for whole-county averages; mountain counties 1.29 vs 1.41).
- Climate grids against NOAA station normals: rain within 2.5% (median), July high 0.6 F, January low 1.0 F, frost-free days about a week.
- Public land against Congressional Research Service state federal-land shares (14 states, within 5 points).
- Soil scores filled by map sampling against the full tabulation (25 counties, within 2 points).
- BLS vs Census unemployment agreement in large counties; drive times never shorter to a bigger city.
- Known counties (Phoenix hot, Duluth cold, Miami muggy, Sevier TN in the Smokies) and 254 realistic search sentences.

Where two independent sources exist they are blended (rent: ACS + HUD; unemployment: BLS + ACS; lakes: HydroLAKES + Natural Earth) or one fills the other's gaps (home values: Zillow, else ACS x FHFA growth).

## Limitations
- Climate and air are averaged where each county's people live (Census 2020 block groups); land measures (soil, terrain, public land) are whole-county. Either way, one number hides variation inside large counties.
- Percentile scores are relative to the counties loaded.
- Drive times use OpenStreetMap roads with no traffic, from each county's population center; rural times tend to run long.
- Home values: Zillow's file must be re-downloaded by hand to refresh; FHFA's county indexes are labeled developmental.
- Crime rates cover city and county police only; counties under 50% reporting in every year 2022-2025 have no rate.
- Broadband availability is what providers report to the FCC, which can overstate service; satellite is left out because it is reported nearly everywhere.
- County bios are sentences picked by a scoring rule from each Wikipedia article; for counties with short articles they can be one or two plain sentences, and they inherit any errors in the article.
- Soil scores for 96 counties (where USDA's county acreage table is empty or thin) are estimated from 400 sampled map points, about +/-2.5 points.

## How it was built
Built by Caden Aruta as a project for learning geospatial data work. AI coding tools helped write and refactor code; the product decisions, data choices and review are mine.

## License
Code: MIT (see `LICENSE`). Data belongs to its sources and keeps their terms (table above). The county bios are sentences from Wikipedia, so `web/data/bios.json` is CC BY-SA 4.0 and each bio links to its article. Several sources require attribution, which the site's About panel gives: Zillow (home values), WashU SatPM2.5 (CC BY 4.0), HydroLAKES (CC BY 4.0), County Health Rankings, PRISM, OpenStreetMap (ODbL) and openrouteservice.
