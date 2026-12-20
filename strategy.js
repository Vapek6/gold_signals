// strategy.js — Motore price action XAUUSD (JavaScript puro, zero dipendenze)
// Zone dinamiche M1/M5/M30/H1 · forza candela M1 (ATR14) · contesto MTF · area contesa · SL/TP netti di spread.
// Tutte le funzioni lavorano su candele CHIUSE: l'ultima candela "in formazione" non genera mai segnali.

export const TFS_DATA = [1, 5, 15, 30, 60];
export const TFS_ZONES = [1, 5, 30, 60];
export const TF_NAME = { 1: 'M1', 5: 'M5', 15: 'M15', 30: 'M30', 60: 'H1' };
const TF_W = { 1: 1, 5: 2, 30: 3, 60: 4 };

export const DEFAULTS = {
  atrLen: 14, zoneW: 0.55, minStrength: 1, obsStrength: 2, pivM1: 5, pivHTF: 3, lookback: 150,
  // forza candela
  bodyAtr: 0.8, bodyPct: 0.65, closePct: 0.20, rejWick: 0.60, maxRangeAtr: 2.8,
  // anti-inseguimento
  maxFromZoneAtr: 1.8, extMoveAtr: 3.5,
  // stop e target (USD)
  slBuf: 0.10, swingBars: 6, minRiskAtr: 0.5,
  spread: 0.40, minRR: 1.5, tpShort: [2.0, 1.75, 1.5], tpExt: [3.0, 3.5, 4.0], clearance: 0.10, nearObsAtr: 0.30,
  // contesto e area contesa
  minCtx: 1, minRoom: 2.0, pbLo: 0.30, pbHi: 0.50, validBars: 3,
  // backtest / varie
  maxHold: 60, btBars: 1200, zonesPerSide: 1, sessOnly: false
};

// ---------- sessioni (America/New_York, gestisce l'ora legale) ----------
const NYF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function sessionInfo(ms) {
  const p = {};
  for (const x of NYF.formatToParts(new Date(ms))) p[x.type] = x.value;
  const h = (+p.hour % 24) + (+p.minute) / 60, wd = p.weekday;
  const closed = wd === 'Sat' || (wd === 'Fri' && h >= 17) || (wd === 'Sun' && h < 18);
  let name = 'Fuori sessione', liquid = false;
  if (closed) name = 'Mercato chiuso (weekend)';
  else if (h >= 2 && h < 8) { name = 'Londra'; liquid = true; }
  else if (h >= 8 && h < 12) { name = 'New York · overlap'; liquid = true; }
  else if (h >= 12 && h < 17) name = 'New York PM';
  else if (h >= 20 || h < 2) name = 'Asia';
  return { name, liquid, closed };
}

// ---------- indicatori ----------
function ema(v, n) {
  const k = 2 / (n + 1), out = new Array(v.length).fill(NaN);
  let e = NaN;
  for (let i = 0; i < v.length; i++) {
    e = i === 0 ? v[i] : v[i] * k + e * (1 - k);
    if (i >= n - 1) out[i] = e;
  }
  return out;
}
function atr(cs, n) {
  const out = new Array(cs.length).fill(NaN);
  let a = NaN, sum = 0;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i], pc = i ? cs[i - 1].c : c.c;
    const tr = Math.max(c.h - c.l, Math.abs(c.h - pc), Math.abs(c.l - pc));
    if (i < n) { sum += tr; if (i === n - 1) { a = sum / n; out[i] = a; } }
    else { a = (a * (n - 1) + tr) / n; out[i] = a; }
  }
  return out;
}
function pivots(cs, L, R) {
  const out = [];
  for (let i = L; i < cs.length - R; i++) {
    let isH = true, isL = true;
    for (let k = 1; k <= L && (isH || isL); k++) {
      if (cs[i - k].h >= cs[i].h) isH = false;
      if (cs[i - k].l <= cs[i].l) isL = false;
    }
    for (let k = 1; k <= R && (isH || isL); k++) {
      if (cs[i + k].h > cs[i].h) isH = false;
      if (cs[i + k].l < cs[i].l) isL = false;
    }
    if (isH) out.push({ i, conf: i + R, p: cs[i].h, k: 'H' });
    if (isL) out.push({ i, conf: i + R, p: cs[i].l, k: 'L' });
  }
  return out;
}
function prep(cs, tf, cfg) {
  const closes = cs.map(c => c.c);
  const L = tf === 1 ? cfg.pivM1 : cfg.pivHTF;
  const piv = pivots(cs, L, L);
  return { tf, c: cs, ema20: ema(closes, 20), ema50: ema(closes, 50), atr: atr(cs, cfg.atrLen), piv, confs: piv.map(p => p.conf) };
}
// P[tf] per i timeframe usati dalla strategia. data[tf] = array di candele {t(ms),o,h,l,c,v}
export function prepare(data, cfg) {
  const P = {};
  for (const tf of TFS_ZONES) if (data[tf] && data[tf].length > 40) P[tf] = prep(data[tf], tf, cfg);
  return P;
}

