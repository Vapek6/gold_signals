// app.js — Interfaccia: grafico (Lightweight Charts), fasce zone, pannello strategia, "Seguo questo trade".
// Nessun ordine viene mai inviato a un broker: la pagina mostra solo analisi e avvisi locali.
import { Feed, TFS } from './feed.js';
import * as ST from './strategy.js';

const $ = s => document.querySelector(s);
const f2 = x => (Number.isFinite(x) ? x.toFixed(2) : '—');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const store = {
  get(k, d) { try { const v = localStorage.getItem('xau1_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('xau1_' + k, JSON.stringify(v)); } catch (e) { /* storage non disponibile */ } }
};

// ---------- preferenze e stato ----------
const U = Object.assign({
  source: 'binance', provider: 'twelvedata', apiKey: '', pollSec: 20, bridgeUrl: 'http://localhost:8765', bridgeToken: '',
  sound: true, capital: 1000, riskPct: 1, contract: 100, spreadFb: 0.4
}, store.get('prefs', {}));
const S = {
  tf: 1, cfg: Object.assign({}, ST.DEFAULTS, store.get('cfg', {})),
  P: null, run: null, lastIdx: -1, lastT: 0, key: '', status: null,
  zones: [], zoneRange: null, zoneVer: 0, lastPrice: NaN, spreadInfo: { value: U.spreadFb, estimated: true },
  followed: store.get('follow', null), priceLines: [], markKey: '', toastT: 0
};
let chart = null, series = null, octx = null, ovSig = '';

const feed = new Feed({
  onData(type, tf) {
    if (type === 'reset') pend.reset = true;
    else if (type === 'candle') pend.candle.add(tf);
    else pend.tick = true;
    schedule();
  },
  onStatus() { renderLive(); }
});
const pend = { reset: false, candle: new Set(), tick: false };
let flushT = 0;
function schedule() { if (!flushT) flushT = setTimeout(flush, 200); }

// ---------- utilità UI ----------
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.style.display = 'block';
  clearTimeout(S.toastT); S.toastT = setTimeout(() => { t.style.display = 'none'; }, 7000);
}
function fmtLocal(sec, full) {
  const d = new Date(sec * 1000), p = n => String(n).padStart(2, '0');
  const hm = p(d.getHours()) + ':' + p(d.getMinutes());
  return full ? p(d.getDate()) + '/' + p(d.getMonth() + 1) + ' ' + hm : hm;
}
const bucketSec = (tMs, tf) => Math.floor(tMs / (tf * 60000)) * tf * 60;
const toBar = c => ({ time: Math.floor(c.t / 1000), open: c.o, high: c.h, low: c.l, close: c.c });
const validBar = b => Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close);
function idxByTime(arr, t) { let lo = 0, hi = arr.length - 1, ans = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m].t <= t) { ans = m; lo = m + 1; } else hi = m - 1; } return ans; }
function lastClosedIdx(c1) { const now = Date.now(); for (let i = c1.length - 1; i >= 0; i--) if (c1[i].t + 60000 <= now + 1500) return i; return -1; }

// ---------- audio (Web Audio API) e notifiche ----------
let actx = null;
function ensureAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!actx) actx = new AC();
    if (actx.state === 'suspended') actx.resume();
  } catch (e) { /* audio non supportato */ }
}
function beep(seq) {
  if (!U.sound) return;
  ensureAudio();
  if (!actx) return;
  let t = actx.currentTime;
  for (const [fr, d] of seq) {
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine'; o.frequency.value = fr;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    o.connect(g); g.connect(actx.destination);
    o.start(t); o.stop(t + d + 0.03);
    t += d + 0.06;
  }
}
const SND_TP = [[880, 0.14], [1175, 0.14], [1568, 0.26]];
const SND_SL = [[330, 0.25], [220, 0.45]];
function notify(msg) {
  try { if ('Notification' in window && Notification.permission === 'granted') new Notification('XAUUSD · Trade seguito', { body: msg }); } catch (e) { /* ignora */ }
}

