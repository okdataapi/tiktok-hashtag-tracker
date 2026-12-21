"""Runs tracker.py against a local mock of the okdata API with canned answers. No network, no real key.

The fixtures in tests/fixtures are shared with tests/tracker.test.mjs, so both versions must write the same CSV
and print the same report."""
from __future__ import annotations

import csv
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIXTURES = HERE / "fixtures"
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
os.environ["NO_PROXY"] = "*"

import tracker as tool  # noqa: E402
from mock_okdata import TEST_KEY, MockOkdata, error, ok  # noqa: E402

API = json.loads((FIXTURES / "api.json").read_text(encoding="utf-8"))
ARGS = ["--hashtag", "#Fitness", "--creator", "@TrailKit", "--pages", "2"]


class TrackerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.run_index = 0
        self.api = MockOkdata({"/v1/tiktok/list/hashtag_videos": self.hashtag_page,
                               "/v1/tiktok/list/user_videos": self.creator_page})
        tool.API = self.api.url
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name) / "data"

    def tearDown(self) -> None:
        self.api.close()
        self.tmp.cleanup()

    def hashtag_page(self, query: dict) -> tuple:
        pages = API["runs"][self.run_index]["hashtag"]
        if query.get("cursor") == "p2":
            return 200, ok("tiktok.list.hashtag_videos", items=pages[1], amount="0.0035")
        return 200, ok("tiktok.list.hashtag_videos", items=pages[0], next_cursor="p2", amount="0.0035")

    def creator_page(self, query: dict) -> tuple:
        if query["username"] != "trailkit":
            return 404, error("not_found")
        return 200, ok("tiktok.list.user_videos", items=API["runs"][self.run_index]["creator"][0], amount="0.0025")

    def run_tool(self, *argv: str, key: str = TEST_KEY, run: int = 0) -> tuple:
        self.run_index = run
        os.environ["OKDATA_API_KEY"] = key
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = tool.main([*argv, "--out", str(self.out)], now=lambda: API["runs"][run]["run_at"])
        return code, out.getvalue(), err.getvalue()

    def snapshots(self) -> str:
        return (self.out / "snapshots.csv").read_text(encoding="utf-8")

    def test_two_runs_append_one_csv_and_report_new_videos_and_movers(self) -> None:
        code, out, log = self.run_tool(*ARGS, run=0)
        self.assertEqual(code, 0, log)
        self.assertIn("(first run)", out)
        self.assertIn("spent $0.0095", log)
        code, out, log = self.run_tool(*ARGS, run=1)
        self.assertEqual(code, 0, log)
        self.assertEqual(self.snapshots(), (FIXTURES / "expected-snapshots.csv").read_text(encoding="utf-8"))
        self.assertEqual(out, (FIXTURES / "expected-report.txt").read_text(encoding="utf-8"))
        hashtag_calls = [r["query"] for r in self.api.paid() if "hashtag_videos" in r["path"]]
        self.assertEqual([q.get("cursor") for q in hashtag_calls], [None, "p2", None, "p2"])
        self.assertEqual({q["id"] for q in hashtag_calls}, {"fitness"})
        self.assertTrue(all(q["view"] == "compact" for q in hashtag_calls))

    def test_csv_rows_are_clipped_and_safe_for_spreadsheets(self) -> None:
        self.run_tool(*ARGS, run=0)
        rows = list(csv.DictReader(io.StringIO(self.snapshots())))
        self.assertEqual(rows[0]["source"], "hashtag:fitness")
        long = rows[1]["description"]
        self.assertLessEqual(len(long), 200)
        self.assertTrue(long.endswith("…"))
        self.assertNotIn("\n", long)
        self.assertTrue(rows[2]["description"].startswith("'=HYPERLINK"))
        self.assertEqual(rows[4]["views"], "")  # a hidden count stays empty, not 0

    def test_dry_run_needs_no_key_and_spends_nothing(self) -> None:
        self.api.prices = {"tiktok.list.hashtag_videos": "0.002", "tiktok.list.user_videos": "0.003"}
        code, _, log = self.run_tool(*ARGS, "--dry-run", key="")
        self.assertEqual(code, 0)
        self.assertIn("up to 4 call(s); at most $0.01", log)
        self.assertEqual(self.api.paid(), [])
        self.assertFalse(self.out.exists())

    def test_a_price_listed_under_an_earlier_id_is_found(self) -> None:
        self.api.prices = {"tiktok.renamed.hashtag_videos": "0.05"}
        self.api.previous = {"tiktok.renamed.hashtag_videos": [tool.HASHTAG_VIDEOS]}
        caps = tool.Okdata(None).prices()
        self.assertEqual(caps[tool.HASHTAG_VIDEOS], Decimal("0.05"))
        self.assertEqual(caps[tool.CREATOR_VIDEOS], tool.PRICES[tool.CREATOR_VIDEOS])  # not in the catalog

    def test_budget_and_missing_key_stop_before_any_call(self) -> None:
        code, _, log = self.run_tool(*ARGS, "--budget", "0.005")
        self.assertEqual(code, 3)
        self.assertIn("at most $0.012", log)
        code, _, log = self.run_tool(*ARGS, key="")
        self.assertEqual(code, 2)
        self.assertIn("signup/?src=gh-tiktok-hashtag-tracker", log)
        self.assertEqual(self.api.paid(), [])

    def test_a_missing_creator_is_skipped_the_rest_saved_and_the_exit_code_says_so(self) -> None:
        missing = {**error("not_found"), "charged": True, "amount": "0.0025"}
        self.api.routes["/v1/tiktok/list/user_videos"] = lambda q: (404, missing)
        code, out, log = self.run_tool("--hashtag", "fitness", "--creator", "nobody_here", "--pages", "1")
        self.assertEqual(code, 4, log)
        self.assertIn("creator:nobody_here: not_found: scripted (charged: yes). Check the hashtag or username.", log)
        self.assertIn("hashtag:fitness  2 videos", out)
        self.assertIn("spent $0.006", log)  # the spend follows the amounts the API reports

    def test_a_failure_on_page_two_keeps_page_one(self) -> None:
        self.api.routes["/v1/tiktok/list/hashtag_videos"] = lambda q: (
            (502, error("upstream_failed")) if q.get("cursor") else self.hashtag_page(q))
        code, out, log = self.run_tool("--hashtag", "fitness", "--creator", "trailkit", "--pages", "2")
        self.assertEqual(code, 4, log)
        self.assertIn("hashtag:fitness: upstream_failed", log)
        self.assertIn("hashtag:fitness   2 videos", out)
        self.assertIn("creator:trailkit  2 videos", out)

    def test_a_lost_answer_is_retried_with_the_same_idempotency_key(self) -> None:
        answers = [(503, error("upstream_busy", retry="yes"))]
        self.api.routes["/v1/tiktok/list/user_videos"] = lambda q: answers.pop() if answers else self.creator_page(q)
        code, _, log = self.run_tool("--creator", "trailkit")
        self.assertEqual(code, 0, log)
        first, second = self.api.paid()
        self.assertEqual(first["headers"]["idempotency-key"], second["headers"]["idempotency-key"])
        self.assertIn("creator:trailkit: 2 videos", log)

    def test_the_budget_is_also_checked_before_every_call(self) -> None:
        def pricey(q: dict) -> tuple:
            status, body = self.hashtag_page(q)
            body["meta"]["billing"]["amount"] = "0.007"  # more than the catalog said
            return status, body
        self.api.routes["/v1/tiktok/list/hashtag_videos"] = pricey
        code, out, log = self.run_tool("--hashtag", "fitness", "--hashtag", "running", "--pages", "2",
                                       "--budget", "0.014")
        self.assertEqual(code, 1, log)
        self.assertIn("hashtag:running: budget_reached", log)
        self.assertEqual(len(self.api.paid()), 2)
        self.assertIn("hashtag:fitness  3 videos", out)

    def test_appends_cleanly_to_a_file_without_a_final_newline(self) -> None:
        self.run_tool(*ARGS, run=0)
        path = self.out / "snapshots.csv"
        path.write_text(path.read_text(encoding="utf-8").rstrip("\n"), encoding="utf-8")
        self.run_tool(*ARGS, run=1)
        self.assertEqual(self.snapshots(), (FIXTURES / "expected-snapshots.csv").read_text(encoding="utf-8"))

    def test_a_wrong_key_stops_the_run_and_writes_nothing(self) -> None:
        code, out, log = self.run_tool(*ARGS, key="okd_wrong")
        self.assertEqual(code, 1)
        self.assertIn("hashtag:fitness: unauthorized", log)
        self.assertEqual(out, "")
        self.assertEqual(len(self.api.paid()), 1)  # the creator was not tried
        self.assertFalse((self.out / "snapshots.csv").exists())

    def test_refuses_a_csv_with_other_columns_before_spending(self) -> None:
        self.out.mkdir()
        (self.out / "snapshots.csv").write_text("date,name\n2026-01-01,x\n", encoding="utf-8")
        code, _, log = self.run_tool(*ARGS)
        self.assertEqual(code, 1)
        self.assertIn("other columns", log)
        self.assertEqual(self.api.paid(), [])


