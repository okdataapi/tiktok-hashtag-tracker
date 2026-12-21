#!/usr/bin/env node
// Track TikTok hashtags and creators over time.
//
// Each run fetches the latest videos under the hashtags and from the creators you name, appends one row per video
// (views, likes, comments, shares) to <out>/snapshots.csv, and prints a short report: the videos that are new since
// the last run, and the ones that gained the most views between the last two runs. Same flags, same CSV and same
// report as tracker.py.
//
// Data comes from the okdata API (https://okdata.online/?src=gh-tiktok-hashtag-tracker), $0.0025–$0.0035 per
// page of videos. Node 18+, no dependencies. The key goes in the OKDATA_API_KEY environment variable.
//
//   node tracker.mjs --hashtag fitness --creator nasa --creator natgeo
//   node tracker.mjs --hashtag fitness --pages 3 --dry-run

import { randomUUID } from 'node:crypto';
import {
  accessSync, appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const VERSION = '0.1.0';
const SOURCE = 'gh-tiktok-hashtag-tracker';
const SIGN_UP = `https://okdata.online/signup/?src=${SOURCE}`;
const CONSOLE = `https://okdata.online/console/?src=${SOURCE}`;
const HASHTAG_VIDEOS = 'tiktok.list.hashtag_videos';
const CREATOR_VIDEOS = 'tiktok.list.user_videos';
// Money is kept as whole 1e-8 USD units so sums are exact.
const UNIT = 100_000_000;
// Fallback prices (USD) if the free catalog cannot be read; the live catalog wins.
const PRICES = { [HASHTAG_VIDEOS]: '0.0035', [CREATOR_VIDEOS]: '0.0025' };
export const FIELDS = ['run_at', 'source', 'video_id', 'url', 'author_username', 'description', 'published_at',
  'views', 'likes', 'comments', 'shares'];
const COUNTS = ['views', 'likes', 'comments', 'shares'];
const CSV_NAME = 'snapshots.csv';
const DESCRIPTION_LIMIT = 200; // characters kept in the CSV
const CAPTION_LIMIT = 60; // characters shown in the report
// Errors that every later call would hit too, so the run stops instead of trying the next source.
const STOP_CODES = new Set(['unauthorized', 'insufficient_balance', 'key_budget_exceeded', 'cost_cap_exceeded',
  'key_scope_denied', 'account_suspended', 'budget_reached']);
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
// Spelled out (not \s) so Python and Node collapse exactly the same characters.
const WHITESPACE = /[\t\n\v\f\r \u00a0\u2028\u2029]+/g;
const USERNAME = /^[A-Za-z0-9_.]{1,64}$/;
const PROFILE_URL = /tiktok\.com\/@([A-Za-z0-9_.]+)/;
const INTEGER = /^-?[0-9]+$/;
const AMOUNT = /^[0-9]+(\.[0-9]+)?$/;
const FORMULA_START = new Set(['=', '+', '-', '@', '\t', '\r']);

export class ApiError extends Error {
  constructor(code, message, { charged = false, retry = 'no', retryAfter = null, amount = null } = {}) {
    super(`${code}: ${message}`);
    Object.assign(this, { code, charged, retry, retryAfter, amount });
  }
}

class UsageError extends Error {}
// The CSV cannot be used: other columns, or not a writable file.
class OutputError extends Error {}

// --- money ------------------------------------------------------------------------------------------------------

// An amount from the API ("0.002", 0.002 or 1e-8) in units; null if it is not a sane amount.
export function toUnits(value) {
  const text = String(value ?? '').trim();
  const found = /^([0-9]+)(?:\.([0-9]+))?$/.exec(text);
  if (found) return Number(found[1]) * UNIT + Number((found[2] || '').slice(0, 8).padEnd(8, '0'));
  const amount = Number(text);
  return text && Number.isFinite(amount) && amount >= 0 ? Math.round(amount * UNIT) : null;
}

// 2000000 -> "0.02", 150000000 -> "1.5"; the same text the Python version prints.
export function usd(units) {
  const fraction = String(units % UNIT).padStart(8, '0').replace(/0+$/, '');
  return fraction ? `${Math.floor(units / UNIT)}.${fraction}` : String(Math.floor(units / UNIT));
}

// --- the API ----------------------------------------------------------------------------------------------------

// The two okdata calls this script needs, with safe retries and a hard spending cap.
class Okdata {
  constructor({ api, key, budget = null, sleep }) {
    Object.assign(this, { api, key, budget, sleep, spent: 0 });
    this.caps = Object.fromEntries(Object.entries(PRICES).map(([k, v]) => [k, toUnits(v)]));
  }

  headers(idempotencyKey) {
    const headers = { Accept: 'application/json', 'User-Agent': `${SOURCE}/${VERSION} (node)` };
    if (this.key) headers.Authorization = `Bearer ${this.key}`;
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    return headers;
  }

  // Current prices from the free catalog (no key needed); the built-in table if it cannot be read.
  async prices() {
    try {
      const body = await requestJson(`${this.api}/v1/catalog`, this.headers(null), this.sleep);
      const live = new Map(body.data.endpoints.flatMap(
        (e) => [e.id, ...(e.previousIds ?? [])].map((id) => [id, toUnits(e.maxCharge)])));
      for (const [id, fallback] of Object.entries(PRICES)) this.caps[id] = live.get(id) ?? toUnits(fallback);
    } catch {
      this.caps = Object.fromEntries(Object.entries(PRICES).map(([k, v]) => [k, toUnits(v)]));
    }
    return this.caps;
  }

  async call(endpoint, params) {
    const cap = this.caps[endpoint] ?? 0;
    if (this.budget !== null && this.spent + cap > this.budget) {
      throw new ApiError('budget_reached', `the next call could cost $${usd(cap)} and pass the --budget of $${usd(this.budget)}`);
    }
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) query.set(k, v);
    const url = `${this.api}/v1/${endpoint.replaceAll('.', '/')}?${query}`;
    let body;
    try {
      body = await requestJson(url, this.headers(randomUUID()), this.sleep);
    } catch (err) {
      // keep the spend in step with the amount the API reports
      if (err instanceof ApiError && err.charged === true) this.spent += toUnits(err.amount) ?? 0;
      throw err;
    }
    this.spent += toUnits(body.meta?.billing?.amount) ?? 0;
    return body;
  }
}

