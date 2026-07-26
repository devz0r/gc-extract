#!/usr/bin/env node
/*
 * Smoke tests for the normalizer and the exporters.
 *
 * GameChanger's API is undocumented, so the fixtures below deliberately use
 * several different payload shapes that the same account could plausibly
 * return: stats keyed by player id, stats as an array of records, groups
 * nested under `stats`, and groups sitting at the top level.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const GCNormalize = require('../src/normalize.js');
const GCExport = require('../src/export.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ok   ' + name);
  } catch (err) {
    console.error('  FAIL ' + name + '\n       ' + err.message);
    process.exitCode = 1;
  }
}

const bundle = require('./fixture.js');
const model = GCNormalize.normalize(bundle);
const team = model.teams[0];

console.log('normalize');

test('reads team identity', () => {
  assert.strictEqual(model.teams.length, 2);
  assert.strictEqual(team.name, 'Riverside Wildcats');
  assert.strictEqual(team.sport, 'baseball');
});

test('builds the roster with names and numbers', () => {
  assert.strictEqual(team.roster.p1.name, 'Ann Lee');
  assert.strictEqual(team.roster.p1.number, '7');
  assert.strictEqual(team.roster.p2.name, 'Bo Ruiz');
});

test('sorts games and derives a season for each', () => {
  assert.strictEqual(team.games.length, 4);
  assert.strictEqual(team.games[0].id, 'g3');
  assert.strictEqual(team.games[1].dateLabel, '2026-04-01');
  assert.strictEqual(team.games[1].seasonId, 's1', 'game inside the season date range');
  assert.strictEqual(team.games[0].seasonId, '2025', 'game outside it falls back to its year');
});

test('adds a season entry for games outside the known seasons', () => {
  assert.ok(team.seasons.some((s) => s.id === 's1'));
  assert.ok(team.seasons.some((s) => s.id === '2025'));
});

test('extracts stats from all three payload shapes', () => {
  const scopes = (scope, cat) => team.rows.filter((r) => r.scope === scope && r.category === cat);
  assert.strictEqual(scopes('season', 'Batting').length, 2, 'two season batting lines');
  assert.ok(scopes('game', 'Batting').length >= 3, 'batting from both games');
  assert.strictEqual(scopes('game', 'Pitching').length, 2);
  assert.strictEqual(scopes('game', 'Fielding').length, 2);
});

test('attaches player names to stat rows', () => {
  const row = team.rows.find((r) => r.scope === 'game' && r.playerId === 'p1' && r.category === 'Batting');
  assert.strictEqual(row.playerName, 'Ann Lee');
  assert.strictEqual(row.number, '7');
});

console.log('aggregate');

const battingGameRows = team.rows.filter((r) => r.scope === 'game' && r.category === 'Batting');
const batting = GCNormalize.aggregate(battingGameRows);

test('sums counting stats across the selected games', () => {
  const ann = batting.find((b) => b.playerId === 'p1');
  assert.strictEqual(ann.stats.AB, 9, 'AB 4 + 3 + 2');
  assert.strictEqual(ann.stats.H, 4, 'H 2 + 1 + 1');
  assert.strictEqual(ann.stats.RBI, 2);
  assert.strictEqual(ann.stats.GP, 3, 'games played inferred from distinct games');
});

test('recomputes rate stats rather than summing them', () => {
  const ann = batting.find((b) => b.playerId === 'p1');
  assert.strictEqual(ann.stats.AVG, 0.444, '4/9');
  assert.strictEqual(ann.stats.TB, 5, '3 singles + 1 double');
  assert.strictEqual(ann.stats.SLG, 0.556, '5/9');
  assert.strictEqual(ann.stats.OBP, 0.5, '(4 H + 1 BB) / (9 AB + 1 BB)');
  assert.strictEqual(ann.stats.OPS, 1.056);
});

test('matches GameChanger season totals when every game is included', () => {
  const seasonRows = team.rows.filter((r) => r.scope === 'season' && r.category === 'Batting');
  const reported = GCNormalize.aggregate(seasonRows).find((b) => b.playerId === 'p1');
  const computed = batting.find((b) => b.playerId === 'p1');
  assert.strictEqual(reported.stats.AB, computed.stats.AB);
  assert.strictEqual(reported.stats.H, computed.stats.H);
});

test('adds innings pitched in thirds', () => {
  const p = GCNormalize.aggregate(team.rows.filter((r) => r.category === 'Pitching'))[0];
  assert.strictEqual(p.stats.IP, 4, '2.1 + 1.2 = 7 outs + 5 outs = 4 innings');
  assert.strictEqual(p.stats.ERA, 2.25, '1 ER over 4 innings');
  assert.strictEqual(p.stats.WHIP, 1, '(1 BB + 3 H) over 4');
});

test('derives fielding percentage from chances', () => {
  const f = GCNormalize.aggregate(team.rows.filter((r) => r.category === 'Fielding'))[0];
  assert.strictEqual(f.stats.TC, 8, '6 PO + 1 A + 1 E');
  assert.strictEqual(f.stats.FPCT, 0.875);
});

test('orders known columns and appends unknown ones', () => {
  const columns = GCNormalize.columnsFor('Batting', batting);
  assert.ok(columns.indexOf('AB') < columns.indexOf('H'), 'AB before H');
  assert.ok(columns.indexOf('H') < columns.indexOf('AVG'), 'counting stats before rates');
  const unknown = GCNormalize.columnsFor('Batting', [{ stats: { AB: 1, ZZZ: 2 } }]);
  assert.deepStrictEqual(unknown, ['AB', 'ZZZ'], 'unrecognised stats survive, at the end');
});

test('rejects a file that is not a capture', () => {
  assert.throws(() => GCNormalize.normalize({ hello: 'world' }), /capture file/);
});

console.log('export');

test('quotes CSV values that need it', () => {
  const csv = GCExport.csv([['Player', 'Note'], ['Lee, Ann', 'said "hi"'], ['Ruiz', 'a\nb']]);
  assert.strictEqual(csv.split('\r\n')[1], '"Lee, Ann","said ""hi"""');
  assert.strictEqual(csv.split('\r\n')[2], 'Ruiz,"a\nb"');
});

test('neutralises values a spreadsheet would treat as a formula', () => {
  const csv = GCExport.csv([['x'], ['=1+1'], ['-5'], ['+SUM(A1)']]);
  const lines = csv.split('\r\n');
  assert.strictEqual(lines[1], "'=1+1");
  assert.strictEqual(lines[2], '-5', 'a negative number is still a number');
  assert.strictEqual(lines[3], "'+SUM(A1)");
});

test('aligns plaintext columns, numbers right', () => {
  const text = GCExport.text([{
    title: 'Batting',
    rows: [['Player', 'AB', 'H'], ['Ann Lee', 7, 3], ['Bo', 12, 10]]
  }]);
  const lines = text.split('\n');
  assert.strictEqual(lines[0], 'Batting');
  assert.strictEqual(lines[1], '=======');
  assert.strictEqual(lines[2], 'Player   AB   H');
  assert.strictEqual(lines[3], '-------  --  --');
  assert.strictEqual(lines[4], 'Ann Lee   7   3');
  assert.strictEqual(lines[5], 'Bo       12  10');
});

const xlsxPath = path.join(os.tmpdir(), 'gc-extract-test.xlsx');

test('writes a workbook with one sheet per category', async () => {
  const blob = GCExport.xlsx([
    { name: 'Summary', rows: [['Field', 'Value'], ['Team', 'Riverside Wildcats']] },
    { name: 'Batting', rows: [['Player', 'AB', 'AVG'], ['Ann Lee', 7, 0.429]] },
    { name: 'Bad/Name:With*Chars That Is Far Too Long To Fit', rows: [['a'], [1]] }
  ]);
  assert.ok(blob.size > 0);
  return blob.arrayBuffer().then((buf) => {
    fs.writeFileSync(xlsxPath, Buffer.from(buf));
  });
});

// The async test above resolves before the checks below run.
setTimeout(() => {
  test('produces a workbook a real reader accepts', () => {
    const buf = fs.readFileSync(xlsxPath);
    assert.strictEqual(buf.slice(0, 2).toString(), 'PK', 'ZIP magic');

    let python = null;
    for (const candidate of ['python3', 'python']) {
      try { execFileSync(candidate, ['-c', 'pass']); python = candidate; break; } catch (e) { /* next */ }
    }
    if (!python) {
      console.log('       (no python available to verify the archive; checked magic only)');
      return;
    }

    const script = `
import zipfile, sys
z = zipfile.ZipFile(${JSON.stringify(xlsxPath)})
bad = z.testzip()
assert bad is None, "corrupt entry: %s" % bad
names = set(z.namelist())
for required in ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml",
                 "xl/_rels/workbook.xml.rels", "xl/styles.xml",
                 "xl/worksheets/sheet1.xml", "xl/worksheets/sheet3.xml"]:
    assert required in names, "missing %s" % required
book = z.read("xl/workbook.xml").decode()
assert "Riverside" not in book
assert book.count("<sheet ") == 3
sheet = z.read("xl/worksheets/sheet2.xml").decode()
assert "Ann Lee" in sheet
assert "<v>0.429</v>" in sheet, "numbers stay numeric"
import re
name = re.search(r'name="([^"]*Bad[^"]*)"', book).group(1)
assert len(name) <= 31, "sheet name trimmed to 31 chars"
assert not set(name) & set('\\\\/?*[]:'), "illegal sheet-name characters removed"
print("       archive verified: %d entries" % len(names))
`;
    console.log(execFileSync(python, ['-c', script]).toString().trimEnd());
  });

  console.log(`\n${passed} check(s) passed${process.exitCode ? ', with failures above' : ''}`);
}, 50);