class HelpersTest(unittest.TestCase):
    def test_hashtags_and_creators_are_normalised(self) -> None:
        self.assertEqual(tool.hashtag(" #Fitness "), "fitness")
        self.assertEqual(tool.creator("@NASA"), "nasa")
        self.assertEqual(tool.creator("https://www.tiktok.com/@nat.geo_1?lang=en"), "nat.geo_1")
        for bad in ("", "#", "two words"):
            with self.assertRaises(Exception):
                tool.hashtag(bad)
        with self.assertRaises(Exception):
            tool.creator("not a user!")

    def test_clip_counts_characters_not_bytes(self) -> None:
        self.assertEqual(tool.clip("a\n\tb  c", 10), "a b c")
        self.assertEqual(tool.clip("🔥" * 10, 5), "🔥🔥🔥🔥…")
        self.assertEqual(tool.clip(None, 5), "")

    def test_money_and_percent_formatting(self) -> None:
        self.assertEqual(tool.usd(Decimal("0.002") * 10), "0.02")
        self.assertEqual(tool.usd(Decimal("0.50")), "0.5")
        self.assertEqual(tool.usd(Decimal("0")), "0")
        self.assertEqual(tool.growth_percent(500, 1000), " (+50.0%)")
        self.assertEqual(tool.growth_percent(1, 3), " (+33.3%)")
        self.assertEqual(tool.growth_percent(1, 8), " (+12.5%)")  # 12.5 exactly, no float rounding
        self.assertEqual(tool.growth_percent(5, 0), "")
        self.assertEqual(tool.growth_percent(252, 1206371), " (<0.1%)")
        self.assertEqual(tool.dollars("1e-8"), Decimal("0.00000001"))
        self.assertIsNone(tool.dollars("-1"))

    def test_movers_compare_only_the_last_two_runs(self) -> None:
        def row(run_at: str, vid: str, views: str) -> dict:
            return {"run_at": run_at, "source": "hashtag:x", "video_id": vid, "url": f"u{vid}", "author_username": "a",
                    "description": "", "published_at": "", "views": views, "likes": "", "comments": "", "shares": ""}
        rows = [row("2026-01-01T00:00:00Z", "1", "10"), row("2026-01-02T00:00:00Z", "1", "100"),
                row("2026-01-02T00:00:00Z", "2", "5"), row("2026-01-03T00:00:00Z", "1", "130"),
                row("2026-01-03T00:00:00Z", "2", "905"), row("2026-01-03T00:00:00Z", "3", "1"),
                row("2026-01-03T00:00:00Z", "4", "2")]
        text = tool.report(rows, top=1)
        self.assertIn("(previous run 2026-01-02T00:00:00Z)", text)
        self.assertIn("New since the last run: 2\n  2 views · @a · posted ?\n", text)
        self.assertIn("  ...and 1 more in the CSV", text)
        self.assertIn("+900 views (+18000.0%) · @a · 905 now", text)
        self.assertNotIn("+30 views", text)  # --top 1 keeps only the biggest mover
        self.assertNotIn("+120 views", text)  # growth is measured against the previous run, not the first


if __name__ == "__main__":
    unittest.main()
