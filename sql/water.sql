-- Water & landscape: which counties touch the ocean, a Great Lake, a
-- large lake, or a major river. One row per county in county_water.
--
-- Everything is measured in EPSG:5070 (meters), so "within 1 km" means 1 km.
--
-- Why tolerances: the county shapes are the Census 1:500,000 "cartographic"
-- version, which is smoothed, and Natural Earth is drawn for 1:10,000,000
-- maps. So a coastline or a river that forms a county's edge can sit a few
-- hundred meters (coast) to a couple of km (Natural Earth) away from the
-- county line we have. Without a tolerance, border rivers like the
-- Mississippi would miss both counties they separate.

DROP TABLE IF EXISTS county_water;

CREATE TEMP TABLE cw_county AS
SELECT geoid, ST_Transform(geom, 5070) AS g FROM counties;
CREATE INDEX ON cw_county USING gist (g);

CREATE TEMP TABLE cw_coast AS
SELECT name, ST_Transform(geom, 5070) AS g FROM water_coast
WHERE name IN ('Atlantic', 'Pacific', 'Gulf', 'Great Lakes');
CREATE INDEX ON cw_coast USING gist (g);

-- The five Great Lakes are handled by the coastline above, so the "large lake"
-- test is about inland lakes and reservoirs only. Lakes come from HydroLAKES (
-- every lake of 10+ ha; loaded at 1+ sq km); a lake HydroLAKES leaves unnamed takes
-- the name of the Natural Earth lake it overlaps, if any.
CREATE TEMP TABLE cw_ne_lake AS
SELECT name, ST_Transform(ST_MakeValid(geom), 5070) AS g FROM water_lakes
WHERE name IS NOT NULL AND name NOT IN ('Lake Superior', 'Lake Michigan', 'Lake Huron', 'Lake Erie', 'Lake Ontario');
CREATE INDEX ON cw_ne_lake USING gist (g);

-- Both sources together (a gap-fill): a county counts if either draws enough lake in it,
-- so lakes HydroLAKES outlines differently (Lake Lanier's arms, Saginaw Bay) are kept.
CREATE TEMP TABLE cw_lake AS
SELECT coalesce(h.name, (SELECT n.name FROM cw_ne_lake n WHERE ST_Intersects(n.g, h.g)
                         ORDER BY ST_Area(n.g) DESC LIMIT 1)) AS name, h.g
FROM (SELECT name, ST_Transform(ST_MakeValid(geom), 5070) AS g FROM water_hydrolakes) h
UNION ALL
SELECT name, g FROM cw_ne_lake;
CREATE INDEX ON cw_lake USING gist (g);

CREATE TEMP TABLE cw_great AS
SELECT name, ST_Transform(ST_MakeValid(geom), 5070) AS g FROM water_lakes
WHERE name IN ('Lake Superior', 'Lake Michigan', 'Lake Huron', 'Lake Erie', 'Lake Ontario');

-- Major rivers: real rivers (not "Lake Centerline" paths drawn through lakes), scalerank 1-7.
-- Scalerank is Natural Earth's importance rank (lower = bigger); 7 still includes the
-- Susquehanna, Connecticut, and Roanoke, while 8+ adds many mid-size rivers.
CREATE TEMP TABLE cw_river AS
SELECT name, ST_Transform(geom, 5070) AS g FROM water_rivers
WHERE featurecla = 'River' AND scalerank <= 7;
CREATE INDEX ON cw_river USING gist (g);

CREATE TABLE county_water AS
WITH ocean AS (      -- ocean shoreline within 1 km of the county
    SELECT c.geoid, string_agg(DISTINCT k.name, ' / ' ORDER BY k.name) AS name
    FROM cw_county c JOIN cw_coast k ON k.name <> 'Great Lakes' AND ST_DWithin(c.g, k.g, 1000)
    GROUP BY c.geoid
), great AS (        -- Great Lakes shoreline within 1 km; name from the nearest lake polygon
    SELECT c.geoid,
           (SELECT gl.name FROM cw_great gl ORDER BY gl.g <-> c.g LIMIT 1) AS name
    FROM cw_county c
    WHERE EXISTS (SELECT 1 FROM cw_coast k WHERE k.name = 'Great Lakes' AND ST_DWithin(c.g, k.g, 1000))
), lake AS (         -- at least 5 sq km (about 1,200 acres) of one lake inside the county; name the biggest piece
    SELECT DISTINCT ON (c.geoid) c.geoid, l.name,
           ST_Area(ST_Intersection(c.g, l.g)) / 1e6 AS sqkm
    FROM cw_county c JOIN cw_lake l ON ST_Intersects(c.g, l.g)
    WHERE ST_Area(ST_Intersection(c.g, l.g)) >= 5e6
    ORDER BY c.geoid, ST_Area(ST_Intersection(c.g, l.g)) DESC
), river_len AS (    -- km of each major river within 2 km of the county (catches border rivers)
    SELECT c.geoid, coalesce(r.name, 'unnamed river') AS name,
           sum(ST_Length(ST_Intersection(ST_Buffer(c.g, 2000), r.g))) / 1000 AS km
    FROM cw_county c JOIN cw_river r ON ST_DWithin(c.g, r.g, 2000)
    GROUP BY c.geoid, coalesce(r.name, 'unnamed river')
), river AS (        -- 5+ km of river counts; list the two longest by name
    SELECT geoid, string_agg(name, ', ' ORDER BY km DESC) FILTER (WHERE rn <= 2) AS name
    FROM (SELECT *, row_number() OVER (PARTITION BY geoid ORDER BY km DESC) AS rn
          FROM river_len WHERE km >= 5) x
    GROUP BY geoid
)
SELECT c.geoid,
       o.name  AS ocean_name,
       g.name  AS great_lake_name,
       coalesce(l.name, CASE WHEN l.geoid IS NOT NULL THEN 'unnamed lake' END) AS lake_name,
       r.name  AS river_name
FROM cw_county c
LEFT JOIN ocean o USING (geoid)
LEFT JOIN great g USING (geoid)
LEFT JOIN lake  l USING (geoid)
LEFT JOIN river r USING (geoid);

ALTER TABLE county_water ADD PRIMARY KEY (geoid);
