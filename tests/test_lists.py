"""desk.lists — resolution rules and the transactional apply. All names invented:
the repo is public and the EQ list is not."""
import unittest

from sqlalchemy import insert, select, text

from desk.db import get_engine, init_db, list_members, securities, users, watchlist
from desk.lists import LIST_USERS, Member, Plan, apply_plan, mirror_to_owner, owner_user_ids, plan_corp, plan_eq


def corp(key="acme", maya_id=9001, **kw):
    row = {"key": key, "name": "אקמה", "maya_name": "אקמה נכסים"}
    if maya_id is not None:
        row["maya_id"] = maya_id
    row.update(kw)
    return row


def eq(ticker="ZZZT", exchange="NASDAQ", official_id="123", id_type="CIK", name_he="זד", name_en="Zed Corp"):
    return {"ticker": ticker, "exchange": exchange, "official_id": official_id, "id_type": id_type,
            "name_he": name_he, "name_en": name_en}


def tase(number, name, company_id, primary=True, symbol=None):
    return {"security_number": number, "name": name, "company_id": company_id,
            "is_primary_stock": primary, "symbol": symbol}


class PlanCorp(unittest.TestCase):
    def test_issuer_with_stock_gets_shallow_row(self):
        plan = plan_corp([corp()], secs=[], tase=[tase("1234567", "אקמה נכסים בעמ", 9001)])
        self.assertEqual(plan.members, [Member("corp", "acme", "1234567", "ok", None)])
        row = plan.new_securities[0]
        self.assertEqual(
            (row["sec_id"], row["symbol"], row["market"], row["price_source"], row["yahoo_symbol"],
             row["maya_company_id"], row["asset_type"]),
            ("1234567", "1234567", "TASE", "manual", None, 9001, "stock"))

    def test_known_ticker_is_carried_like_the_ui_does(self):
        plan = plan_corp([corp()], secs=[], tase=[tase("1234567", "אקמה", 9001, symbol="ACME")])
        row = plan.new_securities[0]
        self.assertEqual((row["symbol"], row["yahoo_symbol"], row["price_source"]), ("ACME", "ACME.TA", "yfinance"))

    def test_bond_only_issuer_gets_issuer_row(self):
        plan = plan_corp([corp("bvi", 9002, maya_name="בי.וי לימיטד")], secs=[], tase=[])
        self.assertEqual(plan.members, [Member("corp", "bvi", "MAYA:9002", "ok", None)])
        row = plan.new_securities[0]
        self.assertEqual((row["sec_id"], row["asset_type"], row["name"], row["market"], row["price_source"],
                          row["maya_company_id"]),
                         ("MAYA:9002", "issuer", "בי.וי לימיטד", "TASE", "manual", 9002))
        self.assertIsNotNone(row["asset_type_checked_at"])

    def test_bond_only_issuer_prefers_the_long_registered_name(self):
        plan = plan_corp([corp("bvi", 9002, maya_long_name="בי.וי אחזקות לימיטד")], secs=[], tase=[])
        self.assertEqual(plan.new_securities[0]["name"], "בי.וי אחזקות לימיטד")

    def test_corp_reuses_existing_row(self):
        secs = [{"sec_id": "7654321", "maya_company_id": 9001, "market": "TASE"},
                {"sec_id": "1234567", "maya_company_id": 9001, "market": "TASE"}]
        plan = plan_corp([corp()], secs, [tase("1234567", "x", 9001)])
        self.assertEqual((plan.members[0].sec_id, plan.new_securities), ("1234567", []))

    def test_existing_row_without_the_primary_stock_picks_smallest_sec_id(self):
        secs = [{"sec_id": "7654321", "maya_company_id": 9001, "market": "TASE"},
                {"sec_id": "2222222", "maya_company_id": 9001, "market": "TASE"}]
        plan = plan_corp([corp()], secs, [])
        self.assertEqual((plan.members[0].sec_id, plan.new_securities), ("2222222", []))

    def test_stock_already_in_desk_by_number_is_not_added_again(self):
        secs = [{"sec_id": "1234567", "maya_company_id": None, "market": "TASE"}]
        plan = plan_corp([corp()], secs, [tase("1234567", "x", 9001)])
        self.assertEqual((plan.members[0].sec_id, plan.new_securities), ("1234567", []))

    def test_missing_maya_id_is_unresolved(self):
        m = plan_corp([corp("nomaya", None)], [], []).members[0]
        self.assertEqual((m.status, m.detail, m.sec_id), ("unresolved", "no_maya_id", None))

    def test_bond_only_issuer_without_any_name_falls_back_to_its_key(self):
        plan = plan_corp([{"key": "anon", "maya_id": 9005}], secs=[], tase=[])
        self.assertEqual(plan.new_securities[0]["name"], "anon")

    def test_non_primary_tase_rows_are_ignored(self):
        plan = plan_corp([corp()], [], [tase("5555555", "אקמה אגח א", 9001, primary=False)])
        self.assertEqual(plan.members[0].sec_id, "MAYA:9001")


