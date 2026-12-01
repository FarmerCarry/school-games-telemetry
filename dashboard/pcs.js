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
      var sec = ctx.section(view, 'pcs-intro', T.tabs.pcs, T.introPcs);
      ctx.note(sec, T.findPc);
      if (!ctx.failed(data.kpis) && data.kpis) {
        var fh = I.fleetHealth(data.kpis);
        if (data.kpis.perfDaily && data.kpis.perfDaily.length) {
          ctx.perfTrendCharts(sec, data.kpis.perfDaily, 'pcs-perf', { deploys: fh.deploys });
        }
        if (fh.builds && fh.builds.length) {
          renderDeploys(ctx, sec, fh.builds);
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
          return b.flags.length - a.flags.length || (a.smoothShare == null ? 2 : a.smoothShare) - (b.smoothShare == null ? 2 : b.smoothShare) || (b.errors || 0) - (a.errors || 0);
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
          h('td', { 'data-label': cols[1] }, tr, p.lastDay ? ctx.shortDay(p.lastDay) : '—');
          var smoothLvl = p.smoothShare != null && p.smoothShare < I.T.CHOPPY_SMOOTH ? (p.smoothShare < I.PERF_T.CRIT_SMOOTH ? 'crit' : 'warn') : null;
          var loadLvl = p.avgLoadMs != null && p.avgLoadMs >= I.T.SLOW_LOAD_MS ? (p.avgLoadMs >= I.PERF_T.CRIT_LOAD_MS ? 'crit' : 'warn') : null;
          var inputLvl = p.slowInputShare != null && p.slowInputShare >= I.T.SLOW_INPUT ? (p.slowInputShare >= I.PERF_T.CRIT_SLOW_INPUT ? 'crit' : 'warn') : null;
          var errLvl = (p.errors || 0) >= 3 ? ((p.errors || 0) >= 10 ? 'crit' : 'warn') : null;
          var cells = [
            [I.int(p.sessions), null], [ctx.minutesText(p.minutes || 0), null],
            [I.pct(p.smoothShare), smoothLvl], [ctx.secondsText(p.avgLoadMs), loadLvl],
            [I.pct(p.slowInputShare), inputLvl], [I.int(p.errors), errLvl]
          ];
          cells.forEach(function (cell, i) {
            var lvl = cell[1];
            var td = h('td', { class: 'num' + (lvl ? ' is-flagged is-' + (lvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[i + 2] }, tr);
            if (lvl) h('span', { class: 'flag-dot is-' + (lvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, td);
            if (i === 3 && p.p95LoadMs != null) td.title = T.p95LoadTip(ctx.secondsText(p.p95LoadMs));
            h('span', { dir: C.isNumeric(cell[0]) ? 'ltr' : null }, td, cell[0]);
            if (i === 3 && p.p95LoadMs != null) h('span', { class: 'cell-sub' }, td, T.p95LoadShort(ctx.secondsText(p.p95LoadMs)));
          });
          h('td', { dir: 'ltr', class: 'build', 'data-label': cols[8] }, tr, p.build ? p.build.slice(0, 7) : '—');
          var flags = h('td', { class: 'flags' }, tr);
          if (!p.flags.length) h('span', { class: 'flag-ok' }, flags, T.noProblem);
          p.flags.forEach(function (f) {
            var lvl = f === 'choppy' && smoothLvl === 'crit' ? 'crit' : 'warn';
            ctx.flagChip(flags, T.pcFlag[f], lvl).title = T.pcFlagHint[f];
          });
        });
        var foot = h('div', { class: 'card-foot' }, box);
        ctx.moreButton(foot, 'pcs-rows', sorted.length, T.showAllPcs, 20);
        var flagged = pcs.filter(function (p) { return p.flags.length; }).length;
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
      });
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
            if (d.p95LoadMs != null) tipRows.push({ value: T.p95LoadShort(ctx.secondsText(d.p95LoadMs)) });
            tipRows.push({ value: I.pct(d.slowInput), label: T.inputDelay }, { value: ctx.t().nSessions(d.sessions) });
            return { label: I.deviceLabel(dim, d.value, ctx.lang()), value: d.smooth || 0, valueText: I.pct(d.smooth),
              tip: { title: T.dims[dim] + ': ' + I.deviceLabel(dim, d.value, ctx.lang()), rows: tipRows } };
          }) });
      });
    });
    C.table(c.table, T.byType, [{ label: T.pcType }, { label: '' }, { label: T.playSessions, num: true }, { label: T.smooth, num: true },
      { label: T.loadTime, num: true }, { label: T.inputDelay, num: true }], typeRows);
  }

  var DEPLOY_ICON = {
    improved: 'M12 19V5m0 0-5 5m5-5 5 5',
    steady: 'M5 12h14',
    regressed: 'M12 5v14m0 0-5-5m5 5 5-5',
    baseline: 'M7 12h10'
  };
  // Compact Recent Deploys Quality Gate card: performance and Portal Web Vitals per build with delta vs prior build.
  function renderDeploys(ctx, parent, builds) {
    var T = ctx.t(), h = ctx.h, I = ctx.I, C = ctx.C;
    var c = ctx.card(parent, 'deploys-card', T.deploysTitle, T.deploysSub, false);
    c.root.classList.add('deploys-card');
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
    builds.forEach(function (b) {
      var tr = h('tr', { 'data-build': b.build, 'data-status': b.status }, body);
      var th = h('th', { scope: 'row' }, tr);
      h('span', { dir: 'ltr', class: 'build-hash', title: b.build }, th, b.shortBuild);
      if (b.sessions < 5) { th.appendChild(document.createTextNode(' ')); ctx.sampleChip(th, T.lowSample, true); }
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
      var smoothLvl = b.smoothShare != null && b.smoothShare < I.T.CHOPPY_SMOOTH
        ? (b.smoothShare < I.PERF_T.CRIT_SMOOTH ? 'crit' : 'warn') : null;
      var tdSmooth = h('td', { class: 'num' + (smoothLvl ? ' is-flagged is-' + (smoothLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[2] }, tr);
      if (smoothLvl) h('span', { class: 'flag-dot is-' + (smoothLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdSmooth);
      var smoothText = I.pct(b.smoothShare);
      h('span', { dir: C.isNumeric(smoothText) ? 'ltr' : null }, tdSmooth, smoothText);
      if (b.smoothDelta != null) {
        var spp = Math.round(b.smoothDelta * 100);
        if (Math.abs(spp) >= 1) {
          addDelta(tdSmooth, T.deployDeltaSmooth(spp), spp > 0 ? 'is-good' : spp <= -5 ? 'is-crit' : 'is-warn');
        }
      }

      // Load time + p95 + delta vs prior build.
      var loadLvl = b.avgLoadMs != null && b.avgLoadMs >= I.T.SLOW_LOAD_MS
        ? (b.avgLoadMs >= I.PERF_T.CRIT_LOAD_MS ? 'crit' : 'warn') : null;
      var tdLoad = h('td', { class: 'num' + (loadLvl ? ' is-flagged is-' + (loadLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[3] }, tr);
      if (loadLvl) h('span', { class: 'flag-dot is-' + (loadLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdLoad);
      if (b.p95LoadMs != null) tdLoad.title = T.p95LoadTip(ctx.secondsText(b.p95LoadMs));
      var loadText = ctx.secondsText(b.avgLoadMs);
      h('span', { dir: C.isNumeric(loadText) ? 'ltr' : null }, tdLoad, loadText);
      if (b.loadDeltaMs != null && Math.abs(b.loadDeltaMs) >= 100) {
        addDelta(tdLoad, T.deployDeltaSec(b.loadDeltaMs / 1000), b.loadDeltaMs < 0 ? 'is-good' : b.loadDeltaMs >= 400 ? 'is-crit' : 'is-warn');
      }
      if (b.p95LoadMs != null) h('span', { class: 'cell-sub' }, tdLoad, T.p95LoadShort(ctx.secondsText(b.p95LoadMs)));

      // Error rate + count.
      var failLvl = b.opens >= I.T.FAIL_MIN_OPENS && b.failRate != null && b.failRate >= I.T.FAIL_RATE
        ? (b.failRate >= I.PERF_T.CRIT_FAIL_RATE ? 'crit' : 'warn') : null;
      var tdFail = h('td', { class: 'num' + (failLvl ? ' is-flagged is-' + (failLvl === 'crit' ? 'critical' : 'warn') : ''), 'data-label': cols[4] }, tr);
      if (failLvl) h('span', { class: 'flag-dot is-' + (failLvl === 'crit' ? 'critical' : 'warn'), 'aria-hidden': 'true' }, tdFail);
      var failText = I.pct(b.failRate);
      h('span', { dir: C.isNumeric(failText) ? 'ltr' : null }, tdFail, failText);
      if (b.errors > 0) h('span', { class: 'cell-sub' }, tdFail, I.int(b.errors));

      // Portal LCP / INP + delta vs prior build.
      var tdCwv = h('td', { class: 'num', 'data-label': cols[5] }, tr);
      if (b.avgLcpMs != null || b.inpGoodShare != null) {
        var lcpText = ctx.secondsText(b.avgLcpMs);
        h('span', { dir: C.isNumeric(lcpText) ? 'ltr' : null }, tdCwv, lcpText);
        if (b.lcpDeltaMs != null && Math.abs(b.lcpDeltaMs) >= 100) {
          addDelta(tdCwv, T.deployDeltaSec(b.lcpDeltaMs / 1000), b.lcpDeltaMs < 0 ? 'is-good' : b.lcpDeltaMs >= 500 ? 'is-crit' : 'is-warn');
        }
        var cwvParts = [];
        if (b.lcpGoodShare != null) cwvParts.push(T.deployLcpGood(I.pct(b.lcpGoodShare)));
        if (b.inpGoodShare != null) cwvParts.push(T.deployInpGood(I.pct(b.inpGoodShare)));
        if (cwvParts.length) h('span', { class: 'cell-sub' }, tdCwv, cwvParts.join(' · '));
      } else {
        h('span', { class: 'muted' }, tdCwv, '—');
      }

      // Status pill (icon + label, never colour alone).
      var tdStatus = h('td', { class: 'deploy-status-cell', 'data-label': cols[6] }, tr);
      var pill = h('span', { class: 'deploy-status is-' + b.status }, tdStatus);
      var svg = C.s('svg', { viewBox: '0 0 24 24', class: 'deploy-status-icon', 'aria-hidden': 'true' }, pill);
      C.s('path', { d: DEPLOY_ICON[b.status] || DEPLOY_ICON.baseline }, svg);
      h('span', null, pill, T.deployStatus[b.status] || T.deployStatus.baseline);
    });
  }
}());
