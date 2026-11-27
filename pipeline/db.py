"""Database connection helper shared by every pipeline step."""

import os

from dotenv import load_dotenv
from sqlalchemy import Engine, create_engine


def database_url() -> str:
    """Build the connection string from .env so credentials never live in code."""
    load_dotenv()
    user = os.getenv("POSTGRES_USER", "homestead")
    password = os.getenv("POSTGRES_PASSWORD", "homestead")
    host = os.getenv("POSTGRES_HOST", "localhost")
    port = os.getenv("POSTGRES_PORT", "5432")
    name = os.getenv("POSTGRES_DB", "homestead")
    # "postgresql+psycopg" tells SQLAlchemy to use the psycopg (v3) driver.
    return f"postgresql+psycopg://{user}:{password}@{host}:{port}/{name}"


def get_engine() -> Engine:
    """Return a SQLAlchemy engine. Engines pool connections, so make one per run."""
    return create_engine(database_url())
