"""desk.collect_lists — the sync around desk.lists. Invented names only."""
import logging
import unittest
from unittest import mock

from sqlalchemy import insert, select, text

from desk import collect_lists
from desk.collect_enrich import tase_needing_enrichment
from desk.collect_lists import parse_corp_json, parse_eq_csv, sync
from desk.db import get_engine, init_db, list_members, securities, users, watchlist
from desk.lists import LIST_USERS

CORP = [{"key": "acme", "name": "אקמה", "maya_name": "אקמה נכסים", "maya_id": 9001},
        {"key": "bvi", "name": "בי.וי", "maya_name": "בי.וי לימיטד", "maya_id": 9002}]
EQ = [{"ticker": "ZZZT", "exchange": "NASDAQ", "official_id": "123", "id_type": "CIK", "name_he": "זדקורפ", "name_en": "Zedcorp"},
      {"ticker": "QQ9", "exchange": "LSE", "official_id": "L1", "id_type": "LEI", "name_he": "קיוניין", "name_en": "Quenine"}]
EQ_SECRETS = ("ZZZT", "QQ9", "זדקורפ", "קיוניין", "Zedcorp", "Quenine")


def setUpModule():
    # The module under test logs its counters at INFO; keep the test run quiet.
    # assertLogs still captures (it sets the named logger's own level).
    logging.getLogger().setLevel(logging.ERROR)


def tearDownModule():
    logging.getLogger().setLevel(logging.INFO)


class DbCase(unittest.TestCase):
    def setUp(self):
        self.engine = get_engine("sqlite://")
        self.addCleanup(self.engine.dispose)
        init_db(self.engine)

    def q(self, stmt):
        with self.engine.connect() as conn:
            return conn.execute(stmt).all()

    def watch(self, username):
        rows = self.q(select(watchlist.c.sec_id).join(users, users.c.id == watchlist.c.user_id)
                      .where(users.c.username == username))
        return sorted(r[0] for r in rows)

    def run_sync(self, **kw):
        args = dict(corp=CORP, eq=EQ, commit=True, validate_global=lambda s: True)
        args.update(kw)
        return sync(self.engine, **args)


class Sync(DbCase):
    def test_both_lists_are_applied(self):
        out = self.run_sync()
        self.assertEqual(self.watch(LIST_USERS["corp"]), ["MAYA:9001", "MAYA:9002"])
        self.assertEqual(self.watch(LIST_USERS["eq"]), ["QQ9.L", "ZZZT"])
        self.assertEqual((out["corp"]["read"], out["corp"]["members_ok"], out["eq"]["read"], out["eq"]["members_ok"]),
                         (2, 2, 2, 2))

    def test_source_failure_skips_that_list_only(self):
        self.run_sync()
        out = self.run_sync(corp=None, eq=EQ[:1] + [dict(EQ[1], ticker="RR7")])
        self.assertNotIn("corp", out)
        self.assertEqual(self.watch(LIST_USERS["corp"]), ["MAYA:9001", "MAYA:9002"])
        self.assertEqual(self.watch(LIST_USERS["eq"]), ["RR7.L", "ZZZT"])

    def test_an_empty_source_does_not_empty_the_list(self):
        self.run_sync()
        out = self.run_sync(corp=[])
        self.assertNotIn("corp", out)
        self.assertEqual(self.watch(LIST_USERS["corp"]), ["MAYA:9001", "MAYA:9002"])

    def test_one_list_crashing_does_not_stop_the_other(self):
        def boom(*a, **k):
            raise RuntimeError("row ZZZT exploded")
        with mock.patch.object(collect_lists, "plan_corp", boom), self.assertLogs("collect_lists", level="WARNING") as cap:
            out = self.run_sync()
        self.assertNotIn("corp", out)
        self.assertEqual(self.watch(LIST_USERS["eq"]), ["QQ9.L", "ZZZT"])
        self.assertIn("RuntimeError", "\n".join(cap.output))
        self.assertNotIn("ZZZT", "\n".join(cap.output))

    def test_a_skipped_list_says_why_in_an_annotation(self):
        # Run logs are not readable from everywhere; annotations are.
        with mock.patch.object(collect_lists, "annotate") as ann:
            self.run_sync(corp=None)
        self.assertIn(("warning", "LISTS corp", "source unavailable or empty — list left as it is"),
                      [c.args for c in ann.call_args_list])

    def test_a_refused_plan_says_why_in_an_annotation(self):
        self.run_sync()
        many = [{"key": f"k{n}", "name": "n", "maya_name": "n", "maya_id": 9100 + n} for n in range(10)]
        self.run_sync(corp=many)
        with mock.patch.object(collect_lists, "annotate") as ann:
            self.run_sync(corp=many[:3])
        notes = [c.args for c in ann.call_args_list if c.args[1] == "LISTS corp"]
        self.assertEqual(notes[0][0], "warning")
        self.assertIn("shrink guard", notes[0][2])

    def test_dry_run_writes_nothing(self):
        out = self.run_sync(commit=False)
        self.assertEqual(self.q(select(securities.c.sec_id)), [])
        self.assertEqual(self.q(select(list_members.c.sec_id)), [])
        self.assertEqual(out["corp"]["securities_inserted"], 2)

    def test_eq_logs_have_no_names(self):
        with self.assertLogs("collect_lists", level="DEBUG") as cap:
            self.run_sync(eq=EQ + [dict(EQ[0], ticker="NOPE1", exchange="MOON")])
        joined = "\n".join(cap.output)
        for secret in EQ_SECRETS + ("NOPE1",):
            self.assertNotIn(secret, joined)
        self.assertIn("LISTS eq read=3 ok=2 unresolved=1", joined)

    def test_corp_log_names_what_was_not_placed(self):
        with self.assertLogs("collect_lists", level="INFO") as cap:
            self.run_sync(corp=CORP + [{"key": "nomaya", "name": "x", "maya_name": "x"}])
        self.assertIn("nomaya", "\n".join(cap.output))


