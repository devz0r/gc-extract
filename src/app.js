/* gc-extract UI: filtering, preview and export. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    model: null,
    teamId: null,
    seasonId: 'all',
    category: null,
    selectedGames: {},   // gameId -> true
    perGame: false,      // one row per player per game instead of totals
    useSeasonTotals: true,
    sort: { column: null, dir: 1 },
    gameFilterText: ''
  };

  /* ------------------------------------------------------------- selectors */

  function team() {
    if (!state.model) return null;
    return state.model.teams.filter(function (t) { return t.id === state.teamId; })[0] || null;
  }

  function seasonGames() {
    var t = team();
    if (!t) return [];
    return t.games.filter(function (g) {
      return state.seasonId === 'all' || g.seasonId === state.seasonId;
    });
  }

  function selectedGameIds() {
    return seasonGames().filter(function (g) { return state.selectedGames[g.id]; })
      .map(function (g) { return g.id; });
  }

  function allGamesSelected() {
    var games = seasonGames();
    return games.length > 0 && games.every(function (g) { return state.selectedGames[g.id]; });
  }

  function categories() {
    var t = team();
    if (!t) return [];
    var seen = {};
    t.rows.forEach(function (r) { seen[r.category] = true; });
    var order = ['Batting', 'Pitching', 'Fielding', 'Catching', 'General'];
    var known = order.filter(function (c) { return seen[c]; });
    var extra = Object.keys(seen).filter(function (c) { return order.indexOf(c) < 0; }).sort();
    return known.concat(extra);
  }

  // Reported season totals do not necessarily cover every category — an account
  // may return batting totals but leave pitching to the box scores — so this is
  // asked per category rather than once for the whole team.
  function hasSeasonTotals(category) {
    var t = team();
    if (!t) return false;
    return t.rows.some(function (r) {
      return r.scope === 'season' &&
        (!category || r.category === category) &&
        (state.seasonId === 'all' || r.seasonId === state.seasonId || t.seasons.length <= 1);
    });
  }

  // Season totals straight from GameChanger are preferable, but they only
  // describe the whole season — as soon as games are filtered out, the numbers
  // have to be rebuilt from the individual box scores.
  function usingSeasonTotals(category) {
    return state.useSeasonTotals && !state.perGame &&
      hasSeasonTotals(category) && allGamesSelected();
  }

  /* ----------------------------------------------------------------- table */

  function buildTable(category) {
    var t = team();
    if (!t) return { headers: [], rows: [], stats: [] };

    var wanted = {};
    selectedGameIds().forEach(function (id) { wanted[id] = true; });

    var rows = t.rows.filter(function (r) { return r.category === category; });

    if (usingSeasonTotals(category)) {
      rows = rows.filter(function (r) {
        return r.scope === 'season' &&
          (state.seasonId === 'all' || r.seasonId === state.seasonId || t.seasons.length <= 1);
      });
    } else {
      rows = rows.filter(function (r) { return r.scope === 'game' && wanted[r.gameId]; });
    }

    if (state.perGame) return perGameTable(t, rows);

    var buckets = GCNormalize.aggregate(rows);
    var stats = GCNormalize.columnsFor(category, buckets);
    var headers = ['#', 'Player'].concat(stats);

    var body = buckets.map(function (b) {
      return [b.number || '', b.playerName].concat(stats.map(function (s) {
        return b.stats[s] == null ? '' : format(s, b.stats[s]);
      }));
    });

    return { headers: headers, rows: sortRows(headers, body), stats: stats };
  }

  function perGameTable(t, rows) {
    var gameById = {};
    t.games.forEach(function (g) { gameById[g.id] = g; });

    var stats = GCNormalize.columnsFor(rows.length ? rows[0].category : 'General',
      rows.map(function (r) { return { stats: r.stats }; }));
    var headers = ['Date', 'Game', '#', 'Player'].concat(stats);

    var body = rows.map(function (r) {
      var g = gameById[r.gameId] || {};
      return [g.dateLabel || '', g.label || r.gameId, r.number || '', r.playerName]
        .concat(stats.map(function (s) {
          return r.stats[s] == null ? '' : format(s, r.stats[s]);
        }));
    });

    return { headers: headers, rows: sortRows(headers, body), stats: stats };
  }

  // Averages read as ".333", counting stats as integers, everything else as-is.
  function format(stat, value) {
    if (typeof value !== 'number') return value;
    if (stat === 'IP') return value;
    if (GCNormalize.isRate(stat)) {
      if (stat === 'ERA' || stat === 'WHIP' || stat === 'K/BB' || stat === 'BB/K') {
        return Math.round(value * 100) / 100;
      }
      return Math.round(value * 1000) / 1000;
    }
    return Math.round(value * 1000) / 1000;
  }

  // Preview-only cosmetics. Exports keep the raw numbers so spreadsheets can
  // still sum and sort them.
  function displayValue(stat, value) {
    if (typeof value !== 'number' || !GCNormalize.isRate(stat)) return value;
    if (stat === 'ERA' || stat === 'WHIP' || stat === 'K/BB' || stat === 'BB/K') {
      return value.toFixed(2);
    }
    var text = Math.abs(value).toFixed(3);
    if (Math.abs(value) < 1) text = text.slice(1); // ".444", as a scoreboard shows it
    return (value < 0 ? '-' : '') + text;
  }

  function sortRows(headers, body) {
    var index = headers.indexOf(state.sort.column);
    if (index < 0) {
      var playerCol = headers.indexOf('Player');
      return body.slice().sort(function (a, b) {
        return String(a[playerCol]).localeCompare(String(b[playerCol]));
      });
    }
    var dir = state.sort.dir;
    return body.slice().sort(function (a, b) {
      var x = a[index], y = b[index];
      var nx = typeof x === 'number', ny = typeof y === 'number';
      if (nx && ny) return (x - y) * dir;
      if (nx) return -1 * dir;
      if (ny) return 1 * dir;
      return String(x).localeCompare(String(y)) * dir;
    });
  }

  /* --------------------------------------------------------------- rendering */

  function render() {
    var t = team();
    $('workspace').classList.toggle('hidden', !t);
    if (!t) return;

    renderSeasons(t);
    renderGames();
    renderCategories();
    renderOptions();
    renderPreview();
  }

  function renderSeasons(t) {
    var select = $('season');
    var previous = state.seasonId;
    select.innerHTML = '';
    var counts = {};
    t.games.forEach(function (g) { counts[g.seasonId] = (counts[g.seasonId] || 0) + 1; });

    var options = [{ id: 'all', name: 'All seasons' }].concat(t.seasons.map(function (s) {
      return { id: s.id, name: s.name + (counts[s.id] ? ' (' + counts[s.id] + ' games)' : '') };
    }));
    options.forEach(function (o) {
      var el = document.createElement('option');
      el.value = o.id;
      el.textContent = o.name;
      select.appendChild(el);
    });
    select.value = options.some(function (o) { return o.id === previous; }) ? previous : 'all';
    state.seasonId = select.value;
  }

  function renderGames() {
    var container = $('games');
    var games = seasonGames();
    var filter = state.gameFilterText.toLowerCase();
    var visible = games.filter(function (g) {
      return !filter || (g.label + ' ' + g.dateLabel + ' ' + g.opponent).toLowerCase().indexOf(filter) >= 0;
    });

    container.innerHTML = '';
    if (!visible.length) {
      container.innerHTML = '<div class="empty">' +
        (games.length ? 'No games match that search.' : 'No games found for this season.') + '</div>';
    }

    visible.forEach(function (g) {
      var label = document.createElement('label');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !!state.selectedGames[g.id];
      box.addEventListener('change', function () {
        state.selectedGames[g.id] = box.checked;
        renderOptions();
        renderPreview();
        updateGameCount();
      });
      var date = document.createElement('span');
      date.className = 'date';
      date.textContent = g.dateLabel || '—';
      var name = document.createElement('span');
      name.textContent = g.opponent ? ('vs ' + g.opponent) : g.label;
      label.appendChild(box);
      label.appendChild(date);
      label.appendChild(name);
      container.appendChild(label);
    });

    updateGameCount();
  }

  function updateGameCount() {
    var total = seasonGames().length;
    var picked = selectedGameIds().length;
    $('gameCount').textContent = picked + ' of ' + total + ' game' + (total === 1 ? '' : 's') + ' selected';
  }

  function renderCategories() {
    var tabs = $('categories');
    var available = categories();
    if (available.indexOf(state.category) < 0) state.category = available[0] || null;
    tabs.innerHTML = '';
    available.forEach(function (category) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'small';
      button.textContent = category;
      button.setAttribute('aria-pressed', String(category === state.category));
      button.addEventListener('click', function () {
        state.category = category;
        state.sort = { column: null, dir: 1 };
        render();
      });
      tabs.appendChild(button);
    });
  }

  function renderOptions() {
    var available = hasSeasonTotals();
    $('useSeasonTotalsWrap').classList.toggle('hidden', !available);
    $('useSeasonTotals').checked = state.useSeasonTotals;
    $('useSeasonTotals').disabled = state.perGame || !allGamesSelected();
    $('perGame').checked = state.perGame;

    var reason = '';
    if (state.perGame) reason = 'Showing one row per player per game.';
    else if (usingSeasonTotals(state.category)) reason = "Using GameChanger's own season totals.";
    else if (available && !allGamesSelected()) reason = 'Games are filtered, so totals are recalculated from the selected box scores.';
    else reason = 'GameChanger reports no season totals for ' +
      (state.category || 'this category') + ', so they are calculated from the selected box scores.';
    $('modeNote').textContent = reason;
  }

  function renderPreview() {
    if (!state.category) {
      $('preview').innerHTML = '<p class="muted">No stats found in this capture.</p>';
      $('rowCount').textContent = '';
      return;
    }
    var table = buildTable(state.category);
    $('rowCount').textContent = table.rows.length + ' row' + (table.rows.length === 1 ? '' : 's');

    if (!table.rows.length) {
      $('preview').innerHTML = '<p class="muted">Nothing to show — select at least one game, ' +
        'or switch stat category.</p>';
      return;
    }

    var html = '<div class="table-wrap"><table><thead><tr>' +
      table.headers.map(function (h) {
        var arrow = state.sort.column === h ? (state.sort.dir > 0 ? ' ▲' : ' ▼') : '';
        return '<th data-col="' + escapeHtml(h) + '" title="' +
          escapeHtml(GCNormalize.LABELS[h] || h) + '">' + escapeHtml(h) + arrow + '</th>';
      }).join('') +
      '</tr></thead><tbody>' +
      table.rows.map(function (row) {
        return '<tr>' + row.map(function (cell, i) {
          if (cell === '' || cell == null) return '<td></td>';
          return '<td>' + escapeHtml(displayValue(table.headers[i], cell)) + '</td>';
        }).join('') + '</tr>';
      }).join('') +
      '</tbody></table></div>';

    $('preview').innerHTML = html;
    Array.prototype.forEach.call($('preview').querySelectorAll('th'), function (th) {
      th.addEventListener('click', function () {
        var column = th.getAttribute('data-col');
        if (state.sort.column === column) state.sort.dir *= -1;
        else state.sort = { column: column, dir: column === 'Player' || column === '#' ? 1 : -1 };
        renderPreview();
      });
    });
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------------------------------------------------------- exports */

  function describeFilters() {
    var t = team();
    var season = state.seasonId === 'all'
      ? 'All seasons'
      : (t.seasons.filter(function (s) { return s.id === state.seasonId; })[0] || {}).name || state.seasonId;
    var picked = selectedGameIds().length;
    var total = seasonGames().length;

    // The basis can differ per category, so say so rather than claiming one.
    var reported = categories().filter(function (c) { return usingSeasonTotals(c); }).length;
    var basis;
    if (state.perGame) basis = 'Per-game box scores';
    else if (!reported) basis = 'Recalculated from selected box scores';
    else if (reported === categories().length) basis = 'GameChanger season totals';
    else basis = 'GameChanger season totals where reported, otherwise recalculated from box scores';

    return {
      team: t.name,
      season: season,
      games: picked === total ? 'All ' + total + ' games' : picked + ' of ' + total + ' games',
      basis: basis,
      capturedAt: state.model.capturedAt || 'unknown'
    };
  }

  function baseFilename() {
    var t = team();
    var season = state.seasonId === 'all' ? 'all-seasons' : state.seasonId;
    return (t.name + '-' + season)
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  }

  function selectedGameList() {
    var picked = {};
    selectedGameIds().forEach(function (id) { picked[id] = true; });
    return seasonGames().filter(function (g) { return picked[g.id]; });
  }

  function exportXlsx() {
    var info = describeFilters();
    var sheets = [{
      name: 'Summary',
      rows: [['Field', 'Value'],
        ['Team', info.team], ['Season', info.season], ['Games', info.games],
        ['Stat basis', info.basis], ['Captured', info.capturedAt],
        ['Exported', new Date().toISOString()],
        [], ['Games included', '']]
        .concat(selectedGameList().map(function (g) {
          return [g.dateLabel || '', g.opponent ? 'vs ' + g.opponent : g.label];
        }))
    }];

    categories().forEach(function (category) {
      var previous = state.category;
      state.category = category;
      var table = buildTable(category);
      state.category = previous;
      if (table.rows.length) sheets.push({ name: category, rows: [table.headers].concat(table.rows) });
    });

    GCExport.download(GCExport.xlsx(sheets), baseFilename() + '.xlsx');
    setStatus('Exported ' + sheets.length + ' sheet(s) to Excel.');
  }

  function exportCsv() {
    var table = buildTable(state.category);
    var rows = [table.headers].concat(table.rows);
    GCExport.download(GCExport.csv(rows),
      baseFilename() + '-' + state.category.toLowerCase() + '.csv', 'text/csv;charset=utf-8');
    setStatus('Exported ' + state.category + ' as CSV.');
  }

  function exportText() {
    var info = describeFilters();
    var sections = categories().map(function (category) {
      var previous = state.category;
      state.category = category;
      var table = buildTable(category);
      state.category = previous;
      if (!table.rows.length) return null;
      return { title: info.team + ' — ' + category, rows: [table.headers].concat(table.rows) };
    }).filter(Boolean);

    if (sections.length) {
      sections[0].notes = ['Season: ' + info.season, 'Games: ' + info.games, 'Basis: ' + info.basis];
    }
    GCExport.download(GCExport.text(sections), baseFilename() + '.txt', 'text/plain;charset=utf-8');
    setStatus('Exported ' + sections.length + ' section(s) as plaintext.');
  }

  /* ------------------------------------------------------------ data loading */

  function loadBundle(bundle, source) {
    var model;
    try {
      model = GCNormalize.normalize(bundle);
    } catch (err) {
      setStatus(err.message, true);
      return;
    }
    if (!model.teams.length) {
      setStatus('That capture contains no teams.', true);
      return;
    }

    state.model = model;
    state.selectedGames = {};
    state.sort = { column: null, dir: 1 };

    var select = $('team');
    select.innerHTML = '';
    model.teams.forEach(function (t) {
      var option = document.createElement('option');
      option.value = t.id;
      option.textContent = t.name + (t.sport ? ' · ' + t.sport : '');
      select.appendChild(option);
    });
    select.value = model.teams[0].id;
    state.teamId = model.teams[0].id;
    selectAllGames(true);
    render();

    var statRows = model.teams.reduce(function (n, t) { return n + t.rows.length; }, 0);
    setStatus('Loaded ' + model.teams.length + ' team(s) and ' + statRows +
      ' stat line(s)' + (source ? ' from ' + source : '') + '.');
  }

  function selectAllGames(value) {
    seasonGames().forEach(function (g) { state.selectedGames[g.id] = value; });
  }

  function setStatus(message, isError) {
    var el = $('status');
    el.textContent = message;
    el.classList.toggle('error', !!isError);
  }

  function readFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        loadBundle(JSON.parse(reader.result), file.name);
      } catch (err) {
        setStatus('Could not parse that file as JSON.', true);
      }
    };
    reader.readAsText(file);
  }

  /* -------------------------------------------------------------- direct mode */

  function connectDirect() {
    var button = $('connect');
    button.disabled = true;
    setStatus('Contacting the GameChanger API…');

    window.__gcExtract.run({
      download: false,
      token: $('token').value.trim() || null,
      base: $('apiBase').value.trim() || null
    }).then(function (bundle) {
      loadBundle(bundle, 'the GameChanger API');
    }).catch(function (err) {
      setStatus('Direct connection failed: ' + (err && err.message || err) +
        ' — browsers block cross-origin API calls from this page, so the console ' +
        'method below is the reliable route.', true);
    }).then(function () {
      button.disabled = false;
    });
  }

  /* --------------------------------------------------------------------- init */

  function init() {
    $('file').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) readFile(e.target.files[0]);
    });

    document.addEventListener('dragover', function (e) { e.preventDefault(); });
    document.addEventListener('drop', function (e) {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]);
    });

    $('pasteLoad').addEventListener('click', function () {
      var text = $('pasteJson').value.trim();
      if (!text) { setStatus('Paste the capture JSON first.', true); return; }
      try {
        loadBundle(JSON.parse(text), 'pasted JSON');
      } catch (err) {
        setStatus('That is not valid JSON.', true);
      }
    });

    // Opening this page over file:// leaves the clipboard API unavailable in
    // some browsers, so a textarea fallback is always kept ready.
    function wireCopy(buttonId, sourceId, boxId, suffix, message) {
      $(buttonId).addEventListener('click', function () {
        var payload = document.getElementById(sourceId).textContent + (suffix || '');
        var fallback = function () {
          $(boxId).classList.remove('hidden');
          $(boxId).value = payload;
          $(boxId).select();
          setStatus('Clipboard blocked — the snippet is selected below, copy it manually.');
        };
        if (!navigator.clipboard) { fallback(); return; }
        navigator.clipboard.writeText(payload).then(function () {
          setStatus(message);
        }, fallback);
      });
    }

    wireCopy('copySnippet', 'capture-source', 'snippetBox', '\n__gcExtract.run();',
      'Snippet copied. Paste it into the console on web.gc.com.');
    wireCopy('copyDiagnose', 'diagnose-source', 'diagnoseBox', '',
      'Diagnostic copied. Paste it into the console on web.gc.com; it prints a report.');

    $('team').addEventListener('change', function (e) {
      state.teamId = e.target.value;
      state.selectedGames = {};
      state.seasonId = 'all';
      state.sort = { column: null, dir: 1 };
      renderSeasons(team());
      selectAllGames(true);
      render();
    });

    $('season').addEventListener('change', function (e) {
      state.seasonId = e.target.value;
      selectAllGames(true);
      render();
    });

    $('gameSearch').addEventListener('input', function (e) {
      state.gameFilterText = e.target.value;
      renderGames();
    });

    $('selectAll').addEventListener('click', function () {
      selectAllGames(true); renderGames(); renderOptions(); renderPreview();
    });
    $('selectNone').addEventListener('click', function () {
      selectAllGames(false); renderGames(); renderOptions(); renderPreview();
    });

    $('perGame').addEventListener('change', function (e) {
      state.perGame = e.target.checked;
      state.sort = { column: null, dir: 1 };
      renderOptions(); renderPreview();
    });
    $('useSeasonTotals').addEventListener('change', function (e) {
      state.useSeasonTotals = e.target.checked;
      renderOptions(); renderPreview();
    });

    $('exportXlsx').addEventListener('click', exportXlsx);
    $('exportCsv').addEventListener('click', exportCsv);
    $('exportText').addEventListener('click', exportText);
    $('connect').addEventListener('click', connectDirect);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