class PlanEq(unittest.TestCase):
    def test_us_row_carries_cik(self):
        plan = plan_eq([eq()], [], [], lambda s: True)
        row = plan.new_securities[0]
        self.assertEqual((row["sec_id"], row["symbol"], row["yahoo_symbol"], row["name"], row["cik"], row["market"],
                          row["price_source"]),
                         ("ZZZT", "ZZZT", "ZZZT", "Zed Corp", 123, "US", "yfinance"))
        self.assertEqual(plan.members, [Member("eq", "1", "ZZZT", "ok", None)])

    def test_existing_us_row_gets_cik_fill_only(self):
        plan = plan_eq([eq(exchange="NYSE")], [{"sec_id": "ZZZT", "market": "US", "cik": None}], [], lambda s: True)
        self.assertEqual((plan.new_securities, plan.cik_fills), ([], {"ZZZT": 123}))

    def test_us_row_without_a_cik_id_type_has_no_cik(self):
        plan = plan_eq([eq(id_type="LEI", official_id="ABC")], [], [], lambda s: True)
        self.assertEqual((plan.new_securities[0]["cik"], plan.cik_fills), (None, {}))

    def test_global_symbol_comes_from_the_exchange(self):
        seen = []
        plan = plan_eq([eq("QQ9", "LSE", "L1", "LEI")], [], [], lambda s: seen.append(s) or True)
        row = plan.new_securities[0]
        self.assertEqual(seen, ["QQ9.L"])
        self.assertEqual((row["sec_id"], row["symbol"], row["yahoo_symbol"], row["market"], row["price_source"]),
                         ("QQ9.L", "QQ9.L", "QQ9.L", "GLOBAL", "yfinance"))

    def test_every_supported_exchange_suffix(self):
        got = {}
        for ex in ("ASX", "XETRA", "LSE", "TSE", "TWSE"):
            got[ex] = plan_eq([eq("T1", ex, "x", "LEI")], [], [], lambda s: True).members[0].sec_id
        self.assertEqual(got, {"ASX": "T1.AX", "XETRA": "T1.DE", "LSE": "T1.L", "TSE": "T1.T", "TWSE": "T1.TW"})

    def test_existing_global_row_is_not_revalidated(self):
        calls = []
        plan = plan_eq([eq("QQ9", "LSE", "L1", "LEI")], [{"sec_id": "QQ9.L", "market": "GLOBAL"}], [],
                       lambda s: calls.append(s) or False)
        self.assertEqual((calls, plan.members[0].status, plan.new_securities), ([], "ok", []))

    def test_global_without_prices_is_unresolved(self):
        m = plan_eq([eq("QQ9", "TWSE", "1", "UBN")], [], [], lambda s: False).members[0]
        self.assertEqual((m.status, m.detail, m.sec_id), ("unresolved", "global_no_prices", None))

    def test_tase_by_existing_ticker(self):
        secs = [{"sec_id": "1111111", "market": "TASE", "symbol": "ABCD", "yahoo_symbol": "ABCD.TA"}]
        plan = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבגד")], secs, [], lambda s: True)
        self.assertEqual((plan.members[0].sec_id, plan.new_securities), ("1111111", []))

    def test_tase_by_existing_yahoo_symbol_only(self):
        secs = [{"sec_id": "1111111", "market": "TASE", "symbol": "1111111", "yahoo_symbol": "abcd.ta"}]
        plan = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבגד")], secs, [], lambda s: True)
        self.assertEqual(plan.members[0].sec_id, "1111111")

    def test_tase_by_unique_registered_name(self):
        plan = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבגד")], [], [tase("3333333", 'אבגד בע"מ', 77)], lambda s: True)
        self.assertEqual(plan.members[0].sec_id, "3333333")
        self.assertEqual((plan.new_securities[0]["sec_id"], plan.new_securities[0]["maya_company_id"]), ("3333333", 77))

    def test_tase_exact_name_wins_over_prefix_matches(self):
        t = [tase("1", "אבגד בעמ", 1), tase("2", "אבגד החזקות בעמ", 2)]
        plan = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבגד")], [], t, lambda s: True)
        self.assertEqual(plan.members[0].sec_id, "1")

    def test_tase_two_prefix_matches_is_unresolved(self):
        t = [tase("1", "אבגד נכסים בעמ", 1), tase("2", "אבגד החזקות בעמ", 2)]
        m = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבגד")], [], t, lambda s: True).members[0]
        self.assertEqual((m.status, m.detail), ("unresolved", "tase_no_unique_match"))

    def test_tase_name_must_match_a_whole_word_prefix(self):
        m = plan_eq([eq("ABCD", "TASE", "5", "ח.פ.", "אבג")], [], [tase("1", "אבגד בעמ", 1)], lambda s: True).members[0]
        self.assertEqual(m.status, "unresolved")

    def test_unknown_exchange(self):
        m = plan_eq([eq("X", "MOON", "", "")], [], [], lambda s: True).members[0]
        self.assertEqual((m.status, m.detail), ("unresolved", "unknown_exchange"))

    def test_members_never_carry_names_or_tickers(self):
        m = plan_eq([eq("QQ9", "MOON", "", "", "סודי", "Secret")], [], [], lambda s: True).members[0]
        self.assertEqual(m.source_key, "1")
        for leak in ("QQ9", "Secret", "סודי"):
            self.assertNotIn(leak, repr(m))

    def test_source_keys_are_row_numbers(self):
        plan = plan_eq([eq("AA"), eq("BB")], [], [], lambda s: True)
        self.assertEqual([m.source_key for m in plan.members], ["1", "2"])