// ---------- grafico ----------
function waitLWC(ms) {
  return new Promise(res => {
    const t0 = Date.now();
    (function chk() { if (window.LightweightCharts) return res(true); if (Date.now() - t0 > ms) return res(false); setTimeout(chk, 150); })();
  });
}
function initChart() {
  const LW = window.LightweightCharts;
  chart = LW.createChart($('#chart'), {
    autoSize: true,
    layout: { background: { type: 'solid', color: '#0b1117' }, textColor: '#9ca3af', fontSize: 12 },
    grid: { vertLines: { color: '#111a28' }, horzLines: { color: '#162033' } },
    rightPriceScale: { borderColor: '#1f2937', scaleMargins: { top: 0.1, bottom: 0.1 } },
    timeScale: { borderColor: '#1f2937', timeVisible: true, secondsVisible: false, rightOffset: 28, barSpacing: 7, tickMarkFormatter: (t, type) => (type <= 2 ? fmtLocal(t, true).slice(0, 5) : fmtLocal(t, false)) },
    crosshair: { mode: LW.CrosshairMode.Normal },
    localization: { timeFormatter: t => fmtLocal(t, true) },
    handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
  });
  series = chart.addCandlestickSeries({
    upColor: '#10b981', downColor: '#ef4444', borderVisible: false, wickUpColor: '#10b981', wickDownColor: '#ef4444',
    priceLineVisible: true, priceLineColor: '#2563eb', priceLineStyle: LW.LineStyle.Dashed, priceLineWidth: 1, lastValueVisible: true,
    autoscaleInfoProvider: base => {
      const b = base();
      if (!b || !S.zoneRange) return b;
      return { priceRange: { minValue: Math.min(b.priceRange.minValue, S.zoneRange.min), maxValue: Math.max(b.priceRange.maxValue, S.zoneRange.max) }, margins: b.margins };
    }
  });
  chart.subscribeCrosshairMove(p => {
    const el = $('#readout');
    if (!p || !p.time || !p.point) { el.textContent = ''; return; }
    const d = p.seriesData.get(series), price = series.coordinateToPrice(p.point.y);
    el.textContent = fmtLocal(p.time, true) + (d ? '  O ' + f2(d.open) + '  H ' + f2(d.high) + '  L ' + f2(d.low) + '  C ' + f2(d.close) : '') + (price != null ? '  ·  ' + f2(price) : '');
  });
  octx = $('#overlay').getContext('2d');
  requestAnimationFrame(overlayLoop);
}
function loadSeries() {
  if (!series) return;
  const bars = feed.data[S.tf].map(toBar).filter(validBar);
  series.setData(bars);
  S.markKey = ''; updateMarkers(); drawPlanLines();
}
function pushLive() {
  if (!series) return;
  const arr = feed.data[S.tf];
  if (!arr.length) return;
  const b = toBar(arr[arr.length - 1]);
  if (!validBar(b)) return;
  try { series.update(b); } catch (e) { loadSeries(); }
}
function centerView() {
  if (!chart) return;
  const n = feed.data[S.tf].length;
  if (!n) return;
  chart.timeScale().setVisibleLogicalRange({ from: n - (S.tf === 1 ? 80 : 70), to: n + 28 });
  series.priceScale().applyOptions({ autoScale: true });
}
function updateMarkers() {
  if (!series || !S.run) { if (series) series.setMarkers([]); return; }
  const ms = S.run.signals.map(s => ({
    time: bucketSec(s.t, S.tf), position: s.dir === 1 ? 'belowBar' : 'aboveBar', color: s.dir === 1 ? '#10b981' : '#ef4444',
    shape: s.dir === 1 ? 'arrowUp' : 'arrowDown', text: (s.dir === 1 ? 'BUY' : 'SELL') + (s.outcome === 'TP' ? ' ✓' : s.outcome === 'SL' ? ' ✗' : '')
  })).sort((a, b) => a.time - b.time);
  const key = S.tf + '|' + ms.map(m => m.time + m.text).join(',');
  if (key === S.markKey) return;
  S.markKey = key; series.setMarkers(ms);
}
function drawPlanLines() {
  if (!series) return;
  for (const l of S.priceLines) { try { series.removePriceLine(l); } catch (e) { /* già rimossa */ } }
  S.priceLines = [];
  const p = S.status && S.status.plan;
  if (!p) return;
  const LS = window.LightweightCharts.LineStyle;
  const mk = (price, color, title) => series.createPriceLine({ price, color, lineWidth: 1, lineStyle: LS.Dashed, axisLabelVisible: true, title });
  S.priceLines.push(mk(p.entry, '#e5e7eb', 'Entry'), mk(p.sl, '#ef4444', 'SL'), mk(p.entry + p.dir * p.tp, '#10b981', 'TP'));
}

