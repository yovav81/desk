"""Apply sql/*.sql migration files with the collectors' own (table-owner) connection.

    python -m desk.migrate sql/012_list_members.sql [more files...]

Why this exists: migrations used to be pasted by hand into the Supabase SQL
editor. This runner lets a reviewed, committed file be applied from CI
(.github/workflows/migrate.yml, manual dispatch only) with the same DESK_DB_URL
the collectors use — nothing new is granted to anyone.

Rules it enforces, so a file cannot half-apply or be misread:
  * each file runs in ONE transaction — any failing statement rolls it all back;
  * statements are split on ';' after stripping `--` comments, so a file must
    not contain dollar-quoted bodies ($$ ... $$) — those hold semicolons the
    splitter would cut through — nor '%' (the driver reads it as a parameter);
  * files must be idempotent (create ... if not exists / drop policy if exists):
    applying one twice is a no-op, and that is the only "state tracking".

It prints file names and statement counts only — never row data.
"""
import logging
import re
import sys

from desk.db import get_engine

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("migrate")

_ALLOWED_PATH = re.compile(r"^sql/[0-9A-Za-z_\-]+\.sql$")


def split_statements(sql: str) -> list[str]:
    """SQL text -> executable statements. Raises ValueError on constructs the
    naive splitter cannot handle safely (see module docstring)."""
    if "$$" in sql:
        raise ValueError("dollar-quoted bodies are not supported by this runner")
    lines = [ln.split("--", 1)[0] for ln in sql.splitlines()]
    body = "\n".join(lines)
    if "%" in body:
        raise ValueError("'%' is not supported by this runner (driver parameter marker)")
    return [st.strip() for st in body.split(";") if st.strip()]


def apply_file(engine, path: str) -> int:
    """Run every statement of one file in a single transaction; return the count."""
    with open(path, encoding="utf-8") as fh:
        statements = split_statements(fh.read())
    with engine.begin() as conn:
        for st in statements:
            conn.exec_driver_sql(st)
    return len(statements)


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: python -m desk.migrate sql/<file>.sql [...]")
        return 2
    bad = [p for p in argv if not _ALLOWED_PATH.match(p)]
    if bad:
        print(f"refusing paths outside sql/: {bad}")
        return 2
    engine = get_engine()
    for path in argv:
        n = apply_file(engine, path)
        log.info("MIGRATE applied file=%s statements=%d", path, n)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