function errorFromBody(status, body) {
  if (body && typeof body === 'object' && 'code' in body) {
    return new ApiError(String(body.code), String(body.message), {
      charged: 'charged' in body ? body.charged : false,
      retry: String(body.retry ?? 'no'),
      retryAfter: body.retry_after_seconds,
      amount: body.amount ?? null,
    });
  }
  return new ApiError(`http_${status}`, 'unexpected answer', { charged: null, retry: RETRY_STATUSES.has(status) ? 'yes' : 'no' });
}

// GET with up to 2 retries that reuse the same Idempotency-Key, so a lost answer is replayed instead of run twice.
// After a lost answer the call may still be running on the server, so a rate_limited reply is waited out.
export async function requestJson(url, headers, sleep) {
  let retries = 0;
  let waits = 0;
  let ambiguous = false;
  for (;;) {
    let err;
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
      const isObject = body !== null && typeof body === 'object';
      if (!res.ok) err = errorFromBody(res.status, isObject ? body : null);
      else if (body === undefined) throw new Error('the answer was not JSON');
      else if (isObject && body.code === 'ok') return body;
      else if (isObject) err = new ApiError(String(body.code), String(body.message));
      else err = new ApiError('bad_response', 'unexpected answer', { charged: null, retry: 'same_key' });
    } catch (e) { // network, timeout, cut-off or non-JSON body
      err = new ApiError('connection_error', String(e?.message ?? e), { charged: null, retry: 'same_key' });
    }
    ambiguous = ambiguous || err.charged === null;
    if (ambiguous && err.code === 'rate_limited' && waits < 5) {
      waits += 1;
      await sleep(waitSeconds(err.retryAfter, 1));
      continue;
    }
    if (!['yes', 'same_key'].includes(err.retry) || retries === 2) {
      if (ambiguous && err.charged === false) err.charged = null; // an earlier attempt may still finish
      throw err;
    }
    await sleep(waitSeconds(err.retryAfter, 2 ** retries));
    retries += 1;
  }
}

// Seconds to sleep: the server's hint if it is a sane number, capped at 30.
function waitSeconds(value, fallback) {
  const seconds = Number(value);
  if (value === null || value === undefined || value === '' || !Number.isFinite(seconds)) return fallback;
  return Math.min(Math.max(seconds, 0), 30);
}

const charged = (err) => (err.charged === true ? 'yes' : err.charged === false ? 'no' : 'unknown');

// --- text helpers -----------------------------------------------------------------------------------------------

const length = (text) => Array.from(text).length;

// Text that starts like a spreadsheet formula gets a leading ' so Excel shows it instead of running it.
export const cell = (value) => (typeof value === 'string' && FORMULA_START.has(value[0]) ? `'${value}` : value);

