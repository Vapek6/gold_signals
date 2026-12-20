// feed.js — Gestione dati live: WebSocket + REST, fallback e staleness guard.
// Sorgenti: 'binance' (PAXG/USDT, gratuito) · 'api' (Twelve Data / Finnhub, chiave utente) · 'mt5' (bridge locale) · 'demo'.
// Sicurezza: nessuna credenziale di broker, nessun saldo, nessun ordine. Solo prezzi in sola lettura.

export const TFS = [1, 5, 15, 30, 60];
const MAX_CANDLES = 2500;
const TF_BIN = { 1: '1m', 5: '5m', 15: '15m', 30: '30m', 60: '1h' };
const BIN_REV = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60 };
const BIN_SYMBOL = 'PAXGUSDT';
const BIN_REST = ['https://data-api.binance.vision', 'https://api.binance.com'];
const BIN_WS = ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'];
const TD_INT = { 1: '1min', 5: '5min', 15: '15min', 30: '30min', 60: '1h' };

export const STALE_MS = 15000; // oltre questa età dell'ultimo tick: FEED OFFLINE / VECCHIO

const emptyData = () => ({ 1: [], 5: [], 15: [], 30: [], 60: [] });
const num = x => { const n = Number(x); return Number.isFinite(n) ? n : NaN; };

export function mergeCandle(arr, c) {
  if (!Number.isFinite(c.t) || !Number.isFinite(c.o) || !Number.isFinite(c.h) || !Number.isFinite(c.l) || !Number.isFinite(c.c)) return;
  const last = arr[arr.length - 1];
  if (!last || c.t > last.t) arr.push(c);
  else if (c.t === last.t) arr[arr.length - 1] = c;
  else {
    let k = arr.length - 1;
    while (k >= 0 && arr[k].t > c.t) k--;
    if (k >= 0 && arr[k].t === c.t) arr[k] = c; else arr.splice(k + 1, 0, c);
  }
  if (arr.length > MAX_CANDLES) arr.splice(0, arr.length - MAX_CANDLES);
}

export function aggregate(m1, tf) {
  if (tf === 1) return m1.slice();
  const ms = tf * 60000, out = [];
  let cur = null;
  for (const c of m1) {
    const b = Math.floor(c.t / ms) * ms;
    if (!cur || cur.t !== b) { cur = { t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }; out.push(cur); }
    else { cur.h = Math.max(cur.h, c.h); cur.l = Math.min(cur.l, c.l); cur.c = c.c; cur.v += c.v; }
  }
  return out;
}

function mkRng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
export function demoSeries(n, seed, endT) {
  const r = mkRng(seed), nrm = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  let p = 3640, drift = 0, left = 0;
  const out = [], t0 = endT - n * 60000;
  for (let i = 0; i < n; i++) {
    if (left <= 0) { drift = [-0.12, 0, 0.12][Math.floor(r() * 3)] * (0.5 + r()); left = 20 + Math.floor(r() * 70); }
    left--;
    const o = p, sig = 0.55 + 0.35 * r(), imp = r() < 0.06 ? (r() < 0.5 ? -3.6 : 3.6) : 0;
    let x = o, h = o, l = o;
    for (let k = 0; k < 4; k++) { x += drift / 4 + nrm() * sig / 2 + imp / 4; h = Math.max(h, x); l = Math.min(l, x); }
    h += r() * 0.3; l -= r() * 0.3;
    p = x;
    out.push({ t: t0 + i * 60000, o: +o.toFixed(2), h: +Math.max(h, o, x).toFixed(2), l: +Math.min(l, o, x).toFixed(2), c: +x.toFixed(2), v: Math.round(50 + r() * 200) });
  }
  return out;
}

export class Feed {
  // cb: { onData(type, tf), onStatus(msg, level) }
  constructor(cb = {}) {
    this.cb = cb;
    this.data = emptyData();
    this.tick = { bid: NaN, ask: NaN, t: 0 };   // t = ms (orologio locale) dell'ultimo dato ricevuto
    this.cfg = {};
    this.timers = [];
    this.ws = null;
    this.gen = 0;
    this.staleMs = STALE_MS;
    this.estimatedSpread = false;
    this.lastWs = 0;
    this.label = '';
    this.state = { msg: 'Non connesso', level: 'warn' };
  }

