# gc-extract

Pull every player stat line your GameChanger account can see, filter it by team,
season and individual games, and export it to Excel, CSV or plaintext.

`gc-extract.html` is a single self-contained file — no install, no server, no
dependencies. Open it in a browser and it works offline.

## How it works, and why it takes two steps

GameChanger has no public API. Their apps talk to a private one at
`api.team-manager.gc.com`, and your browser will not let a page loaded from
anywhere else call it — that is cross-origin request blocking, and it is the
browser protecting your session, not something to work around.

So the fetching happens where your login already works:

1. **Capture** — a snippet you paste into the browser console on the
   GameChanger tab crawls your teams, seasons, rosters and box scores, and
   saves the result as a JSON file.
2. **Extract** — `gc-extract.html` reads that file locally and does the
   filtering, previewing and exporting.

Nothing is uploaded anywhere. The snippet talks only to GameChanger, and the
page talks to nothing at all.

## Using it

1. Open `gc-extract.html` in your browser.
2. Sign in at `web.gc.com` in another tab.
3. Click **Copy capture snippet** in the page.
4. On the GameChanger tab press <kbd>F12</kbd> (<kbd>⌥⌘I</kbd> on a Mac), open
   the **Console**, paste, and press Enter.
5. It downloads `gamechanger-capture-<date>.json`.
6. Drag that file onto `gc-extract.html`.

Then pick a team, a season, and which games to include, and export.

`gc-capture.bookmarklet.txt` holds the same snippet as a bookmarklet if you
would rather save it as a bookmark and click it than paste each time.

### If web.gc.com sits on a loading spinner

The capture does not need the app's interface — it talks to the API directly —
so **try the snippet on the stuck tab first.** It often works while the spinner
is still going.

If that fails, the diagnostic below tells you which of these it is:

| What the report says | What it means |
|---|---|
| `tokenFound: false` | Not signed in on that tab. Go to `web.gc.com/login`. |
| `wafToken: "absent"` | The AWS WAF challenge token could not be minted — see below. |
| `status: 403` + `x-amzn-waf-action` | The firewall refused the request, not a wrong URL. |
| `status: 401` | Right endpoint, rejected session. Sign out and back in. |
| `status: "timeout"` | GameChanger is stalling. Not your account; try later. |
| `status: 0` everywhere | Blocked before a response could be read: host unreachable, or an extension blocking it. |
| all `404` | Host is reachable but the paths have moved. |
| `serviceWorkers: 1` or more | Stale cached build. Run `__gcUnstick()`, which clears the service worker and cache for the origin and reloads. It does not touch `localStorage`, so you stay signed in. |

**AWS WAF.** GameChanger runs behind AWS WAF, which issues a challenge token
that every API call must carry — as an `x-aws-waf-token` header cross-origin, or
an `aws-waf-token` cookie same-origin. If that token cannot be minted, *every*
request fails, including the ones the web app itself is waiting on. That
presents as a spinner that never finishes. Both the capture script and the
diagnostic obtain the token via `AwsWafIntegration.getToken()` when the site has
loaded it, falling back to the cookie.

Ad blockers and strict privacy modes block both the API calls and the WAF
challenge, so a private window with extensions disabled is worth ruling out.
GameChanger also has recurring platform incidents, so an outage is possible.

### Finding the real endpoints when nothing answers

`watch()` records the requests the app itself makes — **including the failing
ones**, which is the point when the app is broken:

```js
__gcExtract.watch()   // then reload the page and let it try to load
__gcExtract.stop()    // prints "<status>  <url>", successful routes first
```

That reveals the real API host and paths even when every request is being
refused.

### If the capture comes back empty

The snippet does not hardcode a single set of endpoints — it tries a list of
known paths and keeps whichever answers. If GameChanger has moved things since,
teach it the real ones from the app's own traffic:

```js
__gcExtract.watch()   // then click through a team, a season and one box score
__gcExtract.stop()    // prints the endpoints it saw
__gcExtract.run()     // crawls using those
```

### Reporting which endpoints your account uses

`gc-diagnose.js` (also behind **Copy diagnostic snippet** in the page) probes
every candidate route and prints which ones answer, plus the shape of each
response:

```json
{
  "apiBase": "https://api.team-manager.gc.com",
  "authHeader": "gc-token",
  "summary": ["teams: /users/{userId}/teams", "gameStats: /events/{gameId}/stats"],
  "routes": {
    "gameStats": [{
      "route": "/events/{gameId}/stats",
      "status": 200,
      "shape": { "players": { "<id>": { "offense": { "AB": "number", "H": "number" } } } }
    }]
  }
}
```

It reports structure only. Every value is replaced by its type before the report
is built, and any key that reads as an identifier rather than a field name is
collapsed to `<id>`, so no names, stats, emails or team details appear in it. It
prints to the console first so you can read it before sharing it. That output is
enough to correct the route lists in `src/capture.js` without seeing anyone's
data.

## What you get

| Format    | Contents                                                              |
|-----------|-----------------------------------------------------------------------|
| **Excel** | One sheet per stat category, plus a summary sheet recording the team, season, games included and how the numbers were derived |
| **CSV**   | The category currently on screen                                      |
| **Text**  | Every category as fixed-width tables, ready to paste into an email     |

### Season totals vs. filtered games

When every game is selected, the page shows GameChanger's own season totals —
their numbers, unmodified. As soon as you deselect a game it switches to
rebuilding the totals from the individual box scores: counting stats are summed,
and rate stats (`AVG`, `OBP`, `SLG`, `OPS`, `ERA`, `WHIP`, `FPCT`, …) are
recomputed from those sums rather than averaged, which is the only way a
filtered subset reads correctly. Innings pitched are added in thirds, so
`2.1 + 1.2` is `4.0`, not `3.3`.

Categories are handled independently: if your account reports season totals for
batting but not pitching, batting uses the reported totals and pitching is
computed. The export's summary sheet says which applied.

`ERA` is scaled to 9 innings. If your league uses a different regulation
length, change `ERA_INNINGS` in `src/normalize.js` and rebuild.

## Development

```
node build.js       # inline src/* into gc-extract.html
node test/smoke.js  # normalizer and exporters, in Node
node test/ui.js     # drives the built page in Chromium (needs `npm i playwright`)
node test/live.js   # runs the capture script against a stand-in API server
node test/waf.js    # AWS WAF challenge, token discovery, watch() recording
```

Edit files under `src/`, never `gc-extract.html` — it is generated.

| File                | Purpose                                                    |
|---------------------|------------------------------------------------------------|
| `src/capture.js`    | Runs on the GameChanger tab: endpoint discovery and crawling |
| `src/diagnose.js`   | Reports which routes answer, and their shapes, with values redacted |
| `src/normalize.js`  | Turns captured payloads into flat stat rows; aggregation     |
| `src/export.js`     | XLSX (hand-rolled ZIP + OOXML), CSV, plaintext writers        |
| `src/app.js`        | Filtering, preview, export wiring                             |
| `src/index.html`    | Page shell with inlining placeholders                         |

The normalizer does not match on an exact schema. It walks a payload looking for
something that identifies a player and numbers attached to it, which is what
lets one code path handle stats keyed by player id, stats as arrays of records,
and stat groups nested at varying depths. Unrecognised stats are passed through
as columns rather than dropped, so this keeps working when GameChanger adds one.

Because the real API is unreachable from CI, `test/live.js` stands up a mock
that mimics its shapes — including resources that 404 on the first candidate
path — and runs the actual capture script against it in a browser. That is what
covers endpoint discovery, the fallback chain, auth headers and route caching.

## Caveats

- **The route lists are reconstructed, not verified against a live account.**
  They were never confirmed against GameChanger's real API, because the network
  it lives on was unreachable from the machine this was built on. The discovery
  list, `watch()` mode and the diagnostic all exist to absorb that; if the first
  capture comes back empty, that is the most likely reason.
- The capture depends on an undocumented API that its owners can change without
  notice. A large enough change will need the route lists in `src/capture.js`
  updated.
- GameChanger's AWS WAF can refuse requests regardless of how correct the
  endpoints are. Nothing here defeats a firewall — it just sends the challenge
  token the site's own integration issues, the same way the web app does.
- The crawler runs one request at a time with a short pause. A season of box
  scores takes a minute or two. That is deliberate.
- It reads only what your own account can already see, and only through your own
  session.
- This is not affiliated with or endorsed by GameChanger or DICK'S Sporting
  Goods.
