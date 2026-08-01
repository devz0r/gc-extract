/*
 * A stand-in for the GameChanger API, for exercising the capture script's
 * endpoint discovery and crawling against a real HTTP server.
 *
 * Several resources deliberately 404 on the crawler's first candidate path and
 * answer on a later one, so the fallback chain is actually tested rather than
 * assumed. It also requires the `gc-token` header, returns a practice event
 * that should be skipped, and keys box scores by player id.
 */
const http = require('http');

const TEAM = { id: 't1', name: 'Riverside Wildcats', sport: 'baseball' };

const ROUTES = {
  '/me': { id: 'u1', first_name: 'Sam', last_name: 'Parker' },

  // /teams and the next three candidates 404; discovery must reach this one.
  '/users/u1/teams': { teams: [TEAM] },

  '/teams/t1/seasons': {
    seasons: [{ id: 's1', name: 'Spring', year: 2026, start_date: '2026-03-01', end_date: '2026-06-30' }]
  },

  // players: /teams/t1/players 404s, /teams/t1/roster answers
  '/teams/t1/roster': {
    players: [
      { id: 'p1', player: { id: 'p1', first_name: 'Ann', last_name: 'Lee', number: '7', position: 'SS' } },
      { id: 'p2', player: { id: 'p2', first_name: 'Bo', last_name: 'Ruiz', number: '12', position: 'C' } }
    ]
  },

  '/teams/t1/schedule/events': {
    events: [
      { id: 'g1', event_type: 'game', start: '2026-04-01T18:00:00Z', opponent_name: 'Bears' },
      { id: 'g2', event_type: 'game', start: '2026-04-08T18:00:00Z', opponent_name: 'Cubs' },
      { id: 'pr1', event_type: 'practice', start: '2026-04-10T18:00:00Z' }
    ]
  },

  // season stats: the first two candidates 404, /teams/t1/stats answers
  '/teams/t1/stats': {
    players: {
      p1: { stats: { offense: { AB: 7, H: 3, '2B': 1, BB: 1, AVG: 0.429 } } },
      p2: { stats: { offense: { AB: 6, H: 2, AVG: 0.333 } } }
    }
  },

  // box scores: /games/{id}/stats 404s, /events/{id}/stats answers
  '/events/g1/stats': {
    players: {
      p1: { offense: { AB: 4, H: 2, '2B': 1, BB: 1, RBI: 2 }, pitching: { IP: 2.1, ER: 1, H: 2, BB: 1, SO: 3 } },
      p2: { offense: { AB: 3, H: 1 }, defense: { PO: 2, A: 1, E: 1 } }
    }
  },
  '/events/g2/stats': {
    players: {
      p1: { offense: { AB: 3, H: 1 } },
      p2: { offense: { AB: 3, H: 1 }, defense: { PO: 4, A: 0, E: 0 } }
    }
  }
};

function start(options = {}) {
  const requests = [];
  const headersSeen = [];
  const hung = [];  // responses deliberately left open

  const server = http.createServer((req, res) => {
    const path = req.url;
    requests.push(path);
    headersSeen.push(req.headers);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    // The page under test is served from here too, so the browser has an
    // origin to run scripts from.
    if (path === '/' || path === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><meta charset="utf-8"><title>mock</title><body>ok</body>');
      return;
    }

    // Never answers, authenticated or not. Stands in for the stalls GameChanger
    // has during an incident, which is what the request timeouts exist to
    // survive.
    if (path === '/hang') {
      hung.push(res);
      return;
    }

    // Stands in for GameChanger's AWS WAF: without the challenge token every
    // API call is refused, which is what breaks their own web app too.
    if (options.requireWaf && !req.headers['x-aws-waf-token']) {
      res.writeHead(403, { 'Content-Type': 'text/html', 'x-amzn-waf-action': 'block' });
      res.end('<html><body>Request blocked</body></html>');
      return;
    }

    if (!req.headers['gc-token']) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing gc-token' }));
      return;
    }

    if (Object.prototype.hasOwnProperty.call(ROUTES, path)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ROUTES[path]));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        headersSeen,
        close: () => {
          hung.forEach((res) => { try { res.destroy(); } catch (e) { /* already gone */ } });
          return new Promise((done) => server.close(done));
        }
      });
    });
  });
}

module.exports = { start, ROUTES, TEAM };