def sec_row(sec_id, **kw):
    row = {"sec_id": sec_id, "symbol": sec_id, "name": f"name {sec_id}", "asset_type": "stock", "market": "US",
           "price_source": "yfinance", "yahoo_symbol": sec_id, "maya_company_id": None, "cik": None}
    row.update(kw)
    return row


def simple_plan(list_key, ids, cik_fills=None):
    return Plan(new_securities=[sec_row(i) for i in ids], cik_fills=cik_fills or {},
                members=[Member(list_key, str(n + 1), i, "ok", None) for n, i in enumerate(ids)])


class DbCase(unittest.TestCase):
    def setUp(self):
        self.engine = get_engine("sqlite://")
        self.addCleanup(self.engine.dispose)
        init_db(self.engine)

    def q(self, stmt):
        with self.engine.connect() as conn:
            return conn.execute(stmt).all()

    def user_id(self, username):
        return self.q(select(users.c.id).where(users.c.username == username))[0][0]

    def watch(self, username):
        uid = self.user_id(username)
        return sorted(r[0] for r in self.q(select(watchlist.c.sec_id).where(watchlist.c.user_id == uid)))

    def add_user(self, username, auth_uid=None):
        with self.engine.begin() as conn:
            conn.execute(insert(users).values(username=username, auth_uid=auth_uid))
        return self.user_id(username)


