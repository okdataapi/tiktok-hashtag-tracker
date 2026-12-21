// Runs tracker.mjs against a local mock of the okdata API with canned answers. No network, no real key.
// The fixtures are shared with tests/test_tracker.py, so both versions must write the same CSV and print the
// same report. Run with: node --test tests/
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { clip, creator, growthPercent, hashtag, main, parseCsv, report, toUnits, usd } from '../tracker.mjs';
import { TEST_KEY, error, ok, startMock } from './mock-okdata.mjs';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const API = JSON.parse(readFileSync(new URL('api.json', FIXTURES), 'utf8'));
const fixture = (name) => readFileSync(new URL(name, FIXTURES), 'utf8');
const ARGS = ['--hashtag', '#Fitness', '--creator', '@TrailKit', '--pages', '2'];

function sink() {
  const chunks = [];
  return { write: (text) => { chunks.push(text); return true; }, text: () => chunks.join('') };
}

describe('tracker.mjs against a mock API', () => {
  let api;
  let dir;
  let out;
  let runIndex;

  const hashtagPage = (q) => {
    const pages = API.runs[runIndex].hashtag;
    return q.cursor === 'p2'
      ? [200, ok('h', { items: pages[1], amount: '0.0035' })]
      : [200, ok('h', { items: pages[0], nextCursor: 'p2', amount: '0.0035' })];
  };
  const creatorPage = (q) => (q.username === 'trailkit'
    ? [200, ok('c', { items: API.runs[runIndex].creator[0], amount: '0.0025' })]
    : [404, error('not_found')]);

  beforeEach(async () => {
    runIndex = 0;
    api = await startMock({
      '/v1/tiktok/list/hashtag_videos': hashtagPage,
      '/v1/tiktok/list/user_videos': creatorPage,
    });
    dir = mkdtempSync(join(tmpdir(), 'tracker-'));
    out = join(dir, 'data');
  });

  afterEach(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runTool(argv, { key = TEST_KEY, run = 0 } = {}) {
    runIndex = run;
    const stdout = sink();
    const stderr = sink();
    const code = await main([...argv, '--out', out], {
      env: { OKDATA_BASE_URL: api.url, OKDATA_API_KEY: key },
      now: () => API.runs[run].run_at,
      stdout,
      stderr,
      sleep: async () => {},
    });
    return { code, out: stdout.text(), log: stderr.text() };
  }

  test('two runs append one CSV and report new videos and movers, same as the Python version', async () => {
    let r = await runTool(ARGS, { run: 0 });
    assert.equal(r.code, 0, r.log);
    assert.match(r.out, /\(first run\)/);
    assert.match(r.log, /spent \$0\.0095/);
    r = await runTool(ARGS, { run: 1 });
    assert.equal(r.code, 0, r.log);
    assert.equal(readFileSync(join(out, 'snapshots.csv'), 'utf8'), fixture('expected-snapshots.csv'));
    assert.equal(r.out, fixture('expected-report.txt'));
    const calls = api.paid().filter((c) => c.path.includes('hashtag_videos')).map((c) => c.query);
    assert.deepEqual(calls.map((q) => q.cursor ?? null), [null, 'p2', null, 'p2']);
    assert.ok(calls.every((q) => q.id === 'fitness' && q.view === 'compact'));
  });

  test('dry run needs no key and spends nothing', async () => {
    api.prices = { 'tiktok.list.hashtag_videos': '0.002', 'tiktok.list.user_videos': '0.003' };
    const r = await runTool([...ARGS, '--dry-run'], { key: '' });
    assert.equal(r.code, 0);
    assert.match(r.log, /up to 4 call\(s\); at most \$0\.01\n/);
    assert.deepEqual(api.paid(), []);
    assert.equal(existsSync(out), false);
  });

  test('a price listed under an earlier id is found', async () => {
    api.prices = { 'tiktok.renamed.hashtag_videos': '0.05' };
    api.previous = { 'tiktok.renamed.hashtag_videos': ['tiktok.list.hashtag_videos'] };
    const r = await runTool(['--hashtag', 'fitness', '--dry-run'], { key: '' });
    assert.equal(r.code, 0);
    assert.match(r.log, /up to 1 call\(s\); at most \$0\.05\n/);
  });

  test('budget and a missing key stop before any call', async () => {
    let r = await runTool([...ARGS, '--budget', '0.005']);
    assert.equal(r.code, 3);
    assert.match(r.log, /at most \$0\.012/);
    r = await runTool(ARGS, { key: '' });
    assert.equal(r.code, 2);
    assert.match(r.log, /signup\/\?src=gh-tiktok-hashtag-tracker/);
    assert.deepEqual(api.paid(), []);
  });

  test('a missing creator is skipped, the rest saved, and the exit code says so', async () => {
    api.routes['/v1/tiktok/list/user_videos'] = () => [404, { ...error('not_found'), charged: true, amount: '0.0025' }];
    const r = await runTool(['--hashtag', 'fitness', '--creator', 'nobody_here', '--pages', '1']);
    assert.equal(r.code, 4, r.log);
    assert.match(r.log, /creator:nobody_here: not_found: scripted \(charged: yes\)\. Check the hashtag or username\./);
    assert.match(r.out, /hashtag:fitness {2}2 videos/);
    assert.match(r.log, /spent \$0\.006/); // the spend follows the amounts the API reports
  });

  test('a failure on page two keeps page one', async () => {
    api.routes['/v1/tiktok/list/hashtag_videos'] = (q) => (q.cursor ? [502, error('upstream_failed')] : hashtagPage(q));
    const r = await runTool(['--hashtag', 'fitness', '--creator', 'trailkit', '--pages', '2']);
    assert.equal(r.code, 4, r.log);
    assert.match(r.log, /hashtag:fitness: upstream_failed/);
    assert.match(r.out, /hashtag:fitness {3}2 videos/);
    assert.match(r.out, /creator:trailkit {2}2 videos/);
  });

  test('a lost answer is retried with the same Idempotency-Key', async () => {
    const answers = [[503, error('upstream_busy', { retry: 'yes' })]];
    api.routes['/v1/tiktok/list/user_videos'] = (q) => answers.pop() ?? creatorPage(q);
    const r = await runTool(['--creator', 'trailkit']);
    assert.equal(r.code, 0, r.log);
    const [first, second] = api.paid();
    assert.equal(first.headers['idempotency-key'], second.headers['idempotency-key']);
    assert.match(r.log, /creator:trailkit: 2 videos/);
  });

  test('the budget is also checked before every call', async () => {
    api.routes['/v1/tiktok/list/hashtag_videos'] = (q) => {
      const [status, body] = hashtagPage(q);
      body.meta.billing.amount = '0.007'; // more than the catalog said
      return [status, body];
    };
    const r = await runTool(['--hashtag', 'fitness', '--hashtag', 'running', '--pages', '2', '--budget', '0.014']);
    assert.equal(r.code, 1, r.log);
    assert.match(r.log, /hashtag:running: budget_reached/);
    assert.equal(api.paid().length, 2);
    assert.match(r.out, /hashtag:fitness {2}3 videos/);
  });

  test('appends cleanly to a file without a final newline', async () => {
    await runTool(ARGS, { run: 0 });
    const path = join(out, 'snapshots.csv');
    writeFileSync(path, readFileSync(path, 'utf8').replace(/\n+$/, ''));
    await runTool(ARGS, { run: 1 });
    assert.equal(readFileSync(path, 'utf8'), fixture('expected-snapshots.csv'));
  });

  test('a wrong key stops the run and writes nothing', async () => {
    const r = await runTool(ARGS, { key: 'okd_wrong' });
    assert.equal(r.code, 1);
    assert.match(r.log, /hashtag:fitness: unauthorized/);
    assert.equal(r.out, '');
    assert.equal(api.paid().length, 1);
    assert.equal(existsSync(join(out, 'snapshots.csv')), false);
  });

  test('refuses a CSV with other columns before spending', async () => {
    mkdirSync(out);
    writeFileSync(join(out, 'snapshots.csv'), 'date,name\n2026-01-01,x\n');
    const r = await runTool(ARGS);
    assert.equal(r.code, 1);
    assert.match(r.log, /other columns/);
    assert.deepEqual(api.paid(), []);
  });
});

describe('helpers', () => {
  test('hashtags and creators are normalised', () => {
    assert.equal(hashtag(' #Fitness '), 'fitness');
    assert.equal(creator('@NASA'), 'nasa');
    assert.equal(creator('https://www.tiktok.com/@nat.geo_1?lang=en'), 'nat.geo_1');
    for (const bad of ['', '#', 'two words']) assert.throws(() => hashtag(bad));
    assert.throws(() => creator('not a user!'));
  });

  test('clip counts characters, not UTF-16 units', () => {
    assert.equal(clip('a\n\tb  c', 10), 'a b c');
    assert.equal(clip('🔥'.repeat(10), 5), '🔥🔥🔥🔥…');
    assert.equal(clip(null, 5), '');
  });

  test('money is exact', () => {
    assert.equal(usd(toUnits('0.002') * 10), '0.02');
    assert.equal(usd(toUnits('0.50')), '0.5');
    assert.equal(usd(0), '0');
    assert.equal(toUnits('abc'), null);
    assert.equal(toUnits('-1'), null);
    assert.equal(usd(toUnits('1e-8')), '0.00000001');
  });

  test('growth percent rounds half up, like the Python version', () => {
    assert.equal(growthPercent(500, 1000), ' (+50.0%)');
    assert.equal(growthPercent(1, 3), ' (+33.3%)');
    assert.equal(growthPercent(1, 8), ' (+12.5%)');
    assert.equal(growthPercent(5, 0), '');
    assert.equal(growthPercent(252, 1206371), ' (<0.1%)');
  });

  test('CSV parsing handles quotes, commas and blank lines', () => {
    assert.deepEqual(parseCsv('a,b\n"x, ""y""",2\n\n'), [['a', 'b'], ['x, "y"', '2']]);
  });

  test('movers compare only the last two runs', () => {
    const row = (runAt, id, views) => ({
      run_at: runAt, source: 'hashtag:x', video_id: id, url: `u${id}`, author_username: 'a', description: '',
      published_at: '', views, likes: '', comments: '', shares: '',
    });
    const text = report([row('2026-01-01T00:00:00Z', '1', '10'), row('2026-01-02T00:00:00Z', '1', '100'),
      row('2026-01-02T00:00:00Z', '2', '5'), row('2026-01-03T00:00:00Z', '1', '130'),
      row('2026-01-03T00:00:00Z', '2', '905'), row('2026-01-03T00:00:00Z', '3', '1'),
      row('2026-01-03T00:00:00Z', '4', '2')], 1);
    assert.match(text, /\(previous run 2026-01-02T00:00:00Z\)/);
    assert.match(text, /New since the last run: 2\n {2}2 views · @a · posted \?\n/);
    assert.match(text, / {2}\.\.\.and 1 more in the CSV/);
    assert.match(text, /\+900 views \(\+18000\.0%\) · @a · 905 now/);
    assert.doesNotMatch(text, /\+30 views|\+120 views/);
  });
});
