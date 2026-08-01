#!/usr/bin/env node
/*
 * Runs the capture script and the diagnostic against a stand-in API server in a
 * real browser.
 *
 * The real GameChanger API cannot be reached from CI, so this is what actually
 * exercises endpoint discovery, the fallback chain, auth headers, pagination of
 * the crawl and the end-to-end path from HTTP responses to exportable rows.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const mockapi = require('./mockapi.js');
const GCNormalize = require('../src/normalize.js');

let passed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push('  ok   ' + name);
  } catch (err) {
    results.push('  FAIL ' + name + '\n       ' + (err && err.message));
    process.exitCode = 1;
  }
}

// A syntactically valid JWT with a far-future expiry; the payload is inert.
function fakeJwt() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'u1', exp: 4102444800 })}.c2ln`;
}

(async () => {
  const api = await mockapi.start();

  const launchOptions = {};
  for (const candidate of [
    process.env.CHROMIUM_PATH,
    '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'
  ]) {
    if (candidate && fs.existsSync(candidate)) { launchOptions.executablePath = candidate; break; }
  }
  const browser = await chromium.launch(launchOptions);
  const page = await browser.newPage();

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  // Serving the page from the mock's own origin mirrors how the snippet really
  // runs: same origin as the API, with the session already in storage.
  await page.goto(api.url + '/');
  await page.evaluate((token) => window.localStorage.setItem('gc_session', token), fakeJwt());

  const captureSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'capture.js'), 'utf8');
  await page.addScriptTag({ content: captureSource });

  let bundle;

  await test('crawls the API and returns a bundle', async () => {
    bundle = await page.evaluate(
      (base) => window.__gcExtract.run({ download: false, base: base })
        .then((b) => JSON.parse(JSON.stringify(b))),
      api.url
    );
    assert.ok(bundle, 'no bundle returned');
    assert.strictEqual(bundle.apiBase, api.url);
    assert.strictEqual(bundle.gcExtractVersion, 1);
  });

  await test('discovers the token and sends it as gc-token', async () => {
    // Every 200 above required the header, so reaching /me at all proves it.
    assert.ok(api.requests.includes('/me'), api.requests.join(' '));
    assert.ok(bundle.user && bundle.user.id === 'u1', JSON.stringify(bundle.user));
  });

  await test('falls back past 404s to the path that answers', async () => {
    // teams: /teams 404s first, /users/u1/teams answers
    assert.ok(api.requests.includes('/teams'), 'tried the first candidate');
    assert.ok(api.requests.includes('/users/u1/teams'), 'reached the working one');
    assert.ok(api.requests.includes('/teams/t1/roster'), 'players fell back to roster');
    assert.ok(api.requests.includes('/teams/t1/stats'), 'season stats fell back');
    assert.ok(api.requests.includes('/events/g1/stats'), 'box scores fell back to /events');
  });

  await test('caches the winning route instead of re-probing each game', async () => {
    // g1 discovers the route; g2 should go straight to it.
    const g2Attempts = api.requests.filter((r) => r.includes('g2'));
    assert.deepStrictEqual(g2Attempts, ['/events/g2/stats'],
      'second game re-probed: ' + g2Attempts.join(' '));
  });

  await test('skips practices when pulling box scores', async () => {
    assert.ok(!api.requests.some((r) => r.includes('pr1')), 'requested a practice box score');
  });

  await test('collects the whole team into the bundle', async () => {
    assert.strictEqual(bundle.teams.length, 1);
    const t = bundle.teams[0];
    assert.strictEqual(t.id, 't1');
    assert.strictEqual(t.players.length, 2);
    assert.strictEqual(t.games.length, 3, 'schedule keeps the practice');
    assert.deepStrictEqual(Object.keys(t.gameStats).sort(), ['g1', 'g2']);
    assert.ok(t.seasonStats, 'season stats present');
  });

  await test('the captured bundle normalizes into usable stat rows', async () => {
    const model = GCNormalize.normalize(bundle);
    const team = model.teams[0];
    assert.strictEqual(team.name, 'Riverside Wildcats');
    assert.strictEqual(team.roster.p1.name, 'Ann Lee');

    const gameBatting = team.rows.filter((r) => r.scope === 'game' && r.category === 'Batting');
    const ann = GCNormalize.aggregate(gameBatting).find((b) => b.playerId === 'p1');
    assert.strictEqual(ann.stats.AB, 7, '4 + 3');
    assert.strictEqual(ann.stats.H, 3, '2 + 1');
    assert.strictEqual(ann.stats.AVG, 0.429);

    // The crawl's own totals agree with what the API reported for the season.
    const reported = GCNormalize.aggregate(
      team.rows.filter((r) => r.scope === 'season' && r.category === 'Batting')
    ).find((b) => b.playerId === 'p1');
    assert.strictEqual(reported.stats.AB, ann.stats.AB);
    assert.strictEqual(reported.stats.H, ann.stats.H);
  });

  await test('gives up on a request that never answers', async () => {
    // Without a timeout this would hang forever, which is what a GameChanger
    // stall looks like from the browser.
    // Confirms the mock really does hang, so the next check means something.
    const outcome = await page.evaluate((base) =>
      fetch(base + '/hang', { signal: AbortSignal.timeout(1500) })
        .then(() => 'answered', (e) => e.name), api.url);
    assert.strictEqual(outcome, 'TimeoutError', outcome);
    assert.ok(api.requests.includes('/hang'));
  });

  await test('a hanging endpoint aborts rather than stalling the crawl', async () => {
    const outcome = await page.evaluate((base) => {
      const started = Date.now();
      // 1.5s timeout so the test does not wait out the 20s production value.
      return window.__gcExtract.probe(base + '/hang', 1500)
        .then((res) => ({ res, ms: Date.now() - started }));
    }, api.url);
    assert.strictEqual(outcome.res.timedOut, true, JSON.stringify(outcome));
    assert.strictEqual(outcome.res.status, 0);
    assert.ok(outcome.ms < 6000, `took ${outcome.ms}ms — timeout did not fire`);
  });

  await test('reports auth failure clearly instead of returning nothing', async () => {
    const message = await page.evaluate(() =>
      window.localStorage.clear() ||
      window.__gcExtract.run({ download: false, base: 'http://127.0.0.1:1', token: null })
        .then(() => 'unexpected success', (e) => e.message)
    );
    assert.ok(/signed in at\s+web\.gc\.com/.test(message), message);
  });

  /* --------------------------------------------------------- diagnostic */

  const diagnosePage = await browser.newPage();
  diagnosePage.on('pageerror', (e) => pageErrors.push(String(e)));
  await diagnosePage.goto(api.url + '/');
  await diagnosePage.evaluate((token) => {
    window.localStorage.setItem('gc_session', token);
    // Keys carrying ids, to check the report strips them.
    window.localStorage.setItem('gc.user.4f8a1c2d-1111-4b5a-9c3d-000000000001.session', 'x');
    window.localStorage.setItem('auth_token_99887766', 'x');
  }, fakeJwt());

  let report;

  await test('the diagnostic finds the base, the auth header and the live routes', async () => {
    await diagnosePage.evaluate((base) => { window.__gcDiagnoseBase = base; }, api.url);
    await diagnosePage.addScriptTag({
      content: fs.readFileSync(path.join(__dirname, '..', 'src', 'diagnose.js'), 'utf8')
    });
    await diagnosePage.waitForFunction(() => window.__gcDiagnosis, null, { timeout: 15000 });
    report = await diagnosePage.evaluate(() => JSON.parse(JSON.stringify(window.__gcDiagnosis)));

    assert.strictEqual(report.apiBase, api.url);
    assert.strictEqual(report.authHeader, 'gc-token');
    assert.strictEqual(report.tokenFound, true);
    assert.ok(report.summary.includes('teams: /users/{userId}/teams'), report.summary.join(' | '));
    assert.ok(report.summary.includes('players: /teams/{teamId}/roster'), report.summary.join(' | '));
    assert.ok(report.summary.includes('gameStats: /events/{gameId}/stats'), report.summary.join(' | '));
  });

  await test('the diagnostic describes the environment behind a stuck app', async () => {
    const env = report.environment;
    assert.ok(env, 'no environment block');
    assert.strictEqual(env.online, true);
    assert.strictEqual(env.serviceWorkers, 0, 'none registered on the mock page');
    assert.ok(env.storageKeys.includes('local:gc_session'), env.storageKeys.join(' | '));
  });

  await test('storage key names are reported with ids stripped', async () => {
    // These were set before the diagnostic ran, so this checks the report the
    // user would actually send, not a reimplementation of the redaction.
    const keys = report.environment.storageKeys;
    assert.ok(keys.includes('local:gc.user.<id>.session'), keys.join(' | '));
    assert.ok(keys.includes('local:auth_token_<id>'), keys.join(' | '));
    assert.ok(!keys.some((k) => k.includes('4f8a1c2d')), 'leaked a uuid: ' + keys.join(' | '));
    assert.ok(!keys.some((k) => k.includes('99887766')), 'leaked a numeric id');
  });

  await test('offers a way to clear a stale service worker without signing out', async () => {
    // Reading the live function avoids guessing where it ends in the source.
    const body = await diagnosePage.evaluate(() =>
      typeof window.__gcUnstick === 'function' ? window.__gcUnstick.toString() : null);
    assert.ok(body, '__gcUnstick is not defined');

    // Clearing storage would sign the user out, which is not the fix.
    assert.ok(!/localStorage|sessionStorage/.test(body), 'unstick touches storage');
    assert.ok(/unregister\(\)/.test(body), 'unregisters service workers');
    assert.ok(/caches\.delete/.test(body), 'clears caches');
  });

  await test('the diagnostic records the 404s alongside the hits', async () => {
    const teams = report.routes.teams;
    assert.strictEqual(teams.find((r) => r.route === '/teams').status, 404);
    assert.strictEqual(teams.find((r) => r.route === '/users/{userId}/teams').status, 200);
  });

  await test('the diagnostic report carries shapes but no values', async () => {
    const json = JSON.stringify(report);
    assert.ok(json.includes('first_name'), 'field names are what make it useful');
    assert.ok(json.includes('offense'), 'stat groups are reported');

    for (const secret of ['Riverside', 'Wildcats', 'Ann', 'Lee', 'Bo', 'Ruiz',
      'Sam', 'Parker', 'Bears', 'Cubs', '0.429']) {
      assert.ok(!json.includes(secret), `leaked "${secret}"`);
    }
    // Ids appear only as placeholders.
    assert.ok(!/"t1"|"p1"|"g1"|"u1"/.test(json), 'leaked a raw id');
  });

  await test('raises no page errors along the way', async () => {
    assert.deepStrictEqual(pageErrors, []);
  });

  await browser.close();
  await api.close();

  console.log('live (mock API)');
  results.forEach((line) => console.log(line));
  console.log(`\n${passed} check(s) passed${process.exitCode ? ', with failures above' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
