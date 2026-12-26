"""System lists (EQ / CORP): who belongs, and how each company maps onto a
`securities` row. Pure planning + one transactional apply — no network here
(desk.collect_lists does the fetching and calls in).

A list's companies are recorded twice, in the same transaction:
  * as `watchlist` rows of a login-less list user ("list:eq" / "list:corp") —
    the collectors work on the UNION of every watchlist, so this is what makes
    news, filings and prices get gathered, with no collector knowing about lists;
  * in `list_members` — which list a company came from and whether it could be
    placed. The dashboard (admin only) and META read that.

No-guess policy, as everywhere in DESK: a company that cannot be placed with
certainty becomes an `unresolved` member with a reason CODE. Members never
carry a company name or ticker — the EQ list is private and this repo, and its
run logs, are public.
"""
import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable

from sqlalchemy import delete, func, select, text, update

from desk.db import insert_ignore, list_members, securities, users, watchlist, watchlist_backup

LIST_USERS = {"eq": "list:eq", "corp": "list:corp"}
US_EXCHANGES = {"NASDAQ", "NYSE"}
# Exchange -> Yahoo suffix. A deterministic mapping from the list's own exchange
# column, NOT a search: Yahoo search is unsafe to auto-pick from (same-ticker
# collisions), which is exactly why the symbol is built and then only validated.
EXCHANGE_SUFFIX = {"ASX": ".AX", "XETRA": ".DE", "LSE": ".L", "TSE": ".T", "TWSE": ".TW"}


@dataclass(frozen=True)
class Member:
    list_key: str  # 'eq' | 'corp'
    source_key: str  # corp: issuers.json `key`; eq: 1-based row number
    sec_id: str | None  # None when unresolved
    status: str  # 'ok' | 'unresolved'
    detail: str | None  # reason code when unresolved — never a name or ticker


@dataclass
class Plan:
    new_securities: list[dict]  # complete `securities` rows; never for an existing sec_id
    cik_fills: dict[str, int]  # sec_id -> cik, applied only where cik IS NULL
    members: list[Member]


def _row(sec_id, symbol, name, market, price_source, yahoo_symbol=None, maya_company_id=None, cik=None,
         asset_type="stock", checked=False) -> dict:
    return {
        "sec_id": sec_id, "symbol": symbol, "name": name, "asset_type": asset_type, "market": market,
        "price_source": price_source, "yahoo_symbol": yahoo_symbol, "maya_company_id": maya_company_id,
        "cik": cik, "asset_type_checked_at": datetime.now(timezone.utc) if checked else None,
    }


_TASE_NAME_TAIL = re.compile(r"(\s*/[A-Za-z]{2,4}/?)+\s*$")


def _tase_row(t: dict, company_id) -> dict:
    """The same SHALLOW row the dashboard writes for a TASE add (useSearch.js
    taseCandidate): no ticker is guessed; collect_enrich resolves it later."""
    num = str(t["security_number"])
    sym = t.get("symbol") or None
    name = _TASE_NAME_TAIL.sub("", t["name"]).strip() or t["name"]
    return _row(num, sym or num, name, "TASE", "yfinance" if sym else "manual",
                yahoo_symbol=f"{sym}.TA" if sym else None,
                maya_company_id=int(company_id) if company_id is not None else None)


def _primary_by_company(tase: list[dict]) -> dict[int, dict]:
    out: dict[int, dict] = {}
    for t in sorted(tase, key=lambda r: str(r["security_number"])):
        if t.get("is_primary_stock") and t.get("company_id") is not None:
            out.setdefault(int(t["company_id"]), t)
    return out


