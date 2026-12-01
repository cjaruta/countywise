-- Hand-entered state facts for the state card. Shown only, never scored.
--
-- Taxes: Tax Foundation, "State Individual Income Tax Rates and Brackets, 2026"
-- (as of Jan 1, 2026) and "State and Local Sales Tax Rates, 2026" (as of Jan 1, 2026).
--   top_income_pct: top marginal rate on wage income (flat-tax states: the flat rate).
--   avg_local_sales_pct: population-weighted average of local sales taxes.
-- Party control: NCSL "State Partisan Composition" (updated Oct 6, 2026): who is in
-- office today. Winners of the Nov 3, 2026 elections generally take office in
-- January 2027; update this table then. DC: the mayor (Bowser, D) in the governor
-- column and the Council in the house column. Nebraska's legislature is one
-- nonpartisan chamber. 'Split' = no party holds a majority (ME House: 75 D of 151;
-- MN House: tied and run by power-sharing).
--
-- Who takes office in January 2027: the *_next columns start equal to today's
-- control and are changed only where NCSL reports a flip in "2026 State Legislative
-- Elections: The Results and What They Mean" (Nov 19, 2026; results unofficial until
-- certified, counts as of Nov 16-19). Re-check against NCSL's composition table after
-- certification (mid-December) and drop the "unofficial" label in the web app then.

DROP TABLE IF EXISTS state_taxes;
CREATE TABLE state_taxes (
    state_abbr          char(2) PRIMARY KEY,
    top_income_pct      double precision NOT NULL,
    income_note         text,
    state_sales_pct     double precision NOT NULL,
    avg_local_sales_pct double precision NOT NULL
);
INSERT INTO state_taxes VALUES
('AL', 5.00, NULL, 4.00, 5.46), ('AZ', 2.50, NULL, 5.60, 2.92), ('AR', 3.90, NULL, 6.50, 2.96),
('CA', 13.30, NULL, 7.25, 1.74), ('CO', 4.40, NULL, 2.90, 4.99), ('CT', 6.99, NULL, 6.35, 0.00),
('DE', 6.60, NULL, 0.00, 0.00), ('DC', 10.75, NULL, 6.00, 0.00), ('FL', 0, NULL, 6.00, 0.98),
('GA', 5.19, NULL, 4.00, 3.49), ('ID', 5.30, NULL, 6.00, 0.03), ('IL', 4.95, NULL, 6.25, 2.71),
('IN', 2.95, NULL, 7.00, 0.00), ('IA', 3.80, NULL, 6.00, 0.94), ('KS', 5.58, NULL, 6.50, 2.19),
('KY', 3.50, NULL, 6.00, 0.00), ('LA', 3.00, NULL, 5.00, 5.11), ('ME', 7.15, NULL, 5.50, 0.00),
('MD', 6.50, 'plus county income taxes', 6.00, 0.00), ('MA', 9.00, 'includes 4% surtax over $1M', 6.25, 0.00),
('MI', 4.25, NULL, 6.00, 0.00), ('MN', 9.85, NULL, 6.875, 1.26), ('MS', 4.00, NULL, 7.00, 0.06),
('MO', 4.70, NULL, 4.225, 4.22), ('MT', 5.65, NULL, 0.00, 0.00), ('NE', 4.55, NULL, 5.50, 1.48),
('NV', 0, NULL, 6.85, 1.39), ('NH', 0, 'interest and dividends tax ended 2025', 0.00, 0.00),
('NJ', 10.75, NULL, 6.625, 0.00), ('NM', 5.90, NULL, 4.875, 2.79), ('NY', 10.90, NULL, 4.00, 4.54),
('NC', 3.99, NULL, 4.75, 2.25), ('ND', 2.50, NULL, 5.00, 2.09), ('OH', 2.75, NULL, 5.75, 1.54),
('OK', 4.50, NULL, 4.50, 4.56), ('OR', 9.90, NULL, 0.00, 0.00), ('PA', 3.07, NULL, 6.00, 0.34),
('RI', 5.99, NULL, 7.00, 0.00), ('SC', 6.00, NULL, 6.00, 1.49), ('SD', 0, NULL, 4.20, 1.91),
('TN', 0, NULL, 7.00, 2.61), ('TX', 0, NULL, 6.25, 1.95), ('UT', 4.50, NULL, 6.10, 1.32),
('VT', 8.75, NULL, 6.00, 0.39), ('VA', 5.75, NULL, 5.30, 0.47),
('WA', 0, 'no wage tax; 9% top rate on capital gains', 6.50, 3.01),
('WV', 4.82, NULL, 6.00, 0.59), ('WI', 7.65, NULL, 5.00, 0.72), ('WY', 0, NULL, 4.00, 1.56);
-- NJ's published local average is -0.02 (Salem County's reduced rate); shown as 0.

