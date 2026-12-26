"""Email name-tier guard (NAME_TOKEN_BLOCKLIST) and the private dry-run."""
import io
import os
import unittest
from contextlib import redirect_stdout
from unittest import mock

from desk import attribution_dryrun, collect_email
from desk.attribution_dryrun import diff_attribution
from desk.collect_email import NAME_TOKEN_BLOCKLIST, attribute_email


def sec(sec_id, name, symbol=None):
    return {"sec_id": sec_id, "name": name, "symbol": symbol or sec_id, "yahoo_symbol": None}


MIVNE = sec("2260001", 'מבנה נדל"ן (כ.ד) בע"מ')
BRAND = sec("3230001", 'מליסרון בע"מ')


class Blocklist(unittest.TestCase):
    def test_everyday_word_in_a_name_does_not_claim_mail(self):
        self.assertEqual(attribute_email("סקירה שבועית", "מבנה הריבית השתנה השבוע", [MIVNE]), (None, None))

    def test_without_the_blocklist_the_same_mail_would_be_claimed(self):
        with mock.patch.object(collect_email, "NAME_TOKEN_BLOCKLIST", frozenset()):
            self.assertEqual(attribute_email("סקירה שבועית", "מבנה הריבית השתנה השבוע", [MIVNE]), ("2260001", "name"))

    def test_blocked_security_is_still_reached_by_its_number(self):
        self.assertEqual(attribute_email("עדכון", "נייר 2260001 עלה", [MIVNE]), ("2260001", "secnum"))

    def test_distinctive_brand_still_matches_by_name(self):
        self.assertEqual(attribute_email("מליסרון מדווחת", "", [BRAND]), ("3230001", "name"))

    def test_generic_english_word_does_not_claim_mail(self):
        s = sec("ZZ.L", "Zorblax Infrastructure Services")
        self.assertEqual(attribute_email("Weekly", "infrastructure spending and services inflation", [s]), (None, None))
        self.assertEqual(attribute_email("Zorblax update", "", [s]), ("ZZ.L", "name"))

    def test_seed_holds_generic_words_and_spares_brands(self):
        for word in ("מבנה", "אדמה", "ביג", "קנדה", "נכסים", "אברהם", "services", "united"):
            self.assertIn(word, NAME_TOKEN_BLOCKLIST)
        for brand in ("מליסרון", "עזריאלי", "אמות", "תדהר"):
            self.assertNotIn(brand, NAME_TOKEN_BLOCKLIST)


class Diff(unittest.TestCase):
    def setUp(self):
        self.old = [BRAND]
        self.new = [sec("MAYA:9", "זורבלקס אחזקות לימיטד")]

    def test_reports_mail_claimed_only_because_of_a_new_security(self):
        mails = [{"id": 1, "subject": "זורבלקס מגייסת", "body_text": ""}]
        out = diff_attribution(mails, self.old, self.new)
        self.assertEqual([(d["email_id"], d["new_sec_id"], d["tokens"]) for d in out], [(1, "MAYA:9", ["זורבלקס"])])
        self.assertEqual((out[0]["subject"], out[0]["name"]), ("זורבלקס מגייסת", "זורבלקס אחזקות לימיטד"))

    def test_mail_already_attributable_is_not_reported(self):
        mails = [{"id": 2, "subject": "מליסרון וזורבלקס", "body_text": ""}]
        self.assertEqual(diff_attribution(mails, self.old, self.new), [])

    def test_mail_nobody_claims_is_not_reported(self):
        self.assertEqual(diff_attribution([{"id": 3, "subject": "מאקרו", "body_text": None}], self.old, self.new), [])


class Cli(unittest.TestCase):
    def test_refuses_to_run_in_ci(self):
        buf = io.StringIO()
        with mock.patch.dict(os.environ, {"GITHUB_ACTIONS": "true"}), redirect_stdout(buf), \
                mock.patch.object(attribution_dryrun, "load_mails", side_effect=AssertionError("must not read mail in CI")):
            self.assertEqual(attribution_dryrun.main([]), 2)
        self.assertIn("local", buf.getvalue())


if __name__ == "__main__":
    unittest.main()