// Zone da mostrare: 1..N per lato più il pullback (come da pannello originale)
function shownZones() {
  const out = [];
  S.zoneRange = null;
  if (!S.run || !S.run.last) return out;
  const L = S.run.last, n = S.cfg.zonesPerSide;
  L.zones.filter(z => z.role === 'RES').sort((a, b) => a.lo - b.lo).slice(0, n).forEach(z => out.push({ lo: z.lo, hi: z.hi, t: z.t, col: '239,68,68', title: 'SELL? RESISTENZA ' + z.name }));
  L.zones.filter(z => z.role === 'SUP').sort((a, b) => b.hi - a.hi).slice(0, n).forEach(z => out.push({ lo: z.lo, hi: z.hi, t: z.t, col: '16,185,129', title: 'BUY? SUPPORTO ' + z.name }));
  if (L.pb) out.push({ lo: L.pb.lo, hi: L.pb.hi, t: L.pb.t, col: L.pb.dir === 1 ? '16,185,129' : '239,68,68', title: (L.pb.dir === 1 ? 'BUY? ' : 'SELL? ') + 'PULLBACK M1' });
  const near = out.filter(z => Math.abs(z.lo - L.price) < 8 * L.atr || Math.abs(z.hi - L.price) < 8 * L.atr);
  if (near.length) S.zoneRange = { min: Math.min(...near.map(z => z.lo)), max: Math.max(...near.map(z => z.hi)) };
  return out;
}

// Layer grafico personalizzato: fasce tratteggiate estese a destra con etichetta su 3 righe
function drawOverlay() {
  const cv = $('#overlay'), wrap = $('#chartWrap');
  const w = wrap.clientWidth, h = wrap.clientHeight, dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, w, h);
  if (!series || !S.zones.length) return;
  const ts = chart.timeScale(), plotW = ts.width(), fs = clamp(w / 34, 10, 13);
  const price = S.lastPrice;
  octx.save(); octx.beginPath(); octx.rect(0, 0, plotW, h); octx.clip();
  for (const z of S.zones) {
    const yT = series.priceToCoordinate(z.hi), yB = series.priceToCoordinate(z.lo);
    if (yT == null || yB == null) continue;
    const hgt = Math.max(5, yB - yT);
    let x1 = ts.timeToCoordinate(bucketSec(z.t, S.tf));
    x1 = x1 == null ? 0 : clamp(x1, 0, plotW - 20);
    octx.fillStyle = 'rgba(' + z.col + ',.13)'; octx.fillRect(x1, yT, plotW - x1, hgt);
    octx.setLineDash([5, 4]); octx.strokeStyle = 'rgba(' + z.col + ',.9)'; octx.lineWidth = 1;
    octx.strokeRect(x1 + .5, yT + .5, plotW - x1 - 1, hgt);
    octx.setLineDash([]);
    const dist = price < z.lo ? z.lo - price : (price > z.hi ? price - z.hi : 0);
    const yc = yT + hgt / 2, rx = plotW - 8;
    octx.textAlign = 'right'; octx.textBaseline = 'middle';
    octx.font = (fs - 1) + 'px system-ui'; octx.fillStyle = 'rgb(' + z.col + ')'; octx.fillText(z.title, rx, yc - fs - 1);
    octx.font = 'bold ' + (fs + 1) + 'px system-ui'; octx.fillText(f2(z.lo) + '–' + f2(z.hi), rx, yc);
    octx.font = (fs - 1) + 'px system-ui'; octx.fillStyle = '#9ca3af'; octx.fillText('A ' + f2(dist) + ' USD', rx, yc + fs + 1);
  }
  octx.restore();
}
function overlayLoop() {
  try {
    if (series) {
      const r = chart.timeScale().getVisibleLogicalRange(), ref = S.zones.length ? S.zones[0].hi : (S.lastPrice || 0);
      const sig = [$('#chartWrap').clientWidth, $('#chartWrap').clientHeight, r ? r.from.toFixed(2) + r.to.toFixed(2) : '', series.priceToCoordinate(ref), series.priceToCoordinate(ref + 1), S.zoneVer, S.tf].join('|');
      if (sig !== ovSig) { ovSig = sig; drawOverlay(); }
    }
  } catch (e) { /* il grafico può non essere ancora pronto */ }
  requestAnimationFrame(overlayLoop);
}