function lastClosed(cs, tf, T) { // ultimo indice j con cs[j].t + tf*60000 <= T
  const ms = tf * 60000;
  let lo = 0, hi = cs.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (cs[m].t + ms <= T) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}
function lastConf(confs, j) {
  let lo = 0, hi = confs.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (confs[m] <= j) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}

// ---------- zone S/R ----------
// Pivot di M1/M5/M30/H1, clusterizzati e pesati. Il ruolo (RES/SUP) dipende dalla posizione del prezzo.
export function buildZones(P, T, price, atr1, cfg) {
  const w = Math.max(cfg.zoneW * atr1, 0.01);
  const raw = [];
  for (const tf of TFS_ZONES) {
    const d = P[tf];
    if (!d) continue;
    const j = lastClosed(d.c, tf, T);
    if (j < 0) continue;
    for (let q = lastConf(d.confs, j); q >= 0; q--) {
      const pv = d.piv[q];
      if (pv.i < j - cfg.lookback) break;
      const lo = pv.k === 'H' ? pv.p - w : pv.p;
      const hi = pv.k === 'H' ? pv.p : pv.p + w;
      raw.push({ lo, hi, tf, wt: TF_W[tf], t: d.c[pv.i].t });
    }
  }
  raw.sort((a, b) => (a.lo + a.hi) - (b.lo + b.hi));
  const zones = [];
  for (const z of raw) {
    const last = zones[zones.length - 1];
    if (last && (z.lo + z.hi) / 2 - (last.lo + last.hi) / 2 <= w * 1.2 && Math.max(last.hi, z.hi) - Math.min(last.lo, z.lo) <= 2.5 * w) {
      last.lo = Math.min(last.lo, z.lo); last.hi = Math.max(last.hi, z.hi);
      last.s += z.wt; last.n++;
      if (z.wt > last.wt) { last.wt = z.wt; last.tf = z.tf; }
      if (z.t > last.t) last.t = z.t;
    } else zones.push({ lo: z.lo, hi: z.hi, tf: z.tf, wt: z.wt, s: z.wt, n: 1, t: z.t });
  }
  const out = [];
  for (const z of zones) {
    if (z.s < cfg.minStrength) continue;
    z.role = z.lo > price ? 'RES' : (z.hi < price ? 'SUP' : 'IN');
    z.name = TF_NAME[z.tf];
    out.push(z);
  }
  return { zones: out, w };
}

// Zona di pullback: ritracciamento (pbLo..pbHi) dell'ultimo impulso M1
function pullbackZone(P1, i, atr1, cfg) {
  const c = P1.c, j = lastConf(P1.confs, i);
  if (j < 0) return null;
  const pv = P1.piv[j], price = c[i].c;
  let lo = Infinity, hi = -Infinity;
  for (let k = pv.i; k <= i; k++) { lo = Math.min(lo, c[k].l); hi = Math.max(hi, c[k].h); }
  if (pv.k === 'H') {
    const leg = pv.p - lo;
    if (hi > pv.p || leg < 1.5 * atr1) return null;
    const zl = lo + cfg.pbLo * leg, zh = lo + cfg.pbHi * leg;
    if (price > zh) return null;
    return { dir: -1, lo: zl, hi: zh, leg, name: 'M1', t: c[pv.i].t };
  }
  const leg = hi - pv.p;
  if (lo < pv.p || leg < 1.5 * atr1) return null;
  const zl = hi - cfg.pbHi * leg, zh = hi - cfg.pbLo * leg;
  if (price < zl) return null;
  return { dir: 1, lo: zl, hi: zh, leg, name: 'M1', t: c[pv.i].t };
}

