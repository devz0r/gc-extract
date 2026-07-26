/*
 * Turns a captured GameChanger bundle into flat, exportable stat rows.
 *
 * The API is undocumented and its payload shapes differ between sports and
 * between the season-totals and box-score endpoints, so nothing here matches on
 * an exact schema. Instead it walks the payload looking for two things: an
 * object that identifies a player, and numbers attached to it. That holds up
 * whether stats arrive as `{players: {<id>: {stats: {...}}}}`, as an array of
 * `{player_id, offense: {...}}`, or flattened onto the player record itself.
 */
var GCNormalize = (function () {
  'use strict';

  /* ------------------------------------------------------------ stat model */

  // Group names the API has used, mapped to the categories shown in the UI.
  var CATEGORY_ALIASES = {
    offense: 'Batting', offensive: 'Batting', batting: 'Batting', hitting: 'Batting',
    baserunning: 'Batting', base_running: 'Batting',
    pitching: 'Pitching', pitcher: 'Pitching',
    defense: 'Fielding', defensive: 'Fielding', fielding: 'Fielding', field: 'Fielding',
    catching: 'Catching', catcher: 'Catching',
    general: 'General', overall: 'General', totals: 'General', summary: 'General'
  };

  // Preferred column order per category. Anything unrecognised is appended
  // alphabetically after these, so new GameChanger stats still come through.
  var COLUMN_ORDER = {
    Batting: ['GP', 'GS', 'PA', 'AB', 'R', 'H', '1B', '2B', '3B', 'HR', 'RBI', 'BB', 'SO', 'K',
      'HBP', 'SF', 'SH', 'SAC', 'AVG', 'OBP', 'SLG', 'OPS', 'SB', 'SBA', 'CS', 'SB%',
      'TB', 'XBH', 'GIDP', 'ROE', 'FC', 'KL', 'QAB', 'QAB%', 'PA/BB', 'BB/K', 'C%',
      'HARD%', 'LD%', 'FB%', 'GB%', 'BABIP'],
    Pitching: ['APP', 'GP', 'GS', 'W', 'L', 'SV', 'SVO', 'IP', 'BF', 'H', 'R', 'ER', 'ERA',
      'BB', 'SO', 'K', 'K/BB', 'WHIP', 'HBP', 'HR', 'WP', 'BK', 'PIK', 'CG', 'SHO',
      '#P', 'S', 'S%', 'FPS', 'FPS%', 'LOB', 'BAA', 'BF/IP'],
    Fielding: ['GP', 'TC', 'PO', 'A', 'E', 'FPCT', 'DP', 'TP', 'SBA', 'CS', 'CS%'],
    Catching: ['INN', 'PB', 'SB', 'SBA', 'CS', 'CS%', 'PIK', 'CI'],
    General: ['GP', 'GS', 'INN']
  };

  var LABELS = {
    GP: 'Games Played', GS: 'Games Started', PA: 'Plate Appearances', AB: 'At Bats',
    R: 'Runs', H: 'Hits', RBI: 'Runs Batted In', BB: 'Walks', SO: 'Strikeouts',
    AVG: 'Batting Average', OBP: 'On Base %', SLG: 'Slugging %', OPS: 'On Base Plus Slugging',
    IP: 'Innings Pitched', ERA: 'Earned Run Average', WHIP: 'Walks + Hits per IP',
    FPCT: 'Fielding %', E: 'Errors', PO: 'Putouts', A: 'Assists', TC: 'Total Chances'
  };

  // ERA is scaled to a regulation game. Nine is right for baseball and for
  // GameChanger's own softball reporting; change it if your league differs.
  var ERA_INNINGS = 9;

  // Stats that are ratios/averages rather than counts. They must never be
  // summed when combining games; they are recomputed or averaged instead.
  var RATE_STATS = ['AVG', 'OBP', 'SLG', 'OPS', 'ERA', 'WHIP', 'FPCT', 'BAA', 'BABIP',
    'K/BB', 'BB/K', 'SB%', 'CS%', 'QAB%', 'S%', 'FPS%', 'C%', 'HARD%', 'LD%', 'FB%', 'GB%'];

  /* --------------------------------------------------------------- helpers */

  function idOf(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var keys = ['id', '_id', 'uuid', 'player_id', 'playerId', 'person_id', 'personId',
      'team_id', 'teamId', 'game_id', 'gameId', 'event_id', 'eventId',
      'season_id', 'seasonId'];
    for (var i = 0; i < keys.length; i++) if (obj[keys[i]] != null) return String(obj[keys[i]]);
    return null;
  }

  function pick(obj, keys, fallback) {
    if (!obj) return fallback;
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (v != null && v !== '') return v;
    }
    return fallback;
  }

  function personName(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var first = pick(obj, ['first_name', 'firstName', 'given_name'], '');
    var last = pick(obj, ['last_name', 'lastName', 'family_name'], '');
    if (first || last) return String(first + ' ' + last).trim();
    var full = pick(obj, ['full_name', 'fullName', 'name', 'display_name', 'displayName'], null);
    return full ? String(full) : null;
  }

  function toNumber(v) {
    if (typeof v === 'number') return isFinite(v) ? v : null;
    if (typeof v !== 'string') return null;
    var s = v.trim();
    if (!s) return null;
    // Batting averages arrive as ".333" and innings pitched as "12.1".
    if (!/^-?(\d+)?(\.\d+)?$/.test(s)) return null;
    var n = parseFloat(s);
    return isFinite(n) ? n : null;
  }

  function normalizeStatKey(key) {
    var map = {
      games_played: 'GP', games_started: 'GS', plate_appearances: 'PA', at_bats: 'AB',
      runs: 'R', hits: 'H', runs_batted_in: 'RBI', rbi: 'RBI', walks: 'BB',
      strikeouts: 'SO', strike_outs: 'SO', doubles: '2B', triples: '3B',
      singles: '1B', home_runs: 'HR', hit_by_pitch: 'HBP', sacrifice_flies: 'SF',
      sacrifice_bunts: 'SAC', stolen_bases: 'SB', caught_stealing: 'CS',
      total_bases: 'TB', batting_average: 'AVG', on_base_percentage: 'OBP',
      slugging_percentage: 'SLG', on_base_plus_slugging: 'OPS',
      innings_pitched: 'IP', earned_runs: 'ER', earned_run_average: 'ERA',
      batters_faced: 'BF', wild_pitches: 'WP', balks: 'BK', saves: 'SV',
      wins: 'W', losses: 'L', putouts: 'PO', assists: 'A', errors: 'E',
      total_chances: 'TC', fielding_percentage: 'FPCT', double_plays: 'DP',
      passed_balls: 'PB', pitch_count: '#P', strikes: 'S'
    };
    var lower = String(key).toLowerCase();
    if (map[lower]) return map[lower];
    // Already an abbreviation such as "OBP" or "2B".
    if (/^[A-Z0-9%#/+._-]{1,8}$/.test(key)) return key;
    return key.replace(/_/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  function categoryFor(key) {
    var lower = String(key).toLowerCase();
    if (CATEGORY_ALIASES[lower]) return CATEGORY_ALIASES[lower];
    for (var alias in CATEGORY_ALIASES) {
      if (lower.indexOf(alias) >= 0) return CATEGORY_ALIASES[alias];
    }
    return null;
  }

  /* -------------------------------------------------------- player lookup */

  function buildRoster(teamRecord) {
    var roster = {};
    (teamRecord.players || []).forEach(function (p) {
      var player = p.player || p.person || p;
      var id = idOf(p) || idOf(player);
      if (!id) return;
      roster[id] = {
        id: id,
        name: personName(player) || personName(p) || ('Player ' + id.slice(0, 6)),
        number: pick(player, ['number', 'jersey_number', 'jerseyNumber', 'uniform_number'],
          pick(p, ['number', 'jersey_number'], '')),
        position: pick(player, ['position', 'primary_position'], pick(p, ['position'], ''))
      };
      // Stat payloads sometimes key on the person rather than the roster entry.
      var personId = pick(player, ['person_id', 'personId'], null);
      if (personId) roster[String(personId)] = roster[id];
    });
    return roster;
  }

  /* ---------------------------------------------------- stat-block walking */

  // A "stat block" is any object whose values are predominantly numeric.
  function readStatBlock(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    var stats = {};
    var numeric = 0;
    var total = 0;
    Object.keys(obj).forEach(function (key) {
      var value = obj[key];
      if (value == null || typeof value === 'object' || typeof value === 'boolean') return;
      total++;
      var n = toNumber(value);
      if (n == null) return;
      numeric++;
      stats[normalizeStatKey(key)] = n;
    });
    if (!numeric || numeric < Math.max(1, total * 0.5)) return null;
    return stats;
  }

  // Collects `{category: {stat: value}}` from a player-scoped payload, which
  // may nest groups one or two levels deep or put everything at the top level.
  function collectCategories(node, inherited, out, depth) {
    if (!node || typeof node !== 'object' || depth > 4) return out;

    if (Array.isArray(node)) {
      node.forEach(function (item) { collectCategories(item, inherited, out, depth + 1); });
      return out;
    }

    var direct = readStatBlock(node);
    if (direct && Object.keys(direct).length) {
      var cat = inherited || 'General';
      out[cat] = out[cat] || {};
      Object.keys(direct).forEach(function (k) { out[cat][k] = direct[k]; });
    }

    Object.keys(node).forEach(function (key) {
      var value = node[key];
      if (!value || typeof value !== 'object') return;
      var cat = categoryFor(key) || (key === 'stats' || key === 'totals' ? inherited : null);
      collectCategories(value, cat || inherited, out, depth + 1);
    });
    return out;
  }

  // Finds every (playerId, categories) pair anywhere in a stats payload.
  function findPlayerStats(node, roster, found, depth) {
    if (!node || typeof node !== 'object' || depth > 6) return found;

    if (Array.isArray(node)) {
      node.forEach(function (item) { findPlayerStats(item, roster, found, depth + 1); });
      return found;
    }

    // Shape A: keyed by player id — {"<playerId>": {...stats...}}
    var keys = Object.keys(node);
    var rosterKeys = keys.filter(function (k) { return roster[k]; });
    if (rosterKeys.length && rosterKeys.length >= keys.length * 0.5) {
      rosterKeys.forEach(function (pid) {
        var cats = collectCategories(node[pid], null, {}, 0);
        if (Object.keys(cats).length) found.push({ playerId: pid, categories: cats });
      });
      return found;
    }

    // Shape B: the object itself names a player — {player_id: "...", offense: {...}}
    var explicitId = pick(node, ['player_id', 'playerId', 'person_id', 'personId'], null);
    var selfId = explicitId != null ? String(explicitId) : null;
    if (!selfId && node.id != null && roster[String(node.id)]) selfId = String(node.id);
    if (!selfId) {
      var nested = node.player || node.person;
      if (nested) selfId = idOf(nested);
    }
    if (selfId) {
      var categories = collectCategories(node, null, {}, 0);
      // Drop identity fields that survived the numeric filter.
      Object.keys(categories).forEach(function (cat) {
        ['Id', 'Player Id', 'Person Id', 'Team Id', 'Game Id', 'Season Id'].forEach(function (k) {
          delete categories[cat][k];
        });
        if (!Object.keys(categories[cat]).length) delete categories[cat];
      });
      if (Object.keys(categories).length) {
        found.push({ playerId: selfId, categories: categories, inlineName: personName(node.player || node.person || node) });
        return found;
      }
    }

    keys.forEach(function (key) { findPlayerStats(node[key], roster, found, depth + 1); });
    return found;
  }

  /* --------------------------------------------------------- games/seasons */

  function gameDate(game) {
    var raw = pick(game, ['start', 'start_time', 'startTime', 'scheduled_at', 'date',
      'game_date', 'event_date', 'starts_at', 'timestamp'], null);
    if (raw == null) return null;
    var d = new Date(typeof raw === 'number' && raw < 1e12 ? raw * 1000 : raw);
    return isNaN(d.getTime()) ? null : d;
  }

  function gameLabel(game, teamName) {
    var opponent = pick(game, ['opponent_name', 'opponentName', 'opponent'], null);
    if (opponent && typeof opponent === 'object') opponent = pick(opponent, ['name', 'team_name'], null);
    var title = pick(game, ['title', 'name', 'summary', 'label'], null);
    var date = gameDate(game);
    var stamp = date ? date.toISOString().slice(0, 10) : '';
    var vs = opponent ? ('vs ' + opponent) : (title || 'Game');
    if (teamName && !opponent && title) vs = title;
    return (stamp ? stamp + ' ' : '') + vs;
  }

  function seasonOf(game, seasons) {
    var explicit = pick(game, ['season_id', 'seasonId'], null);
    if (explicit != null) return String(explicit);
    var date = gameDate(game);
    if (!date) return 'unknown';
    // Without an explicit season id, bucket by the season whose date range
    // contains the game; otherwise fall back to the calendar year.
    for (var i = 0; i < seasons.length; i++) {
      var s = seasons[i];
      var start = new Date(pick(s, ['start_date', 'startDate', 'start'], 0));
      var end = new Date(pick(s, ['end_date', 'endDate', 'end'], 0));
      if (!isNaN(start.getTime()) && !isNaN(end.getTime()) && date >= start && date <= end) {
        return idOf(s) || String(i);
      }
    }
    return String(date.getFullYear());
  }

  function seasonName(season) {
    if (typeof season === 'string') return season;
    var name = pick(season, ['name', 'title', 'label', 'season_name'], null);
    var year = pick(season, ['year', 'season_year'], null);
    if (name && year && String(name).indexOf(String(year)) < 0) return name + ' ' + year;
    return name || (year ? String(year) : null);
  }

  /* ------------------------------------------------------------- normalize */

  function normalize(bundle) {
    if (!bundle || !Array.isArray(bundle.teams)) {
      throw new Error('This does not look like a gc-extract capture file.');
    }

    var model = { capturedAt: bundle.capturedAt, user: bundle.user, teams: [] };

    bundle.teams.forEach(function (teamRecord) {
      var teamInfo = teamRecord.team || {};
      var teamId = teamRecord.id || idOf(teamInfo);
      var roster = buildRoster(teamRecord);

      var seasonList = (teamRecord.seasons || []).map(function (s, i) {
        return { id: idOf(s) || String(i), name: seasonName(s) || ('Season ' + (i + 1)), raw: s };
      });

      var games = (teamRecord.games || []).map(function (g) {
        var date = gameDate(g);
        return {
          id: idOf(g),
          seasonId: seasonOf(g, teamRecord.seasons || []),
          date: date ? date.toISOString() : null,
          dateLabel: date ? date.toISOString().slice(0, 10) : '',
          label: gameLabel(g, teamInfo.name),
          opponent: (function () {
            var o = pick(g, ['opponent_name', 'opponentName', 'opponent'], '');
            return (o && typeof o === 'object') ? pick(o, ['name'], '') : o;
          })(),
          type: String(pick(g, ['event_type', 'type', 'kind'], 'game')),
          result: pick(g, ['result', 'outcome', 'status'], ''),
          raw: g
        };
      }).filter(function (g) { return g.id; });

      games.sort(function (a, b) { return String(a.date || '').localeCompare(String(b.date || '')); });

      // Any season referenced by a game but missing from the season endpoint.
      var known = {};
      seasonList.forEach(function (s) { known[s.id] = true; });
      games.forEach(function (g) {
        if (!known[g.seasonId]) {
          known[g.seasonId] = true;
          seasonList.push({ id: g.seasonId, name: g.seasonId === 'unknown' ? 'Undated' : g.seasonId, raw: null });
        }
      });

      var team = {
        id: teamId,
        name: pick(teamInfo, ['name', 'team_name', 'title'], 'Team ' + String(teamId).slice(0, 6)),
        sport: String(pick(teamInfo, ['sport', 'sport_name', 'activity'], '')).toLowerCase(),
        seasons: seasonList,
        games: games,
        roster: roster,
        rows: []
      };

      // Season totals as reported by GameChanger (authoritative for rates).
      findPlayerStats(teamRecord.seasonStats, roster, [], 0).forEach(function (hit) {
        pushRows(team, hit, { gameId: null, seasonId: seasonList.length ? seasonList[0].id : 'all', scope: 'season' });
      });

      // Per-game box scores.
      var gameById = {};
      games.forEach(function (g) { gameById[g.id] = g; });
      Object.keys(teamRecord.gameStats || {}).forEach(function (gameId) {
        var game = gameById[gameId];
        findPlayerStats(teamRecord.gameStats[gameId], roster, [], 0).forEach(function (hit) {
          pushRows(team, hit, {
            gameId: gameId,
            seasonId: game ? game.seasonId : 'unknown',
            scope: 'game'
          });
        });
      });

      model.teams.push(team);
    });

    return model;
  }

  function pushRows(team, hit, context) {
    var player = team.roster[hit.playerId];
    Object.keys(hit.categories).forEach(function (category) {
      var stats = hit.categories[category];
      if (!Object.keys(stats).length) return;
      team.rows.push({
        teamId: team.id,
        teamName: team.name,
        seasonId: context.seasonId,
        gameId: context.gameId,
        scope: context.scope,
        playerId: hit.playerId,
        playerName: (player && player.name) || hit.inlineName || ('Player ' + hit.playerId.slice(0, 6)),
        number: (player && player.number) || '',
        position: (player && player.position) || '',
        category: category,
        stats: stats
      });
    });
  }

  /* ------------------------------------------------------------ aggregation */

  function isRate(stat) { return RATE_STATS.indexOf(stat) >= 0 || /%$/.test(stat); }

  // Sums counting stats across the selected games and recomputes the rate
  // stats from those sums, so a filtered subset of games still reads correctly.
  function aggregate(rows) {
    var byKey = {};
    rows.forEach(function (row) {
      var key = row.playerId + '|' + row.category;
      var bucket = byKey[key];
      if (!bucket) {
        bucket = byKey[key] = {
          playerId: row.playerId, playerName: row.playerName, number: row.number,
          position: row.position, category: row.category, teamName: row.teamName,
          games: {}, stats: {}, rateSamples: {}
        };
      }
      if (row.gameId) bucket.games[row.gameId] = true;
      Object.keys(row.stats).forEach(function (stat) {
        var value = row.stats[stat];
        if (isRate(stat)) {
          bucket.rateSamples[stat] = bucket.rateSamples[stat] || [];
          bucket.rateSamples[stat].push(value);
        } else if (stat === 'IP') {
          bucket.stats.IP = addInnings(bucket.stats.IP || 0, value);
        } else {
          bucket.stats[stat] = (bucket.stats[stat] || 0) + value;
        }
      });
    });

    return Object.keys(byKey).map(function (key) {
      var b = byKey[key];
      var gameCount = Object.keys(b.games).length;
      if (gameCount && b.stats.GP == null) b.stats.GP = gameCount;
      recomputeRates(b);
      return b;
    });
  }

  // Innings pitched use .1 and .2 to mean one and two outs.
  function addInnings(a, b) {
    var outs = function (ip) {
      var whole = Math.floor(ip);
      var frac = Math.round((ip - whole) * 10);
      return whole * 3 + Math.min(frac, 2);
    };
    var total = outs(a) + outs(b);
    return Math.floor(total / 3) + (total % 3) / 10;
  }

  function ipToInnings(ip) {
    if (ip == null) return 0;
    var whole = Math.floor(ip);
    var frac = Math.round((ip - whole) * 10);
    return whole + Math.min(frac, 2) / 3;
  }

  function recomputeRates(bucket) {
    var s = bucket.stats;
    var set = function (key, value) {
      if (value == null || !isFinite(value)) return;
      s[key] = Math.round(value * 1000) / 1000;
    };

    if (bucket.category === 'Batting') {
      var ab = s.AB, h = s.H;
      if (ab) set('AVG', h / ab);
      var singles = s['1B'] != null ? s['1B'] : (h != null ? h - (s['2B'] || 0) - (s['3B'] || 0) - (s.HR || 0) : null);
      if (ab && singles != null) {
        set('TB', singles + 2 * (s['2B'] || 0) + 3 * (s['3B'] || 0) + 4 * (s.HR || 0));
        set('SLG', s.TB / ab);
      }
      var onBase = (h || 0) + (s.BB || 0) + (s.HBP || 0);
      var chances = (ab || 0) + (s.BB || 0) + (s.HBP || 0) + (s.SF || 0);
      if (chances) set('OBP', onBase / chances);
      if (s.OBP != null && s.SLG != null) set('OPS', s.OBP + s.SLG);
      if ((s.SB || 0) + (s.CS || 0)) set('SB%', s.SB / (s.SB + s.CS));
    } else if (bucket.category === 'Pitching') {
      var innings = ipToInnings(s.IP);
      if (innings) {
        set('ERA', (s.ER || 0) * ERA_INNINGS / innings);
        set('WHIP', ((s.BB || 0) + (s.H || 0)) / innings);
      }
      if (s.BB) set('K/BB', (s.SO || 0) / s.BB);
    } else if (bucket.category === 'Fielding') {
      var chancesF = s.TC != null ? s.TC : (s.PO || 0) + (s.A || 0) + (s.E || 0);
      if (chancesF) {
        set('TC', chancesF);
        set('FPCT', ((s.PO || 0) + (s.A || 0)) / chancesF);
      }
      if ((s.SBA || 0) + (s.CS || 0)) set('CS%', s.CS / ((s.SBA || 0) + (s.CS || 0)));
    }

    // Averaged fall-back for rates we cannot rebuild from components.
    Object.keys(bucket.rateSamples).forEach(function (stat) {
      if (s[stat] != null) return;
      var samples = bucket.rateSamples[stat].filter(function (v) { return v != null; });
      if (!samples.length) return;
      var mean = samples.reduce(function (a, b) { return a + b; }, 0) / samples.length;
      s[stat] = Math.round(mean * 1000) / 1000;
    });
  }

  /* -------------------------------------------------------------- columns */

  function columnsFor(category, buckets) {
    var seen = {};
    buckets.forEach(function (b) {
      Object.keys(b.stats).forEach(function (stat) { seen[stat] = true; });
    });
    var preferred = COLUMN_ORDER[category] || [];
    var ordered = preferred.filter(function (stat) { return seen[stat]; });
    var extras = Object.keys(seen).filter(function (stat) { return preferred.indexOf(stat) < 0; }).sort();
    return ordered.concat(extras);
  }

  return {
    normalize: normalize,
    aggregate: aggregate,
    columnsFor: columnsFor,
    isRate: isRate,
    LABELS: LABELS
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = GCNormalize;