// ---------- motore ----------
function recompute(force) {
  const c1 = feed.data[1];
  if (!c1 || c1.length < 80) return;
  const idx = lastClosedIdx(c1);
  if (idx < 60) return;
  const key = c1[idx].t + '|' + feed.data[5].length + '|' + feed.data[30].length + '|' + feed.data[60].length;
  if (!force && key === S.key) return;
  if (!force && feed.isStale()) return; // feed vecchio: nessun nuovo segnale
  S.key = key;
  const P = ST.prepare(feed.data, S.cfg);
  if (!P[1]) return;
  const sp = feed.spread(U.spreadFb);
  S.P = P; S.lastIdx = idx; S.lastT = c1[idx].t; S.spreadInfo = sp;
  S.run = ST.analyze(P, S.cfg, idx, sp.value);
  S.zones = shownZones(); S.zoneVer++;
  updateMarkers(); renderStats(); renderLive();
}
function flush() {
  flushT = 0;
  try {
    if (pend.reset) { pend.reset = false; S.key = ''; S.run = null; S.zones = []; S.status = null; loadSeries(); recompute(true); centerView(); }
    if (pend.candle.has(S.tf)) pushLive();
    if (pend.candle.has(1)) recompute(false);
    pend.candle.clear(); pend.tick = false;
    S.lastPrice = feed.lastPrice();
    checkFollowed();
    renderLive();
  } catch (e) { console.error(e); }
}

// ---------- stato del pannello ----------
function computeStatus() {
  if (!S.run) return { title: 'NESSUN INGRESSO', cls: 'dim', sub: feed.state.msg };
  if (feed.isStale()) return { stale: true, title: 'FEED OFFLINE / VECCHIO', cls: 'bad', sub: 'Ultimo tick ' + (Number.isFinite(feed.ageSec()) ? feed.ageSec() + ' s fa' : 'mai ricevuto') + ' (limite 15 s): nuovi ingressi sospesi.' };
  const R = S.run, plan = R.open, c1 = feed.data[1];
  if (plan && S.lastIdx - plan.i < S.cfg.validBars) {
    let hit = false;
    for (let j = idxByTime(c1, S.lastT) + 1; j < c1.length; j++) {
      const k = c1[j];
      if (plan.dir === 1 ? (k.l <= plan.sl || k.h >= plan.entry + plan.tp) : (k.h >= plan.sl || k.l <= plan.entry - plan.tp)) { hit = true; break; }
    }
    if (!hit) return { title: plan.dir === 1 ? 'BUY ATTIVO' : 'SELL ATTIVO', cls: plan.dir === 1 ? 'buy' : 'sell', plan, sub: plan.reason + ' · segnale di ' + (S.lastIdx - plan.i) + ' candele fa', obstacle: plan.obstacle };
  }
  const L = R.last;
  if (L.state === 'CONTESA') return { title: 'AREA CONTESA', cls: 'warn', sub: L.reason, obstacle: L.obstacle };
  return { title: 'NESSUN INGRESSO', cls: 'dim', sub: L.reason || 'In attesa di setup', obstacle: L.obstacle };
}

