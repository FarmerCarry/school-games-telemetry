/*
 * The PCs tab (#/pcs): how the school PCs run the games. Data: GET /v1/admin/pcs (one
 * row per PC code that sends the new version) and /v1/admin/kpis (health per kind of
 * PC). A PC is named by the first 4 characters of its code; the teacher page on that
 * PC shows the whole code. Flags carry an icon and a label, never colour alone.
 */
(function () {
  'use strict';
  var tabs = window.SGTabs = window.SGTabs || {};

  tabs.pcs = {
    load: function (ctx) {
      return Promise.all([ctx.get('pcs', {}), ctx.part(ctx.get('kpis', {}))]).then(function (x) { return { pcs: x[0], kpis: x[1] }; });
    },
    render: function (ctx, view, data) {
      var T = ctx.t(), h = ctx.h, I = ctx.I, R = ctx.R, C = ctx.C;
      var pcs = R.pcRows(data.pcs);
      var rawByP = {};
      ((data.pcs && data.pcs.pcs) || []).forEach(function (rp) { if (rp && rp.p != null) rawByP[String(rp.p)] = rp; });
      // Enrich PC rows with hardware, sample counts, open p95, and unified cell/flag severities.
      pcs = pcs.map(function (p) {
        var raw = rawByP[p.p] || {};
        var frames = typeof raw.frames === 'number' && isFinite(raw.frames) ? raw.frames : null;
        var loads = typeof raw.loads === 'number' && isFinite(raw.loads) ? raw.loads : null;
        var inputs = typeof raw.inputs === 'number' && isFinite(raw.inputs) ? raw.inputs : null;
        var p95 = I.p95Load(p.loadBuckets, p.p95LoadMs, typeof raw.p95LoadOpen === 'boolean' ? raw.p95LoadOpen : undefined);
        var smoothShown = I.shownRate(p.smoothShare);
        var smoothLvl = smoothShown != null && (frames == null || frames >= 60) && smoothShown < I.T.CHOPPY_SMOOTH
          ? (smoothShown < I.PERF_T.CRIT_SMOOTH ? 'crit' : 'warn') : null;
        var loadLvl = p.avgLoadMs != null && (loads == null || loads >= I.T.SLOW_LOAD_MIN) && Math.round(p.avgLoadMs / 100) * 100 >= I.T.SLOW_LOAD_MS
          ? (p.avgLoadMs >= I.PERF_T.CRIT_LOAD_MS ? 'crit' : 'warn') : null;
        var inputShown = I.shownRate(p.slowInputShare);
        var inputLvl = inputShown != null && (inputs == null || inputs >= I.PERF_T.MIN_INPUTS) && inputShown >= I.T.SLOW_INPUT
          ? (inputShown >= I.PERF_T.CRIT_SLOW_INPUT ? 'crit' : 'warn') : null;
        var errLvl = (p.errors || 0) >= 3 ? ((p.errors || 0) >= 10 ? 'crit' : 'warn') : null;
        var allFlags = [], flagLevels = {};
        var addFlag = function (f, lvl) {
          if (allFlags.indexOf(f) >= 0) return;
          allFlags.push(f);
          flagLevels[f] = lvl || 'warn';
        };
        if (smoothLvl) addFlag('choppy', smoothLvl);
        if (loadLvl) addFlag('slowLoad', loadLvl);
        if (inputLvl) addFlag('slowInput', inputLvl);
        if (errLvl) addFlag('fails', errLvl);
        p.flags.forEach(function (f) {
          if (f === 'choppy' && !smoothLvl) return;
          addFlag(f, f === 'choppy' && smoothLvl === 'crit' ? 'crit' : 'warn');
        });
        var critCount = allFlags.filter(function (f) { return flagLevels[f] === 'crit'; }).length;
        return Object.assign({}, p, {
          cores: typeof raw.cores === 'number' && isFinite(raw.cores) ? raw.cores : null,
          mem: typeof raw.mem === 'number' && isFinite(raw.mem) ? raw.mem : null,
          screen: typeof raw.screen === 'number' && isFinite(raw.screen) ? raw.screen : null,
          frames: frames, loads: loads, inputs: inputs,
          p95LoadMs: p95.ms, p95LoadOpen: p95.open,
          smoothLvl: smoothLvl, loadLvl: loadLvl, inputLvl: inputLvl, errLvl: errLvl,
          allFlags: allFlags, flagLevels: flagLevels, critCount: critCount
        });
      });
      var sec = ctx.section(view, 'pcs-intro', T.tabs.pcs, T.introPcs);
      ctx.note(sec, T.findPc);
      if (!ctx.failed(data.kpis) && data.kpis) {
        var fh = I.fleetHealth(data.kpis);
        if (data.kpis.perfDaily && data.kpis.perfDaily.length) {
          ctx.perfTrendCharts(sec, data.kpis.perfDaily, 'pcs-perf', { deploys: fh.deploys, builds: fh.builds });
        }
        if ((fh.builds && fh.builds.length) || (fh.shadowBuilds && fh.shadowBuilds.length)) {
          renderDeploys(ctx, sec, fh.builds || [], fh.shadowBuilds || []);
        }
      }
      var tsec = ctx.section(view, 'pcs-table', T.pcsTable);
      var box = h('div', { class: 'card', id: 'pcs-card' }, tsec);
      if (!pcs.length) ctx.note(box, T.pcsNone);
      else {
        var tools = h('div', { class: 'pcs-tools' }, box);
        var by = ctx.choice(tools, 'pcsBy', [
          { value: 'flags', text: T.byFlags }, { value: 'smooth', text: T.bySmooth },
          { value: 'load', text: T.byLoad }, { value: 'errors', text: T.byFails },
          { value: 'minutes', text: T.byMinutes }
        ], 'flags', T.sortBy);
        var sorted = pcs.slice().sort(function (a, b) {
          if (by === 'smooth') return (a.smoothShare == null ? 2 : a.smoothShare) - (b.smoothShare == null ? 2 : b.smoothShare) || b.sessions - a.sessions;
          if (by === 'load') return (b.avgLoadMs == null ? -1 : b.avgLoadMs) - (a.avgLoadMs == null ? -1 : a.avgLoadMs) || b.sessions - a.sessions;
          if (by === 'errors') return (b.errors || 0) - (a.errors || 0) || b.sessions - a.sessions;
          if (by === 'minutes') return (b.minutes || 0) - (a.minutes || 0) || b.sessions - a.sessions;
          return b.critCount - a.critCount || b.allFlags.length - a.allFlags.length || (a.smoothShare == null ? 2 : a.smoothShare) - (b.smoothShare == null ? 2 : b.smoothShare) || (b.errors || 0) - (a.errors || 0);
        });
        var wrap = h('div', { class: 'table-wrap' }, box);
        var table = h('table', { class: 'data pcs' }, wrap);
        h('caption', { class: 'sr-only' }, table, T.pcsTable);
        var cols = [T.pcCol, T.lastSeen, T.playSessions, T.playTime, T.smooth, T.loadTime, T.inputDelay, T.fails, T.buildCol, T.lookAt];
        var hr = h('tr', null, h('thead', null, table));
        cols.forEach(function (label, i) { h('th', { scope: 'col', class: i >= 2 && i <= 7 ? 'num' : null }, hr, label); });
        var body = h('tbody', null, table);
        ctx.top('pcs-rows', sorted, 20).forEach(function (p) {
          var tr = h('tr', { 'data-pc': p.p }, body);
          var th = h('th', { scope: 'row' }, tr);
          h('span', { dir: 'ltr' }, th, p.label);
          if ((p.sessions || 0) < 5) { th.appendChild(document.createTextNode(' ')); ctx.sampleChip(th, T.lowSample, true); }
          var hw = [];
          if (p.cores != null && p.cores > 0) hw.push(I.deviceLabel('cores', p.cores, ctx.lang()));
          if (p.mem != null && p.mem > 0) hw.push(I.deviceLabel('memory', p.mem, ctx.lang()));
          if (p.screen != null && p.screen > 0) hw.push(I.deviceLabel('screen', p.screen, ctx.lang()));
          if (hw.length) h('span', { class: 'cell-sub' }, th, hw.join(' · '));
          h('td', { 'data-label': cols[1] }, tr, p.lastDay ? ctx.shortDay(p.lastDay) : '—');
          var p95Text = p.p95LoadMs != null ? ctx.p95LoadText(p.p95LoadMs, p.p95LoadOpen) : null;
          var loadTip = [p95Text ? T.p95LoadTip(p95Text) : '', p.loads ? T.nLoads(p.loads) : ''].filter(Boolean).join(' · ');
          var cells = [
            [I.int(p.sessions), null, ''],
            [ctx.minutesText(p.minutes || 0), null, ''],
            [I.pct(p.smoothShare), p.smoothLvl, p.frames ? T.nFrames(p.frames) : ''],
            [ctx.secondsText(p.avgLoadMs), p.loadLvl, loadTip],
            [I.pct(p.slowInputShare), p.inputLvl, p.inputs ? T.nInputs(p.inputs) : ''],
            [I.int(p.errors), p.errLvl, '']
          ];
          cells.forEach(function (cell, i) {
            var lvl = cell[1];
            var td = h('td', { class: 'num' + (lvl ? ' is-flagged is-' + (lvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[i + 2] }, tr);
            if (lvl) h('span', { class: 'flag-dot is-' + (lvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, td);
            if (cell[2]) td.title = cell[2];
            h('span', { dir: C.isNumeric(cell[0]) ? 'ltr' : null }, td, cell[0]);
            if (i === 3 && p95Text) h('span', { class: 'cell-sub' }, td, T.p95LoadShort(p95Text));
          });
          h('td', { dir: 'ltr', class: 'build', 'data-label': cols[8] }, tr, p.build ? p.build.slice(0, 7) : '—');
          var flags = h('td', { class: 'flags' }, tr);
          if (!p.allFlags.length) h('span', { class: 'flag-ok' }, flags, T.noProblem);
          p.allFlags.forEach(function (f) {
            var chipEl = ctx.flagChip(flags, T.pcFlag[f] || f, p.flagLevels[f]);
            if (T.pcFlagHint[f]) chipEl.title = T.pcFlagHint[f];
          });
        });
        var foot = h('div', { class: 'card-foot' }, box);
        ctx.moreButton(foot, 'pcs-rows', sorted.length, T.showAllPcs, 20);
        var flagged = pcs.filter(function (p) { return p.allFlags.length; }).length;
        ctx.note(foot, T.pcsFlagged(flagged, pcs.length));
      }

      // Play per PC, and health per kind of PC.
      var grid = h('div', { class: 'grid-2' }, view);
      var c = ctx.card(grid, 'pc-play', T.playPerPc, T.playPerPcSub, true);
      var list = pcs.slice().sort(function (a, b) { return b.minutes - a.minutes || b.sessions - a.sessions || (a.label < b.label ? -1 : 1); });
      var max = list.length ? list[0].minutes || 1 : 1;
      if (!list.length) ctx.note(c.chart, T.pcsNone);
      else ctx.draw(function () {
        if (c.chart.hidden) return;
        C.barList(c.chart, { name: T.playPerPc, rtl: ctx.rtl(), color: 'var(--s1)', max: max, rows: ctx.top('pc-play', list).map(function (p) {
          return { label: T.pcLabel(p.label), value: p.minutes, valueText: ctx.minutesText(p.minutes),
            tip: { title: T.pcLabel(p.label), rows: [{ value: ctx.minutesText(p.minutes), label: T.ofPlay }, { value: ctx.t().nSessions(p.sessions) }, { value: T.nDays(p.days) }] } };
        }) });
      }, c.chart);
      ctx.moreButton(c.foot, 'pc-play', list.length, T.showAllPcs);
      C.table(c.table, T.playPerPc, [{ label: T.pcCol }, { label: T.playTime, num: true }, { label: T.playSessions, num: true }, { label: T.daysPlayed, num: true }],
        list.map(function (p) { return [p.label, ctx.minutesText(p.minutes), I.int(p.sessions), I.int(p.days)]; }));
      byType(ctx, grid, data.kpis);
    }
  };

  // By PC type: smooth motion per processor, memory and screen bucket.
  function byType(ctx, parent, k) {
    var T = ctx.t(), C = ctx.C, I = ctx.I, h = ctx.h;
    var c = ctx.card(parent, 'type-card', T.byType, T.byTypeSub, true);
    if (ctx.failed(k)) { ctx.missing(c.chart, k); return; }
    var health = I.pcHealth(k);
    var panels = h('div', { class: 'multiples' }, c.chart);
    var typeRows = [];
    ['cores', 'memory', 'screen'].forEach(function (dim) {
      var p = h('div', { class: 'panel' }, panels);
      h('h4', { class: 'panel-title' }, h('div', { class: 'panel-head' }, p), T.dims[dim]);
      var items = health.devices[dim] || [];
      var host = h('div', { class: 'chart-host' }, p);
      items.forEach(function (d) {
        typeRows.push([T.dims[dim], I.deviceLabel(dim, d.value, ctx.lang()), I.int(d.sessions), I.pct(d.smooth), ctx.secondsText(d.loadMs), I.pct(d.slowInput)]);
      });
      if (!items.length) { ctx.note(host, T.noData); return; }
      ctx.draw(function () {
        if (c.chart.hidden) return;
        C.barList(host, { name: T.byType + ': ' + T.dims[dim], rtl: ctx.rtl(), color: 'var(--s1)', max: 1, track: true, sub: false,
          rows: items.map(function (d) {
            var tipRows = [
              { value: I.pct(d.smooth), label: T.smooth, color: 'var(--s1)', swatch: 'bar' },
              { value: ctx.secondsText(d.loadMs), label: T.loadTime }
            ];
            if (d.p95LoadMs != null) tipRows.push({ value: T.p95LoadShort(ctx.p95LoadText(d.p95LoadMs, d.p95LoadOpen)) });
            tipRows.push({ value: I.pct(d.slowInput), label: T.inputDelay }, { value: ctx.t().nSessions(d.sessions) });
            return { label: I.deviceLabel(dim, d.value, ctx.lang()), value: d.smooth || 0, valueText: I.pct(d.smooth),
              tip: { title: T.dims[dim] + ': ' + I.deviceLabel(dim, d.value, ctx.lang()), rows: tipRows } };
          }) });
      }, c.chart);
    });
    C.table(c.table, T.byType, [{ label: T.pcType }, { label: '' }, { label: T.playSessions, num: true }, { label: T.smooth, num: true },
      { label: T.loadTime, num: true }, { label: T.inputDelay, num: true }], typeRows);
  }

  var DEPLOY_ICON = {
    improved: 'M12 19V5m0 0-5 5m5-5 5 5',
    steady: 'M5 12h14',
    regressed: 'M12 5v14m0 0-5-5m5 5 5-5',
    low: 'M6 12h.01M12 12h.01M18 12h.01',
    shadow: 'M5 12h14',
    baseline: 'M7 12h10'
  };
  function epochDay(sec, tz) {
    try {
      var parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(sec * 1000));
      var by = {};
      parts.forEach(function (p) { by[p.type] = p.value; });
      if (by.year && by.month && by.day) return by.year + '-' + by.month + '-' + by.day;
    } catch (e) { /* fall back to UTC */ }
    return new Date(sec * 1000).toISOString().slice(0, 10);
  }
  function renderStatusPill(C, h, T, parent, status) {
    var pill = h('span', { class: 'deploy-status is-' + status }, parent);
    var svg = C.s('svg', { viewBox: '0 0 24 24', class: 'deploy-status-icon', 'aria-hidden': 'true' }, pill);
    C.s('path', { d: DEPLOY_ICON[status] || DEPLOY_ICON.baseline }, svg);
    h('span', null, pill, T.deployStatus[status] || T.deployStatus.baseline);
    return pill;
  }
  // Compact Recent Deploys Quality Gate card: performance, Portal Web Vitals, release provenance,
  // and on-demand inline per-game drilldown per build. Zero-open portal-only shadow builds are
  // surfaced separately in the card footer without poisoning deploy comparison deltas.
  function renderDeploys(ctx, parent, builds, shadowBuilds) {
    var T = ctx.t(), h = ctx.h, I = ctx.I, C = ctx.C;
    var c = ctx.card(parent, 'deploys-card', T.deploysTitle, T.deploysSub, false);
    c.root.classList.add('deploys-card');
    if (builds && builds.length) {
      var wrap = h('div', { class: 'table-wrap' }, c.chart);
      var table = h('table', { class: 'data deploys' }, wrap);
      h('caption', { class: 'sr-only' }, table, T.deploysTitle);
      var cols = [T.buildCol, T.playSessions, T.smooth, T.loadTime, T.errorRate, T.deploysCwvCol, T.deploysStatusCol];
      var hr = h('tr', null, h('thead', null, table));
      cols.forEach(function (label, i) { h('th', { scope: 'col', class: i >= 1 && i <= 5 ? 'num' : null }, hr, label); });
      var body = h('tbody', null, table);
      var addDelta = function (parentEl, text, cls) {
        h('span', { class: 'deploy-delta ' + cls }, parentEl, text);
      };
      var openBuild = ctx.state.choice.openBuild || '';
      var tz = ctx.state.clock && ctx.state.clock.tz;
      builds.forEach(function (b) {
        var isOpen = openBuild === b.build;
        var tr = h('tr', { class: 'is-clickable' + (isOpen ? ' is-open' : ''), 'data-build': b.build, 'data-status': b.status }, body);
        tr.addEventListener('click', function (e) {
          if (e.target && e.target.closest && e.target.closest('a, button')) return;
          var sel = window.getSelection && window.getSelection();
          if (sel && String(sel)) return;
          ctx.state.choice.openBuild = isOpen ? '' : b.build;
          ctx.renderView();
        });
        var th = h('th', { scope: 'row' }, tr);
        h('span', { dir: 'ltr', class: 'build-hash', title: b.build }, th, b.shortBuild);
        if (b.lowSample) { th.appendChild(document.createTextNode(' ')); ctx.sampleChip(th, T.lowSample, true); }
        var rel = b.release;
        if (rel && rel.title) {
          h('span', { class: 'release-title', title: rel.title }, th, rel.title);
        }
        var prMatch = rel && rel.prUrl ? /\/pull\/(\d+)/.exec(rel.prUrl) : null;
        var linkLabel = rel ? (rel.shortSha || (prMatch ? '#' + prMatch[1] : rel.url ? T.releaseCommit : '')) : '';
        if (rel && (linkLabel || rel.deployedAt || (rel.gamesAdded && rel.gamesAdded.length))) {
          var meta = h('span', { class: 'release-meta' }, th);
          if (linkLabel) {
            if (rel.url && rel.url.indexOf('https://github.com/') === 0) {
              h('a', { class: 'release-link', href: rel.url, target: '_blank', rel: 'noopener noreferrer', dir: 'ltr', title: rel.commitSha || rel.prUrl }, meta, linkLabel);
            } else {
              h('span', { dir: 'ltr', title: rel.commitSha }, meta, linkLabel);
            }
          }
          if (rel.deployedAt) {
            var depDay = epochDay(rel.deployedAt, tz);
            h('span', { title: ctx.longDay(depDay) }, meta, T.releaseDeployed(ctx.shortDay(depDay)));
          }
          if (rel.gamesAdded && rel.gamesAdded.length) {
            var addedNames = rel.gamesAdded.map(function (s) { return ctx.gameName(s); }).join(', ');
            h('span', { class: 'release-added', title: addedNames }, meta, T.releaseGamesAdded(rel.gamesAdded.length));
          }
        }
        if (b.firstDay) {
          var spanText = b.lastDay && b.lastDay !== b.firstDay
            ? T.range(ctx.shortDay(b.firstDay), ctx.shortDay(b.lastDay))
            : ctx.shortDay(b.firstDay);
          h('span', { class: 'cell-sub' }, th, spanText);
        }

        // Play sessions + opens.
        var tdSess = h('td', { class: 'num', 'data-label': cols[1] }, tr);
        h('span', { dir: 'ltr' }, tdSess, I.int(b.sessions));
        h('span', { class: 'cell-sub' }, tdSess, T.nOpens(b.opens));

        // Smooth motion + delta vs prior build.
        var smoothShown = I.shownRate(b.smoothShare);
        var smoothLvl = smoothShown != null && smoothShown < I.T.CHOPPY_SMOOTH
          ? (smoothShown < I.PERF_T.CRIT_SMOOTH ? 'crit' : 'warn') : null;
        var tdSmooth = h('td', { class: 'num' + (smoothLvl ? ' is-flagged is-' + (smoothLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[2] }, tr);
        if (smoothLvl) h('span', { class: 'flag-dot is-' + (smoothLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdSmooth);
        if (b.frames) tdSmooth.title = T.nFrames(b.frames);
        var smoothText = I.pct(b.smoothShare);
        h('span', { dir: C.isNumeric(smoothText) ? 'ltr' : null }, tdSmooth, smoothText);
        if (b.smoothDelta != null) {
          var spp = Math.round(b.smoothDelta * 100);
          if (Math.abs(spp) >= 1) {
            addDelta(tdSmooth, T.deployDeltaSmooth(spp), spp > 0 ? 'is-good' : spp <= -5 ? 'is-crit' : 'is-warn');
          }
        }

        // Load time + p95 + delta vs prior build.
        var loadLvl = b.avgLoadMs != null && Math.round(b.avgLoadMs / 100) * 100 >= I.T.SLOW_LOAD_MS
          ? (b.avgLoadMs >= I.PERF_T.CRIT_LOAD_MS ? 'crit' : 'warn') : null;
        var tdLoad = h('td', { class: 'num' + (loadLvl ? ' is-flagged is-' + (loadLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[3] }, tr);
        if (loadLvl) h('span', { class: 'flag-dot is-' + (loadLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdLoad);
        var p95Text = b.p95LoadMs != null ? ctx.p95LoadText(b.p95LoadMs, b.p95LoadOpen) : null;
        var loadTip = [p95Text ? T.p95LoadTip(p95Text) : '', b.loads ? T.nLoads(b.loads) : ''].filter(Boolean).join(' · ');
        if (loadTip) tdLoad.title = loadTip;
        var loadText = ctx.secondsText(b.avgLoadMs);
        h('span', { dir: C.isNumeric(loadText) ? 'ltr' : null }, tdLoad, loadText);
        if (b.loadDeltaMs != null && Math.abs(b.loadDeltaMs) >= 100) {
          addDelta(tdLoad, T.deployDeltaSec(b.loadDeltaMs / 1000), b.loadDeltaMs < 0 ? 'is-good' : b.loadDeltaMs >= 400 ? 'is-crit' : 'is-warn');
        }
        if (p95Text) h('span', { class: 'cell-sub' }, tdLoad, T.p95LoadShort(p95Text));

        // Error rate + delta + count (+ errorSub tooltip when known).
        var failShown = I.shownRate(b.failRate);
        var failLvl = b.opens >= I.T.FAIL_MIN_OPENS && failShown != null && failShown >= I.T.FAIL_RATE
          ? (failShown >= I.PERF_T.CRIT_FAIL_RATE ? 'crit' : 'warn') : null;
        var tdFail = h('td', { class: 'num' + (failLvl ? ' is-flagged is-' + (failLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[4] }, tr);
        if (failLvl) h('span', { class: 'flag-dot is-' + (failLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdFail);
        var failText = I.pct(b.failRate);
        h('span', { dir: C.isNumeric(failText) ? 'ltr' : null }, tdFail, failText);
        if (b.failDelta != null) {
          var fpp = Math.round(b.failDelta * 100);
          if (Math.abs(fpp) >= 1) {
            addDelta(tdFail, T.deployDeltaSmooth(fpp), fpp < 0 ? 'is-good' : fpp >= 2 ? 'is-crit' : 'is-warn');
          }
        }
        if (b.errors > 0) {
          h('span', { class: 'cell-sub' }, tdFail, I.int(b.errors));
          var es = b.errorSubs || {};
          var subParts = [];
          if (es.webgl > 0) subParts.push(I.int(es.webgl) + ' ' + T.errorSubCauses.webgl);
          if (es.script > 0) subParts.push(I.int(es.script) + ' ' + T.errorSubCauses.script);
          if (es.boot > 0) subParts.push(I.int(es.boot) + ' ' + T.errorSubCauses.boot);
          if (subParts.length) tdFail.title = subParts.join(' · ');
        }

        // Portal LCP / INP + delta vs prior build (prefer good-share delta when available so mean outliers don't paint red).
        var tdCwv = h('td', { class: 'num', 'data-label': cols[5] }, tr);
        if (b.avgLcpMs != null || b.inpGoodShare != null || b.avgFcpMs != null) {
          var lcpText = ctx.secondsText(b.avgLcpMs);
          h('span', { dir: C.isNumeric(lcpText) ? 'ltr' : null }, tdCwv, lcpText);
          if (b.lcpGoodDelta != null) {
            var lpp = Math.round(b.lcpGoodDelta * 100);
            if (Math.abs(lpp) >= 1) {
              addDelta(tdCwv, T.deployDeltaSmooth(lpp), lpp > 0 ? 'is-good' : lpp <= -5 ? 'is-crit' : 'is-warn');
            }
          } else if (b.lcpDeltaMs != null && Math.abs(b.lcpDeltaMs) >= 100) {
            addDelta(tdCwv, T.deployDeltaSec(b.lcpDeltaMs / 1000), b.lcpDeltaMs < 0 ? 'is-good' : b.lcpDeltaMs >= 500 ? 'is-crit' : 'is-warn');
          }
          var cwvParts = [];
          if (b.lcpGoodShare != null) cwvParts.push(T.deployLcpGood(I.pct(b.lcpGoodShare)));
          if (b.inpGoodShare != null) cwvParts.push(T.deployInpGood(I.pct(b.inpGoodShare)));
          if (!cwvParts.length && b.avgLcpMs == null && b.avgFcpMs != null) {
            cwvParts.push(T.cwvMetrics.fcp + ': ' + ctx.secondsText(b.avgFcpMs));
          }
          if (cwvParts.length) h('span', { class: 'cell-sub' }, tdCwv, cwvParts.join(' · '));
          var cwvTip = [];
          if (b.lcpSamples) cwvTip.push(T.cwvMetrics.lcp + ': ' + T.cwvSamples(b.lcpSamples));
          if (b.inpSamples) cwvTip.push(T.cwvMetrics.inp + ': ' + T.cwvSamples(b.inpSamples));
          if (b.avgFcpMs != null) cwvTip.push(T.cwvMetrics.fcp + ': ' + ctx.secondsText(b.avgFcpMs) + (b.fcpSamples ? ' (' + T.cwvSamples(b.fcpSamples) + ')' : ''));
          if (cwvTip.length) tdCwv.title = cwvTip.join(' · ');
        } else {
          h('span', { class: 'muted' }, tdCwv, '—');
        }

        // Status pill (icon + label, never colour alone) + per-game drilldown toggle.
        var tdStatus = h('td', { class: 'deploy-status-cell', 'data-label': cols[6] }, tr);
        var sWrap = h('div', { class: 'deploy-status-wrap' }, tdStatus);
        renderStatusPill(C, h, T, sWrap, b.status);
        var btn = h('button', {
          type: 'button', class: 'btn-link deploy-drill-btn',
          'aria-expanded': String(isOpen), 'data-focus': 'drill:' + b.shortBuild
        }, sWrap, isOpen ? T.deployCollapse : T.deployExpand);
        btn.addEventListener('click', function () {
          ctx.state.choice.openBuild = isOpen ? '' : b.build;
          ctx.renderView();
        });

        if (isOpen) {
          var dRow = h('tr', { class: 'deploy-drill-row', 'data-drill-build': b.build }, body);
          var dCell = h('td', { colspan: '7' }, dRow);
          var dBox = h('div', { class: 'deploy-drill-box' }, dCell);
          ctx.note(dBox, T.deployDrillLoading);
          ctx.getBuild(b.build, b.prevBuild).then(function (answer) {
            if (!dCell.isConnected) return;
            renderBuildDrilldown(ctx, dBox, b, answer);
          }, function (f) {
            if (!dCell.isConnected) return;
            dBox.textContent = '';
            if (f && f.kind === 'demoMissing') ctx.note(dBox, T.deployDrillDemoMissing);
            else ctx.note(dBox, ctx.failureText(f), 'field-error');
          });
        }
      });
    }
    if (shadowBuilds && shadowBuilds.length) {
      var listText = shadowBuilds.map(function (sb) {
        return '\u2066' + sb.shortBuild + '\u2069 (' + T.nSessions(sb.sessions) + ')';
      }).join(' · ');
      ctx.note(c.foot, T.shadowBuildsNote(listText));
    }
  }

  function renderBuildDrilldown(ctx, box, b, answer) {
    var T = ctx.t(), h = ctx.h, I = ctx.I, C = ctx.C;
    box.textContent = '';
    var diff = I.buildGameDiffs(answer);
    var head = h('div', { class: 'deploy-drill-head' }, box);
    var drillTitle = T.deployDrillTitle(b.shortBuild, diff.compare ? diff.compare.slice(0, 7) : null);
    h('h4', { class: 'deploy-drill-title' }, head, drillTitle);
    if (diff.rows.length) {
      h('p', { class: 'deploy-drill-summary' }, head, diff.compare
        ? T.deployDrillSummary(diff.regressedCount, diff.improvedCount, diff.rows.length)
        : T.nGames(diff.rows.length));
    }
    if (!diff.rows.length) { ctx.note(box, T.deployDrillNone); return; }
    var dCols = [T.game, T.opens, T.smooth, T.loadTime, T.errorRate, T.deploysStatusCol];
    var wrap = h('div', { class: 'table-wrap' }, box);
    var table = h('table', { class: 'data drill-table' }, wrap);
    h('caption', { class: 'sr-only' }, table, drillTitle);
    var hr = h('tr', null, h('thead', null, table));
    dCols.forEach(function (label, i) { h('th', { scope: 'col', class: i >= 1 && i <= 4 ? 'num' : null }, hr, label); });
    var tbody = h('tbody', null, table);
    var addDelta = function (parentEl, text, cls) { h('span', { class: 'deploy-delta ' + cls }, parentEl, text); };
    var expandKey = 'drill:' + b.build;
    ctx.top(expandKey, diff.rows, 10).forEach(function (g) {
      var tr = h('tr', { 'data-slug': g.slug, 'data-status': g.status }, tbody);
      var th = h('th', { scope: 'row' }, tr);
      ctx.link(th, '#/game/' + encodeURIComponent(g.slug), ctx.gameName(g.slug), 'game-link');

      var tdOpens = h('td', { class: 'num', 'data-label': dCols[1] }, tr);
      h('span', { dir: 'ltr' }, tdOpens, I.int(g.opens));

      var tdSmooth = h('td', { class: 'num', 'data-label': dCols[2] }, tr);
      if (g.frames) tdSmooth.title = T.nFrames(g.frames);
      var smTxt = I.pct(g.smoothShare);
      h('span', { dir: C.isNumeric(smTxt) ? 'ltr' : null }, tdSmooth, smTxt);
      if (g.smoothDelta != null) {
        var spp = Math.round(g.smoothDelta * 100);
        if (Math.abs(spp) >= 1) addDelta(tdSmooth, T.deployDeltaSmooth(spp), spp > 0 ? 'is-good' : spp <= -5 ? 'is-crit' : 'is-warn');
      }

      var tdLoad = h('td', { class: 'num', 'data-label': dCols[3] }, tr);
      var p95Txt = g.p95LoadMs != null ? ctx.p95LoadText(g.p95LoadMs, g.p95LoadOpen) : null;
      var lTip = [p95Txt ? T.p95LoadTip(p95Txt) : '', g.loads ? T.nLoads(g.loads) : ''].filter(Boolean).join(' · ');
      if (lTip) tdLoad.title = lTip;
      var lTxt = ctx.secondsText(g.avgLoadMs);
      h('span', { dir: C.isNumeric(lTxt) ? 'ltr' : null }, tdLoad, lTxt);
      if (g.loadDeltaMs != null && Math.abs(g.loadDeltaMs) >= 100) {
        addDelta(tdLoad, T.deployDeltaSec(g.loadDeltaMs / 1000), g.loadDeltaMs < 0 ? 'is-good' : g.loadDeltaMs >= 400 ? 'is-crit' : 'is-warn');
      }
      if (p95Txt) h('span', { class: 'cell-sub' }, tdLoad, T.p95LoadShort(p95Txt));

      var tdFail = h('td', { class: 'num', 'data-label': dCols[4] }, tr);
      var fTxt = I.pct(g.failRate);
      h('span', { dir: C.isNumeric(fTxt) ? 'ltr' : null }, tdFail, fTxt);
      if (g.failDelta != null) {
        var fpp = Math.round(g.failDelta * 100);
        if (Math.abs(fpp) >= 1) addDelta(tdFail, T.deployDeltaSmooth(fpp), fpp < 0 ? 'is-good' : fpp >= 2 ? 'is-crit' : 'is-warn');
      }
      if (g.fails > 0) ctx.errorChips(tdFail, g.errors, g.errorSubs);

      var tdSt = h('td', { class: 'deploy-status-cell', 'data-label': dCols[5] }, tr);
      renderStatusPill(C, h, T, tdSt, g.status);
    });
    if (diff.rows.length > 10) {
      var foot = h('div', { class: 'card-foot' }, box);
      ctx.moreButton(foot, expandKey, diff.rows.length, T.deployDrillShowAll, 10);
    }
  }
}());
