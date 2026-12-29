"""SQLAlchemy Core schema for DESK. Runs on SQLite locally and Postgres when hosted.

DESK_DB_URL selects the backend, e.g.:
  sqlite:///desk.db                              (local dev default)
  postgresql+psycopg://user:pass@host/dbname     (hosted)
"""
import os

from sqlalchemy import (
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    UniqueConstraint,
    Uuid,
    create_engine,
    func,
    inspect,
    text,
)
from sqlalchemy.engine import make_url

metadata = MetaData()

# `auth_uid` links our own users row to the Supabase Auth user (auth.users.id).
# It is what makes per-user RLS possible: watchlist policies resolve
# auth.uid() -> users.id through this column. NULLABLE on purpose — the
# collectors and seed.py create users by username with no auth account, and a
# users row without a login is still valid. UNIQUE so one auth account can never
# map to two users rows (NULLs stay distinct, so many unlinked rows are fine).
users = Table(
    "users",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("username", String(255), nullable=False, unique=True),
    Column("auth_uid", Uuid(as_uuid=False), nullable=True, unique=True),
    Column("created_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
)

securities = Table(
    "securities",
    metadata,
    Column("sec_id", String(32), primary_key=True),
    Column("symbol", String(32), nullable=False),
    Column("name", String(255), nullable=False),
    Column("asset_type", String(16), nullable=False),  # stock | bond
    Column("market", String(16), nullable=False),  # US | TASE
    Column("price_source", String(16), nullable=False, server_default="yfinance"),  # yfinance | manual
    Column("yahoo_symbol", String(32), nullable=True),  # override; default resolution in securities.py
    Column("maya_company_id", Integer, nullable=True),  # MAYA internal companyId; resolved+cached by desk/maya_ids.py
    Column("cik", Integer, nullable=True),  # SEC EDGAR CIK (US only); resolved+cached by desk/sec_ids.py
    Column("asset_type_checked_at", DateTime(timezone=True), nullable=True),  # sql/009; NULL = never asked (collect_enrich)
)

watchlist = Table(
    "watchlist",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("user_id", Integer, ForeignKey("users.id"), nullable=False),
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=False),
    Column("added_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
    Column("position", Integer, nullable=True),  # sql/006: per-user manual order; NULL = unordered
    UniqueConstraint("user_id", "sec_id", name="uq_watchlist_user_sec"),
)

# A copy of a personal watchlist taken right before the lists sync REPLACES it
# (desk.collect_lists --replace-owner; sql/012). Append-only, no key: it is a
# safety net, read by hand when something has to be restored.
watchlist_backup = Table(
    "watchlist_backup",
    metadata,
    Column("backed_up_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
    Column("user_id", Integer, nullable=False),
    Column("sec_id", String(32), nullable=False),
    Column("added_at", DateTime(timezone=True), nullable=True),
    Column("position", Integer, nullable=True),
)

# Who is on each system list (EQ / CORP) and whether the sync could place them
# (sql/012). Written ONLY by desk.collect_lists; read by the dashboard (admin
# only, via RLS) and by META. The list's securities ALSO sit on the watchlist of
# a login-less list user ("list:eq" / "list:corp") — that row is what makes every
# collector gather for them; this table is what says which list they came from.
list_members = Table(
    "list_members",
    metadata,
    Column("list_key", String(16), primary_key=True),  # eq | corp
    Column("source_key", String(64), primary_key=True),  # the source's own key for the company
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=True),  # NULL when unresolved
    Column("status", String(16), nullable=False),  # ok | unresolved
    Column("detail", String(255), nullable=True),  # reason code when unresolved — never a company name
    Column("checked_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
)
Index("ix_watchlist_user_id", watchlist.c.user_id)

news = Table(
    "news",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=True),
    Column("source", String(64), nullable=False),
    Column("title", Text, nullable=False),
    Column("url", Text, nullable=False, unique=True),
    Column("published_at", DateTime(timezone=True), nullable=True),
    Column("fetched_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
    Column("summary", Text, nullable=True),
    Column("category", String(16), nullable=False, server_default="stock"),  # stock | macro
)
Index("ix_news_published_at", news.c.published_at)
# Feed indexes (sql/015): what the dashboard's queries filter on, with the date in
# the order they ask for (DESC NULLS LAST) — the plain date indexes above cannot
# serve that order. Postgres only: SQLite cannot put NULLS LAST in an index.
Index("ix_news_sec_date", news.c.sec_id, news.c.published_at.desc().nulls_last()).ddl_if(dialect="postgresql")
Index("ix_news_category_date", news.c.category, news.c.published_at.desc().nulls_last()).ddl_if(dialect="postgresql")

emails = Table(
    "emails",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=True),
    Column("sender", String(255), nullable=False),
    Column("subject", Text, nullable=False),
    Column("received_at", DateTime(timezone=True), nullable=True),
    Column("body_text", Text, nullable=True),
    Column("matched_by", String(16), nullable=True),  # sender | subject | body
    Column("message_id", String(998), nullable=False, unique=True),
    Column("sweep_checked_at", DateTime(timezone=True), nullable=True),  # sql/010; NULL = never swept
    Column("is_single_stock", Boolean, nullable=False, server_default=text("false")),  # sql/011; Bloomberg per-stock subject -> never macro
)
Index("ix_emails_received_at", emails.c.received_at)
Index("ix_emails_sec_date", emails.c.sec_id, emails.c.received_at.desc().nulls_last()).ddl_if(dialect="postgresql")  # sql/015
Index("ix_emails_macro", emails.c.is_single_stock, emails.c.received_at.desc().nulls_last(),
      postgresql_where=emails.c.sec_id.is_(None)).ddl_if(dialect="postgresql")  # sql/015: the macro tab's mail

quotes = Table(
    "quotes",
    metadata,
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), primary_key=True),
    Column("last_price", Float, nullable=True),
    Column("prev_close", Float, nullable=True),
    Column("day_change_pct", Float, nullable=True),
    Column("mtd_pct", Float, nullable=True),
    Column("qtd_pct", Float, nullable=True),
    Column("ytd_pct", Float, nullable=True),
    Column("y12_pct", Float, nullable=True),
    Column("currency", String(8), nullable=True),  # always post-conversion (ILS, never ILA)
    Column("as_of", DateTime(timezone=True), nullable=True),  # date of last_price
    Column("anchors_date", Date, nullable=True),  # calendar day the period anchors were last computed
    Column("source", String(16), nullable=False),  # yfinance | manual
    Column("status", String(16), nullable=False),  # ok | no_data | stale
)