function renderLive() {
  if (!feed.data[1]) return;
  const prevKey = S.status ? S.status.title + (S.status.plan ? S.status.plan.t : '') : '';
  const st = S.status = computeStatus();
  const el = $('#stateMain'); el.textContent = st.title; el.className = 'stateMain ' + st.cls;
  $('#stateSub').textContent = st.sub || '';
  document.title = st.title + ' · XAUUSD';
  const plan = st.plan, L = S.run && S.run.last, sess = ST.sessionInfo(Date.now());
  const ctx = (plan ? plan.ctx : (L && L.ctx)) || {};
  $('#ctxPills').innerHTML = [5, 30, 60].map(tf => { const v = ctx[tf] || 0; return '<span class="pill ' + (v > 0 ? 'u' : v < 0 ? 'd' : '') + '">' + ST.TF_NAME[tf] + ' ' + (v > 0 ? '↑' : v < 0 ? '↓' : '–') + '</span>'; }).join('');
  $('#fSession').textContent = sess.name + (sess.liquid ? ' · liquida' : '') + (U.source === 'binance' && sess.closed ? ' (PAXG scambia 24/7)' : '');
  const ob = st.obstacle;
  $('#fObs').textContent = ob ? ob.name + ' ' + f2(ob.lo) + '–' + f2(ob.hi) + ' (a ' + f2(ob.dist) + ' USD)' : '—';
  $('#fDirLabel').textContent = plan ? 'Ingresso ' + (plan.dir === 1 ? 'BUY' : 'SELL') : 'Ingresso BUY / SELL';
  $('#fEntry').textContent = plan ? f2(plan.entry) : '—';
  $('#fSl').textContent = plan ? f2(plan.sl) + '  (−' + f2(plan.risk) + ')' : '—';
  $('#fTp').textContent = plan ? f2(plan.entry + plan.dir * plan.tp) + '  (+' + plan.tp.toFixed(2) + ')' : '—';
  $('#fRr').textContent = plan ? plan.rr.toFixed(2) + '  (spread ' + f2(plan.spread) + (S.spreadInfo.estimated ? ' stimato' : '') + ')' : '—';
  if (plan) {
    const risk$ = U.capital * U.riskPct / 100, lots = risk$ / ((plan.risk + plan.spread) * U.contract);
    $('#fLots').textContent = (lots >= 0.01 ? (Math.floor(lots * 100) / 100).toFixed(2) : '<0.01') + ' lotti (rischio ' + f2(risk$) + ' USD)';
  } else $('#fLots').textContent = '—';
  const lvl = feed.state.level, age = feed.ageSec();
  $('#fConn').textContent = st.stale ? 'OFFLINE / VECCHIO' : (plan ? 'ONLINE · setup attivo' : 'ONLINE · attesa setup');
  $('#fConn').style.color = st.stale ? '#ef4444' : (lvl === 'ok' ? '#10b981' : '#f59e0b');
  $('#followBtn').disabled = !plan || !!st.stale;
  // footer
  const bid = feed.tick.bid, ask = feed.tick.ask, sp = feed.spread(U.spreadFb);
  $('#fBook').textContent = Number.isFinite(bid) && Number.isFinite(ask) ? 'BID ' + f2(bid) + ' · ASK ' + f2(ask) + ' · spread ' + f2(sp.value) + ' USD' + (sp.estimated ? ' (stimato)' : '') : 'BID — · ASK — · spread ' + f2(sp.value) + ' USD (stimato)';
  $('#fFeed').textContent = 'Feed: ' + (feed.state.msg || '—') + (Number.isFinite(age) ? ' · ultimo tick ' + age + ' s fa' : '');
  $('#fFeed').style.color = st.stale ? '#ef4444' : '#9ca3af';
  $('#feedLabel').textContent = feed.label || '—';
  const planKey = st.title + (plan ? plan.t : '');
  if (planKey !== prevKey) drawPlanLines();
  renderFollow();
}