class OwnerMirrorInSync(DbCase):
    def make_admin(self, extra=("OLD1",)):
        with self.engine.begin() as conn:
            conn.execute(insert(users).values(username="boss", auth_uid="11111111-1111-1111-1111-111111111111"))
            conn.execute(text("create table profiles (id text primary key, is_admin boolean)"))
            stored = conn.execute(text("select auth_uid from users where username = 'boss'")).scalar()
            conn.execute(text("insert into profiles values (:i, :a)"), {"i": stored, "a": True})
            uid = conn.execute(select(users.c.id).where(users.c.username == "boss")).scalar()
            for n, sec_id in enumerate(extra):
                conn.execute(insert(securities).values(sec_id=sec_id, symbol=sec_id, name=sec_id, asset_type="stock", market="US"))
                conn.execute(insert(watchlist).values(user_id=uid, sec_id=sec_id, position=n + 1))

    def test_admin_watchlist_gains_the_list_companies_and_keeps_its_own(self):
        self.make_admin()
        out = self.run_sync()
        self.assertEqual(self.watch("boss"), ["MAYA:9001", "MAYA:9002", "OLD1", "QQ9.L", "ZZZT"])
        self.assertEqual(out["owner"]["owner_added"], 4)

    def test_replace_keeps_only_the_lists_and_backs_up(self):
        self.make_admin()
        out = self.run_sync(replace_owner=True)
        self.assertEqual(self.watch("boss"), ["MAYA:9001", "MAYA:9002", "QQ9.L", "ZZZT"])
        self.assertEqual(self.q(text("select sec_id from watchlist_backup")), [("OLD1",)])
        self.assertEqual(out["owner"]["owner_backed_up"], 1)

    def test_replace_is_refused_unless_both_lists_synced_in_this_run(self):
        self.make_admin()
        self.run_sync()
        out = self.run_sync(eq=None, replace_owner=True)
        self.assertIn("OLD1", self.watch("boss"))
        self.assertEqual(self.q(text("select count(*) from watchlist_backup")), [(0,)])
        self.assertEqual(out["owner"]["owner_removed"], 0)

    def test_a_company_that_left_a_list_leaves_the_admin_watchlist(self):
        self.make_admin()
        self.run_sync()
        self.run_sync(corp=CORP[:1] + [{"key": "new", "name": "n", "maya_name": "n", "maya_id": 9003}])
        self.assertEqual(self.watch("boss"), ["MAYA:9001", "MAYA:9003", "OLD1", "QQ9.L", "ZZZT"])

    def test_a_list_that_failed_this_run_is_not_removed_from_the_admin(self):
        self.make_admin()
        self.run_sync()
        self.run_sync(corp=None)
        self.assertEqual(self.watch("boss"), ["MAYA:9001", "MAYA:9002", "OLD1", "QQ9.L", "ZZZT"])

    def test_dry_run_leaves_the_admin_watchlist_alone(self):
        self.make_admin()
        out = self.run_sync(commit=False, replace_owner=True)
        self.assertEqual(self.watch("boss"), ["OLD1"])
        self.assertEqual((out["owner"]["owner_added"], out["owner"]["owner_removed"]), (4, 1))

    def test_no_admin_means_no_owner_section(self):
        self.assertNotIn("owner", self.run_sync())


