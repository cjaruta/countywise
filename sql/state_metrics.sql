-- State summaries for the state card, rolled up from county_metrics.
--
-- How each number is combined, and why:
-- * Counts and totals (people, land, counties on the coast) are summed.
-- * Shares of people (bachelor's, broadband, race, children) are averaged weighted by
--   population, which equals the statewide share when each county's share has the
--   same denominator.
-- * County medians (home value, income, age) can't be combined exactly; a
--   population-weighted average of them is a close stand-in, labeled "typical" in the UI.
-- * Climate and land (frost-free days, rain, sun, farmland value) are averaged weighted
--   by land area, so a big empty county counts for its size. Min and max show the range.
-- * Rural vs urban uses USDA Rural-Urban Continuum codes: 1-3 = metro counties,
--   4-9 = nonmetro (small towns and countryside).

DROP TABLE IF EXISTS state_metrics;
CREATE TABLE state_metrics AS
WITH c AS (
    SELECT co.state_abbr, m.*,
           -- population in April 2020, recovered from 2025 population and % change
           m.pop_2025 / (1 + m.pop_change_pct / 100) AS pop_2020
    FROM county_metrics m JOIN counties co USING (geoid)
),
w AS (   -- weighted average helper columns
    SELECT state_abbr,
        count(*)                                        AS n_counties,
        sum(pop_2025)                                   AS pop,
        sum(pop_2020)                                   AS pop_2020,
        sum(land_area_sqmi)                             AS land_sqmi,
        sum(pop_2025) FILTER (WHERE rucc_2023 >= 4)     AS pop_nonmetro,
        sum(land_area_sqmi) FILTER (WHERE rucc_2023 >= 4) AS land_nonmetro,
        sum(pop_2025) FILTER (WHERE rucc_2023 = 1)      AS pop_big_metro,
        sum(pop_2025) FILTER (WHERE drive_min_100k <= 60) AS pop_near_city,
        count(*) FILTER (WHERE on_ocean)                AS n_ocean,
        count(*) FILTER (WHERE on_great_lake)           AS n_great_lake,
        count(*) FILTER (WHERE has_lake)                AS n_lake,
        count(*) FILTER (WHERE has_river)               AS n_river,
        -- the current value (Zillow ZHVI, else ACS x FHFA growth), not the 2020-2024 ACS average
        sum(home_value_now * pop_2025) / sum(pop_2025) FILTER (WHERE home_value_now IS NOT NULL)  AS home_value,
        sum(median_income * pop_2025) / sum(pop_2025) FILTER (WHERE median_income IS NOT NULL)    AS median_income,
        sum(median_age * pop_2025) / sum(pop_2025) FILTER (WHERE median_age IS NOT NULL)          AS median_age,
        sum(pct_bachelors * pop_2025) / sum(pop_2025) FILTER (WHERE pct_bachelors IS NOT NULL)    AS pct_bachelors,
        sum(pct_broadband * pop_2025) / sum(pop_2025) FILTER (WHERE pct_broadband IS NOT NULL)    AS pct_broadband,
        sum(pct_with_children * pop_2025) / sum(pop_2025) FILTER (WHERE pct_with_children IS NOT NULL) AS pct_with_children,
        sum(pct_white * pop_2025) / sum(pop_2025) FILTER (WHERE pct_white IS NOT NULL)            AS pct_white,
        sum(pct_black * pop_2025) / sum(pop_2025) FILTER (WHERE pct_black IS NOT NULL)            AS pct_black,
        sum(pct_hispanic * pop_2025) / sum(pop_2025) FILTER (WHERE pct_hispanic IS NOT NULL)      AS pct_hispanic,
        sum(pct_asian * pop_2025) / sum(pop_2025) FILTER (WHERE pct_asian IS NOT NULL)            AS pct_asian,
        sum(property_tax_pct * pop_2025) / sum(pop_2025) FILTER (WHERE property_tax_pct IS NOT NULL) AS property_tax_pct,
        sum(violent_per_100k * pop_2025) / sum(pop_2025) FILTER (WHERE violent_per_100k IS NOT NULL) AS violent_per_100k,
        sum(frost_free_days * land_area_sqmi) / sum(land_area_sqmi) FILTER (WHERE frost_free_days IS NOT NULL) AS frost_free_days,
        min(frost_free_days) AS frost_free_min, max(frost_free_days) AS frost_free_max,
        sum(precip_in * land_area_sqmi) / sum(land_area_sqmi) FILTER (WHERE precip_in IS NOT NULL) AS precip_in,
        min(precip_in) AS precip_min, max(precip_in) AS precip_max,
        sum(ghi_annual * land_area_sqmi) / sum(land_area_sqmi) FILTER (WHERE ghi_annual IS NOT NULL) AS ghi_annual,
        -- current values (2022 x state growth); column name kept for the web app
        sum(farmland_value_now * land_area_sqmi) / sum(land_area_sqmi) FILTER (WHERE farmland_value_now IS NOT NULL) AS farmland_value_acre,
        -- shares of the whole state, so weight by county area (the shares are of county area)
        sum(pct_public_land * area_sqmi) / sum(area_sqmi) FILTER (WHERE pct_public_land IS NOT NULL)   AS pct_public_land,
        sum(pct_federal_land * area_sqmi) / sum(area_sqmi) FILTER (WHERE pct_federal_land IS NOT NULL) AS pct_federal_land
    FROM c GROUP BY state_abbr
)
SELECT w.state_abbr, s.name,
    w.n_counties, w.pop, w.land_sqmi,
    w.pop / w.land_sqmi                         AS density_per_sqmi,
    (w.pop / w.pop_2020 - 1) * 100              AS pop_change_pct,
    100.0 * coalesce(w.pop_nonmetro, 0) / w.pop         AS pct_pop_rural,
    100.0 * coalesce(w.land_nonmetro, 0) / w.land_sqmi  AS pct_land_rural,
    100.0 * coalesce(w.pop_big_metro, 0) / w.pop        AS pct_pop_big_metro,
    100.0 * coalesce(w.pop_near_city, 0) / w.pop        AS pct_pop_near_city,
    w.n_ocean, w.n_great_lake, w.n_lake, w.n_river,
    w.home_value, w.median_income, w.median_age, w.pct_bachelors, w.pct_broadband, w.pct_with_children,
    w.pct_white, w.pct_black, w.pct_hispanic, w.pct_asian,
    w.property_tax_pct, w.violent_per_100k,
    w.frost_free_days, w.frost_free_min, w.frost_free_max, w.precip_in, w.precip_min, w.precip_max,
    w.ghi_annual, w.farmland_value_acre, w.pct_public_land, w.pct_federal_land,
    t.top_income_pct, t.income_note, t.state_sales_pct, t.avg_local_sales_pct,
    t.state_sales_pct + t.avg_local_sales_pct   AS combined_sales_pct,
    v.rep_pct, v.dem_pct, v.other_pct,
    p.governor, p.house, p.senate, p.gov_next, p.house_next, p.senate_next
FROM w
JOIN states s USING (state_abbr)
LEFT JOIN state_taxes t USING (state_abbr)
LEFT JOIN state_vote v USING (state_abbr)
LEFT JOIN state_politics p USING (state_abbr)
ORDER BY w.state_abbr;
ALTER TABLE state_metrics ADD PRIMARY KEY (state_abbr);
