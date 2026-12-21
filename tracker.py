#!/usr/bin/env python3
"""Track TikTok hashtags and creators over time.

Each run fetches the latest videos under the hashtags and from the creators you name, appends one row per video
(views, likes, comments, shares) to <out>/snapshots.csv, and prints a short report: the videos that are new since
the last run, and the ones that gained the most views between the last two runs. Run it every day from cron or
GitHub Actions and the CSV becomes a time series you can chart.

Data comes from the okdata API (https://okdata.online/?src=gh-tiktok-hashtag-tracker), $0.0025–$0.0035 per page
of videos. Python 3.9+, standard library only. The key goes in the OKDATA_API_KEY environment variable.

    python3 tracker.py --hashtag fitness --creator nasa --creator natgeo
    python3 tracker.py --hashtag fitness --pages 3 --dry-run
"""
from __future__ import annotations

import argparse
import csv
import http.client
import json
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

VERSION = "0.1.0"
SOURCE = "gh-tiktok-hashtag-tracker"
SIGN_UP = f"https://okdata.online/signup/?src={SOURCE}"
CONSOLE = f"https://okdata.online/console/?src={SOURCE}"
API = os.environ.get("OKDATA_BASE_URL", "https://api.okdata.online").rstrip("/")
HASHTAG_VIDEOS = "tiktok.list.hashtag_videos"
CREATOR_VIDEOS = "tiktok.list.user_videos"
# Fallback prices (USD) if the free catalog cannot be read; the live catalog wins.
PRICES = {HASHTAG_VIDEOS: Decimal("0.0035"), CREATOR_VIDEOS: Decimal("0.0025")}
FIELDS = ["run_at", "source", "video_id", "url", "author_username", "description", "published_at",
          "views", "likes", "comments", "shares"]
COUNTS = ("views", "likes", "comments", "shares")
CSV_NAME = "snapshots.csv"
DESCRIPTION_LIMIT = 200  # characters kept in the CSV
CAPTION_LIMIT = 60  # characters shown in the report
# Errors that every later call would hit too, so the run stops instead of trying the next source.
STOP_CODES = {"unauthorized", "insufficient_balance", "key_budget_exceeded", "cost_cap_exceeded", "key_scope_denied",
              "account_suspended", "budget_reached"}
RETRY_STATUSES = {429, 500, 502, 503, 504}
# Spelled out (not \s) so Python and Node collapse exactly the same characters.
WHITESPACE = re.compile("[\t\n\v\f\r \u00a0\u2028\u2029]+")
USERNAME = re.compile(r"^[A-Za-z0-9_.]{1,64}$")
PROFILE_URL = re.compile(r"tiktok\.com/@([A-Za-z0-9_.]+)")
INTEGER = re.compile(r"-?[0-9]+")
AMOUNT = re.compile(r"[0-9]+(\.[0-9]+)?")

Source = Tuple[str, str, Dict[str, str]]  # (label in the CSV, endpoint, parameters)


class ApiError(Exception):
    def __init__(self, code: str, message: str, *, charged: Optional[bool] = False, retry: str = "no",
                 retry_after: Optional[float] = None, amount: Any = None) -> None:
        super().__init__(f"{code}: {message}")
        self.code, self.charged, self.retry, self.retry_after = code, charged, retry, retry_after
        self.amount = amount


class OutputError(Exception):
    """The CSV cannot be used: other columns, or not a writable file."""