def plan_corp(issuers: list[dict], secs: list[dict], tase: list[dict]) -> Plan:
    """CORP issuers (identified by MAYA company id) -> members + rows to add."""
    existing = {s["sec_id"] for s in secs}
    by_company: dict[int, list[str]] = defaultdict(list)
    for s in secs:
        if s.get("maya_company_id") is not None:
            by_company[int(s["maya_company_id"])].append(s["sec_id"])
    primary = _primary_by_company(tase)

    plan = Plan([], {}, [])
    planned: set[str] = set()
    for issuer in issuers:
        key = str(issuer.get("key") or "")
        if not issuer.get("maya_id"):
            plan.members.append(Member("corp", key, None, "unresolved", "no_maya_id"))
            continue
        cid = int(issuer["maya_id"])
        stock = primary.get(cid)
        stock_id = str(stock["security_number"]) if stock else None
        if by_company.get(cid):
            # Already in DESK under this company id: reuse that row. Filings are
            # UNIQUE per MAYA report, so a second row for the same company would
            # see only whichever of the two the collector happened to file under.
            sec_id = stock_id if stock_id in by_company[cid] else min(by_company[cid])
        elif stock_id:
            sec_id = stock_id
            if sec_id not in existing and sec_id not in planned:
                plan.new_securities.append(_tase_row(stock, cid))
        else:
            # Bond-only issuer: no traded stock, so no security number to key on.
            # market='TASE' gets it Hebrew news + MAYA filings; no price, ever.
            sec_id = f"MAYA:{cid}"
            if sec_id not in existing and sec_id not in planned:
                plan.new_securities.append(_row(
                    sec_id, sec_id,
                    issuer.get("maya_long_name") or issuer.get("maya_name") or issuer.get("name") or key or sec_id,
                    "TASE", "manual", maya_company_id=cid, asset_type="issuer", checked=True))
        planned.add(sec_id)
        plan.members.append(Member("corp", key, sec_id, "ok", None))
    return plan


_QUOTES = re.compile("[\"'`׳״‘’“”]")
_NON_WORD = re.compile(r"[^0-9A-Za-z֐-׿]+")


def _norm_name(name: str | None) -> str:
    s = _NON_WORD.sub(" ", _QUOTES.sub("", name or "")).strip()
    return re.sub(r"\s*בעמ$", "", s).strip()


def _tase_by_name(name_he: str, tase: list[dict]) -> dict | None:
    """The ONE primary stock whose registered name is this name: an exact match
    wins; failing that, a single whole-word prefix match. Anything else is None."""
    target = _norm_name(name_he)
    if not target:
        return None
    primaries = [t for t in tase if t.get("is_primary_stock")]
    exact = [t for t in primaries if _norm_name(t["name"]) == target]
    if len(exact) == 1:
        return exact[0]
    if exact:
        return None
    prefix = [t for t in primaries if _norm_name(t["name"]).startswith(target + " ")]
    return prefix[0] if len(prefix) == 1 else None


def plan_eq(rows: list[dict], secs: list[dict], tase: list[dict], validate_global: Callable[[str], bool]) -> Plan:
    """EQ universe rows (ticker + exchange) -> members + rows to add.
    `validate_global(symbol)` is asked only about symbols not yet in DESK."""
    existing = {s["sec_id"] for s in secs}
    plan = Plan([], {}, [])
    planned: set[str] = set()

    def ok(key: str, sec_id: str, new_row: dict | None = None) -> None:
        if new_row is not None and sec_id not in existing and sec_id not in planned:
            plan.new_securities.append(new_row)
        planned.add(sec_id)
        plan.members.append(Member("eq", key, sec_id, "ok", None))

    def unresolved(key: str, code: str) -> None:
        plan.members.append(Member("eq", key, None, "unresolved", code))

    for n, r in enumerate(rows, start=1):
        key = str(n)
        ticker = (r.get("ticker") or "").strip()
        exchange = (r.get("exchange") or "").strip().upper()
        if exchange in US_EXCHANGES:
            raw = (r.get("official_id") or "").strip()
            cik = int(raw) if r.get("id_type") == "CIK" and raw.isdigit() else None
            if ticker in existing:
                if cik is not None:
                    plan.cik_fills[ticker] = cik
                ok(key, ticker)
            else:
                ok(key, ticker, _row(ticker, ticker, r.get("name_en") or ticker, "US", "yfinance",
                                     yahoo_symbol=ticker, cik=cik))
        elif exchange == "TASE":
            want = ticker.upper()
            hits = [s for s in secs if s.get("market") == "TASE" and want and (
                str(s.get("symbol") or "").upper() == want or str(s.get("yahoo_symbol") or "").upper() == want + ".TA")]
            if len(hits) == 1:
                ok(key, hits[0]["sec_id"])
                continue
            match = _tase_by_name(r.get("name_he") or "", tase)
            if match is None:
                unresolved(key, "tase_no_unique_match")
            else:
                ok(key, str(match["security_number"]), _tase_row(match, match.get("company_id")))
        elif exchange in EXCHANGE_SUFFIX:
            sym = ticker + EXCHANGE_SUFFIX[exchange]
            if sym in existing or sym in planned:
                ok(key, sym)
            elif validate_global(sym):
                ok(key, sym, _row(sym, sym, r.get("name_en") or sym, "GLOBAL", "yfinance", yahoo_symbol=sym))
            else:
                unresolved(key, "global_no_prices")
        else:
            unresolved(key, "unknown_exchange")
    return plan


