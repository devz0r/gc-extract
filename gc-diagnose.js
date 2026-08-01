/*
 * gc-extract endpoint diagnostic
 * ------------------------------
 * Paste into the browser console on a logged-in https://web.gc.com tab.
 *
 * Reports which of the candidate API routes actually answer, and the *shape* of
 * what they return, so the crawler's route lists can be corrected from real
 * data instead of guesses.
 *
 * It reports structure only. Every value is replaced by its type before the
 * report is built, and anything that looks like an id is replaced by "<id>",
 * so no names, stats, emails or team details appear in the output. Read it
 * before sharing it — it prints to the console so you can.
 */
(function () {
  'use strict';

  var API_BASES = [
    'https://api.team-manager.gc.com',
    'https://api.gc.com',
    'https://api.team-manager.gc.com/v1'
  ];

  // The API may be proxied under the app's own origin.
  if (/(^|\.)gc\.com$/i.test(location.hostname)) {
    API_BASES.push(location.origin + '/api', location.origin);
  }

  // Lets the test suite point the probe at a stand-in server.
  if (window.__gcDiagnoseBase) API_BASES.unshift(window.__gcDiagnoseBase);

  var ROUTES = {
    me: ['/me', '/users/me', '/user', '/users/self', '/accounts/me'],
    teams: ['/teams', '/me/teams', '/users/me/teams', '/teams/mine',
      '/users/{userId}/teams', '/user_teams'],
    seasons: ['/teams/{teamId}/seasons', '/teams/{teamId}/season',
      '/seasons?team_id={teamId}', '/teams/{teamId}/opponent_seasons'],
    players: ['/teams/{teamId}/players', '/teams/{teamId}/roster',
      '/teams/{teamId}/season_players', '/teams/{teamId}/members',
      '/teams/{teamId}/player_profiles'],
    schedule: ['/teams/{teamId}/schedule/events', '/teams/{teamId}/schedule',
      '/teams/{teamId}/events', '/teams/{teamId}/games', '/events?team_id={teamId}'],
    seasonStats: ['/teams/{teamId}/season-stats', '/teams/{teamId}/season_stats',
      '/teams/{teamId}/stats', '/teams/{teamId}/stats/players',
      '/teams/{teamId}/player-stats', '/teams/{teamId}/player_stats',
      '/stats/teams/{teamId}', '/teams/{teamId}/seasons/{seasonId}/stats'],
    gameStats: ['/games/{gameId}/stats', '/events/{gameId}/stats',
      '/games/{gameId}/player-stats', '/games/{gameId}/player_stats',
      '/teams/{teamId}/games/{gameId}/stats',
      '/teams/{teamId}/schedule/events/{gameId}/stats',
      '/games/{gameId}/box-score', '/games/{gameId}/boxscore',
      '/events/{gameId}/box-score', '/games/{gameId}']
  };

  var AUTH_STYLES = [
    { name: 'gc-token', build: function (t) { return { 'gc-token': t }; } },
    { name: 'Authorization: Bearer', build: function (t) { return { Authorization: 'Bearer ' + t }; } },
    { name: 'x-gc-token', build: function (t) { return { 'x-gc-token': t }; } },
    { name: 'cookie only', build: function () { return {}; } }
  ];

  var report = {
    generated: new Date().toISOString(),
    origin: location.origin,
    apiBase: null,
    authHeader: null,
    tokenFound: false,
    wafToken: null,
    observed: [],
    connectAttempts: [],
    routes: {},
    notes: []
  };

  // Response headers worth seeing: they distinguish a firewall block from a
  // missing route. Only these are read, and none of them carry personal data.
  var HEADERS_OF_INTEREST = ['server', 'x-amzn-waf-action', 'x-amzn-errortype',
    'x-cache', 'via', 'content-type', 'www-authenticate', 'x-amz-cf-pop'];

  /* ------------------------------------------------------------ redaction */

  function looksLikeId(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value) ||
      /^[0-9a-f]{16,}$/i.test(value) ||
      /^\d{4,}$/.test(value);
  }

  // Used to decide whether an object is a record with named fields or a map
  // keyed by an identifier. Matching id formats alone is not enough — a short
  // key like "p1" is still an id — so anything that does not read as a field
  // name is treated as identifying and gets collapsed away.
  function keyLooksIdentifying(key) {
    if (looksLikeId(key)) return true;
    if (!/^[A-Za-z][A-Za-z0-9]*(_[A-Za-z0-9]+)*$/.test(key)) return true;
    return !/[aeiou]/i.test(key) || key.length < 4;
  }

  // Replaces every value with its type. Ids used as object keys become "<id>".
  // Nothing that could identify a person or a team survives this.
  function sketch(node, depth) {
    depth = depth || 0;
    if (node === null) return 'null';
    if (depth > 4) return '…';

    if (Array.isArray(node)) {
      if (!node.length) return [];
      return [sketch(node[0], depth + 1), '…x' + node.length];
    }

    var type = typeof node;
    if (type !== 'object') {
      if (type === 'string') {
        if (looksLikeId(node)) return 'id';
        // A numeric string still tells us the stat is delivered as text.
        if (/^-?\d+(\.\d+)?$/.test(node)) return 'numeric-string';
        if (/^\d{4}-\d{2}-\d{2}/.test(node)) return 'date-string';
        return 'string';
      }
      return type;
    }

    var out = {};
    var keys = Object.keys(node);
    // Only collapse when the values are themselves structures. That keeps
    // `{AB: 9, H: 3}` reporting its stat names, whose keys are short by nature.
    var idKeys = keys.filter(function (key) {
      return keyLooksIdentifying(key) && node[key] && typeof node[key] === 'object';
    });
    if (idKeys.length && idKeys.length >= keys.length * 0.5) {
      // A map keyed by id: report one representative entry, not every player.
      out['<id>'] = sketch(node[idKeys[0]], depth + 1);
      out['<entries>'] = keys.length;
      return out;
    }
    keys.slice(0, 40).forEach(function (key) {
      out[key] = sketch(node[key], depth + 1);
    });
    if (keys.length > 40) out['…'] = keys.length - 40 + ' more keys';
    return out;
  }

  /* -------------------------------------------------------------- plumbing */

  var nativeFetch = window.fetch.bind(window);
  var base = null;
  var auth = null;
  var wafTokenValue = null;
  var TIMEOUT_MS = 15000;

  function get(path, overrides) {
    var url = /^https?:/.test(path) ? path : (overrides && overrides.base || base) + path;
    var headers = { Accept: 'application/json' };
    var use = (overrides && overrides.auth) || auth || {};
    Object.keys(use).forEach(function (k) { headers[k] = use[k]; });
    if (wafTokenValue) headers['x-aws-waf-token'] = wafTokenValue;

    var init = { method: 'GET', headers: headers, credentials: 'include' };
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (controller) {
      init.signal = controller.signal;
      timer = setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
    }
    var done = function () { if (timer) clearTimeout(timer); };
    var started = Date.now();

    return nativeFetch(url, init)
      .then(function (res) {
        var headers = {};
        HEADERS_OF_INTEREST.forEach(function (name) {
          var value = res.headers.get(name);
          if (value) headers[name] = value;
        });
        return res.text().then(function (body) {
          done();
          var data = null;
          try { data = JSON.parse(body); } catch (e) { /* not JSON */ }
          return {
            status: res.status,
            ok: res.ok && data !== null,
            data: data,
            ms: Date.now() - started,
            responseType: res.type,
            headers: headers,
            // An HTML body where JSON was expected usually means a login page
            // or a firewall interstitial came back instead of the API.
            html: data === null && /^\s*</.test(body)
          };
        });
      })
      .catch(function (err) {
        done();
        var aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err.message)));
        return {
          status: aborted ? 'timeout' : 0,
          ok: false,
          data: null,
          ms: Date.now() - started,
          // A bare TypeError here is the browser refusing to expose the result:
          // DNS failure, connection refused, or a blocked cross-origin response.
          error: aborted
            ? 'no response within ' + (TIMEOUT_MS / 1000) + 's'
            : 'blocked or unreachable (' + String(err && err.message || err) + ')'
        };
      });
  }

  /* ------------------------------------------------------------ environment */

  // A perpetually loading web app is usually a stale service worker, a blocked
  // request, or an expired session. Record enough to tell those apart.
  function describeEnvironment() {
    var env = {
      online: navigator.onLine,
      secureContext: window.isSecureContext,
      serviceWorkers: 'unknown',
      storageKeys: []
    };

    // Replace id-like runs in place. Splitting on separators first would shred
    // a UUID into fragments too short to recognise, leaking most of it.
    var redactKey = function (key) {
      return String(key)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
        .replace(/[0-9a-f]{16,}/gi, '<id>')
        .replace(/\d{4,}/g, '<id>');
    };

    [['local', window.localStorage], ['session', window.sessionStorage]].forEach(function (pair) {
      var store = pair[1];
      if (!store) return;
      for (var i = 0; i < store.length; i++) {
        try { env.storageKeys.push(pair[0] + ':' + redactKey(store.key(i))); } catch (e) { /* skip */ }
      }
    });

    if (!navigator.serviceWorker || !navigator.serviceWorker.getRegistrations) {
      return Promise.resolve(env);
    }
    return navigator.serviceWorker.getRegistrations().then(function (regs) {
      env.serviceWorkers = regs.length;
      if (regs.length) {
        report.notes.push(
          regs.length + ' service worker(s) registered. A stale one is the usual cause of a ' +
          'web app that loads forever — see __gcUnstick() to clear it.'
        );
      }
      return env;
    }, function () { return env; });
  }

  // Clears the service worker and cache for this origin and reloads. Does not
  // touch localStorage, so the session survives and you stay signed in.
  window.__gcUnstick = function () {
    var jobs = [];
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      jobs.push(navigator.serviceWorker.getRegistrations().then(function (regs) {
        return Promise.all(regs.map(function (r) { return r.unregister(); }));
      }));
    }
    if (window.caches && caches.keys) {
      jobs.push(caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) { return caches.delete(k); }));
      }));
    }
    return Promise.all(jobs).then(function () {
      console.log('%c[gc-extract] cleared service workers and caches; reloading…', 'color:#0a7');
      location.reload();
    });
  };

  function looksLikeJwt(v) {
    return typeof v === 'string' && /^ey[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./.test(v);
  }

  function harvest(value, depth, out) {
    if (depth > 6 || value == null) return out;
    if (typeof value === 'string') {
      if (looksLikeJwt(value)) out.push(value);
      else if (value.length < 200000 && /^[\[{]/.test(value.trim())) {
        try { harvest(JSON.parse(value), depth + 1, out); } catch (e) { /* not JSON */ }
      }
      return out;
    }
    if (typeof value === 'object') {
      Object.keys(value).forEach(function (k) { harvest(value[k], depth + 1, out); });
    }
    return out;
  }

  function cookieValue(name) {
    var match = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
  }

  // GameChanger sits behind AWS WAF; its API rejects requests without the
  // challenge token when the rule is active.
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

    // GameChanger keeps the session under "eden-auth-tokens".
    try {
      var eden = window.localStorage.getItem('eden-auth-tokens');
      if (eden) {
        var parsed = JSON.parse(eden);
        ['access_token', 'accessToken', 'access', 'token', 'id_token', 'idToken']
          .forEach(function (key) {
            if (parsed && looksLikeJwt(parsed[key])) found.push(parsed[key]);
          });
        harvest(parsed, 0, found);
      }
    } catch (e) { /* absent or not JSON */ }

    [window.localStorage, window.sessionStorage].forEach(function (store) {
      if (!store) return;
      for (var i = 0; i < store.length; i++) {
        try { harvest(store.getItem(store.key(i)), 0, found); } catch (e) { /* skip */ }
      }
    });
    document.cookie.split(';').forEach(function (pair) {
      var v = pair.slice(pair.indexOf('=') + 1).trim();
      try { v = decodeURIComponent(v); } catch (e) { /* raw */ }
      if (looksLikeJwt(v)) found.push(v);
    });
    return found.filter(function (t, i) { return found.indexOf(t) === i; });
  }

  function idOf(obj) {
    if (!obj || typeof obj !== 'object') return null;
    var keys = ['id', '_id', 'uuid', 'team_id', 'teamId', 'game_id', 'gameId',
      'event_id', 'eventId', 'season_id', 'seasonId'];
    for (var i = 0; i < keys.length; i++) if (obj[keys[i]] != null) return String(obj[keys[i]]);
    return null;
  }

  function asList(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (typeof payload !== 'object') return [];
    var keys = ['data', 'items', 'results', 'teams', 'events', 'games', 'players',
      'schedule', 'seasons', 'records', 'rows'];
    for (var i = 0; i < keys.length; i++) if (Array.isArray(payload[keys[i]])) return payload[keys[i]];
    var best = [];
    Object.keys(payload).forEach(function (k) {
      if (Array.isArray(payload[k]) && payload[k].length > best.length) best = payload[k];
    });
    return best.length ? best : (payload.id ? [payload] : []);
  }

  /* ---------------------------------------------------------------- probing */

  function connect() {
    var tokens = findTokens();
    report.tokenFound = tokens.length > 0;
    if (!tokens.length) report.notes.push('No JWT found in storage; trying cookie auth only.');

    var attempts = [];
    API_BASES.forEach(function (b) {
      AUTH_STYLES.forEach(function (style) {
        if (style.name === 'cookie only') attempts.push({ base: b, style: style, token: null });
        else tokens.slice(0, 2).forEach(function (t) {
          attempts.push({ base: b, style: style, token: t });
        });
      });
    });

    var i = 0;
    function next() {
      if (i >= attempts.length) return Promise.resolve(false);
      var a = attempts[i++];
      // One representative path per attempt keeps the report readable; the
      // full route sweep happens once a base and auth style are known.
      var probe = [ROUTES.me[0], '/teams'];
      var j = 0;
      function tryPath() {
        if (j >= probe.length) return next();
        var path = probe[j++];
        return get(path, { base: a.base, auth: a.style.build(a.token || '') }).then(function (res) {
          // Recording every attempt is the point: when nothing succeeds, these
          // status codes are the only evidence of why.
          if (report.connectAttempts.length < 40) {
            report.connectAttempts.push({
              base: a.base,
              auth: a.style.name,
              path: path,
              status: res.status,
              ms: res.ms,
              responseType: res.responseType,
              headers: res.headers,
              html: res.html || undefined,
              error: res.error
            });
          }
          if (!res.ok) return tryPath();
          base = a.base;
          auth = a.style.build(a.token || '');
          report.apiBase = a.base;
          report.authHeader = a.style.name;
          return true;
        });
      }
      return tryPath();
    }
    return next();
  }

  function probeGroup(name, templates, ctx) {
    report.routes[name] = [];
    var winner = null;
    var i = 0;
    function next() {
      if (i >= templates.length) return Promise.resolve(winner);
      var template = templates[i++];
      var path = template.replace(/\{(\w+)\}/g, function (whole, key) {
        return ctx[key] == null ? whole : encodeURIComponent(ctx[key]);
      });
      if (/\{\w+\}/.test(path)) {
        report.routes[name].push({ route: template, status: 'skipped (no id available)' });
        return next();
      }
      return get(path).then(function (res) {
        var entry = { route: template, status: res.status };
        if (res.ok) {
          entry.shape = sketch(res.data, 0);
          if (!winner) winner = res.data;
        }
        report.routes[name].push(entry);
        return next();
      });
    }
    return next();
  }

  // Turns the recorded status codes into a plain statement of what went wrong.
  // Without this the report says only "nothing answered", which is the least
  // useful true thing it could say.
  function interpretFailure() {
    var attempts = report.connectAttempts;
    var had = function (predicate) { return attempts.some(predicate); };
    var every = function (predicate) { return attempts.length > 0 && attempts.every(predicate); };

    if (!attempts.length) {
      report.notes.push('No requests were attempted, which should not happen — please report this.');
      return;
    }

    if (every(function (a) { return a.status === 'timeout'; })) {
      report.notes.push(
        'Every request timed out. The API is accepting connections but not ' +
        'answering — a GameChanger-side stall, not a problem with your account.'
      );
    } else if (every(function (a) { return a.status === 0; })) {
      report.notes.push(
        'Every request was blocked before a response could be read. From this ' +
        'page that means one of: the host does not exist, the connection was ' +
        'refused, or a browser extension or privacy mode is blocking it. Retry ' +
        'in a private window with extensions disabled.'
      );
    } else if (had(function (a) { return a.status === 403; })) {
      report.notes.push(
        'The API answered 403. That is a firewall or authorization refusal ' +
        'rather than a wrong URL' +
        (report.wafToken === 'absent' ? ', and no AWS WAF token was available to send.' : '.')
      );
    } else if (had(function (a) { return a.status === 401; })) {
      report.notes.push(
        'The API answered 401, so the endpoint is right but the session token ' +
        'was rejected. Sign out and back in at web.gc.com/login, then retry.'
      );
    } else if (had(function (a) { return a.html; })) {
      report.notes.push(
        'HTML came back where JSON was expected — usually a login page or a ' +
        'firewall interstitial rather than the API.'
      );
    } else if (every(function (a) { return a.status === 404; })) {
      report.notes.push(
        'Everything answered 404, so the host is reachable but these paths are ' +
        'wrong. The API has moved.'
      );
    }

    report.notes.push(
      'Next step: run the capture snippet, then __gcExtract.watch(), reload this ' +
      'page, and run __gcExtract.stop(). It records the requests the app itself ' +
      'makes — including the failing ones — which shows the real API host and paths.'
    );

    if (!report.tokenFound) {
      report.notes.push(
        'No session token was found in storage, so you are probably not signed ' +
        'in on this tab. Sign in at web.gc.com/login and run this again.'
      );
    }
  }

  console.log('%c[gc-extract] probing endpoints…', 'color:#0a7');

  describeEnvironment().then(function (env) {
    report.environment = env;
    return wafToken();
  }).then(function (token) {
    wafTokenValue = token;
    report.wafToken = token ? 'present' : 'absent';
    if (!token && report.environment.storageKeys.some(function (k) { return /awswaf/i.test(k); })) {
      report.notes.push(
        'AWS WAF is in front of this site but no challenge token could be read. ' +
        'That alone will make every API call fail, including the ones the web app ' +
        'itself is waiting on — which would explain a permanent loading spinner.'
      );
    }
    return connect();
  }).then(function (ok) {
    if (!ok) {
      interpretFailure();
      return null;
    }
    return probeGroup('me', ROUTES.me, {}).then(function (me) {
      var ctx = { userId: idOf(me) || (me && idOf(me.user)) };
      return probeGroup('teams', ROUTES.teams, ctx).then(function (teams) {
        var list = asList(teams);
        report.teamCount = list.length;
        ctx.teamId = list.length ? idOf(list[0]) : null;
        if (!ctx.teamId) report.notes.push('No team id found; team-scoped routes were skipped.');

        return probeGroup('seasons', ROUTES.seasons, ctx).then(function (seasons) {
          var seasonList = asList(seasons);
          ctx.seasonId = seasonList.length ? idOf(seasonList[0]) : null;
          return probeGroup('players', ROUTES.players, ctx);
        }).then(function () {
          return probeGroup('schedule', ROUTES.schedule, ctx);
        }).then(function (schedule) {
          var games = asList(schedule);
          report.gameCount = games.length;
          ctx.gameId = games.length ? idOf(games[0]) : null;
          if (!ctx.gameId) report.notes.push('No game id found; box-score routes were skipped.');
          return probeGroup('seasonStats', ROUTES.seasonStats, ctx);
        }).then(function () {
          return probeGroup('gameStats', ROUTES.gameStats, ctx);
        });
      });
    });
  }).then(function () {
    var working = [];
    Object.keys(report.routes).forEach(function (group) {
      report.routes[group].forEach(function (entry) {
        if (entry.status === 200) working.push(group + ': ' + entry.route);
      });
    });
    report.summary = working.length
      ? working
      : ['No route answered 200. See notes.'];

    var text = JSON.stringify(report, null, 2);
    console.log('%c[gc-extract] endpoint report (structure only, no values):',
      'color:#0a7;font-weight:bold');
    console.log(text);

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () {
        console.log('%c[gc-extract] copied to clipboard.', 'color:#0a7');
      }, function () {
        console.log('[gc-extract] clipboard blocked — copy the JSON above.');
      });
    }
    window.__gcDiagnosis = report;
    return report;
  }).catch(function (err) {
    console.error('[gc-extract] diagnostic failed:', err);
  });
})();