// One line, at most `limit` characters, with … where it was cut.
export function clip(text, limit) {
  const line = String(text || '').replace(WHITESPACE, ' ').replace(/^ +| +$/g, '');
  const chars = Array.from(line);
  return chars.length <= limit ? line : `${chars.slice(0, limit - 1).join('').replace(/ +$/, '')}…`;
}

const utcNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

// --- what to track ----------------------------------------------------------------------------------------------

export function hashtag(value) {
  const tag = String(value).replace(WHITESPACE, ' ').replace(/^ +| +$/g, '').replace(/^#+/, '').toLowerCase();
  if (!tag || /[ #,/?&]/.test(tag)) throw new UsageError(`not a hashtag: '${value}'`);
  return tag;
}

export function creator(value) {
  const text = String(value).trim();
  const found = PROFILE_URL.exec(text);
  const name = (found ? found[1] : text.replace(/^@+/, '')).toLowerCase();
  if (!USERNAME.test(name)) throw new UsageError(`not a TikTok username or profile link: '${value}'`);
  return name;
}

function planSources(hashtags, creators) {
  const planned = [
    ...hashtags.map((t) => [`hashtag:${t}`, HASHTAG_VIDEOS, { id: t }]),
    ...creators.map((u) => [`creator:${u}`, CREATOR_VIDEOS, { username: u }]),
  ];
  const unique = new Map();
  for (const source of planned) if (!unique.has(source[0])) unique.set(source[0], source);
  return [...unique.values()];
}

const planCost = (caps, sources, pages) => sources.reduce((sum, [, endpoint]) => sum + caps[endpoint] * pages, 0);

// --- fetching and storing ---------------------------------------------------------------------------------------

// The videos of one hashtag or creator, page by page. When a page is a copy the API fetched a little earlier
// (meta.cached), its fetch time goes into `cached`.
async function* videos(ok, endpoint, params, pages, cached) {
  let cursor = null;
  for (let page = 0; page < pages; page += 1) {
    const body = await ok.call(endpoint, { ...params, cursor, view: 'compact' });
    if (body.meta?.cached) cached.push(String(body.meta.fetched_at || '?'));
    yield* body.data?.items ?? [];
    cursor = body.page?.next_cursor;
    if (!cursor) return;
  }
}

export function toRow(runAt, source, item) {
  const metrics = item.metrics ?? {};
  const row = {
    run_at: runAt,
    source,
    video_id: String(item.id || ''),
    url: item.url,
    author_username: item.author?.username,
    description: clip(item.text || item.title, DESCRIPTION_LIMIT),
    published_at: item.published_at,
  };
  for (const k of COUNTS) row[k] = metrics[k]; // a JSON 5.0 arrives as 5; tracker.py turns it into 5 too
  return row;
}

function csvField(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

export function readRows(path) {
  if (!existsSync(path) || statSync(path).size === 0) return [];
  const [header, ...data] = parseCsv(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!header || header.join(',') !== FIELDS.join(',')) {
    throw new OutputError(`${path} has other columns than this tracker writes; use another --out`);
  }
  return data.map((r) => Object.fromEntries(FIELDS.map((f, i) => [f, r[i] ?? ''])));
}

// Fail before any paid call if the CSV could not be written afterwards.
function checkWritable(path) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path) && !statSync(path).isFile()) throw new OutputError(`${path} is not a file`);
  try {
    accessSync(existsSync(path) ? path : dirname(path), constants.W_OK);
  } catch {
    throw new OutputError(`${path} is not writable`);
  }
}

function endsWithNewline(path) {
  const fd = openSync(path, 'r');
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, fstatSync(fd).size - 1);
    return last[0] === 0x0a || last[0] === 0x0d;
  } finally {
    closeSync(fd);
  }
}

export function appendRows(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  const fresh = !existsSync(path) || statSync(path).size === 0;
  const newlineFirst = !fresh && !endsWithNewline(path); // a file saved without a final newline
  const lines = rows.map((r) => FIELDS.map((f) => csvField(cell(r[f]))).join(','));
  const head = `${newlineFirst ? '\n' : ''}${fresh ? `${FIELDS.join(',')}\n` : ''}`;
  appendFileSync(path, `${head}${lines.join('\n')}\n`, 'utf8');
}

// --- the report -------------------------------------------------------------------------------------------------

const number = (value) => (value !== null && value !== undefined && INTEGER.test(String(value)) ? Number(value) : null);
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const count = (n) => (n === null ? '?' : thousands(n));
const byId = (a, b) => (a.video_id < b.video_id ? -1 : a.video_id > b.video_id ? 1 : 0);