  // ----- utilità -----
  emit(type, tf) { try { if (this.cb.onData) this.cb.onData(type, tf); } catch (e) { console.error(e); } }
  status(msg, level) { this.state = { msg, level }; try { if (this.cb.onStatus) this.cb.onStatus(msg, level); } catch (e) { console.error(e); } }
  touch(ageMs = 0) { this.tick.t = Date.now() - Math.max(0, ageMs); }
  every(gen, ms, fn) {
    const id = setInterval(async () => {
      if (gen !== this.gen) return;
      try { await fn(); } catch (e) { if (gen === this.gen) this.status('Feed: ' + e.message, 'warn'); }
    }, ms);
    this.timers.push(id);
  }
  pushCandle(tf, c) { mergeCandle(this.data[tf], c); }
  stop() {
    this.gen++;
    this.timers.forEach(clearInterval); this.timers = [];
    if (this.ws) { try { this.ws.onclose = null; this.ws.onerror = null; this.ws.close(); } catch (e) { /* ignora */ } this.ws = null; }
  }
  isStale(now = Date.now()) { return !this.tick.t || (now - this.tick.t) > this.staleMs; }
  ageSec(now = Date.now()) { return this.tick.t ? Math.round((now - this.tick.t) / 1000) : Infinity; }
  // Spread corrente in USD: reale se bid/ask disponibili, altrimenti stima dall'impostazione
  spread(fallback) {
    const s = this.tick.ask - this.tick.bid;
    if (!this.estimatedSpread && Number.isFinite(s) && s >= 0) return { value: s, estimated: false };
    return { value: Number.isFinite(fallback) ? fallback : 0.4, estimated: true };
  }
  lastPrice() { const a = this.data[1]; return a.length ? a[a.length - 1].c : NaN; }

  // ----- avvio / cambio sorgente senza ricaricare la pagina -----
  async setSource(cfg) {
    this.stop();
    const gen = this.gen;
    this.cfg = cfg || {};
    this.data = emptyData();
    this.tick = { bid: NaN, ask: NaN, t: 0 };
    this.estimatedSpread = false;
    this.lastWs = 0;
    this.staleMs = STALE_MS;
    this.emit('reset');
    try {
      switch (this.cfg.source) {
        case 'api': await this.startApi(gen); break;
        case 'mt5': await this.startMt5(gen); break;
        case 'demo': await this.startDemo(gen); break;
        default: await this.startBinance(gen);
      }
    } catch (e) {
      if (gen === this.gen) this.status('Errore feed: ' + e.message, 'bad');
    }
  }

