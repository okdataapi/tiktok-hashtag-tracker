# tiktok-hashtag-tracker: track a TikTok hashtag and creators over time

Track a TikTok hashtag and a short list of TikTok creators: every run appends the latest videos' views, likes,
comments and shares to a CSV, then tells you which videos are new and which ones are taking off.

One Python file (standard library only) and one Node file (no dependencies), same flags, same CSV. Run it by hand,
from cron, or let the included GitHub Action take a snapshot every day and commit the CSV. No TikTok login, no
browser automation, no cookies: the data comes from the [okdata](https://okdata.online/?src=gh-tiktok-hashtag-tracker)
API at $0.0025–$0.0035 per page of videos.

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/okdataapi/tiktok-hashtag-tracker/blob/main/tiktok_tracker.ipynb)
Try it in the browser first: the notebook asks for your key, takes a snapshot, then shows a table and a chart.

Good for: watching a niche hashtag for breakout videos, keeping an eye on rival brands' or partners' accounts,
measuring how a campaign's videos grow day by day, or building a small dataset to chart.

## What you get

The real report from the second of two runs 45 minutes apart (progress lines on stderr left out, captions
shortened, and individual creators' handles and links replaced with `@creator_a`… for this page):

```console
$ node tracker.mjs --hashtag fitness --creator nasa --creator natgeo
TikTok tracker run 2026-11-19T18:35:31Z (previous run 2026-11-19T17:50:29Z)
  hashtag:fitness  18 videos
  creator:nasa     10 videos
  creator:natgeo   10 videos

New since the last run: 3
  3,794,259 views · @creator_a · posted 2025-03-27 · Trying the weight that was left of…
  1,265,981 views · @creator_b · posted 2020-07-24 · Let's look at it in slow motion.…
  7,756 views · @creator_c · posted 2026-11-18 · No excuses, no shortcuts.…

Biggest movers by views since the last run:
  +586 views (+0.5%) · @nasa · 126,449 now · Could you be a NASA astronaut? 👀…
    https://www.tiktok.com/@nasa/video/7708867568920038669
  +513 views (+11.9%) · @creator_d · 4,813 now · i <3 upper day #fitness…
  +292 views (+0.1%) · @nasa · 498,279 now · Special delivery: the Moon. 📦🌕…
    https://www.tiktok.com/@nasa/video/7705574810113314061
  +252 views (<0.1%) · @creator_e · 1,206,623 now · had me sore for days 🔥…
  +182 views (+0.1%) · @whitehouse · 223,966 now · TO THE MOON 🚀
    https://www.tiktok.com/@whitehouse/video/7706220124788804878
```

Each run made 3 calls and cost $0.006. Every run appends to `data/snapshots.csv`, one row per video per run:

```csv
run_at,source,video_id,url,author_username,description,published_at,views,likes,comments,shares
2026-11-19T17:50:29Z,creator:nasa,7708867568920038669,https://www.tiktok.com/@nasa/video/7708867568920038669,nasa,Could you be a NASA astronaut? 👀 Our astronaut candidates…,2026-11-16T20:23:31.000Z,125863,16060,435,647
2026-11-19T17:50:29Z,creator:nasa,7705574810113314061,https://www.tiktok.com/@nasa/video/7705574810113314061,nasa,Special delivery: the Moon. 📦🌕 Building a Moon Base…,2026-11-07T23:26:07.000Z,497987,63026,2031,5447
2026-11-19T18:35:31Z,creator:nasa,7708867568920038669,https://www.tiktok.com/@nasa/video/7708867568920038669,nasa,Could you be a NASA astronaut? 👀 Our astronaut candidates…,2026-11-16T20:23:31.000Z,126449,16109,436,647
2026-11-19T18:35:31Z,creator:nasa,7705574810113314061,https://www.tiktok.com/@nasa/video/7705574810113314061,nasa,Special delivery: the Moon. 📦🌕 Building a Moon Base…,2026-11-07T23:26:07.000Z,498279,63057,2033,5454
```

Open it in a spreadsheet, or load it with pandas and pivot on `video_id` and `run_at` to chart each video's growth.

## Quick start

1. Get an API key at [okdata.online](https://okdata.online/signup/?src=gh-tiktok-hashtag-tracker). Pay per call, no subscription.
2. Put it in your environment and run either version:

```bash
git clone https://github.com/okdataapi/tiktok-hashtag-tracker
cd tiktok-hashtag-tracker
export OKDATA_API_KEY=okd_...     # keep it out of code and commits

# see the plan and the most it can cost first (no key needed)
python3 tracker.py --hashtag fitness --creator nasa --creator natgeo --dry-run

# Python 3.9+
python3 tracker.py --hashtag fitness --creator nasa --creator natgeo

# or Node 18+
node tracker.mjs --hashtag fitness --creator nasa --creator natgeo
```

The first run saves a baseline. Run it again later (in an hour, or tomorrow) and the report lists new videos and
the biggest movers. Both versions read and write the same `data/snapshots.csv`, so you can switch between them.

## Flags

| Flag | Default | What it does |
|---|---|---|
| `--hashtag TAG` | | A hashtag to track, with or without `#`. Repeat for more. |
| `--creator USER` | | A creator to track: `nasa`, `@nasa` or a profile link. Repeat for more. |
| `--pages N` | `1` | Pages per hashtag or creator. A hashtag page has about 20 videos, a creator page about 10. |
| `--out DIR` | `data` | Folder for `snapshots.csv`. The file is only ever appended to. |
| `--top N` | `5` | How many new videos and movers the report lists. |
| `--budget USD` | `0.5` | Refuse to start if the run could cost more than this. |
| `--dry-run` | | Print the plan and the most it can cost, then stop. Needs no key. |

The report goes to stdout; progress and the amount spent go to stderr. Rows are saved after each hashtag or
creator, so a failure halfway keeps what was already fetched.

| Exit code | Meaning |
|---|---|
| `0` | Done |
| `1` | Stopped by an error that would hit every call (bad key, low balance), or every source failed |
| `2` | No key, or a bad flag |
| `3` | The plan could cost more than `--budget`; nothing was called |
| `4` | Done, but some hashtags or creators failed (for example a misspelled username); the rest was saved |

### The CSV

| Column | |
|---|---|
| `run_at` | When the run started, UTC. Every row of one run has the same value. |
| `source` | `hashtag:<tag>` or `creator:<username>` |
| `video_id`, `url` | The video |
| `author_username` | Who posted it |
| `description` | The caption on one line, cut to 200 characters |
| `published_at` | When it was posted, ISO 8601 UTC |
| `views`, `likes`, `comments`, `shares` | Counts at the time of the run; empty when TikTok hides one |

"New" means a video id that is in the latest run and in no earlier run. "Movers" are the videos found in both of
the last two runs, ranked by how many views they gained. Hashtag pages come in TikTok's own order, which is not
strictly newest first; creator pages are newest first and include pinned videos and collaborations, so
`author_username` can differ from the creator in `source` (the `@whitehouse` video above came from `creator:nasa`). Text that starts like a
spreadsheet formula (`=`, `+`, `-`, `@`) gets a leading `'` so Excel shows it instead of running it.

Run it once a day, or a few times a day. Two runs a few minutes apart can come back with the same numbers: when
the API answers from a copy it fetched a little earlier, the log line for that hashtag or creator ends with
`(counts as of <time>)`.

## Endpoints and prices

| What | Endpoint | Price |
|---|---|---|
| One page of about 20 videos under a hashtag | [`tiktok.list.hashtag_videos`](https://okdata.online/apis/tiktok/hashtags/videos/list/?src=gh-tiktok-hashtag-tracker) | $0.0035 |
| One page of about 10 videos from a creator | [`tiktok.list.user_videos`](https://okdata.online/apis/tiktok/users/videos/list/?src=gh-tiktok-hashtag-tracker) | $0.0025 |

One hashtag and three creators, one page each, once a day: 4 calls, $0.011 a day, about $0.33 a month. Before
calling anything, the script reads the current prices from the public catalog (`GET https://api.okdata.online/v1/catalog`,
no key needed), prints the most the run can cost and refuses runs over `--budget`. Full price list:
[prices.json](https://github.com/okdataapi/okdata/blob/main/docs/prices.json).

## Scheduling

### cron

Keep the key in a file only you can read, for example `~/.okdata.env` containing `export OKDATA_API_KEY=okd_...`
(`chmod 600 ~/.okdata.env`), then `crontab -e`:

```cron
# every day at 07:00
0 7 * * * cd "$HOME/tiktok-hashtag-tracker" && . "$HOME/.okdata.env" && python3 tracker.py --hashtag fitness --creator nasa --creator natgeo >> "$HOME/tiktok-tracker.log" 2>&1
```

Swap in `node tracker.mjs` if you prefer Node; give the full path to `python3` or `node` if cron cannot find it.

### GitHub Actions

[`.github/workflows/track.yml`](.github/workflows/track.yml) takes a snapshot every day at 06:17 UTC and commits
`data/snapshots.csv` back to the repository, so the history builds up in git.

1. Fork this repository (or use it as a template).
2. Add your key under **Settings → Secrets and variables → Actions → New repository secret**, named `OKDATA_API_KEY`.
3. Under the **Variables** tab, set `HASHTAGS` (space-separated, e.g. `fitness running`) and `CREATORS`
   (e.g. `nasa natgeo`), and optionally `PAGES`. Without them it tracks `#fitness`, `nasa` and `natgeo`.
4. Open the **Actions** tab, enable workflows if GitHub asks (forks start with them off), then
   **track → Run workflow** to take the first snapshot now.

The report shows up on each run's summary page. Without the `OKDATA_API_KEY` secret the workflow skips quietly.
The CSV is committed to your repository, so make the repository private if the list of accounts you watch is
nobody else's business. To run the Node version, replace `python tracker.py` with `node tracker.mjs` in the workflow.

## Use it from an AI client

The scripts above are plain REST clients. The same TikTok endpoints are also available to AI assistants through
okdata's remote MCP server, `https://api.okdata.online/mcp`, so you can ask things like "what are the most viewed
videos under #fitness right now?" or "compare the last 10 videos from @nasa and @natgeo".

Claude Code:

```bash
claude mcp add --transport http okdata https://api.okdata.online/mcp --header 'Authorization: Bearer ${OKDATA_API_KEY}'
```

Cursor, in `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "okdata": {
      "url": "https://api.okdata.online/mcp",
      "headers": {
        "Authorization": "Bearer ${env:OKDATA_API_KEY}"
      }
    }
  }
}
```

Dify: install the [okdata plugin](https://marketplace.dify.ai/plugin/okdata/okdata) from the Dify Marketplace,
then authorize it with your key.

## Notes

- A sample project by [okdata](https://okdata.online/?src=gh-tiktok-hashtag-tracker), not affiliated with TikTok
  or ByteDance. The scripts only call the okdata API.
- Public videos and public counts only. Use the data to study content and trends, not to build profiles of people.
- Tests: `python3 -m unittest discover -s tests` and `node --test tests/tracker.test.mjs`. They run against a
  local mock server (no network, no cost) and check both versions against the same expected CSV and report.
- Issues and ideas are welcome.

## License

MIT, see [LICENSE](LICENSE).