// Integer maths, rounded half up, so Python and Node print the same digits.
export function growthPercent(growth, before) {
  if (before <= 0) return '';
  const tenths = Math.floor((growth * 1000 + Math.floor(before / 2)) / before);
  return tenths ? ` (+${Math.floor(tenths / 10)}.${tenths % 10}%)` : ' (<0.1%)';
}

function firstByVideo(rows) {
  const found = new Map();
  for (const row of rows) if (!found.has(row.video_id)) found.set(row.video_id, row);
  return found;
}

function videoLines(lead, row, extra) {
  const parts = [lead, `@${row.author_username || '?'}`, extra, clip(row.description, CAPTION_LIMIT)];
  return [`  ${parts.filter(Boolean).join(' · ')}`, `    ${row.url}`];
}

// New videos in the latest run, and the biggest view gains between the last two runs.
export function report(rows, top) {
  const runs = [...new Set(rows.map((r) => r.run_at))].sort();
  if (!runs.length) return '';
  const current = runs[runs.length - 1];
  const previous = runs.length > 1 ? runs[runs.length - 2] : null;
  const now = rows.filter((r) => r.run_at === current);
  const perSource = new Map();
  for (const r of now) perSource.set(r.source, (perSource.get(r.source) ?? 0) + 1);
  const width = Math.max(...[...perSource.keys()].map(length));
  const lines = [`TikTok tracker run ${current} ${previous ? `(previous run ${previous})` : '(first run)'}`];
  for (const [s, n] of perSource) lines.push(`  ${s}${' '.repeat(width - length(s))}  ${n} videos`);
  if (previous === null) {
    lines.push('', 'First snapshot saved. Run again later to see new videos and the biggest movers.');
    return `${lines.join('\n')}\n`;
  }

  const latest = firstByVideo(now);
  const seen = new Set(rows.filter((r) => r.run_at < current).map((r) => r.video_id));
  const fresh = [...latest.values()].filter((r) => !seen.has(r.video_id))
    .sort((a, b) => (number(b.views) ?? 0) - (number(a.views) ?? 0) || byId(a, b));
  lines.push('', `New since the last run: ${fresh.length}`);
  for (const r of fresh.slice(0, top)) {
    lines.push(...videoLines(`${count(number(r.views))} views`, r, `posted ${(r.published_at || '?').slice(0, 10)}`));
  }
  if (fresh.length > top) lines.push(`  ...and ${fresh.length - top} more in the CSV`);

  const before = firstByVideo(rows.filter((r) => r.run_at === previous));
  const movers = [];
  for (const r of latest.values()) {
    const after = number(r.views);
    const old = before.has(r.video_id) ? number(before.get(r.video_id).views) : null;
    if (after !== null && old !== null && after > old) movers.push({ growth: after - old, old, after, row: r });
  }
  movers.sort((a, b) => b.growth - a.growth || byId(a.row, b.row));
  lines.push('', 'Biggest movers by views since the last run:');
  if (!movers.length) lines.push('  No video gained views between the last two runs.');
  for (const { growth, old, after, row } of movers.slice(0, top)) {
    lines.push(...videoLines(`+${thousands(growth)} views${growthPercent(growth, old)}`, row, `${thousands(after)} now`));
  }
  return `${lines.join('\n')}\n`;
}

// --- the command ------------------------------------------------------------------------------------------------

const USAGE_LINE = `usage: node tracker.mjs [--hashtag TAG]... [--creator USER]... [--pages N] [--out DIR] [--top N]
                        [--budget USD] [--dry-run]
`;
const USAGE = `${USAGE_LINE}
Track TikTok hashtags and creators: append the latest videos and their counts to a CSV, then report new videos
and the biggest movers (okdata API, $0.0025–$0.0035 per page).

  --hashtag TAG   a hashtag to track, with or without # (repeat for more)
  --creator USER  a TikTok username or profile link to track (repeat for more)
  --pages N       pages per source; a hashtag page has about 20 videos, a creator page about 10 (default 1)
  --out DIR       folder for snapshots.csv (default data)
  --top N         how many new videos and movers to list (default 5)
  --budget USD    refuse runs that could cost more (USD, default 0.5)
  --dry-run       print the plan and the most it can cost, then stop
`;

function positive(value, flag) {
  if (!/^[0-9]+$/.test(value.trim()) || Number(value) < 1) throw new UsageError(`argument ${flag}: must be 1 or more`);
  return Number(value);
}

