"""Feed query timing probe — numbers only.

Runs the dashboard feed's own query shapes (web/src/useNews.js + feedScopes.js)
under EXPLAIN ANALYZE, as the table owner, and reports per query: table, scope,
how many ids, milliseconds, rows returned, the plan's node chain, the index it
used (if any), blocks read from disk / found in cache, and rows thrown away by
the filter. Plus each table's size and the API role's statement timeout.

It exists because the feed failed in production with "canceling statement due
to statement timeout" (2026-12-29) and nothing in this repo could say which
query, or how far from the limit the others are.

PRIVACY: this repo's logs and annotations are PUBLIC and list ids are private
(an EQ id is a ticker). The probe NEVER prints a row, an id, a title, or the
plan's filter/condition text — and an unexpected error is reported by class
name and SQLSTATE only, because a driver message can quote the statement.

Read-only. Manual dispatch (`feed_probe.yml`) or `python -m desk.feed_probe`.
"""
from __future__ import annotations

import os
import sys

from sqlalchemy import bindparam, text

from desk import db

FEED_LIMIT = 500  # web/src/useNews.js FEED_LIMIT
STATEMENT_TIMEOUT_MS = 120_000  # the probe must outlive a query the API would cut off

# table -> (the columns the dashboard selects, the date it sorts by)
TABLES = {
    "news": ("id, sec_id, source, title, url, published_at, category", "published_at"),
    "emails": ("id, sec_id, sender, subject, received_at, is_single_stock", "received_at"),
    "filings": ("id, sec_id, source, title, doc_url, published_at", "published_at"),
}
MACRO_FILTER = {
    "news": "category = 'macro'",
    "emails": "sec_id is null and is_single_stock = false",
}


def feed_sql(table: str, kind: str) -> str:
    """The statement the dashboard sends for one scope of one table."""
    cols, date_col = TABLES[table]
    if kind == "ids":
        where = "sec_id in :ids"
    elif table in MACRO_FILTER:
        where = MACRO_FILTER[table]
    else:
        raise ValueError(f"no macro scope for {table}")
    return f"select {cols} from {table} where {where} order by {date_col} desc nulls last limit {FEED_LIMIT}"


def _walk(node: dict):
    yield node
    for child in node.get("Plans") or []:
        yield from _walk(child)


def summarize_plan(explained) -> dict:
    """EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) -> numbers and node names only.
    Filter / Index Cond / Recheck Cond are deliberately never read."""
    top = explained[0]
    plan = top["Plan"]
    chain, node = [], plan
    while node:
        chain.append(node["Node Type"])
        node = (node.get("Plans") or [None])[0]
    indexes = sorted({n["Index Name"] for n in _walk(plan) if n.get("Index Name")})
    return {
        "ms": int(top.get("Execution Time") or 0),
        "rows": int(plan.get("Actual Rows") or 0),
        "nodes": ">".join(chain),
        "index": "+".join(indexes) or "-",
        "read": int(plan.get("Shared Read Blocks") or 0),
        "hit": int(plan.get("Shared Hit Blocks") or 0),
        "removed": sum(int(n.get("Rows Removed by Filter") or 0) for n in _walk(plan)),
    }


def format_line(table: str, scope: str, n_ids: int, s: dict) -> str:
    return (
        f"table={table} scope={scope} ids={n_ids} ms={s['ms']} rows={s['rows']} nodes={s['nodes']} "
        f"index={s['index']} read={s['read']} hit={s['hit']} removed={s['removed']}"
    )


def notice(title: str, lines: list[str]) -> str:
    """One annotation per GROUP: GitHub shows at most 10 notices per step, and
    the first version of this probe lost four of its fourteen query lines."""
    return f"::notice title={title}::" + " | ".join(lines)


def _emit(title: str, lines: list[str]) -> None:
    for line in lines:
        print(f"{title} {line}")
    if lines and os.environ.get("GITHUB_ACTIONS") == "true":
        print(notice(title, lines))


def _error_line(exc: Exception) -> str:
    orig = getattr(exc, "orig", None)
    state = getattr(orig, "sqlstate", None) or "-"
    return f"error={type(orig or exc).__name__} sqlstate={state}"