class Okdata:
    """The two okdata calls this script needs, with safe retries and a hard spending cap."""

    def __init__(self, key: Optional[str], budget: Optional[Decimal] = None,
                 sleep: Callable[[float], None] = time.sleep) -> None:
        self.key = key
        self.budget = budget
        self.sleep = sleep
        self.spent = Decimal("0")
        self.caps = dict(PRICES)

    def _headers(self, idempotency_key: Optional[str]) -> Dict[str, str]:
        headers = {"Accept": "application/json", "User-Agent": f"{SOURCE}/{VERSION} (python)"}
        if self.key:
            headers["Authorization"] = f"Bearer {self.key}"
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        return headers

    def prices(self) -> Dict[str, Decimal]:
        """Current prices from the free catalog (no key needed); the built-in table if it cannot be read."""
        try:
            data = request_json(f"{API}/v1/catalog", self._headers(None), self.sleep)["data"]
            live = {name: dollars(e.get("maxCharge")) for e in data["endpoints"]
                    for name in [e["id"], *(e.get("previousIds") or [])]}
            self.caps = {k: live.get(k) or v for k, v in PRICES.items()}
        except (ApiError, KeyError, TypeError, AttributeError):
            self.caps = dict(PRICES)
        return self.caps

    def call(self, endpoint: str, **params: Any) -> Dict[str, Any]:
        cap = self.caps.get(endpoint, Decimal("0"))
        if self.budget is not None and self.spent + cap > self.budget:
            raise ApiError("budget_reached", f"the next call could cost ${usd(cap)} and pass the --budget of "
                                             f"${usd(self.budget)}")
        query = urlencode({k: v for k, v in params.items() if v is not None})
        url = f"{API}/v1/{endpoint.replace('.', '/')}?{query}"
        try:
            body = request_json(url, self._headers(str(uuid.uuid4())), self.sleep)
        except ApiError as err:
            if err.charged is True:  # keep the spend in step with the amount the API reports
                self.spent += dollars(err.amount) or Decimal("0")
            raise
        self.spent += dollars(((body.get("meta") or {}).get("billing") or {}).get("amount")) or Decimal("0")
        return body


def _http_error(exc: HTTPError) -> ApiError:
    try:
        body = json.loads(exc.read().decode("utf-8"))
    except (ValueError, OSError, http.client.HTTPException):  # not JSON, or the body was cut off
        body = None
    if isinstance(body, dict) and "code" in body:
        return ApiError(str(body["code"]), str(body.get("message")), charged=body.get("charged", False),
                        retry=str(body.get("retry", "no")), retry_after=body.get("retry_after_seconds"),
                        amount=body.get("amount"))
    return ApiError(f"http_{exc.code}", str(exc.reason), charged=None,
                    retry="yes" if exc.code in RETRY_STATUSES else "no")


def request_json(url: str, headers: Dict[str, str], sleep: Callable[[float], None] = time.sleep) -> Dict[str, Any]:
    """GET with up to 2 retries that reuse the same Idempotency-Key, so a lost answer is replayed instead of run
    twice. After a lost answer the call may still be running on the server, so a rate_limited reply is waited out."""
    retries, waits, ambiguous = 0, 0, False
    while True:
        try:
            with urlopen(Request(url, headers=headers), timeout=90) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            if isinstance(body, dict) and body.get("code") == "ok":
                return body
            err = (ApiError(str(body.get("code")), str(body.get("message"))) if isinstance(body, dict)
                   else ApiError("bad_response", "unexpected answer", charged=None, retry="same_key"))
        except HTTPError as exc:
            err = _http_error(exc)
        except (OSError, ValueError, http.client.HTTPException) as exc:  # network, timeout, cut-off or non-JSON
            err = ApiError("connection_error", str(exc), charged=None, retry="same_key")
        ambiguous = ambiguous or err.charged is None
        if ambiguous and err.code == "rate_limited" and waits < 5:
            waits += 1
            sleep(_wait(err.retry_after, 1.0))
            continue
        if err.retry not in ("yes", "same_key") or retries == 2:
            if ambiguous and err.charged is False:
                err.charged = None  # an earlier attempt may still finish
            raise err
        sleep(_wait(err.retry_after, 2.0 ** retries))
        retries += 1


def _wait(value: Any, default: float) -> float:
    """Seconds to sleep: the server's hint if it is a sane number, capped at 30."""
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        return default
    return min(max(seconds, 0.0), 30.0)


def use_utf8() -> None:
    """Emoji and non-Latin captions in and out, also on Windows consoles and pipes."""
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace" if stream is sys.stderr else "strict")


def dollars(value: Any) -> Optional[Decimal]:
    """An amount from the API ("0.002", 0.002 or 1e-8) as a Decimal; None if it is not a sane amount."""
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError, TypeError):
        return None
    return amount if amount.is_finite() and amount >= 0 else None


def usd(amount: Decimal) -> str:
    """0.020 -> "0.02", 1.50 -> "1.5"; the same text the Node version prints."""
    return format(amount.normalize(), "f")


def charged(err: ApiError) -> str:
    return {True: "yes", False: "no"}.get(err.charged, "unknown")  # type: ignore[arg-type]