class Parsing(unittest.TestCase):
    def test_eq_csv_with_bom(self):
        rows = parse_eq_csv("\ufeffticker,exchange,name_en\nAA1,NYSE,Alpha One\n")
        self.assertEqual(rows, [{"ticker": "AA1", "exchange": "NYSE", "name_en": "Alpha One"}])

    def test_eq_csv_without_the_expected_columns_is_rejected(self):
        self.assertIsNone(parse_eq_csv("<html>Bad credentials</html>"))
        self.assertIsNone(parse_eq_csv("ticker,exchange\n"))

    def test_corp_json_list(self):
        self.assertEqual(parse_corp_json('[{"key": "a", "name": "n", "maya_id": 1}]'),
                         [{"key": "a", "name": "n", "maya_id": 1}])

    def test_corp_json_of_the_wrong_shape_is_rejected(self):
        for bad in ('{"message": "Not Found"}', "[]", '[{"name": "no key"}]', "not json"):
            self.assertIsNone(parse_corp_json(bad), bad)


class Main(DbCase):
    def patched(self, **kw):
        base = dict(get_engine=lambda: self.engine, fetch_corp=lambda: CORP, fetch_eq=lambda token: EQ,
                    global_validator=lambda: (lambda sym: True))
        base.update(kw)
        return mock.patch.multiple(collect_lists, **base)

    def test_dry_run_is_the_default(self):
        with self.patched():
            self.assertEqual(collect_lists.main([]), 0)
        self.assertEqual(self.q(select(list_members.c.sec_id)), [])

    def test_commit_flag_writes(self):
        with self.patched():
            self.assertEqual(collect_lists.main(["--commit"]), 0)
        self.assertEqual(len(self.q(select(list_members.c.sec_id))), 4)

    def test_a_crash_is_fail_soft_and_leaks_no_message(self):
        def boom():
            raise RuntimeError("row for ZZZT exploded")
        with self.patched(fetch_corp=boom), self.assertLogs("collect_lists", level="WARNING") as cap:
            self.assertEqual(collect_lists.main(["--commit"]), 0)
        self.assertNotIn("ZZZT", "\n".join(cap.output))
        self.assertIn("RuntimeError", "\n".join(cap.output))


class Enrich(DbCase):
    def test_enrich_skips_issuer_rows(self):
        with self.engine.begin() as conn:
            conn.execute(insert(users).values(username="u"))
            uid = conn.execute(select(users.c.id).where(users.c.username == "u")).scalar()
            for sec_id, asset_type in (("1234567", "stock"), ("MAYA:9002", "issuer")):
                conn.execute(insert(securities).values(sec_id=sec_id, symbol=sec_id, name=sec_id, asset_type=asset_type,
                                                       market="TASE", price_source="manual"))
                conn.execute(insert(watchlist).values(user_id=uid, sec_id=sec_id))
        self.assertEqual([s["sec_id"] for s in tase_needing_enrichment(self.engine)], ["1234567"])


if __name__ == "__main__":
    unittest.main()