function renderStats() {
  if (!S.run) return;
  const s = S.run.stats, sg = S.run.signals;
  const pf = Number.isFinite(s.pf) ? s.pf.toFixed(2) : (s.pf === Infinity ? '∞' : '—');
  $('#stats').innerHTML =
    '<div class="stat"><b>' + s.n + '</b><span>Trade chiusi (' + sg.length + ' segnali)</span></div>' +
    '<div class="stat"><b>' + (Number.isFinite(s.winrate) ? s.winrate.toFixed(1) + '%' : '—') + '</b><span>Win rate</span></div>' +
    '<div class="stat"><b>' + (s.net >= 0 ? '+' : '') + f2(s.net) + ' USD</b><span>Netto per oncia (spread incluso)</span></div>' +
    '<div class="stat"><b>' + pf + '</b><span>Profit factor</span></div>';
  const rows = sg.slice(-10).reverse().map(x => '<tr><td>' + fmtLocal(x.t / 1000, true) + '</td><td>' + (x.dir === 1 ? 'BUY' : 'SELL') + '</td><td>' + f2(x.entry) + '</td><td class="' + (x.net > 0 ? 'g' : x.net < 0 ? 'r' : '') + '">' + (x.outcome === 'OPEN' ? 'aperto' : x.outcome + ' ' + (x.net > 0 ? '+' : '') + f2(x.net)) + '</td></tr>').join('');
  $('#sigTable').innerHTML = '<tr><th>Ora</th><th>Lato</th><th>Entry</th><th>Esito (USD)</th></tr>' + (rows || '<tr><td colspan="4">Nessun segnale nello storico caricato</td></tr>');
}

// ---------- "Seguo questo trade" (paper/demo locale) ----------
function followResult(f, outcome) {
  const usd = outcome === 'TP' ? f.tp - f.spread : -f.risk - f.spread;
  const lots = f.lots || 0;
  return { usd, pips: usd * 10, money: usd * U.contract * lots };
}
function renderFollow() {
  const f = S.followed, b = $('#followBox');
  if (!f) { b.style.display = 'none'; return; }
  b.style.display = 'block';
  const head = '<b>' + (f.dir === 1 ? 'BUY' : 'SELL') + '</b> @ ' + f2(f.entry) + ' · SL ' + f2(f.sl) + ' · TP ' + f2(f.entry + f.dir * f.tp) + '<br>';
  let body;
  if (f.done) {
    const r = followResult(f, f.result);
    body = (f.result === 'TP' ? '<span class="g">TP raggiunto</span>' : '<span class="r">SL colpito</span>') + ' · ' + (r.usd >= 0 ? '+' : '') + f2(r.usd) + ' USD/oz · ' + (r.pips >= 0 ? '+' : '') + r.pips.toFixed(1) + ' pips' + (f.lots ? ' · ' + (r.money >= 0 ? '+' : '') + f2(r.money) + ' USD demo (' + f.lots.toFixed(2) + ' lotti)' : '');
  } else {
    const cur = ((S.lastPrice - f.entry) * f.dir - f.spread);
    body = '<span style="color:#f59e0b">In corso</span> · P/L flottante ' + (cur >= 0 ? '+' : '') + f2(cur) + ' USD/oz (' + (cur * 10).toFixed(1) + ' pips)';
  }
  b.innerHTML = head + body + '<br><button id="unfollow" class="ghost" type="button" style="margin-top:6px;min-height:30px;padding:4px 10px">' + (f.done ? 'Chiudi' : 'Smetti di seguire') + '</button>';
  $('#unfollow').onclick = () => { S.followed = null; store.set('follow', null); renderFollow(); };
}
function checkFollowed() {
  const f = S.followed;
  if (!f || f.done) return;
  const c1 = feed.data[1];
  for (let j = Math.max(0, idxByTime(c1, f.since - 60000)); j < c1.length; j++) {
    const k = c1[j];
    if (k.t + 60000 <= f.since) continue;
    const slHit = f.dir === 1 ? k.l <= f.sl : k.h >= f.sl;
    const tpHit = f.dir === 1 ? k.h >= f.entry + f.tp : k.l <= f.entry - f.tp;
    if (slHit || tpHit) {
      f.done = true; f.result = slHit ? 'SL' : 'TP'; store.set('follow', f);
      const r = followResult(f, f.result);
      const msg = (f.dir === 1 ? 'BUY' : 'SELL') + ': ' + (f.result === 'TP' ? 'TARGET RAGGIUNTO' : 'STOP LOSS COLPITO') + ' · ' + (r.usd >= 0 ? '+' : '') + f2(r.usd) + ' USD · ' + (r.pips >= 0 ? '+' : '') + r.pips.toFixed(1) + ' pips';
      toast(msg); notify(msg); beep(f.result === 'TP' ? SND_TP : SND_SL);
      try { if (navigator.vibrate) navigator.vibrate([250, 120, 250]); } catch (e) { /* ignora */ }
      return;
    }
  }
}
function followNow() {
  const p = S.status && S.status.plan;
  if (!p) return;
  const risk$ = U.capital * U.riskPct / 100, lots = Math.floor(risk$ / ((p.risk + p.spread) * U.contract) * 100) / 100;
  S.followed = { dir: p.dir, entry: p.entry, sl: p.sl, tp: p.tp, risk: p.risk, spread: p.spread, lots, since: Date.now(), done: false };
  store.set('follow', S.followed);
  ensureAudio();
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignora */ }
  beep([[660, 0.1]]);
  toast('Trade seguito in modalità demo: avviso a TP / SL (tieni la pagina aperta)');
  renderFollow();
}