manual_prices = Table(
    "manual_prices",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=False),
    Column("price_date", Date, nullable=False),
    Column("close", Float, nullable=False),
    UniqueConstraint("sec_id", "price_date", name="uq_manual_prices_sec_date"),
)

# Daily close series behind the detail-page chart. Written by collect_prices
# from the SAME yfinance frame it already pulls for the period anchors — this
# table costs no extra network calls.
#
# `close` is the NORMALIZED major-currency close (post ILA->ILS / GBp->GBP
# division), i.e. exactly the number the watchlist shows. Raw sub-units
# (agorot/pence) are NEVER stored — the ÷100 has one home,
# collect_prices.normalize_currency(), and this table is downstream of it.
price_history = Table(
    "price_history",
    metadata,
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), primary_key=True),
    Column("price_date", Date, primary_key=True),
    Column("close", Float, nullable=False),  # major currency (ILS never ILA, GBP never GBp)
)
# Chart queries are "latest N days for one security" — matches this index.
Index("ix_price_history_sec_date", price_history.c.sec_id, price_history.c.price_date.desc())

filings = Table(
    "filings",
    metadata,
    Column("id", Integer, primary_key=True),
    Column("sec_id", String(32), ForeignKey("securities.sec_id"), nullable=True),
    Column("source", String(16), nullable=False),  # maya | sec
    # Each source carries its OWN id and dedups on its own guard; the other is
    # NULL. NULLs are distinct in a unique index on both Postgres and SQLite, so
    # the two guards never interfere. See sql/002_sec_collector.sql.
    Column("maya_id", Integer, nullable=True),  # MAYA announcement id — dedup key for source='maya'
    Column("accession_no", String(32), nullable=True),  # SEC accession — dedup key for source='sec'
    Column("title", Text, nullable=False),
    Column("published_at", DateTime(timezone=True), nullable=True),
    Column("doc_url", Text, nullable=True),
    Column("fetched_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
    UniqueConstraint("source", "maya_id", name="uq_filings_source_maya_id"),  # dedup guard — sacred, like news.url
)
Index("ix_filings_published_at", filings.c.published_at)
Index("ix_filings_sec_date", filings.c.sec_id, filings.c.published_at.desc().nulls_last()).ddl_if(dialect="postgresql")  # sql/015
# SEC dedup guard. A unique INDEX (not a constraint) to mirror the live DB,
# where sql/002 used CREATE UNIQUE INDEX IF NOT EXISTS for idempotency.
# ON CONFLICT (source, accession_no) infers from it identically.
Index("uq_filings_source_accession", filings.c.source, filings.c.accession_no, unique=True)

# Searchable TASE securities catalogue — the LOCAL source for instant Israeli
# search in the UI (populated browserlessly from MAYA by collect_tase_list.py).
# One row per company's PRIMARY STOCK; refreshed on a slow (daily) cadence.
tase_securities = Table(
    "tase_securities",
    metadata,
    Column("security_number", String(16), primary_key=True),  # TASE security number
    Column("name", String(255), nullable=False),  # Hebrew company/security name
    Column("symbol", String(32), nullable=True),  # Yahoo/ticker symbol if known (else NULL)
    Column("company_id", Integer, nullable=True),  # MAYA companyId
    Column("security_type", String(64), nullable=True),  # share/bond/etc. (MAYA securityType)
    Column("is_primary_stock", Boolean, nullable=True),  # the company's ordinary share
    Column("updated_at", DateTime(timezone=True), server_default=func.now(), nullable=False),
)
Index("ix_tase_securities_name", tase_securities.c.name)
Index("ix_tase_securities_company_id", tase_securities.c.company_id)


def _needs_prepared_statements_disabled(url) -> bool:
    """True for Postgres behind a transaction pooler (pgbouncer), where
    psycopg3 server-side prepared statements collide ("prepared statement
    '_pg3_0' already exists"). Detects Supabase's pooler host and the
    conventional transaction-pooler port 6543."""
    if not url.drivername.startswith("postgresql"):
        return False
    host = (url.host or "").lower()
    return "pooler.supabase.com" in host or url.port == 6543


def get_engine(db_url: str | None = None):
    raw = db_url or os.environ.get("DESK_DB_URL", "sqlite:///desk.db")
    url = make_url(raw)
    connect_args: dict = {}
    if _needs_prepared_statements_disabled(url):
        # psycopg3: prepare_threshold=None never issues a server-side PREPARE,
        # which is what the transaction pooler cannot share across connections.
        connect_args["prepare_threshold"] = None
    return create_engine(url, future=True, connect_args=connect_args)


def insert_ignore(engine, table: Table, index_elements: list[str]):
    """Return an INSERT ... ON CONFLICT DO NOTHING construct for the engine's dialect."""
    if engine.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as pg_insert

        return pg_insert(table).on_conflict_do_nothing(index_elements=index_elements)
    from sqlalchemy.dialects.sqlite import insert as sqlite_insert

    return sqlite_insert(table).on_conflict_do_nothing(index_elements=index_elements)


def upsert(engine, table: Table, index_elements: list[str], values: dict):
    """Return an INSERT ... ON CONFLICT DO UPDATE construct for the engine's dialect.

    Updates every column present in `values` except the conflict keys.
    """
    if engine.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert
    else:
        from sqlalchemy.dialects.sqlite import insert as dialect_insert
    stmt = dialect_insert(table).values(**values)
    set_ = {k: stmt.excluded[k] for k in values if k not in index_elements}
    return stmt.on_conflict_do_update(index_elements=index_elements, set_=set_)


def upsert_many(engine, table: Table, index_elements: list[str], rows: list[dict]):
    """Bulk INSERT ... ON CONFLICT DO UPDATE — the executemany sibling of upsert().

    Every row must carry the same keys (executemany binds one compiled
    statement). Returns None for an empty list so callers can skip the round
    trip. Use this instead of looping upsert() for series data: price_history
    writes ~250 rows per security per day, and a statement each would be ~250
    round trips.
    """
    if not rows:
        return None
    if engine.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert
    else:
        from sqlalchemy.dialects.sqlite import insert as dialect_insert
    stmt = dialect_insert(table)
    set_ = {k: stmt.excluded[k] for k in rows[0] if k not in index_elements}
    return stmt.on_conflict_do_update(index_elements=index_elements, set_=set_)


def _migrate(engine) -> None:
    """Idempotent additive migrations for DBs created before newer columns existed."""
    insp = inspect(engine)
    tables = insp.get_table_names()
    if "users" in tables:
        user_cols = {c["name"] for c in insp.get_columns("users")}
        if "auth_uid" not in user_cols:
            # Uuid() renders UUID on Postgres and CHAR(32) elsewhere; the raw
            # ALTER has to make the same choice by hand. Existing rows get NULL
            # (unlinked) — no data is touched, and the seeded 'owner' keeps its
            # watchlist. Linking it to a real auth user is a one-line UPDATE
            # (see TODO 6b-1).
            col_type = "UUID" if engine.dialect.name == "postgresql" else "CHAR(32)"
            with engine.begin() as conn:
                conn.execute(text(f"ALTER TABLE users ADD COLUMN auth_uid {col_type}"))
                # NULLs are distinct in a unique index on both backends, so any
                # number of unlinked users rows coexist.
                conn.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS uq_users_auth_uid ON users (auth_uid)"))
    if "securities" in tables:
        cols = {c["name"] for c in insp.get_columns("securities")}
        with engine.begin() as conn:
            if "yahoo_symbol" not in cols:
                conn.execute(text("ALTER TABLE securities ADD COLUMN yahoo_symbol VARCHAR(32)"))
            if "maya_company_id" not in cols:
                conn.execute(text("ALTER TABLE securities ADD COLUMN maya_company_id INTEGER"))
    if "watchlist" in tables:
        # Prod got this column from sql/006; this only brings an old local DB up
        # to the schema above (no-op wherever the column already exists).
        if "position" not in {c["name"] for c in insp.get_columns("watchlist")}:
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE watchlist ADD COLUMN position INTEGER"))
    if "news" in tables:
        news_cols = {c["name"] for c in insp.get_columns("news")}
        if "category" not in news_cols:
            # Existing rows are all per-security -> keep them 'stock'.
            with engine.begin() as conn:
                conn.execute(text("ALTER TABLE news ADD COLUMN category VARCHAR(16) NOT NULL DEFAULT 'stock'"))


def init_db(engine=None) -> None:
    """Create all tables if they don't exist, and seed the default user."""
    engine = engine or get_engine()
    _migrate(engine)
    metadata.create_all(engine, checkfirst=True)
    # An UNSET GitHub secret still DEFINES the env var as empty, so the "owner"
    # default never fires — that is how a username='', auth_uid NULL row reached
    # prod and collided under users_username_key (26). Empty/whitespace = ABSENT.
    default_user = (os.environ.get("DESK_DEFAULT_USER") or "").strip() or "owner"
    # Defence in depth: a blank username is never inserted, however it resolved.
    if default_user:
        with engine.begin() as conn:
            stmt = insert_ignore(engine, users, ["username"]).values(username=default_user)
            conn.execute(stmt)


if __name__ == "__main__":
    init_db()
    print(f"DB initialized at {get_engine().url}")
