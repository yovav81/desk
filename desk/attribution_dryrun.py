"""What would adding the EQ/CORP names do to email attribution? (Phase 29)

    python -m desk.attribution_dryrun [--days 60]

Runs the REAL ladder (collect_email.attribute_email) over unattributed mail
twice — with today's securities, and with the securities the lists sync would
add — and prints every mail that only the new names would claim, with the name
words that matched. Use it to refine collect_email.NAME_TOKEN_BLOCKLIST.

LOCAL ONLY. The output is mail subjects: private. This repo's Actions logs are
public, so the tool refuses to run under GitHub Actions. It writes nothing.
"""
import argparse
import collections
import os
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from desk.collect_email import _distinctive_name_tokens, _tokens, attribute_email
from desk.db import emails, get_engine


def diff_attribution(mails: list[dict], secs: list[dict], new_secs: list[dict]) -> list[dict]:
    """Mails that are unattributed with `secs` and land on a member of
    `new_secs` once those are added. Pure — no DB, no output."""
    new_by_id = {s["sec_id"]: s for s in new_secs}
    out = []
    for m in mails:
        subject, body = m.get("subject") or "", m.get("body_text") or ""
        if attribute_email(subject, body, secs)[0] is not None:
            continue
        claimed = attribute_email(subject, body, secs + new_secs)[0]
        if claimed in new_by_id:
            name = new_by_id[claimed]["name"]
            words = _tokens(subject) | _tokens(body)
            out.append({"email_id": m["id"], "subject": subject, "new_sec_id": claimed, "name": name,
                        "tokens": sorted(_distinctive_name_tokens(name) & words)})
    return out


def load_mails(engine, days: int) -> list[dict]:
    since = datetime.now(timezone.utc) - timedelta(days=days)
    stmt = select(emails.c.id, emails.c.subject, emails.c.body_text).where(
        emails.c.sec_id.is_(None), emails.c.is_single_stock.is_(False), emails.c.received_at >= since)
    with engine.connect() as conn:
        return [dict(r._mapping) for r in conn.execute(stmt)]


def planned_securities(engine) -> tuple[list[dict], list[dict]]:
    """(today's securities, rows the lists sync would add) — the same planning
    the sync does, without applying anything."""
    from desk.collect_lists import _load, fetch_corp, fetch_eq, global_validator
    from desk.lists import plan_corp, plan_eq

    secs, tase = _load(engine)
    new: list[dict] = []
    corp = fetch_corp()
    if corp:
        new += plan_corp(corp, secs, tase).new_securities
    eq = fetch_eq(os.environ.get("EQ_DATA_TOKEN"))
    if eq:
        new += plan_eq(eq, secs + new, tase, global_validator()).new_securities
    return secs, new


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    ap.add_argument("--days", type=int, default=60)
    args = ap.parse_args(argv)
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print("attribution_dryrun is local only: its output is mail subjects and CI logs are public.")
        return 2
    engine = get_engine()
    secs, new = planned_securities(engine)
    mails = load_mails(engine, args.days)
    claims = diff_attribution(mails, secs, new)
    print(f"mails examined={len(mails)} new securities={len(new)} newly claimed={len(claims)}")
    by_token = collections.Counter(t for c in claims for t in c["tokens"])
    print("by token:", ", ".join(f"{t}={n}" for t, n in by_token.most_common()))
    for c in claims:
        print(f"{c['subject'][:80]} | {c['name']} | {' '.join(c['tokens'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