class ApplyPlan(DbCase):
    def test_commit_writes_securities_watchlist_members(self):
        counts = apply_plan(self.engine, "corp", simple_plan("corp", ["AAA", "BBB"]), commit=True)
        self.assertEqual(sorted(r[0] for r in self.q(select(securities.c.sec_id))), ["AAA", "BBB"])
        self.assertEqual(self.watch(LIST_USERS["corp"]), ["AAA", "BBB"])
        rows = self.q(select(list_members.c.list_key, list_members.c.source_key, list_members.c.sec_id,
                             list_members.c.status).order_by(list_members.c.source_key))
        self.assertEqual(rows, [("corp", "1", "AAA", "ok"), ("corp", "2", "BBB", "ok")])
        self.assertEqual((counts["securities_inserted"], counts["watch_added"], counts["watch_removed"],
                          counts["members_ok"], counts["members_unresolved"]), (2, 2, 0, 2, 0))

    def test_dry_run_writes_nothing_and_reports_the_same_counts(self):
        counts = apply_plan(self.engine, "corp", simple_plan("corp", ["AAA", "BBB"]), commit=False)
        self.assertEqual(self.q(select(securities.c.sec_id)), [])
        self.assertEqual(self.q(select(list_members.c.sec_id)), [])
        self.assertEqual(self.q(select(users.c.id).where(users.c.username == LIST_USERS["corp"])), [])
        self.assertEqual((counts["securities_inserted"], counts["watch_added"], counts["members_ok"]), (2, 2, 2))

    def test_second_run_is_a_no_op(self):
        apply_plan(self.engine, "corp", simple_plan("corp", ["AAA", "BBB"]), commit=True)
        counts = apply_plan(self.engine, "corp", simple_plan("corp", ["AAA", "BBB"]), commit=True)
        self.assertEqual((counts["securities_inserted"], counts["cik_filled"], counts["watch_added"],
                          counts["watch_removed"], counts["members_ok"]), (0, 0, 0, 0, 2))
        self.assertEqual(len(self.q(select(list_members.c.sec_id))), 2)

    def test_existing_security_row_is_not_overwritten(self):
        with self.engine.begin() as conn:
            conn.execute(insert(securities).values(**sec_row("AAA", name="KEEP", price_source="manual")))
        apply_plan(self.engine, "corp", simple_plan("corp", ["AAA"]), commit=True)
        self.assertEqual(self.q(select(securities.c.name, securities.c.price_source)), [("KEEP", "manual")])

    def test_cik_fill_only_when_null(self):
        with self.engine.begin() as conn:
            conn.execute(insert(securities).values(**sec_row("AAA", cik=7)))
            conn.execute(insert(securities).values(**sec_row("BBB")))
        plan = Plan(new_securities=[], cik_fills={"AAA": 99, "BBB": 42},
                    members=[Member("eq", "1", "AAA", "ok", None), Member("eq", "2", "BBB", "ok", None)])
        counts = apply_plan(self.engine, "eq", plan, commit=True)
        self.assertEqual(sorted(self.q(select(securities.c.sec_id, securities.c.cik))), [("AAA", 7), ("BBB", 42)])
        self.assertEqual(counts["cik_filled"], 1)

    def test_unresolved_members_are_recorded_but_not_watched(self):
        plan = Plan(new_securities=[sec_row("AAA")], cik_fills={},
                    members=[Member("eq", "1", "AAA", "ok", None), Member("eq", "2", None, "unresolved", "unknown_exchange")])
        counts = apply_plan(self.engine, "eq", plan, commit=True)
        self.assertEqual(self.watch(LIST_USERS["eq"]), ["AAA"])
        self.assertEqual(self.q(select(list_members.c.status, list_members.c.detail).where(list_members.c.source_key == "2")),
                         [("unresolved", "unknown_exchange")])
        self.assertEqual((counts["members_ok"], counts["members_unresolved"]), (1, 1))

    def test_removal_touches_only_the_list_user(self):
        apply_plan(self.engine, "corp", simple_plan("corp", ["AAA", "BBB"]), commit=True)
        person = self.add_user("person")
        with self.engine.begin() as conn:
            conn.execute(insert(watchlist).values(user_id=person, sec_id="BBB"))
        counts = apply_plan(self.engine, "corp", simple_plan("corp", ["AAA"]), commit=True)
        self.assertEqual(self.watch(LIST_USERS["corp"]), ["AAA"])
        self.assertEqual(self.watch("person"), ["BBB"])
        self.assertEqual(len(self.q(select(securities.c.sec_id).where(securities.c.sec_id == "BBB"))), 1)
        self.assertEqual(counts["watch_removed"], 1)

    def test_lists_do_not_disturb_each_other(self):
        apply_plan(self.engine, "corp", simple_plan("corp", ["AAA"]), commit=True)
        apply_plan(self.engine, "eq", simple_plan("eq", ["BBB"]), commit=True)
        apply_plan(self.engine, "corp", simple_plan("corp", ["AAA"]), commit=True)
        self.assertEqual(sorted(self.q(select(list_members.c.list_key, list_members.c.sec_id))),
                         [("corp", "AAA"), ("eq", "BBB")])
        self.assertEqual(self.watch(LIST_USERS["eq"]), ["BBB"])

    def test_refuses_empty_plan(self):
        with self.assertRaises(ValueError):
            apply_plan(self.engine, "corp", Plan([], {}, []), commit=True)

    def test_shrink_guard(self):
        ten = [f"S{n:02d}" for n in range(10)]
        apply_plan(self.engine, "corp", simple_plan("corp", ten), commit=True)
        with self.assertRaises(ValueError):
            apply_plan(self.engine, "corp", simple_plan("corp", ten[:4]), commit=True)
        self.assertEqual(len(self.watch(LIST_USERS["corp"])), 10)
        apply_plan(self.engine, "corp", simple_plan("corp", ten[:4]), commit=True, force=True)
        self.assertEqual(len(self.watch(LIST_USERS["corp"])), 4)

    def test_a_failure_midway_leaves_nothing_behind(self):
        # Second member points at a security that does not exist and is not in
        # new_securities: on Postgres the FK rejects it; here the plan itself is
        # rejected before any write.
        plan = Plan(new_securities=[sec_row("AAA")], cik_fills={},
                    members=[Member("corp", "1", "AAA", "ok", None), Member("corp", "2", "GHOST", "ok", None)])
        with self.assertRaises(ValueError):
            apply_plan(self.engine, "corp", plan, commit=True)
        self.assertEqual(self.q(select(securities.c.sec_id)), [])