// ---------- impostazioni ----------
const SCHEMA = [
  ['minRR', 'RR netto minimo', 0.1], ['tpShort', 'Target breve USD (virgole)', null], ['tpExt', 'Target esteso USD (virgole)', null],
  ['zoneW', 'Larghezza zone (× ATR)', 0.05], ['obsStrength', 'Forza minima zone-ostacolo', 0.5], ['minRoom', 'Spazio minimo S/R (USD)', 0.25],
  ['bodyAtr', 'Corpo ≥ × ATR', 0.05], ['bodyPct', 'Corpo ≥ % del range', 0.05], ['closePct', 'Chiusura entro % del range', 0.05],
  ['maxRangeAtr', 'Blocca candele > × ATR', 0.1], ['minCtx', 'Contesto MTF minimo (−3…3)', 1], ['slBuf', 'Buffer stop (× ATR)', 0.05],
  ['validBars', 'Validità setup (candele)', 1], ['zonesPerSide', 'Zone mostrate per lato', 1], ['sessOnly', 'Solo sessioni liquide (0/1)', 1]
];
function buildStratSettings() {
  $('#stratSettings').innerHTML = SCHEMA.map(([k, l, st]) => '<label for="st_' + k + '">' + l + '</label><input id="st_' + k + '" ' + (st === null ? 'type="text"' : 'type="number" step="' + st + '"') + ' value="' + (Array.isArray(S.cfg[k]) ? S.cfg[k].join(',') : (typeof S.cfg[k] === 'boolean' ? (S.cfg[k] ? 1 : 0) : S.cfg[k])) + '">').join('');
}
function applyStrat() {
  const cfg = Object.assign({}, S.cfg);
  for (const [k, , st] of SCHEMA) {
    const v = $('#st_' + k).value;
    if (st === null) { const a = v.split(',').map(parseFloat).filter(x => Number.isFinite(x) && x > 0); if (a.length) cfg[k] = a; }
    else { const n = parseFloat(v); if (Number.isFinite(n)) cfg[k] = k === 'sessOnly' ? n === 1 : n; }
  }
  S.cfg = cfg; store.set('cfg', cfg); recompute(true); toast('Parametri applicati');
}
function readPrefs() {
  U.source = $('#srcSel').value; U.provider = $('#provSel').value; U.apiKey = $('#apiKey').value.trim();
  U.pollSec = Math.max(10, parseInt($('#pollSec').value, 10) || 20);
  U.bridgeUrl = $('#bridgeUrl').value.trim() || 'http://localhost:8765'; U.bridgeToken = $('#bridgeToken').value.trim();
  U.sound = $('#soundOn').checked;
  U.capital = Math.max(1, parseFloat($('#capital').value) || 1000); U.riskPct = Math.max(0.01, parseFloat($('#riskPct').value) || 1);
  U.contract = Math.max(1, parseFloat($('#contract').value) || 100);
  const sp = parseFloat($('#spreadFb').value); U.spreadFb = Number.isFinite(sp) && sp >= 0 ? sp : 0.4;
  store.set('prefs', U);
}
function fillPrefs() {
  $('#srcSel').value = U.source; $('#provSel').value = U.provider; $('#apiKey').value = U.apiKey; $('#pollSec').value = U.pollSec;
  $('#bridgeUrl').value = U.bridgeUrl; $('#bridgeToken').value = U.bridgeToken; $('#soundOn').checked = U.sound;
  $('#capital').value = U.capital; $('#riskPct').value = U.riskPct; $('#contract').value = U.contract; $('#spreadFb').value = U.spreadFb;
  showGroups();
}
const SRC_NOTE = {
  binance: 'PAXG è un token ancorato all\'oro: segue lo spot con uno scarto di alcuni dollari. Per l\'XAUUSD esatto usa il bridge MT5.',
  api: 'Serve una tua API key. I piani gratuiti hanno limiti giornalieri di richieste: controlla i limiti del provider. Il bid/ask non è disponibile: lo spread è stimato.',
  mt5: 'Richiede mt5_bridge.py in esecuzione sul PC con MetaTrader 5 aperto (localhost oppure tunnel Cloudflare).',
  demo: 'Dati casuali: servono solo per provare l\'interfaccia, anche a mercato chiuso.'
};
function showGroups() {
  const v = $('#srcSel').value;
  $('#grpApi').style.display = v === 'api' ? 'grid' : 'none';
  $('#grpMt5').style.display = v === 'mt5' ? 'grid' : 'none';
  $('#srcNote').textContent = SRC_NOTE[v];
}
function applySource() {
  readPrefs(); showGroups();
  S.key = ''; S.run = null; S.zones = []; S.status = null;
  $('#chartMsg').style.display = 'none';
  feed.setSource({ source: U.source, provider: U.provider, apiKey: U.apiKey, pollSec: U.pollSec, bridgeUrl: U.bridgeUrl, bridgeToken: U.bridgeToken });
  renderLive();
}