export function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      hashtag: { type: 'string', multiple: true },
      creator: { type: 'string', multiple: true },
      pages: { type: 'string' },
      out: { type: 'string' },
      top: { type: 'string' },
      budget: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  const flagged = (flag, parse) => (value) => {
    try {
      return parse(value);
    } catch (err) {
      throw new UsageError(`argument ${flag}: ${err.message}`);
    }
  };
  const hashtags = (values.hashtag ?? []).map(flagged('--hashtag', hashtag));
  const creators = (values.creator ?? []).map(flagged('--creator', creator));
  if (!hashtags.length && !creators.length) throw new UsageError('give at least one --hashtag or --creator');
  const budgetText = (values.budget ?? '0.5').trim();
  if (!AMOUNT.test(budgetText)) throw new UsageError(`argument --budget: not an amount in USD: '${values.budget}'`);
  const budget = toUnits(budgetText);
  return {
    hashtags,
    creators,
    pages: positive(values.pages ?? '1', '--pages'),
    out: values.out ?? 'data',
    top: positive(values.top ?? '5', '--top'),
    budget,
    dryRun: Boolean(values['dry-run']),
  };
}

function hint(code) {
  return {
    unauthorized: `Check OKDATA_API_KEY, or get a key at ${SIGN_UP}`,
    insufficient_balance: `Top up at ${CONSOLE} and run again.`,
    key_budget_exceeded: `This key reached the spending limit set for it at ${CONSOLE}`,
    budget_reached: 'Stopped at --budget.',
    cost_cap_exceeded: 'The account reached its daily spending allowance; it resets at the next UTC day.',
    not_found: 'Check the hashtag or username.',
  }[code] ?? '';
}

async function run(args, ok, { now, stdout, log }) {
  const sources = planSources(args.hashtags, args.creators);
  const most = planCost(await ok.prices(), sources, args.pages);
  const path = join(args.out, CSV_NAME);
  const calls = sources.length * args.pages;
  log(`plan: ${sources.length} source(s) x up to ${args.pages} page(s) = up to ${calls} call(s); at most $${usd(most)}`);
  for (const [label, endpoint] of sources) log(`  ${label}  (${endpoint}, $${usd(ok.caps[endpoint])} per page)`);
  log(`  appends to ${path}`);
  if (args.dryRun) return 0;
  if (most > args.budget) {
    log(`over the --budget of $${usd(args.budget)}; raise it or use fewer --pages`);
    return 3;
  }
  if (!ok.key) {
    log(`OKDATA_API_KEY is not set. Get a key at ${SIGN_UP}`);
    return 2;
  }

  readRows(path); // refuse a foreign or unwritable CSV before spending anything
  checkWritable(path);
  const runAt = now();
  let saved = 0;
  let failed = 0;
  let stopped = false;
  for (const [label, endpoint, params] of sources) {
    const rows = [];
    const cached = [];
    try {
      for await (const item of videos(ok, endpoint, params, args.pages, cached)) rows.push(toRow(runAt, label, item));
      const note = cached.length ? ` (counts as of ${cached.sort()[0]})` : '';
      log(`${label}: ${rows.length} videos${note}`);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      failed += 1;
      log(`${label}: ${err.message} (charged: ${charged(err)}). ${hint(err.code)}`.trimEnd());
      if (STOP_CODES.has(err.code)) {
        stopped = true;
        break;
      }
    } finally {
      if (rows.length) { // saved per source, so a later failure or Ctrl-C keeps what was paid for
        appendRows(path, rows);
        saved += rows.length;
      }
    }
  }
  if (saved) {
    log(`appended ${saved} rows to ${path}`);
    stdout.write(report(readRows(path), args.top));
  }
  log(`spent $${usd(ok.spent)}`);
  if (stopped || failed === sources.length) return 1;
  return failed ? 4 : 0;
}

export async function main(argv = process.argv.slice(2), io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const log = (line) => stderr.write(`${line}\n`);
  let args;
  try {
    args = parseCli(argv);
  } catch (err) {
    if (!(err instanceof UsageError) && !String(err?.code ?? '').startsWith('ERR_PARSE_ARGS')) throw err;
    stderr.write(`${USAGE_LINE}tracker.mjs: error: ${err.message}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(USAGE);
    return 0;
  }
  const ok = new Okdata({
    api: (env.OKDATA_BASE_URL || 'https://api.okdata.online').replace(/\/+$/, ''),
    key: (env.OKDATA_API_KEY || '').trim() || null,
    budget: args.budget,
    sleep: io.sleep ?? ((seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000))),
  });
  try {
    return await run(args, ok, { now: io.now ?? utcNow, stdout, log });
  } catch (err) {
    if (!(err instanceof OutputError) && !err?.syscall) throw err; // only CSV or file-system trouble is expected
    log(`error: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; });
}