def cell(value: Any) -> Any:
    """Text that starts like a spreadsheet formula gets a leading ' so Excel shows it instead of running it."""
    return "'" + value if isinstance(value, str) and value[:1] in ("=", "+", "-", "@", "\t", "\r") else value


def clip(text: Any, limit: int) -> str:
    """One line, at most `limit` characters, with … where it was cut. A lone UTF-16 surrogate becomes U+FFFD,
    which is what Node writes for it."""
    line = str(text or "").encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    line = WHITESPACE.sub(" ", line).strip(" ")
    return line if len(line) <= limit else line[: limit - 1].rstrip(" ") + "…"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --- what to track -----------------------------------------------------------------------------------------------

def hashtag(value: str) -> str:
    tag = WHITESPACE.sub(" ", value).strip(" ").lstrip("#").lower()
    if not tag or re.search(r"[ #,/?&]", tag):
        raise argparse.ArgumentTypeError(f"not a hashtag: {value!r}")
    return tag


def creator(value: str) -> str:
    text = value.strip()
    found = PROFILE_URL.search(text)
    name = (found.group(1) if found else text.lstrip("@")).lower()
    if not USERNAME.match(name):
        raise argparse.ArgumentTypeError(f"not a TikTok username or profile link: {value!r}")
    return name


def plan_sources(hashtags: List[str], creators: List[str]) -> List[Source]:
    planned = [(f"hashtag:{t}", HASHTAG_VIDEOS, {"id": t}) for t in hashtags]
    planned += [(f"creator:{u}", CREATOR_VIDEOS, {"username": u}) for u in creators]
    unique: Dict[str, Source] = {}
    for source in planned:
        unique.setdefault(source[0], source)
    return list(unique.values())


def plan_cost(caps: Dict[str, Decimal], sources: List[Source], pages: int) -> Decimal:
    return sum((caps[endpoint] * pages for _, endpoint, _ in sources), Decimal("0"))


# --- fetching and storing ----------------------------------------------------------------------------------------

def videos(ok: Okdata, endpoint: str, params: Dict[str, str], pages: int,
           cached: List[str]) -> Iterator[Dict[str, Any]]:
    """The videos of one hashtag or creator, page by page. When a page is a copy the API fetched a little earlier
    (meta.cached), its fetch time goes into `cached`."""
    cursor = None
    for _ in range(pages):
        body = ok.call(endpoint, **params, cursor=cursor, view="compact")
        meta = body.get("meta") or {}
        if meta.get("cached"):
            cached.append(str(meta.get("fetched_at") or "?"))
        yield from (body.get("data") or {}).get("items") or []
        cursor = (body.get("page") or {}).get("next_cursor")
        if not cursor:
            return


def to_row(run_at: str, source: str, item: Dict[str, Any]) -> Dict[str, Any]:
    # A count sent as 5.0 is written as 5, as the Node version does.
    metrics = {k: int(v) if isinstance(v, float) and v.is_integer() else v
               for k, v in (item.get("metrics") or {}).items()}
    return {
        "run_at": run_at,
        "source": source,
        "video_id": str(item.get("id") or ""),
        "url": item.get("url"),
        "author_username": (item.get("author") or {}).get("username"),
        "description": clip(item.get("text") or item.get("title"), DESCRIPTION_LIMIT),
        "published_at": item.get("published_at"),
        **{k: metrics.get(k) for k in COUNTS},
    }


def read_rows(path: Path) -> List[Dict[str, str]]:
    if not path.exists() or path.stat().st_size == 0:
        return []
    with path.open(newline="", encoding="utf-8-sig") as f:  # -sig: also reads a file a spreadsheet saved
        reader = csv.DictReader(f, restval="")
        if reader.fieldnames != FIELDS:
            raise OutputError(f"{path} has other columns than this tracker writes; use another --out")
        return list(reader)


def check_writable(path: Path) -> None:
    """Fail before any paid call if the CSV could not be written afterwards."""
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not path.is_file():
        raise OutputError(f"{path} is not a file")
    if not os.access(path if path.exists() else path.parent, os.W_OK):
        raise OutputError(f"{path} is not writable")


def ends_with_newline(path: Path) -> bool:
    with path.open("rb") as f:
        f.seek(-1, os.SEEK_END)
        return f.read(1) in (b"\n", b"\r")


