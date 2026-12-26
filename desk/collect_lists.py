"""Daily sync of the two system lists into DESK (Phase 29).

    python -m desk.collect_lists            # dry run: plans, counts, writes nothing
    python -m desk.collect_lists --commit   # CI

Sources (DESK never reads another system's folders — only what they publish):
  * CORP — maya/issuers.json in the PUBLIC corp-market-data repo;
  * EQ   — 00_Master/universe.csv in the PRIVATE eq-data repo, read with a
           read-only token (EQ_DATA_TOKEN). No token = that list is skipped.

What a run does, per list, is in desk/lists.py. The rule this module adds:
a source that could not be read, or that does not look like the list, is
SKIPPED — its list stays exactly as it was. "Could not read" is never "empty".

PRIVACY: this repo and its Actions logs are public; the EQ list is not. For
list 'eq' this module logs COUNTS ONLY, and an unexpected exception is logged
by class name alone (a driver error message can carry row values).

Fail-soft like every collector: always exits 0.
"""
import argparse
import csv
import io
import json
import logging
import os

import requests

from desk.collect_gov import annotate
from desk.db import get_engine, init_db, securities, tase_securities
from desk.lists import apply_plan, listed_by_list, mirror_to_owner, owner_user_ids, plan_corp, plan_eq
from sqlalchemy import select

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("collect_lists")

CORP_URL = "https://raw.githubusercontent.com/yovav81/corp-market-data/main/maya/issuers.json"
EQ_URL = "https://api.github.com/repos/yovav81/eq-data/contents/00_Master/universe.csv"
EQ_COLUMNS = {"ticker", "exchange", "name_en"}


def parse_corp_json(body: str) -> list[dict] | None:
    """issuers.json text -> rows, or None when it is not the list (an error
    page, an empty array, rows without `key`)."""
    try:
        data = json.loads(body)
    except ValueError:
        return None
    if not isinstance(data, list) or not data:
        return None
    if not all(isinstance(r, dict) and r.get("key") for r in data):
        return None
    return data


def parse_eq_csv(body: str) -> list[dict] | None:
    """universe.csv text -> rows, or None when the expected columns are missing
    or there is no data row."""
    reader = csv.DictReader(io.StringIO(body.lstrip("\ufeff")))
    if not reader.fieldnames or not EQ_COLUMNS <= set(reader.fieldnames):
        return None
    rows = [dict(r) for r in reader]
    return rows or None


def fetch_corp() -> list[dict] | None:
    try:
        r = requests.get(CORP_URL, timeout=30)
        if r.status_code != 200:
            log.warning("LISTS corp source HTTP %d", r.status_code)
            annotate("warning", "LISTS corp source", f"HTTP {r.status_code}")
            return None
        rows = parse_corp_json(r.content.decode("utf-8"))
        if rows is None:
            annotate("warning", "LISTS corp source", f"HTTP 200 but not the list ({len(r.content)} bytes)")
        return rows
    except Exception as e:
        log.warning("LISTS corp source failed: %s", type(e).__name__)
        annotate("warning", "LISTS corp source", f"failed: {type(e).__name__}")
        return None


def fetch_eq(token: str | None) -> list[dict] | None:
    if not (token or "").strip():
        log.warning("LISTS eq: EQ_DATA_TOKEN is not set — EQ list skipped")
        return None
    try:
        r = requests.get(EQ_URL, timeout=30, headers={
            "Accept": "application/vnd.github.raw", "Authorization": f"Bearer {token.strip()}",
            "X-GitHub-Api-Version": "2022-11-28"})
        if r.status_code != 200:
            # 401 = the token was regenerated/revoked; 404 = it cannot see the repo.
            log.warning("LISTS eq source HTTP %d (check EQ_DATA_TOKEN)", r.status_code)
            annotate("warning", "LISTS eq source", f"HTTP {r.status_code} (check EQ_DATA_TOKEN)")
            return None
        return parse_eq_csv(r.content.decode("utf-8-sig"))
    except Exception as e:
        log.warning("LISTS eq source failed: %s", type(e).__name__)
        return None


def global_validator():
    """The existing GLOBAL validator (real, non-NaN Yahoo closes) — imported
    lazily so planning and tests never load yfinance."""
    from desk.onboarding import ResolvedSecurity, resolve

    return lambda sym: isinstance(resolve("GLOBAL", sym), ResolvedSecurity)


