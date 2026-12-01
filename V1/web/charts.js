// Minimal dependency-free SVG charts (line chart with min–max band, bar/histogram chart).
// Colours come from CSS custom properties so light/dark themes work and charts re-render on change.
(function (global) {
  const registry = new Set();
  const cv = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function fmtTime(ns) {
    if (ns === 0) return '0';
    if (!isFinite(ns)) return '–';
    const a = Math.abs(ns);
    let v, u;
    if (a < 1e3) { v = ns; u = 'ns'; }
    else if (a < 1e6) { v = ns / 1e3; u = 'µs'; }
    else if (a < 1e9) { v = ns / 1e6; u = 'ms'; }
    else { v = ns / 1e9; u = 's'; }
    const av = Math.abs(v);
    return (av >= 100 ? v.toFixed(0) : av >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + u;
  }
  function fmtNum(v) {
    if (!isFinite(v)) return '–';
    return Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : String(+v.toPrecision(4));
  }
  function niceStep(range, count) {
    const raw = range / count, p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
    return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
  }
  function niceTicks(lo, hi, count) {
    const step = niceStep(hi - lo, count), t = [];
    for (let v = Math.ceil(lo / step - 1e-9) * step; v <= hi + step * 1e-9; v += step) t.push(+v.toPrecision(12));
    return t;
  }

  function register(el, render) {
    el._render = render;
    if (!el._ro && 'ResizeObserver' in window) {
      let last = 0;
      el._ro = new ResizeObserver(() => {
        const w = el.clientWidth;
        if (w && Math.abs(w - last) > 1) { last = w; requestAnimationFrame(() => el._render && el._render()); }
      });
      el._ro.observe(el);
    }
    registry.add(el);
    render();
  }
  function redrawAll() {
    registry.forEach((el) => { if (!el.isConnected) registry.delete(el); else if (el._render) el._render(); });
  }

  const MARKERS = [
    (x, y, c, s) => `<circle cx="${x}" cy="${y}" r="4" fill="${c}" stroke="${s}" stroke-width="2"/>`,
    (x, y, c, s) => `<rect x="${x - 4}" y="${y - 4}" width="8" height="8" fill="${c}" stroke="${s}" stroke-width="2"/>`,
    (x, y, c, s) => `<path d="M${x} ${y - 5.5}L${x + 5.5} ${y}L${x} ${y + 5.5}L${x - 5.5} ${y}Z" fill="${c}" stroke="${s}" stroke-width="2"/>`,
  ];
  const swatch = (i, c) => {
    const shape = i % 3;
    const inner = shape === 0 ? `<circle cx="6" cy="6" r="4" fill="${c}"/>` : shape === 1 ? `<rect x="2" y="2" width="8" height="8" fill="${c}"/>` : `<path d="M6 0.5L11.5 6L6 11.5L0.5 6Z" fill="${c}"/>`;
    return `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">${inner}</svg>`;
  };

  // cfg: {series:[{name,color,dashed,points:[{x,y,lo,hi,std,n}]}], xLabel, yLabel, log, yFmt, xFmt, height}
  function lineChart(el, cfg) {
    register(el, () => {
      const series = cfg.series.map((s, i) => ({ ...s, i, color: cv('--series-' + (i + 1)) })).filter((s) => s.points.length);
      if (!series.length) { el.innerHTML = '<div class="empty">No data yet — press Run.</div>'; return; }
      const W = Math.max(300, Math.floor(el.clientWidth || 680)), H = cfg.height || 340;
      const multi = cfg.series.length > 1;
      const m = { l: 76, r: multi ? 96 : 24, t: 14, b: 54 };
      const pw = W - m.l - m.r, ph = H - m.t - m.b;
      const fy = cfg.yFmt || fmtTime, fx = cfg.xFmt || String;
      const ink2 = cv('--text-secondary'), ink3 = cv('--text-muted'), grid = cv('--grid'), surf = cv('--surface-1');

      const xsSet = new Set();
      series.forEach((s) => s.points.forEach((p) => xsSet.add(p.x)));
      const xs = [...xsSet].sort((a, b) => a - b);
      let x0 = xs[0], x1 = xs[xs.length - 1];
      if (x0 === x1) { x0 -= 1; x1 += 1; }
      const X = (v) => m.l + ((v - x0) / (x1 - x0)) * pw;

      const log = !!cfg.log;
      const all = [];
      series.forEach((s) => s.points.forEach((p) => { all.push(p.y); if (p.hi != null) all.push(p.hi); if (!log && p.lo != null) all.push(p.lo); }));
      let yticks, y0, y1, Y;
      if (log) {
        const pos = all.filter((v) => v > 0);
        const lo = Math.floor(Math.log10(Math.min(...pos))), hi = Math.max(Math.ceil(Math.log10(Math.max(...pos))), lo + 1);
        y0 = Math.pow(10, lo); y1 = Math.pow(10, hi);
        yticks = []; for (let e = lo; e <= hi; e++) yticks.push(Math.pow(10, e));
        Y = (v) => m.t + ph - ((Math.log10(Math.max(v, y0)) - lo) / (hi - lo)) * ph;
      } else {
        const mx = Math.max(...all) * 1.06 || 1, step = niceStep(mx, 5);
        y0 = 0; y1 = Math.ceil(mx / step) * step;
        yticks = []; for (let v = 0; v <= y1 + step * 1e-9; v += step) yticks.push(+v.toPrecision(12));
        Y = (v) => m.t + ph - ((v - y0) / (y1 - y0)) * ph;
      }

      let g = '';
      yticks.forEach((t) => {
        const y = Y(t);
        g += `<line x1="${m.l}" x2="${W - m.r}" y1="${y}" y2="${y}" stroke="${grid}" stroke-width="1"/>`;
        g += `<text x="${m.l - 8}" y="${y + 4}" text-anchor="end" fill="${ink3}" font-size="11">${esc(fy(t))}</text>`;
      });
      const xt = xs.length <= 18 ? xs : niceTicks(x0, x1, 10);
      xt.forEach((t) => {
        g += `<line x1="${X(t)}" x2="${X(t)}" y1="${m.t + ph}" y2="${m.t + ph + 4}" stroke="${ink3}"/>`;
        g += `<text x="${X(t)}" y="${m.t + ph + 18}" text-anchor="middle" fill="${ink3}" font-size="11">${esc(fx(t))}</text>`;
      });
      g += `<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ph}" y2="${m.t + ph}" stroke="${ink3}"/>`;
      if (cfg.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 8}" text-anchor="middle" fill="${ink2}" font-size="12">${esc(cfg.xLabel)}</text>`;
      if (cfg.yLabel) g += `<text transform="translate(14 ${m.t + ph / 2}) rotate(-90)" text-anchor="middle" fill="${ink2}" font-size="12">${esc(cfg.yLabel)}</text>`;

      let hasBand = false;
      const labels = [];
      series.forEach((s) => {
        const pts = s.points.filter((p) => !log || p.y > 0);
        if (!pts.length) return;
        if (pts.some((p) => p.lo != null && p.hi != null && p.hi > p.lo)) {
          hasBand = true;
          const top = pts.map((p) => `${X(p.x)},${Y(p.hi ?? p.y)}`);
          const bot = pts.slice().reverse().map((p) => `${X(p.x)},${Y(log && !(p.lo > 0) ? p.y : p.lo ?? p.y)}`);
          g += `<polygon points="${top.concat(bot).join(' ')}" fill="${s.color}" opacity="0.16"/>`;
        }
        g += `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" ${s.i % 2 ? 'stroke-dasharray="6 4"' : ''} points="${pts.map((p) => `${X(p.x)},${Y(p.y)}`).join(' ')}"/>`;
        pts.forEach((p) => { g += MARKERS[s.i % 3](X(p.x), Y(p.y), s.color, surf); });
        const last = pts[pts.length - 1];
        labels.push({ y: Y(last.y), name: s.name });
      });
      if (multi) {
        labels.sort((a, b) => a.y - b.y);
        for (let k = 1; k < labels.length; k++) if (labels[k].y - labels[k - 1].y < 15) labels[k].y = labels[k - 1].y + 15;
        labels.forEach((l) => { g += `<text x="${W - m.r + 8}" y="${l.y + 4}" fill="${ink2}" font-size="12">${esc(l.name)}</text>`; });
      }

      const legend = multi
        ? `<div class="legend">${series.map((s) => `<span>${swatch(s.i, s.color)} ${esc(s.name)}</span>`).join('')}${hasBand ? '<span class="legend-note">shaded band = mean ± σ over repetitions</span>' : ''}</div>`
        : hasBand ? '<div class="legend"><span class="legend-note">shaded band = mean ± σ over repetitions</span></div>' : '';

      el.innerHTML = `${legend}<div class="plot"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cfg.title || 'chart')}">${g}
        <line class="xhair" y1="${m.t}" y2="${m.t + ph}" stroke="${ink3}" stroke-dasharray="3 3" visibility="hidden"/>
        <rect class="hit" x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="transparent"/></svg><div class="tip" hidden></div></div>`;

      const svg = el.querySelector('svg'), tip = el.querySelector('.tip'), xh = el.querySelector('.xhair');
      const move = (e) => {
        const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) * W) / r.width;
        let best = xs[0];
        xs.forEach((v) => { if (Math.abs(X(v) - px) < Math.abs(X(best) - px)) best = v; });
        xh.setAttribute('x1', X(best)); xh.setAttribute('x2', X(best)); xh.setAttribute('visibility', 'visible');
        let h = `<b>${esc(cfg.xLabel ? cfg.xLabel + ' = ' : '')}${esc(fx(best))}</b>`;
        series.forEach((s) => {
          const p = s.points.find((q) => q.x === best);
          if (!p) return;
          h += `<div>${swatch(s.i, s.color)} ${esc(s.name)}: <b>${esc(fy(p.y))}</b>`;
          if (p.lo != null) h += ` <span class="muted">(min ${esc(fy(p.min ?? p.lo))} · max ${esc(fy(p.max ?? p.hi))}${p.std != null ? ' · σ ' + esc(fy(p.std)) : ''}${p.n ? ' · n=' + p.n : ''})</span>`;
          h += '</div>';
        });
        tip.innerHTML = h; tip.hidden = false;
        tip.style.left = Math.max(4, Math.min(X(best) + 14, W - tip.offsetWidth - 4)) + 'px';
        tip.style.top = m.t + 6 + 'px';
      };
      const leave = () => { tip.hidden = true; xh.setAttribute('visibility', 'hidden'); };
      el.querySelector('.hit').addEventListener('mousemove', move);
      el.querySelector('.hit').addEventListener('mouseleave', leave);
    });
  }

  // cfg: {values:[], x0, step, expected, xLabel, yLabel, tip:(i)=>html}
  function barChart(el, cfg) {
    register(el, () => {
      const v = cfg.values;
      if (!v || !v.length) { el.innerHTML = '<div class="empty">No data yet — press Run.</div>'; return; }
      const W = Math.max(300, Math.floor(el.clientWidth || 680)), H = cfg.height || 320;
      const m = { l: 62, r: 20, t: 14, b: 54 };
      const pw = W - m.l - m.r, ph = H - m.t - m.b;
      const ink2 = cv('--text-secondary'), ink3 = cv('--text-muted'), grid = cv('--grid'), c1 = cv('--series-1'), c2 = cv('--series-2');
      const mx = Math.max(...v, cfg.expected || 0) * 1.08 || 1, step = niceStep(mx, 5), y1 = Math.ceil(mx / step) * step;
      const Y = (t) => m.t + ph - (t / y1) * ph;
      const n = v.length, bw = pw / n;
      let g = '';
      for (let t = 0; t <= y1 + step * 1e-9; t += step) {
        g += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(t)}" y2="${Y(t)}" stroke="${grid}"/>`;
        g += `<text x="${m.l - 8}" y="${Y(t) + 4}" text-anchor="end" fill="${ink3}" font-size="11">${esc(fmtNum(+t.toPrecision(10)))}</text>`;
      }
      const gap = bw > 4 ? 1 : 0;
      v.forEach((c, i) => { g += `<rect x="${m.l + i * bw}" y="${Y(c)}" width="${Math.max(0.6, bw - gap)}" height="${Math.max(0, m.t + ph - Y(c))}" fill="${c1}"/>`; });
      const xa = cfg.x0, xb = cfg.x0 + n * cfg.step;
      niceTicks(xa, xb, 10).forEach((t) => {
        const x = m.l + ((t - xa) / (xb - xa)) * pw;
        g += `<line x1="${x}" x2="${x}" y1="${m.t + ph}" y2="${m.t + ph + 4}" stroke="${ink3}"/><text x="${x}" y="${m.t + ph + 18}" text-anchor="middle" fill="${ink3}" font-size="11">${esc(fmtNum(t))}</text>`;
      });
      g += `<line x1="${m.l}" x2="${W - m.r}" y1="${m.t + ph}" y2="${m.t + ph}" stroke="${ink3}"/>`;
      if (cfg.expected) {
        g += `<line x1="${m.l}" x2="${W - m.r}" y1="${Y(cfg.expected)}" y2="${Y(cfg.expected)}" stroke="${c2}" stroke-width="2" stroke-dasharray="6 4"/>`;
        g += `<text x="${W - m.r - 4}" y="${Y(cfg.expected) - 6}" text-anchor="end" fill="${ink2}" font-size="12">expected for a uniform generator: ${esc(fmtNum(cfg.expected))}</text>`;
      }
      if (cfg.xLabel) g += `<text x="${m.l + pw / 2}" y="${H - 8}" text-anchor="middle" fill="${ink2}" font-size="12">${esc(cfg.xLabel)}</text>`;
      if (cfg.yLabel) g += `<text transform="translate(14 ${m.t + ph / 2}) rotate(-90)" text-anchor="middle" fill="${ink2}" font-size="12">${esc(cfg.yLabel)}</text>`;
      el.innerHTML = `<div class="plot"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(cfg.title || 'histogram')}">${g}
        <rect class="hl" y="${m.t}" height="${ph}" width="${Math.max(bw, 2)}" fill="${ink3}" opacity="0.25" visibility="hidden"/>
        <rect class="hit" x="${m.l}" y="${m.t}" width="${pw}" height="${ph}" fill="transparent"/></svg><div class="tip" hidden></div></div>`;
      const svg = el.querySelector('svg'), tip = el.querySelector('.tip'), hl = el.querySelector('.hl');
      el.querySelector('.hit').addEventListener('mousemove', (e) => {
        const r = svg.getBoundingClientRect(), px = ((e.clientX - r.left) * W) / r.width;
        const i = Math.max(0, Math.min(n - 1, Math.floor((px - m.l) / bw)));
        hl.setAttribute('x', m.l + i * bw); hl.setAttribute('visibility', 'visible');
        tip.innerHTML = cfg.tip(i); tip.hidden = false;
        tip.style.left = Math.max(4, Math.min(m.l + i * bw + 14, W - tip.offsetWidth - 4)) + 'px';
        tip.style.top = m.t + 6 + 'px';
      });
      el.querySelector('.hit').addEventListener('mouseleave', () => { tip.hidden = true; hl.setAttribute('visibility', 'hidden'); });
    });
  }

  global.Charts = { lineChart, barChart, fmtTime, fmtNum, redrawAll };
})(window);
