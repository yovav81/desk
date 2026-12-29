"""The dashboard's feed queries must be answered from an index.

2026-12-29: the feed died in production with "canceling statement due to
statement timeout". Every one of its 14 queries was a full table scan plus a
sort — no index matched either the filter or `ORDER BY <date> DESC NULLS LAST` —
and `emails` had grown to 93k rows (one scan: 1.5–5 s against an 8 s limit).

The plan checks need Postgres: they run only when DESK_TEST_PG_URL names a
DISPOSABLE database (its tables are dropped and rebuilt). The declaration check
runs everywhere.
"""
import os
import unittest
from pathlib import Path

from sqlalchemy import create_engine, text

from desk import db, feed_probe, migrate

ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / "sql" / "015_feed_indexes.sql"
INDEXES = {
    "ix_news_sec_date": "news",
    "ix_news_category_date": "news",
    "ix_emails_sec_date": "emails",
    "ix_emails_macro": "emails",
    "ix_filings_sec_date": "filings",
}
URL = os.environ.get("DESK_TEST_PG_URL")

SEED = """
insert into securities (sec_id, symbol, name, asset_type, market, price_source)
select 'T' || g, 'SYM' || g, 'Invented ' || g, 'stock', 'US', 'yfinance' from generate_series(1, 120) g;
insert into news (sec_id, source, title, url, published_at, category)
select 'T' || (1 + g % 120), 'src', 'Headline ' || g, 'https://example.test/n/' || g,
       now() - g * interval '1 minute', 'stock' from generate_series(1, 30000) g;
insert into news (sec_id, source, title, url, published_at, category)
select null, 'src', 'Macro ' || g, 'https://example.test/m/' || g,
       now() - g * interval '7 minutes', 'macro' from generate_series(1, 4000) g;
insert into emails (sec_id, sender, subject, received_at, body_text, message_id, is_single_stock)
select case when g % 4 = 0 then null else 'T' || (1 + g % 120) end, 'a@example.test', 'Subject ' || g,
       now() - g * interval '3 minutes', repeat('x', 900), 'm-' || g, g % 10 = 0
from generate_series(1, 20000) g;
insert into filings (sec_id, source, maya_id, title, published_at, doc_url)
select 'T' || (1 + g % 120), 'maya', g, 'Filing ' || g, now() - g * interval '30 minutes',
       'https://example.test/f/' || g from generate_series(1, 4000) g;
"""


class DeclaredInSchema(unittest.TestCase):
    def test_db_py_mirrors_the_migration(self):
        declared = {ix.name: t.name for t in db.metadata.tables.values() for ix in t.indexes}
        for name, table in INDEXES.items():
            self.assertEqual(declared.get(name), table, name)

    def test_migration_names_every_index(self):
        sql = MIGRATION.read_text()
        for name in INDEXES:
            self.assertIn(f"create index if not exists {name} ", sql)


@unittest.skipUnless(URL, "set DESK_TEST_PG_URL to a disposable Postgres database")
class FeedQueriesUseIndexes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.engine = create_engine(URL, future=True)
        cls.addClassCleanup(cls.engine.dispose)
        db.metadata.drop_all(cls.engine)
        db.metadata.create_all(cls.engine)
        with cls.engine.begin() as conn:
            # The live database gets these from the migration, so that is what
            # is under test — not create_all's copy of them.
            for name in INDEXES:
                conn.execute(text(f"drop index if exists {name}"))
            for statement in SEED.strip().split(";\n"):
                conn.execute(text(statement))
        migrate.apply_file(cls.engine, MIGRATION)
        cls.ids = [f"T{n}" for n in range(1, 31)]

    def plan(self, table, kind):
        with self.engine.connect() as conn:
            # "Can an index answer this?" — not "is this table big enough for
            # the planner to bother": the test tables are small.
            conn.execute(text("set enable_seqscan = off"))
            ids = self.ids if kind == "ids" else None
            return feed_probe._explain(conn, feed_probe.feed_sql(table, kind), ids)

    def test_id_scopes_use_the_sec_id_index(self):
        for table in ("news", "emails", "filings"):
            self.assertEqual(self.plan(table, "ids")["index"], f"ix_{table}_sec_date", table)

    def test_macro_news_reads_newest_first_without_sorting(self):
        s = self.plan("news", "macro")
        self.assertEqual(s["index"], "ix_news_category_date")
        self.assertNotIn("Sort", s["nodes"])
        self.assertEqual(s["rows"], 500)

    def test_macro_emails_reads_newest_first_without_sorting(self):
        s = self.plan("emails", "macro")
        # Its own partial index: `sec_id IS NULL` does not make the leading column
        # of (sec_id, date) a constant for the planner, so that index answers this
        # query only with a sort over every unattributed mail.
        self.assertEqual(s["index"], "ix_emails_macro")
        self.assertNotIn("Sort", s["nodes"])
        self.assertEqual(s["rows"], 500)


if __name__ == "__main__":
    unittest.main()