// Candela di impulso (corpo >= 0.8 ATR, >= 65% del range, chiusura nell'ultimo 20%)
function impulseDir(c, atr1, cfg) {
  const rng = c.h - c.l;
  if (!(rng > 0)) return 0;
  const body = Math.abs(c.c - c.o);
  if (body < cfg.bodyAtr * atr1 || body < cfg.bodyPct * rng) return 0;
  if (c.c > c.o && (c.h - c.c) <= cfg.closePct * rng) return 1;
  if (c.c < c.o && (c.c - c.l) <= cfg.closePct * rng) return -1;
  return 0;
}

// ---------- valutazione di una candela M1 chiusa ----------
export function evaluate(P, i, cfg, spread) {
  const sp = Number.isFinite(spread) ? spread : cfg.spread;
  const P1 = P[1], c = P1.c[i], atr1 = P1.atr[i];
  const R = { state: 'NONE', reason: '', i, t: c.t, price: c.c, zones: [], ctx: {}, ctxScore: 0, obstacle: null, res: null, sup: null, pb: null, atr: atr1, spread: sp };
  if (!(atr1 > 0) || i < 20) { R.reason = 'Dati insufficienti (servono più candele)'; return R; }
  const T = c.t + 60000, tol = 0.15 * atr1;
  const bz = buildZones(P, T, c.c, atr1, cfg);
  R.zones = bz.zones; R.w = bz.w;
  R.res = bz.zones.filter(z => z.role === 'RES').sort((a, b) => a.lo - b.lo)[0] || null;
  R.sup = bz.zones.filter(z => z.role === 'SUP').sort((a, b) => b.hi - a.hi)[0] || null;
  R.pb = pullbackZone(P1, i, atr1, cfg);

  // Contesto M5 / M30 / H1: +1 rialzista, -1 ribassista (prezzo vs EMA50 ed EMA20/EMA50)
  let cs = 0, avail = 0;
  for (const tf of [5, 30, 60]) {
    const d = P[tf]; let s = 0;
    if (d) {
      const j = lastClosed(d.c, tf, T);
      if (j >= 0 && !Number.isNaN(d.ema50[j])) {
        avail++;
        const cl = d.c[j].c;
        if (cl > d.ema50[j] && d.ema20[j] > d.ema50[j]) s = 1;
        else if (cl < d.ema50[j] && d.ema20[j] < d.ema50[j]) s = -1;
      }
    }
    R.ctx[tf] = s; cs += s;
  }
  R.ctxScore = cs;

  // AREA CONTESA: supporto e resistenza troppo compressi attorno al prezzo
  const sig = bz.zones.filter(z => z.s >= cfg.obsStrength);
  const rS = sig.filter(z => z.lo > c.c).sort((a, b) => a.lo - b.lo)[0];
  const sS = sig.filter(z => z.hi < c.c).sort((a, b) => b.hi - a.hi)[0];
  if (rS && sS && rS.lo - sS.hi < cfg.minRoom) {
    R.state = 'CONTESA';
    R.reason = 'Supporto e resistenza troppo vicini (' + (rS.lo - sS.hi).toFixed(2) + ' USD). Attendere un nuovo setup.';
    R.obstacle = { name: rS.name, lo: rS.lo, hi: rS.hi, dist: rS.lo - c.c };
    return R;
  }
  if (cfg.sessOnly && !sessionInfo(c.t).liquid) { R.reason = 'Fuori dalle sessioni liquide (filtro attivo)'; return R; }
  const rng = c.h - c.l;
  if (rng > cfg.maxRangeAtr * atr1) { R.reason = 'Candela fuori norma (range > ' + cfg.maxRangeAtr + ' ATR): bloccata'; return R; }

  // Setup candidati
  const prev = P1.c[i - 1];
  const imp = impulseDir(c, atr1, cfg);
  const lw = Math.min(c.o, c.c) - c.l, uw = c.h - Math.max(c.o, c.c);
  const cands = [];
  for (const z of bz.zones) {
    if (imp === 1) {
      const crossing = prev.c <= z.hi + tol;
      if (crossing && c.o <= z.hi + tol && c.c > z.hi && c.h >= z.hi) cands.push({ dir: 1, type: 'Rottura di resistenza', z, edge: z.hi });
      else if (!crossing && c.l <= z.hi + tol && c.l >= z.lo - 0.6 * atr1 && c.c > z.hi) cands.push({ dir: 1, type: 'Candela forte su supporto', z, edge: z.hi });
    } else if (imp === -1) {
      const crossing = prev.c >= z.lo - tol;
      if (crossing && c.o >= z.lo - tol && c.c < z.lo && c.l <= z.lo) cands.push({ dir: -1, type: 'Rottura di supporto', z, edge: z.lo });
      else if (!crossing && c.h >= z.lo - tol && c.h <= z.hi + 0.6 * atr1 && c.c < z.lo) cands.push({ dir: -1, type: 'Candela forte su resistenza', z, edge: z.lo });
    }
    // Rifiuto forte: ombra che penetra la zona e viene riassorbita (ombra >= 60% del range), chiusura netta fuori
    if (rng > 0 && rng >= 0.7 * atr1) {
      if (lw >= cfg.rejWick * rng && c.l <= z.hi + tol && c.l >= z.lo - 0.6 * atr1 && c.c > z.hi) cands.push({ dir: 1, type: 'Rifiuto forte su supporto', z, edge: z.hi });
      if (uw >= cfg.rejWick * rng && c.h >= z.lo - tol && c.h <= z.hi + 0.6 * atr1 && c.c < z.lo) cands.push({ dir: -1, type: 'Rifiuto forte su resistenza', z, edge: z.lo });
    }
  }
  const pb = R.pb;
  if (pb && imp === pb.dir && c.l <= pb.hi + tol && c.h >= pb.lo - tol) {
    const mid = (pb.lo + pb.hi) / 2;
    if ((imp === 1 && c.c > mid) || (imp === -1 && c.c < mid)) {
      cands.push({ dir: imp, type: 'Ripresa dopo pullback', z: { lo: pb.lo, hi: pb.hi, name: 'M1', s: 1, pullback: true }, edge: imp === 1 ? pb.hi : pb.lo });
    }
  }
  if (!cands.length) { R.reason = imp ? 'Candela ' + (imp === 1 ? 'rialzista' : 'ribassista') + ' forte ma senza livello utile' : 'In attesa di una candela M1 forte o di un rifiuto su un livello'; return R; }
  cands.sort((a, b) => b.z.s - a.z.s);
  const pick = cands[0], dir = pick.dir;

  // Contesto MTF coerente
  if (avail > 0 && cs * dir < cfg.minCtx) {
    R.reason = 'Contesto M5/M30/H1 non allineato (punteggio ' + (cs > 0 ? '+' : '') + cs + ' contro ' + (dir === 1 ? 'BUY' : 'SELL') + ')';
    return R;
  }
  // Non inseguire: prezzo già lontano dalla zona di origine o movimento esteso
  if ((c.c - pick.edge) * dir > cfg.maxFromZoneAtr * atr1) { R.reason = 'Prezzo già lontano dalla zona di origine: non inseguito'; return R; }
  const k6 = P1.c[i - 6];
  if (k6 && (c.c - k6.c) * dir > cfg.extMoveAtr * atr1) { R.reason = 'Movimento già esteso nelle ultime candele: non inseguito'; return R; }

  // Stop oltre lo swing locale (+ micro-buffer)
  let sw = dir === 1 ? Infinity : -Infinity;
  for (let k = i - cfg.swingBars + 1; k <= i; k++) sw = dir === 1 ? Math.min(sw, P1.c[k].l) : Math.max(sw, P1.c[k].h);
  let sl = dir === 1 ? sw - cfg.slBuf * atr1 : sw + cfg.slBuf * atr1;
  let risk = (c.c - sl) * dir;
  if (risk < cfg.minRiskAtr * atr1) { risk = cfg.minRiskAtr * atr1; sl = c.c - dir * risk; }

  // Ostacolo: livello opposto (M1/M5/M30/H1) sul percorso del target o troppo vicino all'ingresso
  let obs = null;
  for (const z of bz.zones) {
    if (z === pick.z || z.s < cfg.obsStrength) continue;
    const ahead = dir === 1 ? z.hi > c.c : z.lo < c.c;
    if (!ahead) continue;
    const dist = Math.max(dir === 1 ? z.lo - c.c : c.c - z.hi, 0);
    if (!obs || dist < obs.dist) obs = { name: z.name, lo: z.lo, hi: z.hi, dist };
  }
  R.obstacle = obs;
  if (obs && obs.dist < cfg.nearObsAtr * atr1) {
    R.state = 'CONTESA';
    R.reason = 'Livello opposto ' + obs.name + ' troppo vicino all\'ingresso (' + obs.dist.toFixed(2) + ' USD).';
    return R;
  }
  const maxTp = obs ? obs.dist - cfg.clearance * atr1 : Infinity;

  // Target: prima breve (1.5-2.0 USD), poi esteso (3-4 USD), sempre con RR netto >= minRR
  const cand = [...cfg.tpShort, ...cfg.tpExt];
  let tp = null, rrSel = 0;
  for (const t of cand) {
    if (t > maxTp) continue;
    const rr = (t - sp) / (risk + sp);
    if (rr >= cfg.minRR) { tp = t; rrSel = rr; break; }
  }
  if (tp === null) {
    const feasible = cand.some(t => (t - sp) / (risk + sp) >= cfg.minRR);
    if (obs && feasible) {
      R.state = 'CONTESA';
      R.reason = 'Il livello opposto ' + obs.name + ' (a ' + obs.dist.toFixed(2) + ' USD) ostacola target, costi e rischio dello stop.';
    } else R.reason = 'RR netto < ' + cfg.minRR + ' (stop ' + risk.toFixed(2) + ' USD, spread ' + sp.toFixed(2) + ' USD): setup scartato';
    return R;
  }
  R.state = dir === 1 ? 'BUY' : 'SELL';
  R.dir = dir; R.entry = c.c; R.sl = sl; R.tp = tp; R.tpPrice = c.c + dir * tp; R.risk = risk; R.rr = rrSel;
  R.type = pick.type; R.reason = pick.type + (tp <= 2 ? ' · target breve' : ' · target esteso');
  return R;
}