def apply_plan(engine, list_key: str, plan: Plan, *, commit: bool, force: bool = False) -> dict:
    """Write one list in ONE transaction; with commit=False the same statements
    run and are rolled back, so the counts are what a real run would do.

    Guards: an empty plan is refused (a source that could not be read must not
    empty a list), and so is one that would drop the list below half its current
    size (a garbled source) unless force=True. Counts come from what the DB
    RETURNS, never from intent."""
    if list_key not in LIST_USERS:
        raise ValueError(f"unknown list {list_key!r}")
    if not plan.members:
        raise ValueError("refusing to apply an empty list")
    desired = sorted({m.sec_id for m in plan.members if m.status == "ok" and m.sec_id})
    now = datetime.now(timezone.utc)
    counts = {"securities_inserted": 0, "cik_filled": 0, "watch_added": 0, "watch_removed": 0,
              "members_ok": 0, "members_unresolved": 0}

    conn = engine.connect()
    trans = conn.begin()
    try:
        for row in plan.new_securities:
            stmt = insert_ignore(engine, securities, ["sec_id"]).values(**row).returning(securities.c.sec_id)
            counts["securities_inserted"] += conn.execute(stmt).first() is not None
        known = {r[0] for r in conn.execute(select(securities.c.sec_id).where(securities.c.sec_id.in_(desired)))}
        if set(desired) - known:
            raise ValueError(f"{len(set(desired) - known)} member(s) point at a security that does not exist")
        for sec_id, cik in plan.cik_fills.items():
            stmt = (update(securities).where(securities.c.sec_id == sec_id, securities.c.cik.is_(None))
                    .values(cik=int(cik)).returning(securities.c.sec_id))
            counts["cik_filled"] += conn.execute(stmt).first() is not None

        username = LIST_USERS[list_key]
        conn.execute(insert_ignore(engine, users, ["username"]).values(username=username))
        uid = conn.execute(select(users.c.id).where(users.c.username == username)).scalar_one()
        current = {r[0] for r in conn.execute(select(watchlist.c.sec_id).where(watchlist.c.user_id == uid))}
        if current and len(desired) * 2 < len(current) and not force:
            raise ValueError(f"shrink guard: list would drop from {len(current)} to {len(desired)}")

        for sec_id in desired:
            if sec_id not in current:
                stmt = (insert_ignore(engine, watchlist, ["user_id", "sec_id"])
                        .values(user_id=uid, sec_id=sec_id).returning(watchlist.c.id))
                counts["watch_added"] += conn.execute(stmt).first() is not None
        extra = sorted(current - set(desired))
        if extra:
            stmt = (delete(watchlist).where(watchlist.c.user_id == uid, watchlist.c.sec_id.in_(extra))
                    .returning(watchlist.c.id))
            counts["watch_removed"] = len(conn.execute(stmt).all())

        conn.execute(delete(list_members).where(list_members.c.list_key == list_key))
        for m in plan.members:
            conn.execute(list_members.insert().values(
                list_key=list_key, source_key=m.source_key, sec_id=m.sec_id, status=m.status,
                detail=m.detail, checked_at=now))
            counts["members_ok" if m.status == "ok" else "members_unresolved"] += 1

        if commit:
            trans.commit()
        else:
            trans.rollback()
    except Exception:
        trans.rollback()
        raise
    finally:
        conn.close()
    return counts


