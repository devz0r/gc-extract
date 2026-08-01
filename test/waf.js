#!/usr/bin/env node
/*
 * Covers the failure modes a real GameChanger account turned up:
 *
 *  - the site sits behind AWS WAF, whose challenge token every API call needs
 *  - the session lives in localStorage under "eden-auth-tokens"
 *  - when nothing succeeds, the report has to say *why*, not just "nothing
 *    answered" — status codes and response headers are the only evidence
 *  - watch() has to record failing requests, since a broken app makes nothing else
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const mockapi = require('./mockapi.js');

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

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (payload) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.sig`;
const LIVE = jwt({ sub: 'u1', exp: 4102444800 });
const EXPIRED = jwt({ sub: 'old', exp: 1000000000 });

const captureSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'capture.js'), 'utf8');
const diagnoseSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'diagnose.js'), 'utf8');

(async () => {
  const launchOptions = {};
  for (const candidate of [
    process.env.CHROMIUM_PATH,
    '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'
  ]) {
    if (candidate && fs.existsSync(candidate)) { launchOptions.executablePath = candidate; break; }
  }
  const browser = await chromium.launch(launchOptions);
  const pageErrors = [];

  async function newPage(api, setup) {
    const page = await browser.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    await page.goto(api.url + '/');
    if (setup) await page.evaluate(setup);
    return page;
  }

  /* ------------------------------------------------------- WAF challenge */

  const wafApi = await mockapi.start({ requireWaf: true });

  await test('a WAF-protected API refuses the crawl when no token is available', async () => {
    const page = await newPage(wafApi, `(${((t) => {
      window.localStorage.setItem('eden-auth-tokens', JSON.stringify({ access_token: t }));
    }).toString()})(${JSON.stringify(LIVE)})`);
    await page.addScriptTag({ content: captureSource });

    const message = await page.evaluate((base) =>
      window.__gcExtract.run({ download: false, base })
        .then(() => 'unexpected success', (e) => e.message), wafApi.url);
    assert.ok(/signed in at\s+web\.gc\.com/.test(message), message);
    await page.close();
  });

  await test('the crawl succeeds once the WAF token is sent', async () => {
    const page = await newPage(wafApi, `(${((t) => {
      window.localStorage.setItem('eden-auth-tokens', JSON.stringify({ access_token: t }));
      // Stands in for the AWS WAF browser integration the real site loads.
      window.AwsWafIntegration = { getToken: () => Promise.resolve('waf-token-abc') };
    }).toString()})(${JSON.stringify(LIVE)})`);
    await page.addScriptTag({ content: captureSource });

    // Counted after navigation, so the page load itself is not mistaken for an
    // API call that skipped the token.
    const before = wafApi.requests.length;
    const bundle = await page.evaluate((base) =>
      window.__gcExtract.run({ download: false, base })
        .then((b) => JSON.parse(JSON.stringify(b))), wafApi.url);

    assert.strictEqual(bundle.teams.length, 1);
    assert.strictEqual(bundle.teams[0].players.length, 2);

    const sent = wafApi.headersSeen.slice(before);
    assert.ok(sent.length, 'no requests recorded');
    assert.ok(sent.every((h) => h['x-aws-waf-token'] === 'waf-token-abc'),
      'some requests went out without the WAF token');
    await page.close();
  });

  await test('the WAF token is also read from the aws-waf-token cookie', async () => {
    const page = await newPage(wafApi, `(${((t) => {
      window.localStorage.setItem('eden-auth-tokens', JSON.stringify({ access_token: t }));
      document.cookie = 'aws-waf-token=cookie-waf-value; path=/';
    }).toString()})(${JSON.stringify(LIVE)})`);
    await page.addScriptTag({ content: captureSource });

    const before = wafApi.requests.length;
    await page.evaluate((base) =>
      window.__gcExtract.run({ download: false, base }).catch(() => null), wafApi.url);
    const sent = wafApi.headersSeen.slice(before);
    assert.ok(sent.some((h) => h['x-aws-waf-token'] === 'cookie-waf-value'),
      'cookie token was never sent');
    await page.close();
  });

  await test('the diagnostic names the firewall when the API answers 403', async () => {
    const page = await newPage(wafApi, `(${((t) => {
      window.localStorage.setItem('eden-auth-tokens', JSON.stringify({ access_token: t }));
      window.localStorage.setItem('awswaf_session_storage', 'x');
    }).toString()})(${JSON.stringify(LIVE)})`);
    await page.evaluate((base) => { window.__gcDiagnoseBase = base; }, wafApi.url);
    await page.addScriptTag({ content: diagnoseSource });
    await page.waitForFunction(() => window.__gcDiagnosis, null, { timeout: 20000 });
    const report = await page.evaluate(() => JSON.parse(JSON.stringify(window.__gcDiagnosis)));

    assert.ok(report.connectAttempts.length, 'no attempts recorded');
    const blocked = report.connectAttempts.find((a) => a.status === 403);
    assert.ok(blocked, JSON.stringify(report.connectAttempts.slice(0, 3)));
    assert.strictEqual(blocked.headers['x-amzn-waf-action'], 'block',
      'the header that identifies the blocker was not captured');
    assert.strictEqual(blocked.html, true, 'an HTML interstitial was not flagged');

    const notes = report.notes.join(' ');
    assert.ok(/firewall or authorization refusal/.test(notes), notes);
    assert.ok(/AWS WAF is in front of this site/.test(notes), notes);
    await page.close();
  });

  await wafApi.close();

  /* --------------------------------------------------- token discovery */

  const api = await mockapi.start();

  await test('prefers the eden-auth-tokens session over other stored JWTs', async () => {
    const page = await newPage(api, `(${((live, expired) => {
      // A stale token that would otherwise be found first, in a key that sorts
      // ahead of eden-auth-tokens alphabetically.
      window.localStorage.setItem('aaa_old_session', expired);
      window.localStorage.setItem('eden-auth-tokens',
        JSON.stringify({ refresh_token: expired, access_token: live }));
    }).toString()})(${JSON.stringify(LIVE)}, ${JSON.stringify(EXPIRED)})`);
    await page.addScriptTag({ content: captureSource });

    const tokens = await page.evaluate(() =>
      window.__gcExtract.state && null);  // force evaluation order
    assert.strictEqual(tokens, null);

    const bundle = await page.evaluate((base) =>
      window.__gcExtract.run({ download: false, base })
        .then((b) => JSON.parse(JSON.stringify(b))), api.url);
    assert.strictEqual(bundle.teams.length, 1, 'crawl failed, so the live token was not chosen');
    await page.close();
  });

  await test('watch() records failing requests, not just successful ones', async () => {
    const page = await newPage(api);
    await page.addScriptTag({ content: captureSource });

    const observed = await page.evaluate((base) => {
      window.__gcExtract.watch();
      // A 404 and a 401: exactly what a broken app produces.
      return Promise.all([
        fetch(base + '/teams/t1/players', { headers: { 'gc-token': 'x' } }).catch(() => null),
        fetch(base + '/me').catch(() => null)
      ]).then(() => window.__gcExtract.stop());
    }, api.url);

    const joined = observed.join('\n');
    assert.ok(/404\s+.*\/teams\/\{id\}\/players/.test(joined), joined);
    assert.ok(/401\s+.*\/me/.test(joined), joined);
    await page.close();
  });

  await test('learned routes put the ones that returned 200 first', async () => {
    const page = await newPage(api);
    await page.addScriptTag({ content: captureSource });
    const order = await page.evaluate((base) => {
      window.__gcExtract.watch();
      return fetch(base + '/teams/t1/players')           // 404
        .then(() => fetch(base + '/teams/t1/roster', { headers: { 'gc-token': 'x' } })) // 200
        .then(() => window.__gcExtract.stop());
    }, api.url);
    assert.ok(/200/.test(order[0]), 'a non-200 route was ranked first: ' + order.join(' | '));
    await page.close();
  });

  await test('raises no page errors along the way', async () => {
    assert.deepStrictEqual(pageErrors, []);
  });

  await api.close();
  await browser.close();

  console.log('waf + token discovery');
  results.forEach((line) => console.log(line));
  console.log(`\n${passed} check(s) passed${process.exitCode ? ', with failures above' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