// ---------- backtest sullo storico caricato ----------
function simulate(c1, sig, lastIdx, cfg) {
  const dir = sig.dir, tpP = sig.entry + dir * sig.tp, sp = sig.spread;
  const end = Math.min(lastIdx, sig.i + cfg.maxHold);
  for (let j = sig.i + 1; j <= end; j++) {
    const k = c1[j];
    const slHit = dir === 1 ? k.l <= sig.sl : k.h >= sig.sl;
    const tpHit = dir === 1 ? k.h >= tpP : k.l <= tpP;
    if (slHit) return { exit: j, outcome: 'SL', net: -sig.risk - sp };
    if (tpHit) return { exit: j, outcome: 'TP', net: sig.tp - sp };
  }
  if (sig.i + cfg.maxHold <= lastIdx) {
    const k = c1[sig.i + cfg.maxHold];
    return { exit: sig.i + cfg.maxHold, outcome: 'TIME', net: (k.c - sig.entry) * dir - sp };
  }
  return null;
}

// Esegue il motore su tutte le candele chiuse recenti. Un solo trade alla volta (nessuna sovrapposizione).
export function analyze(P, cfg, lastIdx, liveSpread) {
  const c1 = P[1].c, sigs = [];
  let busy = -1, open = null;
  const start = Math.max(60, lastIdx - cfg.btBars);
  for (let i = start; i <= lastIdx; i++) {
    if (i <= busy) continue;
    const r = evaluate(P, i, cfg, i === lastIdx ? liveSpread : undefined);
    if (r.state !== 'BUY' && r.state !== 'SELL') continue;
    const sig = { i, t: r.t, dir: r.dir, entry: r.entry, sl: r.sl, tp: r.tp, risk: r.risk, rr: r.rr, type: r.type, ctx: r.ctx, atr: r.atr, spread: r.spread, obstacle: r.obstacle, reason: r.reason };
    const out = simulate(c1, sig, lastIdx, cfg);
    if (out) { Object.assign(sig, out); busy = out.exit; }
    else { sig.outcome = 'OPEN'; open = sig; busy = lastIdx + 1; }
    sigs.push(sig);
  }
  const closed = sigs.filter(s => s.outcome !== 'OPEN');
  const wins = closed.filter(s => s.net > 0), loss = closed.filter(s => s.net <= 0);
  const gw = wins.reduce((a, s) => a + s.net, 0), gl = -loss.reduce((a, s) => a + s.net, 0);
  const stats = {
    n: closed.length, wins: wins.length, losses: loss.length,
    winrate: closed.length ? wins.length / closed.length * 100 : NaN,
    net: closed.reduce((a, s) => a + s.net, 0),
    pf: gl > 0 ? gw / gl : (gw > 0 ? Infinity : NaN)
  };
  return { signals: sigs, open, stats, last: evaluate(P, lastIdx, cfg, liveSpread) };
}
