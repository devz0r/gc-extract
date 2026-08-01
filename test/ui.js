#!/usr/bin/env node
/*
 * Drives the built gc-extract.html in a real browser: loads a capture, walks
 * the team / season / game filters, and checks that each export format comes
 * back with the numbers the filters imply.
 *
 * Run `node build.js` first, then `node test/ui.js`.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const fixture = require('./fixture.js');
const page_url = 'file://' + path.join(__dirname, '..', 'gc-extract.html');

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

(async () => {
  if (!fs.existsSync(path.join(__dirname, '..', 'gc-extract.html'))) {
    console.error('gc-extract.html not found — run `node build.js` first.');
    process.exit(1);
  }

  // Honour a preinstalled Chromium when the bundled build is not the one on disk.
  const launchOptions = {};
  for (const candidate of [
    process.env.CHROMIUM_PATH,
    '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'
  ]) {
    if (candidate && fs.existsSync(candidate)) { launchOptions.executablePath = candidate; break; }
  }
  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on('pageerror', (err) => consoleErrors.push(String(err)));

  await page.goto(page_url);

  // Load the capture through the paste path, which exercises the same code as
  // the file drop without needing a real file dialog. It lives in a collapsed
  // "other ways to load data" disclosure.
  await page.evaluate(() => {
    document.getElementById('pasteJson').closest('details').open = true;
  });
  await page.fill('#pasteJson', JSON.stringify(fixture));
  await page.click('#pasteLoad');
  await page.waitForSelector('#workspace:not(.hidden)');

  const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-extract-ui-'));
  async function grabDownload(selector) {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click(selector)
    ]);
    const target = path.join(downloadDir, download.suggestedFilename());
    await download.saveAs(target);
    return target;
  }

  const cell = (row, col) => page.textContent(
    `#preview tbody tr:nth-child(${row}) td:nth-child(${col})`);
  const headers = () => page.$$eval('#preview thead th', (ths) => ths.map((t) => t.textContent.trim()));

  await test('loads both teams from the capture', async () => {
    const options = await page.$$eval('#team option', (o) => o.map((x) => x.textContent));
    assert.strictEqual(options.length, 2);
    assert.ok(options[0].includes('Riverside Wildcats'), options[0]);
    assert.ok(options[1].includes('Northside Hawks'), options[1]);
  });

  await test('lists seasons including the one inferred from game dates', async () => {
    const options = await page.$$eval('#season option', (o) => o.map((x) => x.textContent));
    assert.ok(options[0].startsWith('All seasons'), options[0]);
    assert.ok(options.some((o) => o.includes('Spring 2026') && o.includes('3 games')), options.join(' | '));
    assert.ok(options.some((o) => o.includes('2025')), options.join(' | '));
  });

  await test('selects every game by default', async () => {
    assert.strictEqual((await page.textContent('#gameCount')).trim(), '4 of 4 games selected');
  });

  await test("prefers GameChanger's own season totals when nothing is filtered", async () => {
    assert.ok((await page.textContent('#modeNote')).includes("GameChanger's own season totals"));
  });

  await test('shows batting first with a sensible column order', async () => {
    assert.strictEqual(await page.getAttribute('#categories button:nth-child(1)', 'aria-pressed'), 'true');
    const cols = await headers();
    assert.deepStrictEqual(cols.slice(0, 4), ['#', 'Player', 'AB', 'H']);
    assert.ok(cols.indexOf('AVG') > cols.indexOf('H'));
  });

  await test('reports the reported season totals verbatim', async () => {
    // Ann Lee sorts first: 9 AB, 4 H, .444
    assert.strictEqual((await cell(1, 2)).trim(), 'Ann Lee');
    const cols = await headers();
    assert.strictEqual((await cell(1, cols.indexOf('AB') + 1)).trim(), '9');
    assert.strictEqual((await cell(1, cols.indexOf('AVG') + 1)).trim(), '.444',
      'averages read the way a scoreboard shows them');
  });

  await test('narrowing to one season drops the out-of-season game', async () => {
    await page.selectOption('#season', { index: 1 });
    assert.strictEqual((await page.textContent('#gameCount')).trim(), '3 of 3 games selected');
  });

  await test('deselecting a game recalculates totals from box scores', async () => {
    await page.uncheck('#games label:nth-child(1) input'); // 2026-04-01 vs Bears
    assert.strictEqual((await page.textContent('#gameCount')).trim(), '2 of 3 games selected');
    assert.ok((await page.textContent('#modeNote')).includes('recalculated'));

    const cols = await headers();
    // Ann Lee without game 1: 3 + 2 = 5 AB, 1 + 1 = 2 H, .400
    assert.strictEqual((await cell(1, 2)).trim(), 'Ann Lee');
    assert.strictEqual((await cell(1, cols.indexOf('AB') + 1)).trim(), '5');
    assert.strictEqual((await cell(1, cols.indexOf('H') + 1)).trim(), '2');
    assert.strictEqual((await cell(1, cols.indexOf('AVG') + 1)).trim(), '.400');
  });

  await test('the season-totals toggle is disabled while games are filtered', async () => {
    assert.strictEqual(await page.isDisabled('#useSeasonTotals'), true);
  });

  await test('searching filters the game list without changing the selection', async () => {
    await page.fill('#gameSearch', 'falcons');
    assert.strictEqual((await page.$$('#games label')).length, 1);
    assert.strictEqual((await page.textContent('#gameCount')).trim(), '2 of 3 games selected');
    await page.fill('#gameSearch', '');
  });

  await test('re-selecting every game restores the reported totals', async () => {
    await page.click('#selectAll');
    const cols = await headers();
    assert.strictEqual((await cell(1, cols.indexOf('AB') + 1)).trim(), '9');
  });

  await test('switches to pitching and shows innings added in thirds', async () => {
    await page.click('#categories button:nth-child(2)');
    const cols = await headers();
    assert.ok(cols.includes('IP'), cols.join(','));
    // No season pitching totals exist, so this comes from the box scores:
    // 2.1 + 1.2 innings = 4.0, 1 ER => 2.25 ERA
    assert.strictEqual((await cell(1, cols.indexOf('IP') + 1)).trim(), '4');
    assert.strictEqual((await cell(1, cols.indexOf('ERA') + 1)).trim(), '2.25');
  });

  await test('sorting by a column header reorders and flips direction', async () => {
    await page.click('#categories button:nth-child(1)');
    await page.click('#preview thead th:nth-child(3)'); // AB, descending first
    assert.strictEqual((await cell(1, 2)).trim(), 'Ann Lee');
    await page.click('#preview thead th:nth-child(3)'); // ascending
    assert.strictEqual((await cell(1, 2)).trim(), 'Bo Ruiz');
    assert.ok((await page.textContent('#preview thead th:nth-child(3)')).includes('▲'));
  });

  await test('per-game mode emits one row per player per game', async () => {
    await page.check('#perGame');
    const cols = await headers();
    assert.deepStrictEqual(cols.slice(0, 4), ['Date', 'Game', '#', 'Player']);
    const rows = await page.$$('#preview tbody tr');
    assert.strictEqual(rows.length, 5, 'Ann in 3 games + Bo in 2');
    await page.uncheck('#perGame');
  });

  let csvPath, textPath, xlsxPath;

  await test('exports CSV for the visible category', async () => {
    csvPath = await grabDownload('#exportCsv');
    const body = fs.readFileSync(csvPath, 'utf8').replace(/^﻿/, '');
    const lines = body.trim().split('\r\n');
    assert.ok(path.basename(csvPath).includes('batting'), path.basename(csvPath));
    assert.ok(lines[0].startsWith('#,Player,AB,H'), lines[0]);
    assert.strictEqual(lines.length, 3, 'header + two players');
    assert.ok(lines.some((l) => l.startsWith('7,Ann Lee,9,4')), lines.join(' | '));
  });

  await test('exports aligned plaintext covering every category', async () => {
    textPath = await grabDownload('#exportText');
    const body = fs.readFileSync(textPath, 'utf8');
    assert.ok(body.includes('Riverside Wildcats — Batting'), 'batting section');
    assert.ok(body.includes('Riverside Wildcats — Pitching'), 'pitching section');
    assert.ok(body.includes('Riverside Wildcats — Fielding'), 'fielding section');
    assert.ok(/Season: Spring 2026/.test(body), 'records the season filter');
    assert.ok(/Games: All 3 games/.test(body), 'records the game filter');
    const line = body.split('\n').find((l) => l.includes('Ann Lee'));
    assert.ok(/Ann Lee\s+9\s+4\b/.test(line), line);
  });

  await test('exports a workbook with a summary sheet and one sheet per category', async () => {
    xlsxPath = await grabDownload('#exportXlsx');
    assert.strictEqual(fs.readFileSync(xlsxPath).slice(0, 2).toString(), 'PK');

    const script = `
import zipfile, re
z = zipfile.ZipFile(${JSON.stringify(xlsxPath)})
assert z.testzip() is None
book = z.read("xl/workbook.xml").decode()
names = re.findall(r'<sheet name="([^"]+)"', book)
assert names[0] == "Summary", names
for expected in ["Batting", "Pitching", "Fielding"]:
    assert expected in names, (expected, names)
summary = z.read("xl/worksheets/sheet1.xml").decode()
assert "Riverside Wildcats" in summary
assert "Spring 2026" in summary
assert "All 3 games" in summary
assert "GameChanger season totals where reported" in summary, "notes the mixed basis"
assert "vs Falcons" in summary, "lists the games included"
batting = z.read("xl/worksheets/sheet%d.xml" % (names.index("Batting") + 1)).decode()
assert "Ann Lee" in batting
assert "<v>9</v>" in batting and "<v>0.444</v>" in batting, "numbers stay numeric"
`;
    execFileSync('python3', ['-c', script]);
  });

  await test('switching teams resets filters and reads the second team', async () => {
    await page.selectOption('#team', 't2');
    assert.strictEqual((await page.textContent('#gameCount')).trim(), '1 of 1 game selected');
    const cols = await headers();
    assert.strictEqual((await cell(1, 2)).trim(), 'Cy Novak');
    assert.strictEqual((await cell(1, cols.indexOf('HR') + 1)).trim(), '1');
  });

  await test('rejects a file that is not a capture', async () => {
    await page.fill('#pasteJson', '{"nope":true}');
    await page.click('#pasteLoad');
    assert.ok((await page.textContent('#status')).includes('capture file'));
    assert.ok(await page.getAttribute('#status', 'class'), 'error');
  });

  await test('the copy button hands over a runnable snippet', async () => {
    const snippet = await page.textContent('#capture-source');
    assert.ok(snippet.includes('window.__gcExtract'), 'defines the entry point');
    assert.ok(snippet.includes('api.team-manager.gc.com'), 'knows where to look');
    assert.ok(!snippet.includes('</scr' + 'ipt'), 'safe to inline');
  });

  await test('carries a diagnostic snippet that reports shapes, not values', async () => {
    const snippet = await page.textContent('#diagnose-source');
    assert.ok(snippet.includes('__gcDiagnosis'), 'publishes its report');
    assert.ok(snippet.includes('function sketch'), 'redacts through a type sketch');
    assert.ok(!snippet.includes('</scr' + 'ipt'), 'safe to inline');
    await page.evaluate(() => {
      document.getElementById('copyDiagnose').closest('details').open = true;
    });
    await page.click('#copyDiagnose');
    assert.ok(await page.isVisible('#copyDiagnose'));
  });

  await test('the redactor replaces values and collapses id-keyed maps', async () => {
    // Runs the snippet's own sketch() over a payload shaped like a stats
    // response and checks nothing identifying survives.
    const out = await page.evaluate((source) => {
      const sketch = new Function(
        source.slice(source.indexOf('function looksLikeId'), source.indexOf('/* -------------------------------------------------------------- plumbing */')) +
        '; return sketch;')();
      return sketch({
        players: {
          '4f8a1c2d-1111-4b5a-9c3d-000000000001': { first_name: 'Ann', stats: { AB: 9, AVG: 0.444 } },
          '4f8a1c2d-1111-4b5a-9c3d-000000000002': { first_name: 'Bo', stats: { AB: 6, AVG: 0.333 } }
        },
        team_name: 'Riverside Wildcats',
        start: '2026-04-01T18:00:00Z'
      }, 0);
    }, await page.textContent('#diagnose-source'));

    const json = JSON.stringify(out);
    assert.ok(!json.includes('Ann') && !json.includes('Riverside'), 'no names survive: ' + json);
    assert.ok(!json.includes('0.444') && !json.includes('9'), 'no stat values survive: ' + json);
    assert.ok(!json.includes('000000000001'), 'no ids survive: ' + json);
    assert.strictEqual(out.team_name, 'string');
    assert.strictEqual(out.start, 'date-string');
    assert.strictEqual(out.players['<entries>'], 2, 'id-keyed map collapsed to a count');
    assert.strictEqual(out.players['<id>'].first_name, 'string');
    assert.strictEqual(out.players['<id>'].stats.AVG, 'number', 'field names kept, values typed');
  });

  await test('raises no page errors along the way', async () => {
    assert.deepStrictEqual(consoleErrors, []);
  });

  await browser.close();
  fs.rmSync(downloadDir, { recursive: true, force: true });

  console.log('ui');
  results.forEach((line) => console.log(line));
  console.log(`\n${passed} check(s) passed${process.exitCode ? ', with failures above' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
