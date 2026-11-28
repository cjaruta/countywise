# Homestead Scout task runner. Run `make help` to list targets.
# Every target uses `uv run` so the right Python and packages are used.

STATES ?= TN
PORT ?= 8000

.PHONY: help env dirs db-up db-down pipeline check serve reset-db

help:  ## List targets
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-10s %s\n", $$1, $$2}'

env:  # Create .env from the example on first run (never overwrites)
	@test -f .env || (cp .env.example .env && echo "Created .env from .env.example")

dirs:  # Data folders are gitignored, so create them on demand
	@mkdir -p data/raw data/processed

db-up: env  ## Start PostGIS and wait until it is ready
	docker compose up -d --wait db

db-down:  ## Stop PostGIS (data is kept in the Docker volume)
	docker compose down

pipeline: env dirs  ## Download, load, score, export. Example: make pipeline STATES="TN ME" [ONLY="metrics export"]
	uv run python -m pipeline.run --states "$(STATES)" $(if $(ONLY),--only "$(ONLY)")

check: env  ## Sanity checks on the database and exported files
	uv run python -m pipeline.check
	@for f in web/*.js; do node --check $$f || exit 1; echo "[ok] $$f parses (node --check)"; done
	@node tools/check_search.js

serve:  ## Serve web/ at http://localhost:8000 (with HTTP Range support for PMTiles)
	uv run python tools/serve.py $(PORT) web

reset-db: env dirs  ## Delete the database and rebuild it from cached data/raw (no downloads)
	docker compose down -v
	docker compose up -d --wait db
	uv run python -m pipeline.run --states "$(STATES)"
