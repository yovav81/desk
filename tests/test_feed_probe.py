"""The feed probe prints numbers and plan shapes — never a row, an id or the
plan's filter text. This repo's logs are public and list ids are private."""
import unittest

from desk import feed_probe


# What EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) hands back, trimmed. The filter
# carries an id on purpose: it must never reach the summary.
PLAN = [{
    "Plan": {
        "Node Type": "Limit",
        "Actual Rows": 500,
        "Shared Hit Blocks": 40,
        "Shared Read Blocks": 9000,
        "Plans": [{
            "Node Type": "Sort",
            "Sort Key": ["published_at DESC NULLS LAST"],
            "Plans": [{
                "Node Type": "Seq Scan",
                "Relation Name": "news",
                "Filter": "((sec_id)::text = ANY ('{SECRETID1,SECRETID2}'::text[]))",
                "Rows Removed by Filter": 123456,
            }],
        }],
    },
    "Execution Time": 8123.456,
}]

INDEXED = [{
    "Plan": {
        "Node Type": "Limit",
        "Actual Rows": 12,
        "Shared Hit Blocks": 7,
        "Shared Read Blocks": 0,
        "Plans": [{
            "Node Type": "Sort",
            "Plans": [{
                "Node Type": "Bitmap Heap Scan",
                "Recheck Cond": "((sec_id)::text = ANY ('{SECRETID1}'::text[]))",
                "Plans": [{
                    "Node Type": "Bitmap Index Scan",
                    "Index Name": "ix_news_sec_published",
                    "Index Cond": "((sec_id)::text = ANY ('{SECRETID1}'::text[]))",
                }],
            }],
        }],
    },
    "Execution Time": 1.25,
}]


class SummarizePlan(unittest.TestCase):
    def test_reports_time_shape_and_buffers(self):
        s = feed_probe.summarize_plan(PLAN)
        self.assertEqual(s["ms"], 8123)
        self.assertEqual(s["nodes"], "Limit>Sort>Seq Scan")
        self.assertEqual(s["index"], "-")
        self.assertEqual(s["rows"], 500)
        self.assertEqual(s["read"], 9000)
        self.assertEqual(s["hit"], 40)
        self.assertEqual(s["removed"], 123456)

    def test_names_the_index_that_was_used(self):
        s = feed_probe.summarize_plan(INDEXED)
        self.assertEqual(s["nodes"], "Limit>Sort>Bitmap Heap Scan>Bitmap Index Scan")
        self.assertEqual(s["index"], "ix_news_sec_published")
        self.assertEqual(s["removed"], 0)

    def test_never_carries_filter_text(self):
        for plan in (PLAN, INDEXED):
            line = feed_probe.format_line("news", "eq", 2, feed_probe.summarize_plan(plan))
            self.assertNotIn("SECRETID", line)
            self.assertNotIn("ANY", line)


class FeedSql(unittest.TestCase):
    def test_ids_scope_matches_the_dashboard_query(self):
        sql = feed_probe.feed_sql("news", "ids")
        self.assertIn("sec_id in :ids", sql)
        self.assertIn("order by published_at desc nulls last", sql)
        self.assertIn("limit 500", sql)

    def test_macro_scopes(self):
        self.assertIn("category = 'macro'", feed_probe.feed_sql("news", "macro"))
        emails = feed_probe.feed_sql("emails", "macro")
        self.assertIn("sec_id is null and is_single_stock = false", emails)
        self.assertIn("order by received_at desc nulls last", emails)

    def test_no_macro_scope_for_filings(self):
        with self.assertRaises(ValueError):
            feed_probe.feed_sql("filings", "macro")


class FormatLine(unittest.TestCase):
    def test_counts_only(self):
        line = feed_probe.format_line("news", "corp", 61, feed_probe.summarize_plan(PLAN))
        self.assertEqual(
            line,
            "table=news scope=corp ids=61 ms=8123 rows=500 nodes=Limit>Sort>Seq Scan "
            "index=- read=9000 hit=40 removed=123456",
        )


class Notice(unittest.TestCase):
    def test_one_annotation_per_group(self):
        # GitHub shows at most 10 notices per step: one per group, not per query.
        self.assertEqual(
            feed_probe.notice("FEEDPROBE news", ["scope=own ms=1", "scope=eq ms=2"]),
            "::notice title=FEEDPROBE news::scope=own ms=1 | scope=eq ms=2",
        )


if __name__ == "__main__":
    unittest.main()
