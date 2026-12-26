import os
import tempfile
import unittest

from sqlalchemy import inspect, text

from desk.db import get_engine, init_db, list_members, watchlist
from desk.migrate import apply_file, split_statements


class SplitStatements(unittest.TestCase):
    def test_splits_on_semicolons_and_drops_comments(self):
        sql = "-- header; not a statement\ncreate table a (x int); -- trailing; note\n\ninsert into a values (1);\n"
        self.assertEqual(split_statements(sql), ["create table a (x int)", "insert into a values (1)"])

    def test_blank_and_comment_only_file_has_no_statements(self):
        self.assertEqual(split_statements("-- nothing here\n\n  \n"), [])

    def test_refuses_dollar_quoted_bodies(self):
        # A function body holds semicolons the naive splitter would cut through.
        with self.assertRaises(ValueError):
            split_statements("create function f() returns int as $$ select 1; $$ language sql;")

    def test_refuses_percent_signs(self):
        # The driver would read % as a parameter marker.
        with self.assertRaises(ValueError):
            split_statements("select 'a%b';")


class ApplyFile(unittest.TestCase):
    def setUp(self):
        self.engine = get_engine("sqlite://")
        self.addCleanup(self.engine.dispose)

    def _write(self, body):
        fd, path = tempfile.mkstemp(suffix=".sql")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(body)
        self.addCleanup(os.remove, path)
        return path

    def test_applies_every_statement(self):
        path = self._write("create table t1 (x integer);\ncreate table t2 (y integer);\n")
        self.assertEqual(apply_file(self.engine, path), 2)
        self.assertEqual({"t1", "t2"} <= set(inspect(self.engine).get_table_names()), True)

    def test_a_failing_statement_rolls_the_whole_file_back(self):
        # Rows, not tables: the stdlib sqlite driver autocommits DDL, so only DML
        # shows the one-transaction-per-file property here (Postgres, the real
        # target, rolls DDL back too).
        with self.engine.begin() as conn:
            conn.execute(text("create table t3 (x integer)"))
        path = self._write("insert into t3 values (1);\ninsert into no_such_table values (1);\n")
        with self.assertRaises(Exception):
            apply_file(self.engine, path)
        with self.engine.connect() as conn:
            self.assertEqual(conn.execute(text("select count(*) from t3")).scalar(), 0)


class Schema(unittest.TestCase):
    def test_init_db_creates_list_members(self):
        engine = get_engine("sqlite://")
        self.addCleanup(engine.dispose)
        init_db(engine)
        cols = {c["name"] for c in inspect(engine).get_columns("list_members")}
        self.assertEqual(cols, {"list_key", "source_key", "sec_id", "status", "detail", "checked_at"})

    def test_watchlist_has_position(self):
        self.assertIn("position", watchlist.c)
        self.assertEqual(list_members.primary_key.columns.keys(), ["list_key", "source_key"])


if __name__ == "__main__":
    unittest.main()
