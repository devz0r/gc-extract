/*
 * A capture bundle standing in for a real GameChanger account.
 *
 * The stat payloads deliberately use several different shapes, because the API
 * is undocumented and the season-totals and box-score endpoints have not always
 * agreed with each other:
 *   - g1: keyed by player id, stat groups at the top level
 *   - g2: an array of records that name their own player
 *   - g4: keyed by player id, groups nested under `stats`
 * The season totals equal the sum of g1, g2 and g4 so the two paths through the
 * app can be checked against each other.
 */
module.exports = {
  gcExtractVersion: 1,
  capturedAt: '2026-07-26T12:00:00.000Z',
  apiBase: 'https://api.team-manager.gc.com',
  user: { id: 'u1', first_name: 'Sam', last_name: 'Parker' },
  teams: [
    {
      id: 't1',
      team: { id: 't1', name: 'Riverside Wildcats', sport: 'Baseball' },
      seasons: [
        { id: 's1', name: 'Spring', year: 2026, start_date: '2026-03-01', end_date: '2026-06-30' }
      ],
      players: [
        { id: 'p1', player: { id: 'p1', first_name: 'Ann', last_name: 'Lee', number: '7', position: 'SS' } },
        { id: 'p2', first_name: 'Bo', last_name: 'Ruiz', number: '12', position: 'C' }
      ],
      games: [
        { id: 'g1', start: '2026-04-01T18:00:00Z', opponent_name: 'Bears' },
        { id: 'g2', start: '2026-04-08T18:00:00Z', opponent_name: 'Cubs' },
        { id: 'g4', start: '2026-04-15T18:00:00Z', opponent_name: 'Falcons' },
        { id: 'g3', start: '2025-05-02T18:00:00Z', opponent_name: 'Old Season' }
      ],
      seasonStats: {
        players: {
          p1: { stats: { offense: { AB: 9, H: 4, '2B': 1, BB: 1, RBI: 2, AVG: 0.444 } } },
          p2: { stats: { offense: { AB: 6, H: 2, AVG: 0.333 } } }
        }
      },
      gameStats: {
        g1: {
          players: {
            p1: {
              offense: { AB: 4, H: 2, '2B': 1, BB: 1, RBI: 2 },
              pitching: { IP: 2.1, ER: 1, H: 2, BB: 1, SO: 3 }
            },
            p2: { offense: { AB: 3, H: 1 }, defense: { PO: 2, A: 1, E: 1 } }
          }
        },
        g2: [
          { player_id: 'p1', offense: { AB: 3, H: 1, BB: 0 } },
          { player_id: 'p2', offense: { AB: 3, H: 1 }, defense: { PO: 4, A: 0, E: 0 } }
        ],
        g4: {
          players: {
            p1: { stats: { offense: { AB: 2, H: 1 }, pitching: { IP: 1.2, ER: 0, H: 1, BB: 0, SO: 2 } } }
          }
        }
      }
    },
    {
      id: 't2',
      team: { id: 't2', name: 'Northside Hawks', sport: 'Softball' },
      seasons: [],
      players: [{ id: 'p9', first_name: 'Cy', last_name: 'Novak', number: '3' }],
      games: [{ id: 'h1', start: '2026-05-04T17:00:00Z', opponent_name: 'Owls' }],
      seasonStats: null,
      gameStats: { h1: [{ player_id: 'p9', offense: { AB: 4, H: 3, HR: 1 } }] }
    }
  ]
};
