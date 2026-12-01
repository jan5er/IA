(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const T = Charts.fmtTime, N = Charts.fmtNum;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const msT = (ms) => T(ms * 1e6);
  const shortBig = (s, k = 48) => (s.length > k ? s.slice(0, k / 2) + '…' + s.slice(-k / 2) : s);

  // ------------------------------------------------------------------ persistent store (results survive a reload)
  const emptyStore = () => ({ bench: {}, hist: null, comments: {}, log: [], primes: [] });
  let store = emptyStore();
  try { store = Object.assign(emptyStore(), JSON.parse(localStorage.getItem('ia-store') || '{}')); } catch (e) { /* ignore */ }
  const save = () => { try { localStorage.setItem('ia-store', JSON.stringify(store)); } catch (e) { /* ignore */ } };
  let info = { seed: 0, naive_max_bits: 48, max_bits: 4096, public: null, private: null };

  function logEvent(msg) {
    store.log.unshift({ t: Date.now(), msg });
    store.log = store.log.slice(0, 40);
    save(); renderActivity();
  }
  function renderActivity() {
    $('#activity').innerHTML = store.log.length
      ? store.log.slice(0, 12).map((l) => `<li><time>${new Date(l.t).toLocaleTimeString()}</time><span>${esc(l.msg)}</span></li>`).join('')
      : '<li class="muted">Nothing yet.</li>';
  }

  // [ API helpers ]
  async function api(path, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const res = await fetch('/api/' + path + (qs ? '?' + qs : ''));
    const j = await res.json().catch(() => ({ error: res.statusText }));
    if (!res.ok || j.error) throw new Error(j.error || res.statusText);
    return j;
  }

  async function apiFile(path, file, key) {
    const headers = { 'X-Filename': encodeURIComponent(file.name) };
    if (key) headers['X-Key'] = encodeURIComponent(key);
    const res = await fetch('/api/' + path, { method: 'POST', headers, body: await file.arrayBuffer() });
    if (!res.ok) { const j = await res.json().catch(() => ({ error: res.statusText })); throw new Error(j.error || res.statusText); }
    return { blob: await res.blob(), h: (k) => res.headers.get(k) };
  }

  function say(el, text, kind) { el.textContent = text || ''; el.className = 'msg' + (kind ? ' ' + kind : ''); }

  async function guarded(btn, msgEl, fn) {
    btn.disabled = true; say(msgEl, '');
    try { await fn(); } catch (e) { say(msgEl, e.message, 'err'); } finally { btn.disabled = false; }
  }

  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  const kv = (rows) => rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');

  async function refreshInfo() {
    try { info = await api('info'); } catch (e) { /* server gone */ }
    $('#naive-cap').textContent = info.naive_max_bits;
    $('#seed-val').value = info.seed;
    renderKeys();
  }

  // ------------------------------------------------------------------ tabs / theme
  function showTab() {
    const name = (location.hash || '#dashboard').slice(1);
    const tab = $('#tab-' + name) ? name : 'dashboard';
    $$('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + tab));
    $$('.side a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
    if (tab === 'dashboard') renderDashboard();
    if (tab === 'report') renderReport();
    if (tab === 'rsa') refreshInfo();
    if (tab === 'benchmarks') BENCH.forEach((b) => drawBench(b));
    if (tab === 'random') drawHist($('#c-hist'));
    window.scrollTo(0, 0);
  }

  addEventListener('hashchange', showTab);
  $('#theme-toggle').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('ia-theme', next); } catch (e) { /* ignore */ }
    Charts.redrawAll();
  });

  try { const t = localStorage.getItem('ia-theme'); if (t) document.documentElement.dataset.theme = t; } catch (e) { /* ignore */ }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => Charts.redrawAll());

  // [ RANDOM NUMBERS ]
  $$('input[name=rmode]').forEach((r) => r.addEventListener('change', () => {
    const bits = $('input[name=rmode]:checked').value === 'bits';
    $('#r-interval').hidden = bits; $('#r-bits').hidden = !bits;
  }));
  $('#r-go').addEventListener('click', (e) => guarded(e.target, $('#r-msg'), async () => {
    const bits = $('input[name=rmode]:checked').value === 'bits';
    const r = await api('random', bits
      ? { mode: 'bits', bits: $('#r-nbits').value, count: $('#r-count').value }
      : { mode: 'interval', min: $('#r-min').value, max: $('#r-max').value, count: $('#r-count').value });
    $('#r-out').textContent = bits
      ? r.numbers.map((n, i) => `${n}\n  = 0b${r.binary[i]}`).join('\n')
      : r.numbers.join(', ');
    say($('#r-msg'), `${r.numbers.length} number(s) in ${msT(r.ms)}`, 'ok');
    logEvent(bits ? `Generated ${r.numbers.length} random ${$('#r-nbits').value}-bit number(s)` : `Generated ${r.numbers.length} random number(s) in [${$('#r-min').value}, ${$('#r-max').value}]`);
  }));
  async function setSeed(v) {
    const r = await api('seed', { seed: v });
    info.seed = r.seed; $('#seed-val').value = r.seed;
    say($('#seed-msg'), `Seed set to ${r.seed}.`, 'ok'); logEvent(`LCG reseeded (${r.seed})`);
  }
  $('#seed-set').addEventListener('click', (e) => guarded(e.target, $('#seed-msg'), () => setSeed($('#seed-val').value)));
  $('#seed-time').addEventListener('click', (e) => guarded(e.target, $('#seed-msg'), () => setSeed('time')));

  // [ HISTOGRAM ]
  function histAnalysis(h) {
    const c = h.counts, k = c.length, e = h.samples / k;
    let chi = 0, mn = Infinity, mx = -Infinity;
    c.forEach((v) => { chi += ((v - e) * (v - e)) / e; mn = Math.min(mn, v); mx = Math.max(mx, v); });
    const df = k - 1, z = k > 2 ? (chi - df) / Math.sqrt(2 * df) : 0;
    const std = Math.sqrt(c.reduce((s, v) => s + (v - e) * (v - e), 0) / k);
    const over = []; c.forEach((v, i) => { if (v > 1.5 * e) over.push(i); });
    return { k, e, chi, df, z, mn, mx, std, over, verdict: z < 2.5 ? 'good' : z < 4 ? 'warn' : 'bad' };
  }

  function histComment(h) {
    const a = histAnalysis(h), d = (v) => ((v / a.e - 1) * 100).toFixed(1) + '%';
    let t = `${h.samples.toLocaleString()} numbers were drawn with RANDOM(${h.min}, ${h.max}); a uniform generator gives ≈ ${N(a.e)} occurrences per value. ` +
      `Observed counts range from ${N(a.mn)} (${d(a.mn)}) to ${N(a.mx)} (+${d(a.mx)}), σ = ${N(a.std)} (a perfect random source would give σ ≈ ${N(Math.sqrt(a.e))}). ` +
      `χ² = ${N(a.chi)} with ${a.df} degrees of freedom (z = ${a.z.toFixed(1)}). `;
    if (a.verdict === 'good') t += 'The histogram is flat within statistical noise — the generator looks uniform over this interval.';
    else {
      t += 'The deviation is far larger than chance allows, so the histogram is NOT uniform. ';
      if (a.over.length && a.over.length < a.k / 2) {
        const lo = h.min + a.over[0], hi = h.min + a.over[a.over.length - 1];
        t += `${a.over.length} values (between ${lo} and ${hi}) occur ≥ 1.5× more often than average — typical modulo bias from reducing a power-of-two-sized random value with “mod (max−min+1)”. `;
      }
      if (a.std < Math.sqrt(a.e) * 0.5) t += 'The counts are also suspiciously regular (σ much smaller than for true randomness): the low bits of a power-of-two LCG have a very short period.';
    }
    return t;
  }

  function histGrouped(h, g) {
    const out = []; for (let i = 0; i < h.counts.length; i += g) out.push(h.counts.slice(i, i + g).reduce((s, v) => s + v, 0));
    return out;
  }

  function drawHist(el, group) {
    const h = store.hist;
    if (!el) return;
    if (!h) { Charts.barChart(el, { values: [] }); return; }
    const g = group || +$('#h-group').value || 1, vals = histGrouped(h, g), e = (h.samples / h.counts.length) * g;
    Charts.barChart(el, {
      title: 'Histogram of LCG output', values: vals, x0: h.min, step: g, expected: e,
      xLabel: 'random value' + (g > 1 ? ` (bars group ${g} values)` : ''), yLabel: 'occurrences',
      tip: (i) => { const lo = h.min + i * g, hi = Math.min(h.max, lo + g - 1); return `<b>${lo === hi ? lo : lo + '–' + hi}</b>: ${vals[i].toLocaleString()} <span class="muted">(${(((vals[i] / e) - 1) * 100).toFixed(1)}% vs expected)</span>`; },
    });
  }

  function renderHistStats() {
    const h = store.hist, box = $('#h-stats');
    if (!h) { box.innerHTML = ''; $('#h-comment').textContent = ''; return; }
    const a = histAnalysis(h), lab = { good: '✓ uniform', warn: '! borderline', bad: '✗ not uniform' }[a.verdict];
    box.innerHTML = `<div><b>${N(a.e)}</b><span>expected / value</span></div><div><b>${N(a.mn)} … ${N(a.mx)}</b><span>min … max</span></div><div><b>${N(a.std)}</b><span>σ of counts</span></div>
    <div><b>${N(a.chi)}</b><span>χ² (df ${a.df})</span></div><div><b><span class="badge ${a.verdict}">${lab}</span></b><span>verdict</span></div><div><b>${msT(h.ms)}</b><span>time for ${h.samples.toLocaleString()} draws</span></div>`;
    $('#h-comment').textContent = histComment(h);
  }

  async function runHist(progress) {
    const bar = progress || $('#h-progress');
    bar.style.width = '35%';
    const r = await api('histogram', { samples: $('#h-samples').value, min: $('#h-min').value, max: $('#h-max').value });
    store.hist = r; save(); bar.style.width = '100%';
    renderHistStats(); drawHist($('#c-hist'));
    logEvent(`Histogram: ${r.samples.toLocaleString()} samples on [${r.min}, ${r.max}]`);
    setTimeout(() => { bar.style.width = '0'; }, 600);
  }

  $('#h-go').addEventListener('click', (e) => guarded(e.target, $('#h-msg'), () => runHist()));
  $('#h-group').addEventListener('change', () => drawHist($('#c-hist')));
  if (store.hist) { $('#h-min').value = store.hist.min; $('#h-max').value = store.hist.max; $('#h-samples').value = store.hist.samples; }

  // [ PRAŠTEVILA ]
  $('#p-go').addEventListener('click', (e) => guarded(e.target, $('#p-msg'), async () => {
    const method = $('#p-method').value;
    const r = await api('prime', { bits: $('#p-bits').value, method, s: $('#p-s').value });
    $('#p-result').innerHTML = kv([['prime', r.value], ['binary', r.binary], ['bits', r.bits], ['digits', r.digits], ['time', msT(r.ms)]]);
    store.primes.unshift({ method, bits: r.bits, value: r.value, ms: r.ms }); store.primes = store.primes.slice(0, 8); save();
    renderPrimeHistory();
    logEvent(`${method === 'mr' ? 'Miller–Rabin' : 'Naive'} ${r.bits}-bit prime in ${msT(r.ms)}`);
  }));

  function renderPrimeHistory() {
    const t = $('#p-history');
    t.hidden = !store.primes.length;
    $('tbody', t).innerHTML = store.primes.map((p, i) => `<tr><td>${i + 1}</td><td>${p.method === 'mr' ? 'M–R' : 'naive'}</td><td>${p.bits}</td><td title="${esc(p.value)}">${esc(shortBig(p.value, 28))}</td><td>${msT(p.ms)}</td></tr>`).join('');
  }
  const VERDICT = {
    prime: ['good', '✓ prime'], probably_prime: ['good', '✓ probably prime'], composite: ['bad', '✗ composite'],
  };

  $('#t-go').addEventListener('click', (e) => guarded(e.target, $('#t-msg'), async () => {
    const n = $('#t-n').value.trim(), s = $('#t-s').value, rows = [];
    for (const [method, name] of [['naive', 'Naive (trial division)'], ['mr', `Miller–Rabin (s = ${s})`]]) {
      try {
        const r = await api('test_prime', { n, method, s });
        const [cls, lab] = VERDICT[r.result];
        rows.push(`<tr><td>${name}</td><td><span class="badge ${cls}">${lab}</span></td><td>${msT(r.ms)}</td></tr>`);
      } catch (err) { rows.push(`<tr><td>${name}</td><td><span class="badge warn">– n/a</span></td><td class="muted">${esc(err.message)}</td></tr>`); }
    }
    $('#t-table').hidden = false; $('tbody', $('#t-table')).innerHTML = rows.join('');
    logEvent(`Primality test of ${shortBig(n, 20)}`);
  }));

  // [ RSA ]
  function keyRows(k, label) {
    return k ? kv([[label, shortBig(k.exp, 60)], ['n', shortBig(k.n, 60)], ['n bits', k.n_bits]]) : '<p class="muted">not found</p>';
  }

  function renderKeys() {
    $('#rsa-keys').innerHTML = `<h3 style="margin-bottom:6px">Public key (e, n)</h3><dl class="kv">${keyRows(info.public, 'e')}</dl>
    <h3 style="margin:12px 0 6px">Private key (d, n)</h3><dl class="kv">${keyRows(info.private, 'd')}</dl>`;
    $('#dash-keys').innerHTML = info.public
      ? `<dl class="kv">${kv([['n bits', info.public.n_bits], ['n', shortBig(info.public.n, 70)], ['e', shortBig(info.public.exp, 70)], ['d', info.private ? shortBig(info.private.exp, 70) : '—']])}</dl>`
      : '<p class="muted">No key pair yet — generate one in the RSA tab.</p>';
  }

  $('#k-refresh').addEventListener('click', refreshInfo);

  $('#k-go').addEventListener('click', (e) => guarded(e.target, $('#k-msg'), async () => {
    const method = $('#k-method').value;
    const r = await api('keygen', { bits: $('#k-bits').value, method, s: $('#k-s').value });
    $('#k-result').innerHTML = kv([['n', r.n], ['e', r.e], ['d', r.d], ['n bits', r.n_bits], ['time', msT(r.ms)]]);
    say($('#k-msg'), 'Saved to pubkey.txt and privkey.txt.', 'ok');
    logEvent(`RSA keys generated (${$('#k-bits').value}-bit primes, n = ${r.n_bits} bits, ${msT(r.ms)})`);
    await refreshInfo();
  }));

  for (const p of ['e', 'd']) $('#' + p + '-keysrc').addEventListener('change', (ev) => { $('#' + p + '-paste').hidden = ev.target.value !== 'paste'; });
  const pickKey = (p) => ($('#' + p + '-keysrc').value === 'paste' ? $('#' + p + '-key').value.trim() : '');

  $('#e-go').addEventListener('click', (e) => guarded(e.target, $('#e-msg'), async () => {
    const f = $('#e-file').files[0];
    if (!f) throw new Error('Choose a file first.');
    const r = await apiFile('encrypt', f, pickKey('e'));
    const inS = +r.h('x-in-size'), outS = +r.h('x-out-size'), ms = +r.h('x-time-ms');
    $('#e-result').innerHTML = kv([['original', inS.toLocaleString() + ' B'], ['encrypted', outS.toLocaleString() + ' B'], ['size ratio', (outS / Math.max(inS, 1)).toFixed(3) + '×'], ['time', msT(ms)], ['speed', ms > 0 ? N(inS / 1024 / (ms / 1000)) + ' KiB/s' : '—']]);
    download(r.blob, 'enc.bin'); say($('#e-msg'), 'Encrypted — downloaded as enc.bin.', 'ok');
    logEvent(`Encrypted ${f.name} (${inS.toLocaleString()} B, ${msT(ms)})`);
  }));

  $('#d-go').addEventListener('click', (e) => guarded(e.target, $('#d-msg'), async () => {
    const f = $('#d-file').files[0];
    if (!f) throw new Error('Choose the encrypted file (enc.bin) first.');
    $('#d-preview').textContent = '';
    const r = await apiFile('decrypt', f, pickKey('d'));
    const inS = +r.h('x-in-size'), outS = +r.h('x-out-size'), ms = +r.h('x-time-ms');
    const name = 'decrypted' + (r.h('x-out-name') || 'out').replace(/^out/, '');
    $('#d-result').innerHTML = kv([['encrypted', inS.toLocaleString() + ' B'], ['decrypted', outS.toLocaleString() + ' B'], ['file name', name], ['time', msT(ms)]]);
    download(r.blob, name); say($('#d-msg'), `Decrypted — downloaded as ${name}.`, 'ok');
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
      const img = new Image(); img.src = URL.createObjectURL(r.blob); img.style.maxWidth = '100%'; img.style.maxHeight = '220px';
      $('#d-preview').textContent = ''; $('#d-preview').appendChild(img);
    } else if (outS < 2e6) {
      try { $('#d-preview').textContent = new TextDecoder('utf-8', { fatal: true }).decode(await r.blob.slice(0, 1500).arrayBuffer()); } catch (err) { /* binary */ }
    }
    logEvent(`Decrypted ${f.name} (${msT(ms)})`);
  }));

  // [ BENCHMARKI ]
  const range = (a, b) => { const r = []; for (let i = a; i <= b; i++) r.push(i); return r; };
  const BENCH = [
    {
      id: 'prime', title: 'Prime generation time vs. bit length', tag: 'Task 1.1', yLabel: 'time to generate one prime (mean)', xLabel: 'bits of the prime (n)', log: true,
      desc: 'Time to generate one n-bit prime with the naive method and with Miller–Rabin. Naive needs up to √p divisions (O(2^(n/2))), Miller–Rabin is polynomial in n.',
      fields: [['from', 'n from', 4], ['to', 'n to', 32], ['reps', 'repetitions', 30], ['s', 's (M–R)', 10]],
      xs: (p) => range(p.from, p.to), run: (p, x) => api('bench/prime', { bits: x, reps: p.reps, s: p.s }), xOf: (r) => r.bits,
      series: [{ name: 'Naive', get: (r) => r.naive }, { name: 'Miller–Rabin', get: (r) => r.mr }]
    },
    {
      id: 'mrs', title: 'Miller–Rabin time vs. parameter s (32-bit prime)', tag: 'Task 1.1', yLabel: 'time to generate one prime (mean)', xLabel: 'number of rounds s', log: false,
      desc: 'Time to generate a prime with Miller–Rabin as the confidence parameter s grows.',
      fields: [['from', 's from', 1], ['to', 's to', 20], ['bits', 'bits', 32], ['reps', 'repetitions', 200]],
      xs: (p) => range(p.from, p.to), run: (p, x) => api('bench/mr_s', { bits: p.bits, reps: p.reps, s: x }), xOf: (r) => r.s,
      series: [{ name: 'Miller–Rabin', get: (r) => r.mr }]
    },
    {
      id: 'kgNaive', title: 'RSA key generation time — naive prime method', tag: 'Task 1.2', yLabel: 'time to generate one key pair (mean)', xLabel: 'bits of p and q', log: true,
      desc: 'Complete key generation (two primes p ≠ q, φ(n), e, d) with primes found by trial division.',
      fields: [['from', 'bits from', 3], ['to', 'bits to', 15], ['reps', 'repetitions', 50]],
      xs: (p) => range(p.from, p.to), run: (p, x) => api('bench/keygen', { bits: x, reps: p.reps, method: 'naive' }), xOf: (r) => r.bits,
      series: [{ name: 'Key generation (naive)', get: (r) => r.time }]
    },
    {
      id: 'kgMR', title: 'RSA key generation time — Miller–Rabin', tag: 'Task 1.2', yLabel: 'time to generate one key pair (mean)', xLabel: 'bits of p and q', log: false,
      desc: 'Same as above, with primes from the Miller–Rabin generator (s = 10). Increase “bits to” (e.g. 256) to see large keys.',
      fields: [['from', 'bits from', 3], ['to', 'bits to', 15], ['reps', 'repetitions', 50], ['s', 's', 10]],
      xs: (p) => range(p.from, p.to), run: (p, x) => api('bench/keygen', { bits: x, reps: p.reps, method: 'mr', s: p.s }), xOf: (r) => r.bits,
      series: [{ name: 'Key generation (M–R)', get: (r) => r.time }]
    },
    {
      id: 'crypt', title: 'Encryption / decryption time of a number vs. key size', tag: 'Task 1.2', yLabel: 'time per operation (mean)', xLabel: 'bits of p and q (n has about twice as many)', log: false,
      desc: 'For each size a fresh key pair and a fresh random message M < n are used per repetition: C = M^e mod n and M = C^d mod n, with our own modular exponentiation.',
      fields: [['from', 'bits from', 3], ['to', 'bits to', 15], ['reps', 'repetitions', 50]],
      xs: (p) => range(p.from, p.to), run: (p, x) => api('bench/crypt', { bits: x, reps: p.reps, inner: x <= 32 ? 200 : x <= 256 ? 20 : 3 }), xOf: (r) => r.bits,
      series: [{ name: 'Encrypt', get: (r) => r.enc }, { name: 'Decrypt', get: (r) => r.dec }]
    },
  ];
  const HIST_TITLE = 'Histogram of LCG output (uniformity)';

  function buildBenchCards() {
    $('#bench-cards').innerHTML = BENCH.map((b, i) => `<article class="card" id="b-${b.id}">
    <header><h3>${i + 1}. ${esc(b.title)}</h3><span class="tag">${b.tag}</span></header>
    <p class="hint">${esc(b.desc)}</p>
    <div class="row controls">${b.fields.map(([k, l, v]) => `<div class="field">${esc(l)}<input type="number" data-k="${k}" value="${v}" min="1" max="2048"></div>`).join('')}
      <label class="check"><input type="checkbox" data-log ${b.log ? 'checked' : ''}> log y-axis</label>
      <button class="btn primary" data-run type="button">Run</button><button class="btn" data-stop type="button" hidden>Stop</button></div>
    <div class="progress"><i></i></div><div class="chart" id="c-${b.id}"></div><div class="table-wrap" hidden></div>
    <footer><button class="btn link" data-table type="button">Show table</button><span class="muted" data-status></span></footer></article>`).join('');
    BENCH.forEach((b) => {
      const card = $('#b-' + b.id), d = store.bench[b.id];
      if (d) $$('[data-k]', card).forEach((inp) => { if (d.params[inp.dataset.k] != null) inp.value = d.params[inp.dataset.k]; });
      $('[data-run]', card).addEventListener('click', () => runBench(b).catch(() => { }));
      $('[data-stop]', card).addEventListener('click', () => { stopFlag = true; });
      $('[data-log]', card).addEventListener('change', () => drawBench(b));
      $('[data-table]', card).addEventListener('click', (e) => {
        const w = $('.table-wrap', card); w.hidden = !w.hidden; e.target.textContent = w.hidden ? 'Show table' : 'Hide table';
        if (!w.hidden) w.innerHTML = benchTable(b);
      });
      drawBench(b);
    });
  }

  function readParams(b) {
    const p = {};
    $$('[data-k]', $('#b-' + b.id)).forEach((i) => { p[i.dataset.k] = Math.floor(+i.value); });
    for (const [k, l] of b.fields) if (!(p[k] >= 1)) throw new Error(`“${l}” must be a positive number.`);
    if (p.from > p.to) throw new Error('“from” must not exceed “to”.');
    return p;
  }

  function benchCfg(b, d, log) {
    return {
      title: b.title, xLabel: b.xLabel, yLabel: b.yLabel, log,
      series: b.series.map((s) => ({
        name: s.name,
        points: d.pts.map((r) => ({ r, st: s.get(r) })).filter((o) => o.st)
          .map((o) => ({ x: b.xOf(o.r), y: o.st.mean, lo: Math.max(o.st.min, o.st.mean - o.st.std), hi: Math.min(o.st.max, o.st.mean + o.st.std), min: o.st.min, max: o.st.max, std: o.st.std, n: o.st.n })),
      })),
    };
  }

  function drawBench(b, el, logOverride) {
    const card = $('#b-' + b.id);
    const log = logOverride != null ? logOverride : card ? $('[data-log]', card).checked : b.log;
    const d = store.bench[b.id] || { pts: [] };
    Charts.lineChart(el || $('#c-' + b.id), benchCfg(b, d, log));
  }

  function benchTable(b) {
    const d = store.bench[b.id];
    if (!d || !d.pts.length) return '<p class="muted">No data.</p>';
    const head = `<th>${esc(b.xLabel.split(' (')[0])}</th>` + (b.id === 'crypt' || b.id === 'kgNaive' || b.id === 'kgMR' ? '<th>n bits (mean)</th>' : '') +
      b.series.map((s) => `<th>${esc(s.name)} mean</th><th>min</th><th>max</th><th>σ</th>`).join('');
    const rows = d.pts.map((r) => `<tr><td>${b.xOf(r)}</td>${r.n_bits != null ? `<td>${r.n_bits.toFixed(1)}</td>` : ''}` +
      b.series.map((s) => { const st = s.get(r); return st ? `<td>${T(st.mean)}</td><td>${T(st.min)}</td><td>${T(st.max)}</td><td>${T(st.std)}</td>` : '<td colspan="4" class="muted">n/a</td>'; }).join('') + '</tr>').join('');
    return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  let busy = false, stopFlag = false;
  function setBusy(v) {
    busy = v;
    $$('[data-run], #h-go, #run-all, #b-run-all').forEach((x) => { x.disabled = v; });
  }

  async function runBench(b, quiet) {
    if (busy && !quiet) return;
    const card = $('#b-' + b.id), bar = $('.progress i', card), status = $('[data-status]', card);
    let params;
    try { params = readParams(b); } catch (e) { status.textContent = e.message; status.style.color = 'var(--bad)'; throw e; }
    const xs = b.xs(params), d = { params, pts: [] };
    store.bench[b.id] = d;
    if (!quiet) { setBusy(true); stopFlag = false; }
    $('[data-stop]', card).hidden = false; status.style.color = ''; delete store.comments[b.id];
    const t0 = performance.now();
    try {
      for (let i = 0; i < xs.length; i++) {
        if (stopFlag) { status.textContent = `Stopped after ${i} of ${xs.length} points.`; break; }
        status.textContent = `Measuring ${b.xLabel.split(' (')[0]} = ${xs[i]} …  (${i + 1}/${xs.length})`;
        d.pts.push(await b.run(params, xs[i]));
        bar.style.width = ((i + 1) / xs.length) * 100 + '%';
        drawBench(b);
        if (!$('.table-wrap', card).hidden) $('.table-wrap', card).innerHTML = benchTable(b);
      }
      if (!stopFlag) { status.textContent = `Done in ${((performance.now() - t0) / 1000).toFixed(1)} s.`; logEvent(`Benchmark “${b.title}” finished`); }
    } catch (e) {
      status.textContent = e.message; status.style.color = 'var(--bad)'; throw e;
    } finally {
      save(); $('[data-stop]', card).hidden = true;
      if (!quiet) setBusy(false);
      setTimeout(() => { bar.style.width = '0'; }, 800);
    }
  }

  $('#b-run-all').addEventListener('click', () => runSequence($('#b-run-all'), null));
  $('#run-all').addEventListener('click', () => runSequence($('#run-all'), $('#runall-progress'), true));
  $('#stop-all').addEventListener('click', () => { stopFlag = true; });
  async function runSequence(btn, bar, withHist) {
    if (busy) return;
    setBusy(true); stopFlag = false; $('#stop-all').hidden = false;
    const steps = (withHist ? 1 : 0) + BENCH.length; let done = 0;
    const tick = () => { done++; if (bar) bar.style.width = (done / steps) * 100 + '%'; };
    try {
      if (withHist) { await runHist(bar ? { style: {} } : undefined); tick(); }
      for (const b of BENCH) { if (stopFlag) break; await runBench(b, true); tick(); }
    } catch (e) { /* shown on the card */ }
    setBusy(false); $('#stop-all').hidden = true;
    if (bar) setTimeout(() => { bar.style.width = '0'; }, 800);
    if ((location.hash || '#dashboard') === '#dashboard') renderDashboard();
  }

  // [ KOMENTARJI ]
  function linfit(xs, ys) {
    const n = xs.length; if (n < 2) return null;
    const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
    let sxy = 0, sxx = 0; xs.forEach((x, i) => { sxy += (x - mx) * (ys[i] - my); sxx += (x - mx) * (x - mx); });
    return sxx ? { b: sxy / sxx, a: my - (sxy / sxx) * mx } : null;
  }

  function benchComment(b) {
    const d = store.bench[b.id];
    if (!d || d.pts.length < 2) return '';
    const pts = d.pts, last = pts[pts.length - 1], first = pts[0], x = b.xOf;
    if (b.id === 'prime') {
      const both = pts.filter((r) => r.naive);
      const L = both[both.length - 1];
      const gN = linfit(both.map(x), both.map((r) => Math.log2(r.naive.mean))), gM = linfit(pts.map(x), pts.map((r) => Math.log2(r.mr.mean)));
      return `At n = ${x(L)} bits Miller–Rabin needs ${T(L.mr.mean)} per prime and the naive method ${T(L.naive.mean)}: Miller–Rabin is ≈ ${N(L.naive.mean / L.mr.mean)}× faster. ` +
        (gN ? `The naive time grows by a factor of ≈ ${Math.pow(2, gN.b).toFixed(2)} per extra bit (theory for trial division up to √p: √2 ≈ 1.41), i.e. exponentially. ` : '') +
        (gM ? `Miller–Rabin grows only by ≈ ${Math.pow(2, gM.b).toFixed(2)}× per bit over the same range, so the gap widens quickly — which is why only Miller–Rabin is usable for cryptographic sizes.` : '');
    }
    if (b.id === 'mrs') {
      const f = linfit(pts.map(x), pts.map((r) => r.mr.mean));
      return `Generation time of a ${d.params.bits}-bit prime rises from ${T(first.mr.mean)} at s = ${x(first)} to ${T(last.mr.mean)} at s = ${x(last)}` +
        (f ? ` — roughly linear, ≈ ${T(f.b)} for every extra round. ` : '. ') +
        'Only the final (prime) candidate has to pass all s rounds; composite candidates are normally rejected in the first round, so s adds a cost per prime found rather than per candidate tested.';
    }
    if (b.id === 'kgNaive' || b.id === 'kgMR') {
      const f = linfit(pts.map(x), pts.map((r) => Math.log2(r.time.mean)));
      return `Key generation grows from ${T(first.time.mean)} (p, q of ${x(first)} bits) to ${T(last.time.mean)} (${x(last)} bits), a factor of ${N(last.time.mean / first.time.mean)}` +
        (f ? ` (≈ ×${Math.pow(2, f.b).toFixed(2)} per extra bit)` : '') + '. ' +
        (b.id === 'kgNaive' ? 'The naive method dominates the cost (two primes found by trial division up to √p); the growth is exponential in the key size.' : 'With Miller–Rabin the cost grows only polynomially; most of the time is spent in modular exponentiation inside the primality test.') +
        ' Individual repetitions differ a lot (see the shaded band and the table’s min–max columns) because the number of candidates tried until a prime is hit is random.';
    }
    if (b.id === 'crypt') {
      const f = linfit(pts.map((r) => Math.log2(x(r))), pts.map((r) => Math.log2(r.enc.mean)));
      return `Encrypting one number takes ${T(last.enc.mean)} and decrypting ${T(last.dec.mean)} at ${x(last)}-bit primes (n ≈ ${last.n_bits.toFixed(0)} bits); decryption is ${(last.dec.mean / last.enc.mean).toFixed(2)}× the cost of encryption. ` +
        (f ? `Between the smallest and largest key the time follows ≈ n^${f.b.toFixed(1)}, as expected for square-and-multiply with schoolbook multiplication (the exponent length and the cost of each multiplication both grow with n). ` : '') +
        (pts.every((r) => r.ok !== false) ? 'Every decrypted value matched the original message.' : '');
    }
    return '';
  }


  function commentFor(id) {
    if (store.comments[id] != null) return store.comments[id];
    if (id === 'hist') return store.hist ? histComment(store.hist) : '';
    return benchComment(BENCH.find((b) => b.id === id));
  }

  // [ DASHBOARD ]
  function renderDashboard() {
    const pr = store.bench.prime, kg = store.bench.kgMR;
    let speed = '—', speedSub = 'run the prime benchmark';
    if (pr && pr.pts.length) {
      const both = pr.pts.filter((r) => r.naive), L = both[both.length - 1];
      if (L) { speed = N(L.naive.mean / L.mr.mean) + '×'; speedSub = `Miller–Rabin vs naive at ${L.bits} bits`; }
    }
    const a = store.hist ? histAnalysis(store.hist) : null;
    const tiles = [
      ['LCG seed', String(info.seed), 'Super-Duper LCG(2³², 69069, 1)'],
      ['RSA modulus n', info.public ? info.public.n_bits + ' bit' : 'none', info.public ? 'current pubkey.txt' : 'generate keys in the RSA tab'],
      ['M–R speed-up', speed, speedSub],
      ['LCG uniformity', a ? `<span class="badge ${a.verdict}">${{ good: '✓ uniform', warn: '! borderline', bad: '✗ not uniform' }[a.verdict]}</span>` : '—', a ? `χ² z-score ${a.z.toFixed(1)}` : 'run the histogram'],
    ];
    if (kg && kg.pts.length) {
      const L = kg.pts[kg.pts.length - 1];
      tiles.push(['Key generation (M–R)', T(L.time.mean), `${L.bits}-bit primes, mean of ${L.time.n}`]);
    }
    const sc = (id) => Object.keys(store.bench).filter((k) => store.bench[k].pts.length).length;
    tiles.push(['Benchmarks run', `${sc()} / ${BENCH.length}`, store.hist ? 'histogram done' : 'histogram not run']);
    $('#kpis').innerHTML = tiles.map(([l, v, s]) => `<div class="card kpi"><div class="label">${esc(l)}</div><div class="value">${v.startsWith('<') ? v : esc(v)}</div><div class="sub">${esc(s)}</div></div>`).join('');
    renderKeys(); renderActivity();
    drawBench(BENCH[0], $('#dash-chart-prime'));
    drawHist($('#dash-chart-hist'), 10);
  }

  // [ POROČILO ]
  function renderReport() {
    const items = [{ id: 'hist', title: HIST_TITLE, tag: 'Task 1.1' }, ...BENCH];
    $('#report-body').innerHTML = `<p class="hint print-only">Generated ${new Date().toLocaleString()} · LCG seed ${info.seed}</p>` + items.map((b, i) => {
      const d = b.id === 'hist' ? store.hist : store.bench[b.id];
      const par = b.id === 'hist' ? (d ? `${d.samples.toLocaleString()} samples, values ${d.min}–${d.max}` : '') : d ? Object.entries(d.params).map(([k, v]) => `${k} = ${v}`).join(' · ') : '';
      return `<article class="card report-section"><header><h3>Figure ${i + 1} — ${esc(b.title)}</h3><span class="tag">${b.tag}</span></header>
      ${par ? `<p class="hint">${esc(par)}</p>` : ''}<div class="chart" id="r-${b.id}"></div>
      <div class="comment"><textarea rows="4" data-comment="${b.id}" aria-label="Comment for figure ${i + 1}">${esc(commentFor(b.id))}</textarea></div></article>`;
    }).join('');
    Charts.barChart && drawHist($('#r-hist'));
    BENCH.forEach((b) => drawBench(b, $('#r-' + b.id), b.log && $('#b-' + b.id) ? $('[data-log]', $('#b-' + b.id)).checked : b.log));
    $$('[data-comment]').forEach((t) => t.addEventListener('input', () => { store.comments[t.dataset.comment] = t.value; save(); }));
  }
  let themeBeforePrint;
  addEventListener('beforeprint', () => { themeBeforePrint = document.documentElement.dataset.theme; document.documentElement.dataset.theme = 'light'; Charts.redrawAll(); });
  addEventListener('afterprint', () => { if (themeBeforePrint) document.documentElement.dataset.theme = themeBeforePrint; else delete document.documentElement.dataset.theme; Charts.redrawAll(); });
  $('#print-btn').addEventListener('click', () => { $$('textarea[data-comment]').forEach((t) => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; }); window.print(); });

  // ------------------------------------------------------------------ init
  buildBenchCards(); renderPrimeHistory(); renderHistStats();
  refreshInfo().then(showTab);
  showTab();
})();