  // ======================= 1) BINANCE PAXG (WebSocket + REST, senza API key) =======================
  async binRest(path) {
    let err;
    for (const h of BIN_REST) {
      try {
        const r = await fetch(h + path, { cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.json();
      } catch (e) { err = e; }
    }
    throw err || new Error('Binance non raggiungibile');
  }
  async binKlines(tf, limit) {
    const j = await this.binRest('/api/v3/klines?symbol=' + BIN_SYMBOL + '&interval=' + TF_BIN[tf] + '&limit=' + limit);
    return j.map(k => ({ t: k[0], o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]) }));
  }
  async binBook() {
    const j = await this.binRest('/api/v3/ticker/bookTicker?symbol=' + BIN_SYMBOL);
    this.tick.bid = num(j.bidPrice); this.tick.ask = num(j.askPrice);
  }
  async startBinance(gen) {
    this.label = 'Binance PAXG/USDT (proxy oro)';
    this.status('Caricamento storico PAXG…', 'warn');
    for (const tf of TFS) {
      const c = await this.binKlines(tf, tf === 1 ? 1000 : 800);
      if (gen !== this.gen) return;
      this.data[tf] = c;
    }
    try { await this.binBook(); } catch (e) { /* il WS fornirà il book */ }
    if (gen !== this.gen) return;
    this.touch();
    this.emit('reset');
    this.status('ONLINE · feed PAXG', 'ok');
    this.openBinanceWS(gen, 0, 0);
    // Fallback REST se il WebSocket tace (>8 s) e riallineamento periodico dei TF alti
    let n = 0;
    this.every(gen, 3000, async () => {
      n++;
      if (Date.now() - this.lastWs > 8000) {
        const c = await this.binKlines(1, 3);
        for (const k of c) this.pushCandle(1, k);
        await this.binBook();
        this.touch(); this.emit('candle', 1); this.emit('tick');
      }
      if (n % 20 === 0) for (const tf of TFS.slice(1)) { for (const k of await this.binKlines(tf, 3)) this.pushCandle(tf, k); this.emit('candle', tf); }
    });
  }
  openBinanceWS(gen, hostIdx, attempt) {
    if (gen !== this.gen) return;
    const streams = TFS.map(tf => BIN_SYMBOL.toLowerCase() + '@kline_' + TF_BIN[tf]).concat(BIN_SYMBOL.toLowerCase() + '@bookTicker').join('/');
    let ws;
    try { ws = new WebSocket(BIN_WS[hostIdx % BIN_WS.length] + '/stream?streams=' + streams); }
    catch (e) { setTimeout(() => this.openBinanceWS(gen, hostIdx + 1, attempt + 1), 3000); return; }
    this.ws = ws;
    ws.onopen = () => { attempt = 0; this.status('ONLINE · feed PAXG (WebSocket)', 'ok'); };
    ws.onmessage = ev => { if (gen === this.gen) this.onBinanceMsg(ev.data); };
    ws.onerror = () => { try { ws.close(); } catch (e) { /* ignora */ } };
    ws.onclose = () => {
      if (gen !== this.gen) return;
      this.status('WebSocket chiuso: uso REST e riconnessione…', 'warn');
      setTimeout(() => this.openBinanceWS(gen, hostIdx + 1, attempt + 1), Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)));
    };
  }
  onBinanceMsg(raw) {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    const d = m.data || m;
    if (d && d.e === 'kline' && d.k) {
      const tf = BIN_REV[d.k.i];
      if (!tf) return;
      this.pushCandle(tf, { t: d.k.t, o: num(d.k.o), h: num(d.k.h), l: num(d.k.l), c: num(d.k.c), v: num(d.k.v) });
      this.lastWs = Date.now(); this.touch();
      this.emit('candle', tf);
    } else if (d && d.b !== undefined && d.a !== undefined) {
      this.tick.bid = num(d.b); this.tick.ask = num(d.a);
      this.lastWs = Date.now(); this.touch();
      this.emit('tick');
    }
  }

  // ======================= 2) API CLOUD con chiave utente (Twelve Data / Finnhub) =======================
  async apiSeries(tf, n) {
    const key = (this.cfg.apiKey || '').trim();
    if (!key) throw new Error('Inserisci la API key');
    if (this.cfg.provider === 'finnhub') {
      const to = Math.floor(Date.now() / 1000), from = to - tf * 60 * (n + 5);
      const r = await fetch('https://finnhub.io/api/v1/forex/candle?symbol=OANDA:XAU_USD&resolution=' + tf + '&from=' + from + '&to=' + to + '&token=' + encodeURIComponent(key));
      const j = await r.json();
      if (!r.ok || j.error) throw new Error('Finnhub: ' + (j.error || 'HTTP ' + r.status) + ' (le candele forex possono richiedere un piano a pagamento)');
      if (j.s !== 'ok' || !j.t) return [];
      return j.t.map((t, i) => ({ t: t * 1000, o: num(j.o[i]), h: num(j.h[i]), l: num(j.l[i]), c: num(j.c[i]), v: num(j.v ? j.v[i] : 0) || 0 }));
    }
    const r = await fetch('https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=' + TD_INT[tf] + '&outputsize=' + n + '&timezone=UTC&order=ASC&apikey=' + encodeURIComponent(key));
    const j = await r.json();
    if (j.status === 'error' || !j.values) throw new Error('Twelve Data: ' + (j.message || 'risposta non valida'));
    return j.values.map(v => ({ t: Date.parse(String(v.datetime).replace(' ', 'T') + 'Z'), o: num(v.open), h: num(v.high), l: num(v.low), c: num(v.close), v: num(v.volume) || 0 }));
  }
  apiQuote() {
    // Le API gratuite non danno bid/ask: lo spread viene stimato dall'impostazione
    const p = this.lastPrice();
    if (Number.isFinite(p)) { this.tick.bid = p; this.tick.ask = p; }
    this.estimatedSpread = true;
  }
  async startApi(gen) {
    const prov = this.cfg.provider === 'finnhub' ? 'Finnhub' : 'Twelve Data';
    this.label = prov + ' XAU/USD';
    const poll = Math.max(10, Number(this.cfg.pollSec) || 20);
    this.staleMs = Math.max(STALE_MS, poll * 3000); // il polling REST è più lento di un WebSocket
    this.status('Caricamento storico ' + prov + '…', 'warn');
    for (const tf of TFS) {
      const c = await this.apiSeries(tf, tf === 1 ? 1000 : 500);
      if (gen !== this.gen) return;
      this.data[tf] = c;
    }
    this.apiQuote(); this.touch(); this.emit('reset');
    this.status('ONLINE · ' + prov + ' (polling ' + poll + 's)', 'ok');
    let n = 0;
    this.every(gen, poll * 1000, async () => {
      n++;
      for (const k of await this.apiSeries(1, 3)) this.pushCandle(1, k);
      if (n % Math.max(4, Math.round(180 / poll)) === 0) for (const tf of TFS.slice(1)) for (const k of await this.apiSeries(tf, 3)) this.pushCandle(tf, k);
      this.apiQuote(); this.touch();
      for (const tf of TFS) this.emit('candle', tf);
      this.emit('tick');
    });
  }

  // ======================= 3) BRIDGE LOCALE MT5 (mt5_bridge.py) =======================
  bridgeUrl(path) {
    const base = (this.cfg.bridgeUrl || 'http://localhost:8765').replace(/\/+$/, '');
    const tok = this.cfg.bridgeToken ? (path.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(this.cfg.bridgeToken) : '';
    return base + path + tok;
  }
  async bridgeRates(tf, count) {
    const r = await fetch(this.bridgeUrl('/rates?tf=' + tf + '&count=' + count), { cache: 'no-store' });
    if (r.status === 401) throw new Error('token del bridge errato');
    if (!r.ok) throw new Error('bridge HTTP ' + r.status);
    const j = await r.json();
    this.applyBridgeTick(j);
    return j.candles.map(k => ({ t: k[0], o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]) }));
  }
  applyBridgeTick(j) {
    if (Number.isFinite(j.bid) && Number.isFinite(j.ask)) { this.tick.bid = j.bid; this.tick.ask = j.ask; }
    // age_ms è calcolata dal PC del bridge: indipendente da fusi orari e orologio del telefono
    this.touch(Number.isFinite(j.age_ms) ? j.age_ms : 0);
  }
  async startMt5(gen) {
    this.label = 'MT5 bridge (XAUUSD)';
    this.status('Connessione al bridge MT5…', 'warn');
    for (const tf of TFS) {
      const c = await this.bridgeRates(tf, tf === 1 ? 1500 : 600);
      if (gen !== this.gen) return;
      this.data[tf] = c;
    }
    this.emit('reset');
    this.status('ONLINE · bridge MT5', 'ok');
    this.openBridgeWS(gen, 0);
    this.every(gen, 2000, async () => {
      if (Date.now() - this.lastWs < 5000) return; // il WebSocket funziona
      for (const k of await this.bridgeRates(1, 3)) this.pushCandle(1, k);
      this.emit('candle', 1); this.emit('tick');
    });
  }
  openBridgeWS(gen, attempt) {
    if (gen !== this.gen) return;
    const url = this.bridgeUrl('/ws').replace(/^http/, 'ws');
    let ws;
    try { ws = new WebSocket(url); } catch (e) { return; }
    this.ws = ws;
    ws.onopen = () => { attempt = 0; this.status('ONLINE · bridge MT5 (WebSocket)', 'ok'); };
    ws.onmessage = ev => {
      if (gen !== this.gen) return;
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      this.lastWs = Date.now();
      this.applyBridgeTick(m);
      if (m.bars) for (const tf of TFS) { const b = m.bars[tf]; if (b) { for (const k of b) this.pushCandle(tf, { t: k[0], o: num(k[1]), h: num(k[2]), l: num(k[3]), c: num(k[4]), v: num(k[5]) }); this.emit('candle', tf); } }
      this.emit('tick');
    };
    ws.onerror = () => { try { ws.close(); } catch (e) { /* ignora */ } };
    ws.onclose = () => {
      if (gen !== this.gen) return;
      setTimeout(() => this.openBridgeWS(gen, attempt + 1), Math.min(15000, 1000 * 2 ** Math.min(attempt, 4)));
    };
  }

  // ======================= 4) DEMO (dati simulati, anche a mercato chiuso) =======================
  async startDemo(gen) {
    this.label = 'DEMO · dati simulati';
    const m1 = demoSeries(3500, 20260101, Math.floor(Date.now() / 60000) * 60000);
    for (const tf of TFS) this.data[tf] = aggregate(m1, tf);
    this.demoPrice = m1[m1.length - 1].c;
    this.touch(); this.emit('reset');
    this.status('DEMO · dati simulati', 'warn');
    this.every(gen, 1000, () => this.demoStep());
  }
  demoStep() {
    const now = Date.now(), m1 = this.data[1];
    this.demoPrice += (Math.random() - 0.5) * 0.9;
    const price = +this.demoPrice.toFixed(2);
    for (const tf of TFS) {
      const arr = this.data[tf], ms = tf * 60000, b = Math.floor(now / ms) * ms, last = arr[arr.length - 1];
      if (b > last.t) arr.push({ t: b, o: last.c, h: Math.max(last.c, price), l: Math.min(last.c, price), c: price, v: 1 });
      else { last.h = Math.max(last.h, price); last.l = Math.min(last.l, price); last.c = price; last.v += 1; }
      this.emit('candle', tf);
    }
    void m1;
    this.tick.bid = +(price - 0.2).toFixed(2); this.tick.ask = +(price + 0.2).toFixed(2);
    this.touch(); this.emit('tick');
  }
}