def listed_by_list(engine) -> dict[str, set[str]]:
    """Placed ('ok') securities per list, as stored right now."""
    out: dict[str, set[str]] = defaultdict(set)
    with engine.connect() as conn:
        rows = conn.execute(select(list_members.c.list_key, list_members.c.sec_id).where(
            list_members.c.status == "ok", list_members.c.sec_id.is_not(None)))
        for list_key, sec_id in rows:
            out[list_key].add(sec_id)
    return dict(out)


def owner_user_ids(engine) -> list[int]:
    """`users` rows linked to an ADMIN profile — whose personal watchlist mirrors
    the lists. `profiles` is Supabase-side (sql/005) and absent from a local
    SQLite DB: no table means no owner, and the mirror is simply skipped."""
    try:
        with engine.connect() as conn:
            rows = conn.execute(text(
                "select u.id from users u join profiles p on p.id = u.auth_uid where p.is_admin order by u.id"))
            return [int(r[0]) for r in rows]
    except Exception:
        return []


def mirror_to_owner(engine, user_id: int, desired: set[str], previously_listed: set[str], *,
                    commit: bool, replace: bool = False) -> dict:
    """Keep one personal watchlist in step with the lists.

    Normal run: add list companies that are missing (appended after the user's
    own order) and remove only those that WERE listed and no longer are —
    anything the user added by hand is left alone.
    replace=True (one-off, explicit): copy the whole current watchlist into
    watchlist_backup, then remove everything that is not on a list."""
    desired = set(desired)
    if replace and not desired:
        raise ValueError("refusing to replace a watchlist with nothing")
    now = datetime.now(timezone.utc)
    counts = {"owner_added": 0, "owner_removed": 0, "owner_backed_up": 0}

    conn = engine.connect()
    trans = conn.begin()
    try:
        rows = conn.execute(select(watchlist.c.sec_id, watchlist.c.added_at, watchlist.c.position)
                            .where(watchlist.c.user_id == user_id)).all()
        current = {r.sec_id for r in rows}
        if not commit:
            # A dry run cannot execute these writes and roll back: the list
            # securities themselves were not committed, so the inserts would trip
            # the FK. The plan is set arithmetic anyway — report it as such.
            gone = (current - desired) if replace else ((current & set(previously_listed)) - desired)
            trans.rollback()
            return {"owner_added": len(desired - current), "owner_removed": len(gone),
                    "owner_backed_up": len(rows) if replace else 0}
        if replace:
            for r in rows:
                conn.execute(watchlist_backup.insert().values(
                    backed_up_at=now, user_id=user_id, sec_id=r.sec_id, added_at=r.added_at, position=r.position))
            counts["owner_backed_up"] = len(rows)
            to_remove = current - desired
        else:
            to_remove = (current & set(previously_listed)) - desired
        if to_remove:
            stmt = (delete(watchlist).where(watchlist.c.user_id == user_id, watchlist.c.sec_id.in_(sorted(to_remove)))
                    .returning(watchlist.c.id))
            counts["owner_removed"] = len(conn.execute(stmt).all())

        pos = conn.execute(select(func.max(watchlist.c.position)).where(watchlist.c.user_id == user_id)).scalar() or 0
        for sec_id in sorted(desired - current):
            pos += 1
            stmt = (insert_ignore(engine, watchlist, ["user_id", "sec_id"])
                    .values(user_id=user_id, sec_id=sec_id, position=pos).returning(watchlist.c.id))
            counts["owner_added"] += conn.execute(stmt).first() is not None

        trans.commit()
    except Exception:
        trans.rollback()
        raise
    finally:
        conn.close()
    return counts