def scopes(conn) -> dict[str, list[str]]:
    """The id sets the dashboard asks with, for an admin: own watchlist, the
    ETF/fund baskets, and each list. Names of scopes only ever leave here."""
    out: dict[str, list[str]] = {}
    own = conn.execute(text(
        "select w.sec_id from watchlist w where w.user_id = ("
        " select u.id from users u join profiles p on p.id = u.auth_uid where p.is_admin order by u.id limit 1)"
    )).scalars().all()
    out["own"] = list(own)
    out["baskets"] = list(conn.execute(text(
        "select sec_id from securities where asset_type in ('etf', 'fund')")).scalars().all())
    for key in ("eq", "corp"):
        out[key] = list(conn.execute(text(
            "select sec_id from list_members where list_key = :k and status = 'ok' and sec_id is not null"),
            {"k": key}).scalars().all())
    return out


def _explain(conn, sql: str, ids: list[str] | None) -> dict:
    stmt = text("explain (analyze, buffers, format json) " + sql)
    if ids is not None:
        # Rendered into the statement client-side: EXPLAIN takes no server-side
        # parameters, and the planner must see the real values to pick its plan.
        stmt = stmt.bindparams(bindparam("ids", value=ids, expanding=True, literal_execute=True))
    return summarize_plan(conn.execute(stmt).scalar())


def run(engine) -> int:
    if engine.dialect.name != "postgresql":
        print("FEEDPROBE skipped: needs Postgres (EXPLAIN ANALYZE, pg_class)")
        return 0
    with engine.connect() as conn:
        conn.execute(text(f"set statement_timeout = {STATEMENT_TIMEOUT_MS}"))

        _emit("FEEDPROBE size", [
            f"table={name} heap_mb={heap // 2**20} total_mb={total // 2**20} rows_est={rows}"
            for name, heap, total, rows in conn.execute(text(
                "select relname, pg_relation_size(oid), pg_total_relation_size(oid), reltuples::bigint "
                "from pg_class where relkind = 'r' and relnamespace = 'public'::regnamespace "
                "and relname in ('news', 'emails', 'filings') order by relname"))
        ])

        roles = []
        for role, config in conn.execute(text(
            "select rolname, coalesce(array_to_string(rolconfig, ' '), '-') from pg_roles "
            "where rolname in ('authenticated', 'authenticator', 'anon') order by rolname")):
            timeouts = " ".join(c for c in config.split() if c.startswith("statement_timeout")) or "-"
            roles.append(f"role={role} {timeouts}")
        _emit("FEEDPROBE role", roles)

        try:
            id_sets = scopes(conn)
        except Exception as exc:  # noqa: BLE001 — class name only, never the message
            conn.rollback()
            _emit("FEEDPROBE scopes", [_error_line(exc)])
            id_sets = {}

        plan = [("macro", "news", None), ("macro", "emails", None)]
        for scope, ids in id_sets.items():
            if ids:
                plan += [(scope, table, ids) for table in TABLES]

        # In the order the queries ran: a first scan of a table warms the cache
        # for the next, so position matters when reading the numbers.
        lines: dict[str, list[str]] = {table: [] for table in TABLES}
        total_ms = 0
        for scope, table, ids in plan:
            kind = "macro" if ids is None else "ids"
            try:
                summary = _explain(conn, feed_sql(table, kind), ids)
                total_ms += summary["ms"]
                line = format_line(table, scope, len(ids or []), summary)
            except Exception as exc:  # noqa: BLE001 — class name only: the message quotes the statement
                conn.rollback()
                line = f"table={table} scope={scope} ids={len(ids or [])} {_error_line(exc)}"
            lines[table].append(line)
        for table, table_lines in lines.items():
            _emit(f"FEEDPROBE {table}", table_lines)
        _emit("FEEDPROBE total", [f"queries={len(plan)} sum_ms={total_ms}"])
    return 0


def main(argv: list[str] | None = None) -> int:
    return run(db.get_engine())


if __name__ == "__main__":
    sys.exit(main())