DROP TABLE IF EXISTS state_politics;
CREATE TABLE state_politics (
    state_abbr  char(2) PRIMARY KEY,
    governor    text NOT NULL,   -- R, D
    house       text NOT NULL,   -- R, D, Split, Nonpartisan
    senate      text,            -- NULL for one-chamber legislatures (NE, DC)
    gov_next    text,            -- control from January 2027 (Nov 2026 election, unofficial)
    house_next  text,
    senate_next text
);
INSERT INTO state_politics VALUES
('AL','R','R','R'), ('AZ','D','R','R'), ('AR','R','R','R'), ('CA','D','D','D'), ('CO','D','D','D'),
('CT','D','D','D'), ('DE','D','D','D'), ('DC','D','D',NULL), ('FL','R','R','R'), ('GA','R','R','R'),
('ID','R','R','R'), ('IL','D','D','D'), ('IN','R','R','R'), ('IA','R','R','R'), ('KS','D','R','R'),
('KY','D','R','R'), ('LA','R','R','R'), ('ME','D','Split','D'), ('MD','D','D','D'), ('MA','D','D','D'),
('MI','D','R','D'), ('MN','D','Split','D'), ('MS','R','R','R'), ('MO','R','R','R'), ('MT','R','R','R'),
('NE','R','Nonpartisan',NULL), ('NV','R','D','D'), ('NH','R','R','R'), ('NJ','D','D','D'), ('NM','D','D','D'),
('NY','D','D','D'), ('NC','D','R','R'), ('ND','R','R','R'), ('OH','R','R','R'), ('OK','R','R','R'),
('OR','D','D','D'), ('PA','D','D','R'), ('RI','D','D','D'), ('SC','R','R','R'), ('SD','R','R','R'),
('TN','R','R','R'), ('TX','R','R','R'), ('UT','R','R','R'), ('VT','R','D','D'), ('VA','D','D','D'),
('WA','D','D','D'), ('WV','R','R','R'), ('WI','D','R','R'), ('WY','R','R','R');

UPDATE state_politics SET gov_next = governor, house_next = house, senate_next = senate;
-- Governorships flipped R -> D (NCSL lists AK, GA, IA, NV, OH, TX; Alaska is out of scope).
-- NCSL reports no D -> R flips: 30 D / 20 R governors nationally after the election.
UPDATE state_politics SET gov_next = 'D' WHERE state_abbr IN ('GA', 'IA', 'NV', 'OH', 'TX');
-- Chambers flipped R -> D (12; NCSL: 51 D / 46 R / 1 no majority anticipated, from 39 / 58 / 1).
UPDATE state_politics SET house_next = 'D' WHERE state_abbr IN ('AZ', 'GA', 'MI', 'MN', 'NH', 'NC', 'TX', 'WI');
UPDATE state_politics SET senate_next = 'D' WHERE state_abbr IN ('AZ', 'NH', 'PA', 'WI');
-- Maine House stays 'Split' (NCSL's one chamber with no majority).