def append_rows(path: Path, rows: List[Dict[str, Any]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fresh = not path.exists() or path.stat().st_size == 0
    newline_first = not fresh and not ends_with_newline(path)  # a file saved without a final newline
    with path.open("a", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS, lineterminator="\n")
        if newline_first:
            f.write("\n")
        if fresh:
            writer.writeheader()
        writer.writerows({k: cell(v) for k, v in row.items()} for row in rows)


# --- the report --------------------------------------------------------------------------------------------------

def number(value: Any) -> Optional[int]:
    return int(value) if value is not None and INTEGER.fullmatch(str(value)) else None


def count(value: Optional[int]) -> str:
    return "?" if value is None else f"{value:,}"


def growth_percent(growth: int, before: int) -> str:
    """Integer maths, rounded half up, so Python and Node print the same digits."""
    if before <= 0:
        return ""
    tenths = (growth * 1000 + before // 2) // before
    return f" (+{tenths // 10}.{tenths % 10}%)" if tenths else " (<0.1%)"


def first_by_video(rows: List[Dict[str, str]]) -> Dict[str, Dict[str, str]]:
    found: Dict[str, Dict[str, str]] = {}
    for row in rows:
        found.setdefault(row["video_id"], row)
    return found


def video_lines(lead: str, row: Dict[str, str], extra: str) -> List[str]:
    parts = [lead, f"@{row['author_username'] or '?'}", extra, clip(row["description"], CAPTION_LIMIT)]
    return ["  " + " · ".join(p for p in parts if p), f"    {row['url']}"]


def report(rows: List[Dict[str, str]], top: int) -> str:
    """New videos in the latest run, and the biggest view gains between the last two runs."""
    runs = sorted({r["run_at"] for r in rows})
    if not runs:
        return ""
    current = runs[-1]
    previous = runs[-2] if len(runs) > 1 else None
    now = [r for r in rows if r["run_at"] == current]
    per_source: Dict[str, int] = {}
    for r in now:
        per_source[r["source"]] = per_source.get(r["source"], 0) + 1
    width = max(len(s) for s in per_source)
    lines = [f"TikTok tracker run {current} " + (f"(previous run {previous})" if previous else "(first run)")]
    lines += [f"  {s.ljust(width)}  {n} videos" for s, n in per_source.items()]
    if previous is None:
        lines += ["", "First snapshot saved. Run again later to see new videos and the biggest movers."]
        return "\n".join(lines) + "\n"

    latest = first_by_video(now)
    seen = {r["video_id"] for r in rows if r["run_at"] < current}
    fresh = sorted((r for r in latest.values() if r["video_id"] not in seen),
                   key=lambda r: (-(number(r["views"]) or 0), r["video_id"]))
    lines += ["", f"New since the last run: {len(fresh)}"]
    for r in fresh[:top]:
        lines += video_lines(f"{count(number(r['views']))} views", r, f"posted {(r['published_at'] or '?')[:10]}")
    if len(fresh) > top:
        lines.append(f"  ...and {len(fresh) - top} more in the CSV")

    before = first_by_video([r for r in rows if r["run_at"] == previous])
    movers = []
    for r in latest.values():
        after = number(r["views"])
        old = number(before[r["video_id"]]["views"]) if r["video_id"] in before else None
        if after is not None and old is not None and after > old:
            movers.append((after - old, old, after, r))
    movers.sort(key=lambda m: (-m[0], m[3]["video_id"]))
    lines += ["", "Biggest movers by views since the last run:"]
    if not movers:
        lines.append("  No video gained views between the last two runs.")
    for growth, old, after, r in movers[:top]:
        lines += video_lines(f"+{growth:,} views{growth_percent(growth, old)}", r, f"{after:,} now")
    return "\n".join(lines) + "\n"


# --- the command -------------------------------------------------------------------------------------------------

def hint(code: str) -> str:
    return {
        "unauthorized": f"Check OKDATA_API_KEY, or get a key at {SIGN_UP}",
        "insufficient_balance": f"Top up at {CONSOLE} and run again.",
        "key_budget_exceeded": f"This key reached the spending limit set for it at {CONSOLE}",
        "budget_reached": "Stopped at --budget.",
        "cost_cap_exceeded": "The account reached its daily spending allowance; it resets at the next UTC day.",
        "not_found": "Check the hashtag or username.",
    }.get(code, "")


def run(args: argparse.Namespace, ok: Okdata, now: Callable[[], str]) -> int:
    sources = plan_sources(args.hashtag or [], args.creator or [])
    most = plan_cost(ok.prices(), sources, args.pages)
    path = Path(args.out) / CSV_NAME
    print(f"plan: {len(sources)} source(s) x up to {args.pages} page(s) = up to {len(sources) * args.pages} "
          f"call(s); at most ${usd(most)}", file=sys.stderr)
    for label, endpoint, _ in sources:
        print(f"  {label}  ({endpoint}, ${usd(ok.caps[endpoint])} per page)", file=sys.stderr)
    print(f"  appends to {path}", file=sys.stderr)
    if args.dry_run:
        return 0
    if most > args.budget:
        print(f"over the --budget of ${usd(args.budget)}; raise it or use fewer --pages", file=sys.stderr)
        return 3
    if not ok.key:
        print(f"OKDATA_API_KEY is not set. Get a key at {SIGN_UP}", file=sys.stderr)
        return 2

    read_rows(path)  # refuse a foreign or unwritable CSV before spending anything
    check_writable(path)
    run_at = now()
    saved, failed, stopped = 0, 0, False
    for label, endpoint, params in sources:
        rows: List[Dict[str, Any]] = []
        cached: List[str] = []
        try:
            for item in videos(ok, endpoint, params, args.pages, cached):
                rows.append(to_row(run_at, label, item))
            note = f" (counts as of {min(cached)})" if cached else ""
            print(f"{label}: {len(rows)} videos{note}", file=sys.stderr)
        except ApiError as err:
            failed += 1
            print(f"{label}: {err} (charged: {charged(err)}). {hint(err.code)}".rstrip(), file=sys.stderr)
            if err.code in STOP_CODES:
                stopped = True
                break
        finally:
            if rows:  # saved per source, so a later failure or Ctrl-C keeps what was paid for
                append_rows(path, rows)
                saved += len(rows)
    if saved:
        print(f"appended {saved} rows to {path}", file=sys.stderr)
        sys.stdout.write(report(read_rows(path), args.top))
    print(f"spent ${usd(ok.spent)}", file=sys.stderr)
    if stopped or failed == len(sources):
        return 1
    return 4 if failed else 0


def money(value: str) -> Decimal:
    if not AMOUNT.fullmatch(value.strip()):
        raise argparse.ArgumentTypeError(f"not an amount in USD: {value!r}")
    return Decimal(value.strip())


def positive(value: str) -> int:
    if not re.fullmatch(r"[0-9]+", value.strip()) or int(value) < 1:
        raise argparse.ArgumentTypeError("must be 1 or more")
    return int(value)


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        allow_abbrev=False,
        description="Track TikTok hashtags and creators: append the latest videos and their counts to a CSV, "
                    "then report new videos and the biggest movers (okdata API, $0.0025–$0.0035 per page).")
    p.add_argument("--hashtag", action="append", type=hashtag, metavar="TAG",
                   help="a hashtag to track, with or without # (repeat for more)")
    p.add_argument("--creator", action="append", type=creator, metavar="USER",
                   help="a TikTok username or profile link to track (repeat for more)")
    p.add_argument("--pages", type=positive, default=1, metavar="N",
                   help="pages per source; a hashtag page has about 20 videos, a creator page about 10 (default 1)")
    p.add_argument("--out", default="data", metavar="DIR", help="folder for snapshots.csv (default data)")
    p.add_argument("--top", type=positive, default=5, metavar="N", help="how many new videos and movers to list (default 5)")
    p.add_argument("--budget", type=money, default=Decimal("0.5"), metavar="USD",
                   help="refuse runs that could cost more (USD, default 0.5)")
    p.add_argument("--dry-run", action="store_true", help="print the plan and the most it can cost, then stop")
    args = p.parse_args(argv)
    if not (args.hashtag or args.creator):
        p.error("give at least one --hashtag or --creator")
    return args


def main(argv: Optional[List[str]] = None, now: Callable[[], str] = utc_now) -> int:
    use_utf8()
    args = parse_args(argv)
    ok = Okdata(os.environ.get("OKDATA_API_KEY", "").strip() or None, budget=args.budget)
    try:
        return run(args, ok, now)
    except (OutputError, OSError) as err:
        print(f"error: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
