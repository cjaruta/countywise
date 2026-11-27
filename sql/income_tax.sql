-- Criterion 12: states with no broad personal income tax (as of 2026).
-- Notes: Washington taxes only long-term capital gains; New Hampshire's tax on
-- interest and dividends ended in 2025. Both count as "no broad income tax".
-- Alaska is listed for completeness but is out of scope for v1.
CREATE TABLE IF NOT EXISTS state_income_tax (
    state_abbr        char(2) PRIMARY KEY,
    has_income_tax    boolean NOT NULL
);

TRUNCATE state_income_tax;
INSERT INTO state_income_tax (state_abbr, has_income_tax)
SELECT s, s NOT IN ('AK', 'FL', 'NV', 'NH', 'SD', 'TN', 'TX', 'WA', 'WY')
FROM unnest(ARRAY[
    'AL','AZ','AR','CA','CO','CT','DE','DC','FL','GA','ID','IL','IN','IA','KS','KY',
    'LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC',
    'ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY'
]) AS s;