def _load(engine) -> tuple[list[dict], list[dict]]:
    with engine.connect() as conn:
        secs = [dict(r._mapping) for r in conn.execute(select(securities))]
        tase = [dict(r._mapping) for r in conn.execute(select(tase_securities))]
    return secs, tase


def sync(engine, *, corp, eq, commit: bool, validate_global, replace_owner: bool = False) -> dict:
    """Plan and apply each list whose source was read; then bring every admin's
    own watchlist in step. Returns {list_key: counts, 'owner': counts}."""
    out: dict[str, dict] = {}
    stored = listed_by_list(engine)
    previously = set().union(*stored.values()) if stored else set()
    planned: dict[str, set[str]] = {}

    for key, source in (("corp", corp), ("eq", eq)):
        if not source:
            log.warning("LISTS %s source unavailable or empty — list left as it is", key)
            annotate("warning", f"LISTS {key}", "source unavailable or empty — list left as it is")
            continue
        try:
            secs, tase = _load(engine)  # re-read: the other list may just have added rows
            plan = plan_corp(source, secs, tase) if key == "corp" else plan_eq(source, secs, tase, validate_global)
            counts = apply_plan(engine, key, plan, commit=commit)
        except ValueError as e:  # our own guards: the message holds counts only
            log.warning("LISTS %s NOT applied: %s", key, e)
            annotate("warning", f"LISTS {key}", f"not applied: {e}")
            continue
        except Exception as e:  # one list must not take the other down; class name only (PRIVACY)
            log.warning("LISTS %s failed: %s — list left as it is", key, type(e).__name__)
            annotate("warning", f"LISTS {key}", f"failed: {type(e).__name__}")
            continue
        out[key] = {"read": len(source), **counts}
        planned[key] = {m.sec_id for m in plan.members if m.status == "ok" and m.sec_id}
        line = ("read=%d ok=%d unresolved=%d securities_inserted=%d cik_filled=%d watch_added=%d "
                "watch_removed=%d commit=%s" % (
                    len(source), counts["members_ok"], counts["members_unresolved"], counts["securities_inserted"],
                    counts["cik_filled"], counts["watch_added"], counts["watch_removed"], commit))
        log.info("LISTS %s %s", key, line)
        annotate("notice", f"LISTS {key}", line)
        if key == "corp":  # public list: say which issuers could not be placed
            missing = [f"{m.source_key}({m.detail})" for m in plan.members if m.status != "ok"]
            if missing:
                log.info("LISTS corp unresolved: %s", ", ".join(missing))

    owners = owner_user_ids(engine)
    if owners:
        # What the lists hold after this run: this run's plans where a list was
        # applied, the stored membership where it was not (a failed source must
        # not look like "everyone left").
        desired = set().union(*{**stored, **planned}.values()) if (stored or planned) else set()
        replace = replace_owner and "corp" in out and "eq" in out
        if replace_owner and not replace:
            log.warning("LISTS owner: replace skipped — both lists must sync in the same run")
        total = {"owner_added": 0, "owner_removed": 0, "owner_backed_up": 0}
        if desired:
            for uid in owners:
                counts = mirror_to_owner(engine, uid, desired, previously, commit=commit, replace=replace)
                for k in total:
                    total[k] += counts[k]
        out["owner"] = total
        line = "added=%d removed=%d backed_up=%d replace=%s commit=%s" % (
            total["owner_added"], total["owner_removed"], total["owner_backed_up"], replace, commit)
        log.info("LISTS owner %s", line)
        annotate("notice", "LISTS owner", line)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--commit", action="store_true", help="write (default: dry run)")
    ap.add_argument("--replace-owner", action="store_true",
                    help="ONE-OFF: back up each admin's watchlist, then keep only the list companies on it")
    args = ap.parse_args(argv)
    try:
        engine = get_engine()
        init_db(engine)
        sync(engine, corp=fetch_corp(), eq=fetch_eq(os.environ.get("EQ_DATA_TOKEN")), commit=args.commit,
             validate_global=global_validator(), replace_owner=args.replace_owner)
    except Exception as e:  # fail-soft; class name only (see PRIVACY above)
        log.warning("LISTS crashed (ignored): %s", type(e).__name__)
        annotate("warning", "LISTS", f"crashed: {type(e).__name__}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
