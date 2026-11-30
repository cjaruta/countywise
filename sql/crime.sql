-- County violent and property crime rates from FBI Return A (pipeline/sources/fbi.py).
--
-- Inputs (loaded by fbi.py):
--   fbi_reta          one row per agency: offense totals and months reported
--   fbi_reta_pop      agency population per FBI county code (up to 3 counties)
--   fbi_agency_points agency locations from the CDE API
--
-- Rate = offenses / population of reporting agencies * 100,000.
-- An agency "reports" if it sent 6+ months (counts scaled up to 12 months), or
-- if it is covered by an agency that did (its crimes are in that agency's counts).
-- Coverage = reporting population / all agency population in the county.
-- Counties under 50% coverage get no rate: too much of the county is unknown.
-- Years 2022-2025 are pooled: offenses and covered population are summed over
-- the years, so the rate is per person per year, and coverage is over person-years.

-- 1) FBI county code -> FIPS. Place each agency in the county it sits in, then
--    take the most common answer for each (state, FBI code).
DROP TABLE IF EXISTS fbi_agency_county;
CREATE TABLE fbi_agency_county AS
SELECT a.ori, c.geoid
FROM fbi_agency_points a
JOIN (SELECT DISTINCT ori, state FROM fbi_reta) r USING (ori)
JOIN counties c ON c.state_abbr = r.state
               AND ST_Intersects(c.geom, ST_SetSRID(ST_MakePoint(a.lon, a.lat), 4326));

DROP TABLE IF EXISTS fbi_code_fips;
CREATE TABLE fbi_code_fips AS
WITH votes AS (
    SELECT r.state, r.code, ac.geoid, count(*) AS n,
           row_number() OVER (PARTITION BY r.state, r.code ORDER BY count(*) DESC, ac.geoid) AS rk
    FROM (SELECT DISTINCT ori, state, code FROM fbi_reta) r
    JOIN fbi_agency_county ac USING (ori)
    GROUP BY r.state, r.code, ac.geoid
)
SELECT state, code, geoid, n FROM votes WHERE rk = 1;

-- 2) Aggregate to counties.
DELETE FROM raw_values WHERE metric IN ('violent_per_100k', 'property_per_100k', 'crime_coverage_pct');

WITH rep AS (
    -- State police (agency_count 0, or subgroup E) patrol whole states; their
    -- crimes can't be pinned to a county, so they are left out entirely.
    SELECT r.year, r.ori, r.state, r.code,
           (r.months >= 6 OR (r.covered_by IS NOT NULL AND cb.months >= 6)) AS reporting,
           CASE WHEN r.months >= 6 THEN 12.0 / r.months ELSE 0 END AS scale,
           r.violent, r.property
    FROM fbi_reta r
    LEFT JOIN fbi_reta cb ON cb.ori = r.covered_by AND cb.year = r.year
    WHERE r.agency_count <> '0' AND r.group_code NOT LIKE '_E'
),
home AS (
    -- Each agency's home county. Connecticut: by location (its FBI counties no
    -- longer exist). Elsewhere: by the FBI code in its ORI.
    SELECT rep.year, rep.ori,
           COALESCE(CASE WHEN rep.state = 'CT' THEN ac.geoid END, m.geoid) AS geoid
    FROM rep
    LEFT JOIN fbi_code_fips m ON m.state = rep.state AND m.code = rep.code
    LEFT JOIN fbi_agency_county ac USING (ori)
),
pp AS (
    -- Population pieces placed in counties.
    SELECT p.year, p.ori, rep.reporting,
           CASE WHEN rep.state = 'CT' THEN h.geoid ELSE COALESCE(m.geoid, h.geoid) END AS geoid,
           p.pop
    FROM fbi_reta_pop p
    JOIN rep USING (year, ori)
    JOIN home h USING (year, ori)
    LEFT JOIN fbi_code_fips m ON m.state = rep.state AND m.code = p.code
),
agency_pop AS (SELECT year, ori, sum(pop) AS total FROM pp GROUP BY year, ori),
offenses AS (
    -- Split each agency's crimes across its counties by population share.
    -- Agencies with no population of their own (tribal, campus, airport, park,
    -- transit police) are left out: their crimes would be counted while the
    -- people they serve are not, which inflated tribal counties (Gila AZ 3,300
    -- per 100k). Rates therefore cover crimes reported to city and county police.
    SELECT pp.year, pp.geoid, rep.violent * rep.scale * pp.pop / ap.total AS v,
                     rep.property * rep.scale * pp.pop / ap.total AS p
    FROM pp JOIN rep USING (year, ori) JOIN agency_pop ap USING (year, ori)
    WHERE rep.scale > 0
),
cov AS (
    SELECT year, geoid, sum(pop) AS total_pop, coalesce(sum(pop) FILTER (WHERE reporting), 0) AS covered_pop
    FROM pp WHERE geoid IS NOT NULL GROUP BY year, geoid
),
tot AS (SELECT year, geoid, sum(v) AS v, sum(p) AS p FROM offenses WHERE geoid IS NOT NULL GROUP BY year, geoid),
county_year AS (
    SELECT cov.year, cov.geoid, cov.covered_pop, cov.total_pop,
           100.0 * cov.covered_pop / NULLIF(cov.total_pop, 0) AS coverage,
           coalesce(tot.v, 0) AS v, coalesce(tot.p, 0) AS p
    FROM cov LEFT JOIN tot USING (year, geoid)
),
county AS (
    -- Pool only the years in which the county itself had 50%+ coverage, so an extra
    -- year can add a rate but a poorly reported year can never take one away.
    -- Coverage shown = the best single year's coverage. Under 1,000 covered person-years
    -- (Loving County TX has 52 residents) a few incidents swing the rate wildly: no rate.
    SELECT geoid, max(coverage) AS coverage,
           count(*) FILTER (WHERE coverage >= 50) AS good_years,
           sum(v) FILTER (WHERE coverage >= 50) AS v, sum(p) FILTER (WHERE coverage >= 50) AS p,
           sum(covered_pop) FILTER (WHERE coverage >= 50) AS covered_pop
    FROM county_year GROUP BY geoid
)
INSERT INTO raw_values (geoid, metric, value)
SELECT geoid, 'crime_coverage_pct', coverage FROM county
UNION ALL
SELECT geoid, 'violent_per_100k', CASE WHEN covered_pop >= 1000 THEN v / covered_pop * 100000 END FROM county
UNION ALL
SELECT geoid, 'property_per_100k', CASE WHEN covered_pop >= 1000 THEN p / covered_pop * 100000 END FROM county;