class OwnerMirror(DbCase):
    def seed(self, ids):
        with self.engine.begin() as conn:
            for i in ids:
                conn.execute(insert(securities).values(**sec_row(i)))

    def positions(self, username):
        uid = self.user_id(username)
        return self.q(select(watchlist.c.sec_id, watchlist.c.position).where(watchlist.c.user_id == uid)
                      .order_by(watchlist.c.position))

    def test_adds_missing_list_companies_after_the_existing_order(self):
        self.seed(["OLD", "AAA", "BBB"])
        me = self.add_user("me")
        with self.engine.begin() as conn:
            conn.execute(insert(watchlist).values(user_id=me, sec_id="OLD", position=5))
        counts = mirror_to_owner(self.engine, me, {"AAA", "BBB"}, set(), commit=True)
        self.assertEqual(self.positions("me"), [("OLD", 5), ("AAA", 6), ("BBB", 7)])
        self.assertEqual((counts["owner_added"], counts["owner_removed"], counts["owner_backed_up"]), (2, 0, 0))

    def test_removes_only_companies_that_left_the_lists(self):
        self.seed(["MINE", "AAA", "GONE"])
        me = self.add_user("me")
        with self.engine.begin() as conn:
            for n, i in enumerate(["MINE", "AAA", "GONE"]):
                conn.execute(insert(watchlist).values(user_id=me, sec_id=i, position=n + 1))
        counts = mirror_to_owner(self.engine, me, {"AAA"}, {"AAA", "GONE"}, commit=True)
        self.assertEqual(self.watch("me"), ["AAA", "MINE"])
        self.assertEqual(counts["owner_removed"], 1)

    def test_replace_backs_up_then_keeps_only_the_lists(self):
        self.seed(["MINE", "AAA", "BBB"])
        me = self.add_user("me")
        with self.engine.begin() as conn:
            conn.execute(insert(watchlist).values(user_id=me, sec_id="MINE", position=1))
            conn.execute(insert(watchlist).values(user_id=me, sec_id="AAA", position=2))
        counts = mirror_to_owner(self.engine, me, {"AAA", "BBB"}, set(), commit=True, replace=True)
        self.assertEqual(self.watch("me"), ["AAA", "BBB"])
        backup = sorted(self.q(text("select user_id, sec_id, position from watchlist_backup")))
        self.assertEqual(backup, [(me, "AAA", 2), (me, "MINE", 1)])
        self.assertEqual((counts["owner_added"], counts["owner_removed"], counts["owner_backed_up"]), (1, 1, 2))

    def test_replace_with_an_empty_target_is_refused(self):
        me = self.add_user("me")
        with self.assertRaises(ValueError):
            mirror_to_owner(self.engine, me, set(), set(), commit=True, replace=True)

    def test_dry_run_changes_nothing(self):
        self.seed(["MINE", "AAA"])
        me = self.add_user("me")
        with self.engine.begin() as conn:
            conn.execute(insert(watchlist).values(user_id=me, sec_id="MINE", position=1))
        counts = mirror_to_owner(self.engine, me, {"AAA"}, set(), commit=False, replace=True)
        self.assertEqual(self.watch("me"), ["MINE"])
        self.assertEqual(self.q(text("select count(*) from watchlist_backup")), [(0,)])
        self.assertEqual((counts["owner_added"], counts["owner_removed"]), (1, 1))

    def test_other_users_are_never_touched(self):
        self.seed(["AAA", "THEIRS"])
        me, other = self.add_user("me"), self.add_user("other")
        with self.engine.begin() as conn:
            conn.execute(insert(watchlist).values(user_id=other, sec_id="THEIRS", position=1))
        mirror_to_owner(self.engine, me, {"AAA"}, set(), commit=True, replace=True)
        self.assertEqual(self.watch("other"), ["THEIRS"])

    def test_owner_is_the_user_linked_to_an_admin_profile(self):
        admin = self.add_user("admin", "11111111-1111-1111-1111-111111111111")
        self.add_user("plain", "22222222-2222-2222-2222-222222222222")
        self.add_user("list:corp")
        with self.engine.begin() as conn:
            conn.execute(text("create table profiles (id text primary key, is_admin boolean)"))
            stored = dict(conn.execute(text("select username, auth_uid from users")).all())
            conn.execute(text("insert into profiles values (:i, :a)"), [{"i": stored["admin"], "a": True},
                                                                         {"i": stored["plain"], "a": False}])
        self.assertEqual(owner_user_ids(self.engine), [admin])

    def test_no_profiles_table_means_no_owner(self):
        self.add_user("me", "11111111-1111-1111-1111-111111111111")
        self.assertEqual(owner_user_ids(self.engine), [])


if __name__ == "__main__":
    unittest.main()