// ---------- eventi UI ----------
function bindUI() {
  $('#tfbar').addEventListener('click', e => {
    const b = e.target.closest('button[data-tf]');
    if (!b) return;
    S.tf = +b.dataset.tf;
    document.querySelectorAll('#tfbar .tf').forEach(x => x.classList.toggle('on', x === b));
    S.zones = shownZones(); S.zoneVer++; loadSeries(); centerView();
  });
  $('#reloadBtn').onclick = () => { applySource(); toast('Dati ricaricati'); };
  $('#centerBtn').onclick = centerView;
  const exp = on => {
    $('#chartCard').classList.toggle('expanded', on); document.body.classList.toggle('lock', on);
    $('#expandBtn').textContent = on ? 'Riduci grafico' : 'Espandi grafico';
    try { if (on && document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {}); else if (!on && document.fullscreenElement) document.exitFullscreen(); } catch (e) { /* ignora */ }
    setTimeout(centerView, 120);
  };
  $('#expandBtn').onclick = () => exp(!$('#chartCard').classList.contains('expanded'));
  $('#collapseBtn').onclick = () => exp(false);
  $('#followBtn').onclick = followNow;
  $('#srcSel').addEventListener('change', applySource);          // cambio sorgente immediato, senza ricaricare la pagina
  $('#applySrc').onclick = applySource;
  ['soundOn', 'capital', 'riskPct', 'contract', 'spreadFb'].forEach(id => $('#' + id).addEventListener('change', () => { readPrefs(); renderLive(); }));
  $('#applyStrat').onclick = applyStrat;
  $('#resetStrat').onclick = () => { S.cfg = Object.assign({}, ST.DEFAULTS); store.set('cfg', {}); buildStratSettings(); recompute(true); toast('Parametri ripristinati'); };
}

// ---------- avvio ----------
(async function init() {
  fillPrefs(); buildStratSettings(); bindUI();
  const ok = await waitLWC(10000);
  if (ok) initChart();
  else { const m = $('#chartMsg'); m.textContent = 'Impossibile caricare Lightweight Charts dal CDN (jsDelivr / unpkg). Controlla la connessione e ricarica la pagina.'; m.style.display = 'flex'; }
  applySource();
  setInterval(() => { S.lastPrice = feed.lastPrice(); renderLive(); }, 1000);
})();
