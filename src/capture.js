/*
 * gc-extract capture script
 * -------------------------
 * Runs inside the logged-in GameChanger web app (https://web.gc.com) so that it
 * can reuse the app's own session. Crawls every team / season / game / player
 * stat line the account can see and downloads the result as a JSON bundle,
 * which gc-extract.html then turns into Excel / CSV / plaintext.
 *
 * GameChanger publishes no API documentation, so nothing here assumes an exact
 * endpoint. Every resource is looked up through a list of candidate paths, and
 * whichever one answers 200 first is cached and reused. `watch()` mode can also
 * learn real paths straight from the app's own network traffic.
 *
 * Usage in the browser console:
 *   __gcExtract.run()      crawl everything and download the bundle
 *   __gcExtract.watch()    record the app's own API calls while you click around
 *   __gcExtract.stop()     stop recording, fold what was learned into the crawler
 *   __gcExtract.save()     re-download the last bundle
 */
(function () {
  'use strict';

  var VERSION = 1;

  function apiBases() {
    var bases = [
      'https://api.team-manager.gc.com',
      'https://api.gc.com',
      'https://api.team-manager.gc.com/v1'
    ];
    // The API may also be proxied under the app's own origin, which sidesteps
    // cross-origin restrictions entirely when it is.
    if (/(^|\.)gc\.com$/i.test(location.hostname)) {
      bases.push(location.origin + '/api', location.origin);
    }
    return bases;
  }

  // Candidate paths per resource. `{...}` segments are filled from context.
  var ROUTES = {
    me: ['/me', '/users/me', '/user', '/users/self', '/accounts/me'],
    teams: [
      '/teams',
      '/me/teams',
      '/users/me/teams',
      '/teams/mine',
      '/users/{userId}/teams',
      '/user_teams'
    ],
    seasons: [
      '/teams/{teamId}/seasons',
      '/teams/{teamId}/season',
      '/seasons?team_id={teamId}',
      '/teams/{teamId}/opponent_seasons'
    ],
    players: [
      '/teams/{teamId}/players',
      '/teams/{teamId}/roster',
      '/teams/{teamId}/season_players',
      '/teams/{teamId}/members',
      '/teams/{teamId}/player_profiles'
    ],
    schedule: [
      '/teams/{teamId}/schedule/events',
      '/teams/{teamId}/schedule',
      '/teams/{teamId}/events',
      '/teams/{teamId}/games',
      '/events?team_id={teamId}'
    ],
    seasonStats: [
      '/teams/{teamId}/season-stats',
      '/teams/{teamId}/season_stats',
      '/teams/{teamId}/stats',
      '/teams/{teamId}/stats/players',
      '/teams/{teamId}/player-stats',
      '/teams/{teamId}/player_stats',
      '/stats/teams/{teamId}',
      '/teams/{teamId}/seasons/{seasonId}/stats'
    ],
    gameStats: [
      '/games/{gameId}/stats',
      '/events/{gameId}/stats',
      '/games/{gameId}/player-stats',
      '/games/{gameId}/player_stats',
      '/teams/{teamId}/games/{gameId}/stats',
      '/teams/{teamId}/schedule/events/{gameId}/stats',
      '/games/{gameId}/box-score',
      '/games/{gameId}/boxscore',
      '/events/{gameId}/box-score',
      '/games/{gameId}'
    ]
  };

  // Header shapes to try when authenticating. GameChanger has used more than
  // one over the years; the first that produces a 200 wins.
  var AUTH_STYLES = [
    function (t) { return { 'gc-token': t }; },
    function (t) { return { Authorization: 'Bearer ' + t }; },
    function (t) { return { 'x-gc-token': t }; },
    function (t) { return { 'gc-token': t, Authorization: 'Bearer ' + t }; },
    function () { return {}; } // cookie-only session
  ];

  var state = {
    base: null,
    auth: null,
    token: null,
    resolved: {},   // resource -> winning path template
    observed: [],   // learned from watch()
    bundle: null,
    watching: false
  };

  var log = function () {
    var args = ['%c[gc-extract]', 'color:#0a7'].concat([].slice.call(arguments));
    console.log.apply(console, args);
  };

  /* ---------------------------------------------------------------- tokens */

  function looksLikeJwt(v) {
    return typeof v === 'string' && /^ey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(v);
  }

  // Walks arbitrary stored JSON looking for anything JWT-shaped.
  function harvestTokens(value, depth, out) {
    if (depth > 6 || value == null) return out;
    if (typeof value === 'string') {
      if (looksLikeJwt(value)) out.push(value);
      else if (value.length < 200000 && /^[\[{]/.test(value.trim())) {
        try { harvestTokens(JSON.parse(value), depth + 1, out); } catch (e) { /* not JSON */ }
      }
      return out;
    }
    if (typeof value === 'object') {
      var keys = Object.keys(value);
      for (var i = 0; i < keys.length; i++) harvestTokens(value[keys[i]], depth + 1, out);
    }
    return out;
  }

  function cookieValue(name) {
    var match = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
  }

  // GameChanger sits behind AWS WAF, which issues a challenge token its API
  // requires. Same-origin requests carry it as a cookie automatically;
  // cross-origin ones have to send it as the x-aws-waf-token header.
  function wafToken() {
    try {
      var integration = window.AwsWafIntegration;
      if (integration && typeof integration.getToken === 'function') {
        return Promise.resolve(integration.getToken()).then(
          function (token) { return token || cookieValue('aws-waf-token'); },
          function () { return cookieValue('aws-waf-token'); }
        );
      }
    } catch (e) { /* integration not loaded */ }
    return Promise.resolve(cookieValue('aws-waf-token'));
  }

  function findTokens() {
    var found = [];

    // GameChanger keeps the session under "eden-auth-tokens". Look there first
    // so the access token wins over any stale JWT lying around in storage.
    try {
      var eden = window.localStorage.getItem('eden-auth-tokens');
      if (eden) {
        var parsed = JSON.parse(eden);
        ['access_token', 'accessToken', 'access', 'token', 'id_token', 'idToken']
          .forEach(function (key) {
            if (parsed && looksLikeJwt(parsed[key])) found.push(parsed[key]);
          });
        harvestTokens(parsed, 0, found);
      }
    } catch (e) { /* absent or not JSON */ }

    [window.localStorage, window.sessionStorage].forEach(function (store) {
      if (!store) return;
      for (var i = 0; i < store.length; i++) {
        var key = store.key(i);
        try { harvestTokens(store.getItem(key), 0, found); } catch (e) { /* inaccessible */ }
      }
    });
    document.cookie.split(';').forEach(function (pair) {
      var v = pair.slice(pair.indexOf('=') + 1).trim();
      try { v = decodeURIComponent(v); } catch (e) { /* leave raw */ }
      if (looksLikeJwt(v)) found.push(v);
    });
    // Discovery order already puts the session token first; only demote the
    // ones that have visibly expired, keeping that order otherwise.
    var unique = found.filter(function (t, i) { return found.indexOf(t) === i; });
    var now = Date.now() / 1000;
    var live = unique.filter(function (t) { return expiryOf(t) === 0 || expiryOf(t) > now; });
    var stale = unique.filter(function (t) { return live.indexOf(t) < 0; });
    return live.concat(stale);
  }

  function expiryOf(jwt) {
    try {
      var body = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return body.exp || 0;
    } catch (e) { return 0; }
  }

  /* ------------------------------------------------------------- requests */

  var nativeFetch = window.fetch.bind(window);

  // A request that never settles would stall the whole crawl, which is exactly
  // what happens when GameChanger is having one of its slow days. Give up and
  // move on to the next candidate instead.
  var TIMEOUT_MS = 20000;

  function request(path, opts) {
    opts = opts || {};
    var base = opts.base || state.base;
    var url = /^https?:/.test(path) ? path : base + path;
    var headers = { Accept: 'application/json' };
    var auth = opts.auth || state.auth;
    if (auth) Object.keys(auth).forEach(function (k) { headers[k] = auth[k]; });
    if (state.wafToken) headers['x-aws-waf-token'] = state.wafToken;

    var init = { method: 'GET', headers: headers, credentials: 'include' };
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (controller) {
      init.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, opts.timeout || TIMEOUT_MS);
    }
    var done = function () { if (timer) clearTimeout(timer); };

    return nativeFetch(url, init)
      .then(function (res) {
        if (!res.ok) { done(); return { ok: false, status: res.status, url: url }; }
        return res.text().then(function (text) {
          done();
          var data;
          try { data = JSON.parse(text); } catch (e) { return { ok: false, status: 415, url: url }; }
          return { ok: true, status: res.status, url: url, data: data };
        });
      })
      .catch(function (err) {
        done();
        var aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)));
        return {
          ok: false,
          status: 0,
          url: url,
          timedOut: !!aborted,
          error: aborted ? 'timed out' : String(err && err.message || err)
        };
      });
  }

  function fillPath(template, ctx) {
    return template.replace(/\{(\w+)\}/g, function (whole, key) {
      return ctx[key] == null ? whole : encodeURIComponent(ctx[key]);
    });
  }

  // Tries every candidate path for a resource, caching whichever works so the
  // remaining items in a crawl only cost one request each.
  function resolve(resource, ctx, raw) {
    ctx = ctx || {};
    var candidates = ROUTES[resource].slice();
    var learned = learnedRoutes(resource);
    candidates = learned.concat(candidates.filter(function (c) { return learned.indexOf(c) < 0; }));

    var cached = state.resolved[resource];
    if (cached) candidates = [cached].concat(candidates.filter(function (c) { return c !== cached; }));

    var i = 0;
    function attempt() {
      if (i >= candidates.length) return Promise.resolve(null);
      var template = candidates[i++];
      if (/\{\w+\}/.test(fillPath(template, ctx))) return attempt(); // unresolved placeholder
      var path = fillPath(template, ctx);
      return request(path).then(function (res) {
        if (res.ok) {
          state.resolved[resource] = template;
          if (raw) raw[path] = res.data;
          return res.data;
        }
        if (res.status === 401 || res.status === 403) throw new Error('auth-expired');
        return attempt();
      });
    }
    return attempt();
  }

  /* ------------------------------------------------------ shape tolerance */

  // Responses come back as bare arrays, `{data:[...]}`, `{teams:[...]}`, or a
  // single object depending on the endpoint. Pull the list out of any of them.
  function asList(payload, hintKeys) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (typeof payload !== 'object') return [];

    var keys = (hintKeys || []).concat(['data', 'items', 'results', 'records', 'rows']);
    for (var i = 0; i < keys.length; i++) {
      var v = payload[keys[i]];
      if (Array.isArray(v)) return v;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        var nested = asList(v, hintKeys);
        if (nested.length) return nested;
      }
    }
    // Last resort: the longest array of objects anywhere shallow in the payload.
    var best = [];
    Object.keys(payload).forEach(function (k) {
      var v = payload[k];
      if (Array.isArray(v) && v.length > best.length && typeof v[0] === 'object') best = v;
    });
    if (best.length) return best;
    return payload.id ? [payload] : [];
  }

  function idOf(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var keys = ['id', '_id', 'uuid', 'team_id', 'teamId', 'game_id', 'gameId',
      'event_id', 'eventId', 'season_id', 'seasonId'];
    for (var i = 0; i < keys.length; i++) {
      if (obj[keys[i]] != null) return String(obj[keys[i]]);
    }
    return null;
  }

  /* --------------------------------------------------------- watch / learn */

  // Path segments that own the identifier following them, in REST style.
  var COLLECTIONS = ['teams', 'games', 'events', 'players', 'users', 'persons',
    'seasons', 'accounts', 'rosters', 'members', 'schedule'];

  // Reads as a resource name rather than an identifier.
  function wordlike(seg) {
    return /^[a-z][a-z_-]{3,}$/i.test(seg) && /[aeiou]/i.test(seg);
  }

  function templateOf(url) {
    try {
      var u = new URL(url);
      var segments = u.pathname.split('/');
      var path = segments.map(function (seg, i) {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(seg)) return '{id}';
        if (/^\d{4,}$/.test(seg)) return '{id}';
        if (/^[0-9a-f]{24,}$/i.test(seg)) return '{id}';
        // Short ids like "t1" match no id format, so fall back to position:
        // whatever follows a collection and does not read as a resource name.
        var prev = segments[i - 1];
        if (seg && prev && COLLECTIONS.indexOf(prev) >= 0 && !wordlike(seg)) return '{id}';
        return seg;
      }).join('/');
      return { origin: u.origin, path: path };
    } catch (e) { return null; }
  }

  // Maps a learned template onto the placeholder names a resource expects.
  function learnedRoutes(resource) {
    var wanted = {
      me: /\/(me|users?\/me|self)$/i,
      teams: /teams\/?$/i,
      seasons: /seasons?/i,
      players: /(players|roster|members)/i,
      schedule: /(schedule|events|games)\/?$/i,
      seasonStats: /(season[-_]?stats|stats)/i,
      gameStats: /(games|events)\/\{id\}.*(stats|box)/i
    }[resource];
    if (!wanted) return [];

    var placeholder = {
      seasons: 'teamId', players: 'teamId', schedule: 'teamId',
      seasonStats: 'teamId', gameStats: 'gameId', teams: 'userId', me: null
    }[resource];

    var out = [];
    // Routes the app got a 200 from are the strongest evidence, so try those
    // first; the rest still beat guessing.
    var ordered = state.observed.slice().sort(function (a, b) {
      return (b.status === 200 ? 1 : 0) - (a.status === 200 ? 1 : 0);
    });
    ordered.forEach(function (entry) {
      if (!wanted.test(entry.path)) return;
      var path = placeholder ? entry.path.replace(/\{id\}/g, '{' + placeholder + '}') : entry.path;
      // A game-stats route carries both ids; the first is usually the team.
      if (resource === 'gameStats' && /teams\/\{gameId\}/.test(path)) {
        path = path.replace('teams/{gameId}', 'teams/{teamId}');
      }
      if (out.indexOf(path) < 0) out.push(path);
    });
    return out;
  }

  function watch() {
    if (state.watching) { log('already watching'); return; }
    state.watching = true;
    // Failures are recorded too. When the app itself is broken, the requests
    // that are failing are precisely the ones worth seeing.
    var record = function (url, status) {
      var t = templateOf(url);
      // The page's own origin counts: the API may be proxied under it.
      if (!t || (t.origin !== location.origin && t.origin.indexOf('gc.com') < 0)) return;
      var known = state.observed.some(function (e) {
        return e.origin === t.origin && e.path === t.path;
      });
      if (known) return;
      t.status = status || 0;
      state.observed.push(t);
      // Prefer a dedicated API host over the page's own origin.
      if (!state.base && t.origin !== location.origin) state.base = t.origin;
      log('learned', t.status, t.origin + t.path);
    };

    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url);
      return nativeFetch.apply(window, arguments).then(function (res) {
        try { record(url, res.status); } catch (e) { /* ignore */ }
        return res;
      });
    };

    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      this.addEventListener('load', function () { try { record(url, this.status); } catch (e) { /* ignore */ } });
      return open.apply(this, arguments);
    };
    state.restoreXhrOpen = open;

    log('watching. Open a team, a season and a box score in the app, then run __gcExtract.stop()');
  }

  function stop() {
    window.fetch = nativeFetch;
    if (state.restoreXhrOpen) XMLHttpRequest.prototype.open = state.restoreXhrOpen;
    state.watching = false;
    state.resolved = {};
    log('stopped. Learned ' + state.observed.length + ' route(s). Now run __gcExtract.run()');
    // Successful routes first — those are the ones worth reading.
    return state.observed.slice().sort(function (a, b) {
      return (b.status === 200 ? 1 : 0) - (a.status === 200 ? 1 : 0);
    }).map(function (e) { return e.status + '  ' + e.origin + e.path; });
  }

  /* ---------------------------------------------------------- connect/crawl */

  function connect(options) {
    return wafToken().then(function (token) {
      if (token) {
        state.wafToken = token;
        log('using AWS WAF challenge token');
      }
      return connectWith(options);
    });
  }

  function connectWith(options) {
    var tokens = findTokens();
    if (options && options.token) tokens = [options.token].concat(tokens);
    var all = apiBases();
    var bases = state.base ? [state.base].concat(all) : all;
    var attempts = [];
    bases.forEach(function (base) {
      AUTH_STYLES.forEach(function (style) {
        if (tokens.length) {
          tokens.slice(0, 3).forEach(function (tok) {
            attempts.push({ base: base, auth: style(tok), token: tok });
          });
        } else {
          attempts.push({ base: base, auth: style(''), token: null });
        }
      });
    });
    // Deduplicate the cookie-only style, which ignores the token.
    var seen = {};
    attempts = attempts.filter(function (a) {
      var key = a.base + '|' + JSON.stringify(a.auth);
      if (seen[key]) return false;
      seen[key] = 1;
      return true;
    });

    var i = 0;
    function attempt() {
      if (i >= attempts.length) return Promise.resolve(false);
      var a = attempts[i++];
      var probes = ROUTES.me.concat(['/teams']);
      var j = 0;
      function probe() {
        if (j >= probes.length) return attempt();
        var path = probes[j++];
        return request(path, { base: a.base, auth: a.auth }).then(function (res) {
          if (!res.ok) return probe();
          state.base = a.base;
          state.auth = a.auth;
          state.token = a.token;
          log('connected to ' + a.base + ' using ' + (Object.keys(a.auth)[0] || 'session cookie'));
          return true;
        });
      }
      return probe();
    }
    return attempt();
  }

  function crawl(options) {
    options = options || {};
    var raw = {};
    var bundle = {
      gcExtractVersion: VERSION,
      capturedAt: new Date().toISOString(),
      apiBase: null,
      user: null,
      teams: [],
      raw: raw
    };

    if (options.base) state.base = String(options.base).replace(/\/+$/, '');

    return connect(options).then(function (ok) {
      if (!ok) {
        throw new Error(
          'Could not reach the GameChanger API. Make sure you are signed in at ' +
          'web.gc.com and running this on that tab. If it still fails, run ' +
          '__gcExtract.watch(), click through a team and a box score, then ' +
          '__gcExtract.stop() and __gcExtract.run().'
        );
      }
      bundle.apiBase = state.base;
      return resolve('me', {}, raw);
    }).then(function (me) {
      bundle.user = me || null;
      var userId = idOf(me) || (me && idOf(me.user));
      return resolve('teams', { userId: userId }, raw);
    }).then(function (teamsPayload) {
      var teams = asList(teamsPayload, ['teams', 'team_list']);
      log('found ' + teams.length + ' team(s)');
      return sequence(teams, function (team) {
        return crawlTeam(team, raw, options).then(function (t) { bundle.teams.push(t); });
      });
    }).then(function () {
      state.bundle = bundle;
      return bundle;
    });
  }

  function crawlTeam(team, raw, options) {
    var teamId = idOf(team);
    var record = { id: teamId, team: team, seasons: [], players: [], games: [], seasonStats: null, gameStats: {} };
    if (!teamId) return Promise.resolve(record);

    log('crawling team ' + (team.name || teamId));

    return resolve('seasons', { teamId: teamId }, raw).then(function (seasons) {
      record.seasons = asList(seasons, ['seasons']);
      return resolve('players', { teamId: teamId }, raw);
    }).then(function (players) {
      record.players = asList(players, ['players', 'roster', 'members']);
      return resolve('schedule', { teamId: teamId }, raw);
    }).then(function (schedule) {
      record.games = asList(schedule, ['events', 'games', 'schedule']);
      var seasonId = record.seasons.length ? idOf(record.seasons[0]) : null;
      return resolve('seasonStats', { teamId: teamId, seasonId: seasonId }, raw);
    }).then(function (stats) {
      record.seasonStats = stats || null;
      if (options.skipGames) return null;

      var games = record.games.filter(function (g) {
        var type = String(g.event_type || g.type || g.kind || 'game').toLowerCase();
        return type.indexOf('practice') < 0;
      });
      log('  ' + games.length + ' game(s) to pull box scores for');
      return sequence(games, function (game) {
        var gameId = idOf(game);
        if (!gameId) return Promise.resolve();
        return resolve('gameStats', { teamId: teamId, gameId: gameId }, raw).then(function (gs) {
          if (gs) record.gameStats[gameId] = gs;
        });
      }, 90);
    }).then(function () {
      return record;
    });
  }

  // Serial with a small delay: this is somebody's personal account hitting an
  // undocumented API, so it stays deliberately gentle rather than fast.
  function sequence(items, fn, delayMs) {
    delayMs = delayMs == null ? 60 : delayMs;
    var i = 0;
    function next() {
      if (i >= items.length) return Promise.resolve();
      var item = items[i++];
      return Promise.resolve(fn(item)).then(function () {
        return new Promise(function (r) { setTimeout(r, delayMs); });
      }).then(next);
    }
    return next();
  }

  /* -------------------------------------------------------------- download */

  function save(bundle) {
    bundle = bundle || state.bundle;
    if (!bundle) { log('nothing captured yet — run __gcExtract.run() first'); return; }
    var blob = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'gamechanger-capture-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    log('saved ' + a.download);
  }

  function run(options) {
    log('starting capture…');
    return crawl(options).then(function (bundle) {
      var lines = bundle.teams.length + ' team(s), ' +
        bundle.teams.reduce(function (n, t) { return n + t.games.length; }, 0) + ' game(s)';
      log('done: ' + lines);
      if (!options || options.download !== false) save(bundle);
      return bundle;
    }).catch(function (err) {
      console.error('[gc-extract] ' + (err && err.message || err));
      throw err;
    });
  }

  window.__gcExtract = {
    run: run,
    watch: watch,
    stop: stop,
    save: save,
    state: state,
    routes: ROUTES,
    // Check a single endpoint by hand: __gcExtract.probe('https://…/teams')
    probe: function (url, timeout) { return request(url, { timeout: timeout }); }
  };

  log('ready. Run __gcExtract.run() to capture your stats.');
})();
