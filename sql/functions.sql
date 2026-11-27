-- piecewise(x, xs, ys): straight-line interpolation through the points
-- (xs[1], ys[1]), (xs[2], ys[2]), ... ; flat beyond the first and last point.
-- Used for "best band" scores, e.g. rainfall:
--     piecewise(precip, ARRAY[10, 20, 30, 55, 80, 110], ARRAY[0, 60, 100, 100, 50, 0])
-- reads as: 0 at 10 in, 60 at 20 in, 100 from 30 to 55 in, 50 at 80 in, 0 at 110 in.
-- IMMUTABLE tells Postgres the same inputs always give the same output.
CREATE OR REPLACE FUNCTION piecewise(x double precision, xs double precision[], ys double precision[])
RETURNS double precision
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    i int;
BEGIN
    IF x IS NULL THEN RETURN NULL; END IF;
    IF x <= xs[1] THEN RETURN ys[1]; END IF;
    FOR i IN 2 .. array_length(xs, 1) LOOP
        IF x <= xs[i] THEN
            RETURN ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
        END IF;
    END LOOP;
    RETURN ys[array_length(ys, 1)];
END;
$$;
