// M15 LAB: simulasi paper TERPISAH untuk membandingkan beberapa "plan M15" dengan H1.
// - Memakai penyimpanan sendiri (store 'lab'); TIDAK menulis ke state Control Tower, TIDAK menyentuh logika H1, TIDAK ada order real.
// - Satu pemindaian god() per simbol dipakai bersama oleh semua profil, jadi tidak menambah kuota data.
// - Semua hasil dalam satuan R (1R = jarak entry ke SL), sudah dikurangi biaya spread, supaya adil dibandingkan antar plan.
const core = require('./core');
const tower = require('./tower');
const livelab = require('./livelab'), liveq = require('./liveq');
const { SIGS, EXTRA, guardSl, htfDir, h1Trend, volRatio, effRatio } = require('./labsig');

const BAD = ['TERLEWAT', 'BATAL', 'PASAR SEPI'];
const BAR_MIN = 15;
// Profil bawaan. Tiap profil = satu hipotesis cara memperbaiki winrate M15. Semuanya bisa diubah dari dashboard.
const PROFILES = {
  asis: { name: 'M15-ASIS', desc: 'Aturan M15 sekarang (market, 6/7, keluar saat God 62 berbalik). Pembanding untuk membuktikan masalahnya.', on: true, entry: 'market', hMin: 5, mMin: 6, exit: 'g62', tpR: 2, beR: 0, room: false, sess: null, cool: 0, reject: false, maxOpen: 3 },
  tp2: { name: 'M15-TP2', desc: 'Entry sama dengan ASIS, tetapi keluar di TP 2R + SL geser ke BE setelah +1R. Menguji apakah masalahnya ada di cara keluar.', on: true, entry: 'market', hMin: 5, mMin: 6, exit: 'tp', tpR: 2, beR: 1, room: false, sess: null, cool: 0, reject: false, maxOpen: 3 },
  zona: { name: 'M15-ZONA', desc: 'LIMIT di tepi zona H1, hanya terisi jika candle M15 menolak zona (tutup kembali searah), sesi aktif, TP 2R + BE.', on: true, entry: 'limit', hMin: 6, mMin: 0, exit: 'tp', tpR: 2, beR: 1, room: true, sess: [7, 20], cool: 8, reject: true, maxOpen: 3 },
  selektif: { name: 'M15-SELEKTIF', desc: 'Market hanya jika M15 7/7, H1 7/8, ada ruang ke target H1, sesi aktif, jeda setelah rugi. Sedikit trade, kualitas tinggi.', on: true, entry: 'market', hMin: 7, mMin: 7, exit: 'tp', tpR: 2, beR: 1, room: true, sess: [7, 20], cool: 8, reject: false, maxOpen: 3 }
};
Object.assign(PROFILES, EXTRA);
const DEF = { enabled: true, costR: 0.1, onlyExness: true, profiles: {} };
const fresh = () => ({ open: {}, pend: {}, trades: {}, elig: {}, until: {}, used: {}, skip: {}, last: {}, log: [], since: Date.now(), lastRun: null });

const getCfg = async store => {
  const c = (await store.get('config', { type: 'json' }).catch(() => null)) || {};
  const profiles = {}; for (const id of Object.keys(PROFILES)) profiles[id] = { ...PROFILES[id], ...((c.profiles || {})[id] || {}) };
  return { enabled: c.enabled !== false, costR: isFinite(c.costR) ? +c.costR : DEF.costR, onlyExness: c.onlyExness !== false, profiles, live: { ...livelab.LIVE_DEF, ...(c.live || {}) } };
};
const getState = async store => ({ ...fresh(), ...((await store.get('state', { type: 'json' }).catch(() => null)) || {}) });
const hourOf = t => { const h = parseInt(String(t).slice(11, 13), 10); return isFinite(h) ? h : null; };
const inSess = (p, t) => { if (!p.sess) return true; const h = hourOf(t); if (h == null) return true; const [a, b] = p.sess; return a <= b ? h >= a && h < b : h >= a || h < b; };
const ev = (st, s, m) => { st.log.unshift({ t: Date.now(), s, m }); if (st.log.length > 60) st.log.length = 60; };
const sgn = d => (d === 'BUY' ? 1 : -1);

// Biaya spread dalam R: dari spesifikasi EA bila ada (spread dalam satuan harga), selain itu biaya tetap costR.
function costOf(specs, sym, risk, costR) {
  try {
    const nm = core.exName(sym).replace(/[^A-Za-z0-9._#-]/g, '').slice(0, 24), sp = (specs || []).find(x => x.s === nm);
    if (sp && sp.spr > 0 && risk > 0) return +Math.min(1, sp.spr / risk).toFixed(3);
  } catch (e) { /* abaikan */ }
  return costR;
}

function close(st, id, p, res, px, lastT, costR) {
  const risk = Math.abs(p.entry - p.sl0) || 1e-9, gross = sgn(p.dir) * (px - p.entry) / risk, R = +(gross - p.cost).toFixed(2), pct = +(sgn(p.dir) * (px - p.entry) / p.entry * 100).toFixed(3);
  (st.trades[id] = st.trades[id] || []).unshift({ s: p.s, dir: p.dir, entry: p.entry, sl: p.sl0, tp: p.tp, res, exit: px, R, cost: p.cost, tOpen: p.tOpen, tClose: Date.now(), bar: p.t0, hour: hourOf(p.t0), hOk: p.hOk, mOk: p.mOk, be: !!p.be, trl: !!p.trl, sig: p.sig || null, pct, tb: lastT, mfe: p.mfe != null ? +(p.mfe / risk).toFixed(2) : undefined, mae: p.mae != null ? +(p.mae / risk).toFixed(2) : undefined });
  if (st.trades[id].length > 200) st.trades[id].length = 200;
  st.open[id] = (st.open[id] || []).filter(x => x !== p);
  return R;
}

// Satu langkah untuk satu profil dan satu simbol. g = hasil core.god (dihitung sekali dengan m15Min=1), v = candle M15 tertutup.
function stepProfile(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const lastT = v[v.length - 1].t, price = v[v.length - 1].c, key = id + '|' + sym, A = core.atr(v);
  st.open[id] = st.open[id] || []; st.pend[id] = st.pend[id] || []; st.used = st.used || {}; st.elig = st.elig || {}; st.until = st.until || {};
  // 1) posisi terbuka: SL dulu bila SL dan TP tersentuh di candle yang sama (konservatif)
  for (const p of st.open[id].filter(x => x.s === sym)) {
    let res = null, px = null; const risk = Math.abs(p.entry - p.sl0), b = sgn(p.dir);
    for (const x of v.filter(c => c.t > p.lastT)) {
      p.bars++;
      if (b > 0 ? x.l <= p.sl : x.h >= p.sl) { res = p.trl ? 'TRAIL' : p.be && Math.abs(p.sl - p.entry) < 1e-9 ? 'BE' : 'SL'; px = p.sl; break; }
      if (P.exit === 'tp' && p.tp != null && (b > 0 ? x.h >= p.tp : x.l <= p.tp)) { res = 'TP'; px = p.tp; break; }
      if (P.beR > 0 && !p.be && (b > 0 ? x.h - p.entry : p.entry - x.l) >= P.beR * risk) { p.be = true; p.sl = p.entry; } // berlaku mulai candle berikutnya
      if (P.trail > 0 && p.atr) { // SL mengekor: mulai setelah untung >= trailAt R, mengikuti ekstrem candle, berlaku mulai candle berikutnya
        const fav = b > 0 ? x.h - p.entry : p.entry - x.l;
        if (fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? x.h - P.trail * p.atr : x.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      }
    }
    p.lastT = lastT;
    if (!res && P.exit === 'g62' && g.g62 && g.g62.state && (p.dir === 'BUY') !== (g.g62.state === 'BUY')) { res = 'G62'; px = price; }
    if (!res && p.bars >= (P.exit === 'g62' ? 1000 : 96)) { res = 'TIMEOUT'; px = price; }
    if (res) {
      const R = close(st, id, p, res, px, lastT, cfg.costR);
      if (R <= 0 && P.cool > 0) st.until[key] = { bars: P.cool, from: lastT, n: 0 };
      ev(st, id, `${sym} ${p.dir} ditutup ${res} ${R > 0 ? '+' : ''}${R}R`);
    }
  }
  // 2) pending LIMIT
  for (const q of st.pend[id].filter(x => x.s === sym)) {
    let fill = null, why = null; const b = sgn(q.dir);
    for (const x of v.filter(c => c.t > q.lastT)) {
      q.bars++;
      if (b > 0 ? x.l <= q.sl : x.h >= q.sl) { why = 'zona jebol sebelum terisi'; break; }
      if (q.tp != null && (b > 0 ? x.h >= q.tp : x.l <= q.tp)) { why = 'target tercapai sebelum terisi'; break; }
      const touch = b > 0 ? x.l <= q.entry : x.h >= q.entry;
      if (touch && inSess(P, x.t)) {
        const rej = b > 0 ? x.c > q.entry : x.c < q.entry; // candle menolak zona: tutup kembali searah
        if (!P.reject || rej) { fill = x; break; }
      }
    }
    if (!fill && !why && q.bars >= (q.exp || 64)) why = 'kedaluwarsa (' + (q.exp || 64) + ' candle)';
    if (fill) {
      const cost = costOf(specs, sym, Math.abs(q.entry - q.sl), cfg.costR);
      const p = { s: sym, a: asset, dir: q.dir, entry: q.entry, sl: q.sl, sl0: q.sl, tp: q.tp, rr: q.rr, tOpen: Date.now(), t0: fill.t, lastT: fill.t, bars: 0, cost, hOk: q.hOk, mOk: q.mOk, be: false, atr: A, sig: q.sig || null };
      st.pend[id] = st.pend[id].filter(x => x !== q); st.open[id].push(p);
      // candle pengisi: bila SL ikut tersentuh di candle yang sama, hitung rugi (konservatif)
      if (b > 0 ? fill.l <= p.sl : fill.h >= p.sl) { close(st, id, p, 'SL', p.sl, lastT, cfg.costR); if (P.cool > 0) st.until[key] = { bars: P.cool, from: lastT, n: 0 }; ev(st, id, `${sym} ${p.dir} terisi lalu SL di candle yang sama -1R`); }
      else { p.lastT = fill.t; ev(st, id, `${sym} ${p.dir} LIMIT terisi @${p.entry} SL ${p.sl} TP ${p.tp}`); }
    } else if (why) { st.pend[id] = st.pend[id].filter(x => x !== q); ev(st, id, `${sym} ${q.dir} @${q.entry} dibatalkan: ${why}`); }
    else q.lastT = lastT;
  }
  // jeda setelah rugi (dihitung per candle yang sudah berlalu)
  const u = st.until[key]; let coolOn = false;
  if (u && typeof u === 'object') { u.n += v.filter(c => c.t > (u.seen || u.from)).length; u.seen = lastT; if (u.n >= u.bars) delete st.until[key]; else coolOn = true; }
  // 3) sinyal baru
  const planKey = [g.dir, g.entry, g.sl, g.tp1].join('|'), has = st.open[id].some(x => x.s === sym) || st.pend[id].some(x => x.s === sym), total = st.open[id].length + st.pend[id].length;
  const hOk = g.h.ok >= P.hMin && !BAD.includes(g.status) && g.sl != null && g.tp1 != null;
  if (P.entry === 'limit') {
    const pl = g.m && g.m.plan, buy = g.dir === 'BUY';
    const cur = st.pend[id].find(x => x.s === sym);
    const valid = hOk && pl && pl.entry != null && (buy ? pl.entry <= price : pl.entry >= price) && (pl.rr || 0) >= Math.max(P.tpR, 2) && (!P.room || (g.rr || 0) >= g.minRR);
    if (cur && (!valid || cur.planKey !== planKey)) { st.pend[id] = st.pend[id].filter(x => x !== cur); ev(st, id, `${sym} plan LIMIT diganti/dibatalkan (plan H1 berubah)`); }
    if (valid && !has && !coolOn && total < P.maxOpen && !st.pend[id].some(x => x.s === sym) && (st.used[key] !== planKey || false)) {
      const risk = Math.abs(pl.entry - pl.sl), tp = buy ? pl.entry + P.tpR * risk : pl.entry - P.tpR * risk;
      st.pend[id].push({ s: sym, dir: g.dir, entry: pl.entry, sl: pl.sl, tp: +tp.toFixed(price > 100 ? 2 : 5), rr: pl.rr, planKey, lastT, bars: 0, hOk: g.h.ok, mOk: g.m.ok });
      ev(st, id, `${sym} ${g.dir} LIMIT dipasang @${pl.entry} SL ${pl.sl} TP ${P.tpR}R`);
    }
  } else if (P.entry === 'sig') {
    const S = SIGS[P.sig];
    if (S && g.h.ok >= P.hMin && inSess(P, lastT) && !has && !coolOn && total < P.maxOpen) {
      let sg = null; try { sg = S({ v, vh, g, P, A, price, lastT }); } catch (e) { sg = null; st.sigErr = st.sigErr || {}; if (st.sigErr[id] !== e.message) { st.sigErr[id] = e.message; ev(st, 'ERR', `sinyal ${P.sig}: ${String(e.message).slice(0, 80)}`); } }
      if (sg && sg.tag !== st.used[key]) {
        const buy = sg.dir === 'BUY', en = sg.entry, sl = guardSl(sg.dir, en, sg.sl, A, sg._atrPad || 0);
        if (sl != null) {
          const risk = Math.abs(en - sl), d = price > 1000 ? 2 : price > 100 ? 3 : 5, tp = P.exit === 'tp' ? +(buy ? en + P.tpR * risk : en - P.tpR * risk).toFixed(d) : null;
          st.used[key] = sg.tag;
          if (sg.mode === 'limit') { st.pend[id].push({ s: sym, dir: sg.dir, entry: +en.toFixed(d), sl: +sl.toFixed(d), tp, rr: P.tpR, planKey: sg.tag, sig: P.sig, lastT, bars: 0, exp: sg.expire || 8, hOk: g.h.ok, mOk: g.m.ok }); ev(st, id, `${sym} ${sg.dir} LIMIT sinyal ${P.sig} @${en.toFixed(d)} SL ${sl.toFixed(d)}`); }
          else { st.open[id].push({ s: sym, a: asset, dir: sg.dir, entry: +en.toFixed(d), sl: +sl.toFixed(d), sl0: +sl.toFixed(d), tp, rr: P.tpR, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, risk, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A, sig: P.sig }); ev(st, id, `${sym} ${sg.dir} masuk sinyal ${P.sig} @${en.toFixed(d)} SL ${sl.toFixed(d)}${tp ? ' TP ' + tp : ' (SL mengekor)'}`); }
        }
      }
    }
  } else {
    const ok = hOk && g.m.ok >= P.mMin && g.m.entry != null && inSess(P, lastT) && (!P.room || g.m.tpBasis === 'struktur H1');
    const edge = ok && !st.elig[key];
    st.elig[key] = ok;
    if (edge && !has && !coolOn && total < P.maxOpen) {
      const buy = g.dir === 'BUY', en = g.m.entry, sl = g.m.sl, risk = Math.abs(en - sl);
      if (risk > 0) {
        const tp = P.exit === 'tp' ? +(buy ? en + P.tpR * risk : en - P.tpR * risk).toFixed(price > 100 ? 2 : 5) : null;
        const p = { s: sym, a: asset, dir: g.dir, entry: en, sl, sl0: sl, tp, rr: g.m.rr, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, risk, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A };
        st.open[id].push(p); st.used[key] = planKey;
        ev(st, id, `${sym} ${g.dir} market @${en} SL ${sl}${tp ? ' TP ' + tp : ' keluar saat God 62 berbalik'} (H1 ${g.h.ok}/8, M15 ${g.m.ok}/7)`);
      }
    }
  }
}

// ---------- Uji Trading God62 Baru: stop-and-reverse ----------
function stepFlip(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, A = core.atr(v), state = g.g62 && g.g62.state;
  st.open[id] = st.open[id] || []; st.flip = st.flip || {};
  if (!state || !(A > 0)) return;
  const prev = st.flip[key], seen = (st.last[sym] || {}).t; st.flip[key] = state;
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  // 1) posisi terbuka: SL keras (bila ada), lalu keluar saat God 62 berbalik
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT);
    if (p.hard) {
      const risk = Math.abs(p.entry - p.sl0);
      for (const c of news) {
        p.bars++;
        p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry); // penurunan terbesar terhadap harga masuk (harga)
        if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; } // SL dulu bila SL dan TP di candle yang sama (konservatif)
        if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
        const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
        p.mfe = Math.max(p.mfe || 0, fav);
        if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.be = true; p.sl = p.entry; } // berlaku mulai candle berikutnya
        if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
      }
    } else { p.bars += news.length; for (const c of news) { p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry); p.mfe = Math.max(p.mfe || 0, b > 0 ? c.h - p.entry : p.entry - c.l); } }
    p.lastT = lastT;
    if (!res && p.dir !== state) { res = 'FLIP'; px = price; }
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  // 2) masuk hanya pada pembalikan nyata yang terlihat oleh lab (bukan menebak posisi sebelum lab jalan)
  // Varian dengan konfirmasi (confirmN > 0) masuk setelah arah bertahan N candle; varian lain masuk tepat saat flip (perilaku lama).
  let entryNow;
  if (P.confirmN > 0) {
    st.flipRun = st.flipRun || {}; const r = st.flipRun[key], newN = seen ? Math.max(1, v.filter(c => c.t > seen).length) : 1;
    if (!r) st.flipRun[key] = { s: state, n: 1, done: true }; // pertama kali melihat simbol ini: waktu flip tidak diketahui, jangan masuk
    else if (r.s !== state) st.flipRun[key] = { s: state, n: 1, done: false };
    else r.n += newN;
    const q = st.flipRun[key]; entryNow = !q.done && q.n >= P.confirmN + 1; if (entryNow) q.done = true;
  } else entryNow = !!prev && prev !== state;
  if (!entryNow || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} flip ${state} terlewat (data terakhir ${Math.round(gap)} menit lalu), menunggu flip berikutnya`); return; }
  if (P.trendFilter && htfDir(vh) !== state) { ev(st, id, `${sym} flip ${state} dilewati: tidak searah tren EMA H1`); return; }
  if (P.sess && !inSess(P, lastT)) { ev(st, id, `${sym} flip ${state} dilewati: di luar sesi ${P.sess[0]}-${P.sess[1]}`); return; }
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { ev(st, id, `${sym} flip ${state} dilewati: pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.volX > 0) { const k = (P.confirmN || 0) + 1; let mx = 0; for (let i = v.length - k; i < v.length; i++) if (i >= 0) mx = Math.max(mx, volRatio(v, i).r); if (mx < P.volX) { ev(st, id, `${sym} flip ${state} dilewati: volume ${mx.toFixed(2)}x < ${P.volX}x`); return; } }
  const unit = P.riskAtr * A, buy = state === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.hardSl && P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir: state, entry: price, sl: P.hardSl ? sl0 : null, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h.ok, mOk: g.m.ok, be: false, atr: A, hard: !!P.hardSl, sig: 'flip' });
  ev(st, id, `${sym} FLIP → ${state} @${price}${P.hardSl ? ' SL ' + sl0 : ' (tanpa SL)'}${tp0 != null ? ' TP ' + tp0 : ''} (candle ${lastT})`);
}

// ---------- TREN-H1: ikut tren H1, ikut berbalik saat tren H1 berbalik ----------
function stepTrend(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym, state = g.g62 && g.g62.state, T = h1Trend(vh), A15 = core.atr(v);
  st.open[id] = st.open[id] || []; st.tr = st.tr || {};
  if (!T || !(A15 > 0)) return;
  const prevT = st.tr[key], seen = (st.last[sym] || {}).t, prevS = prevT ? prevT.s : null; st.tr[key] = { dir: T.dir, s: state, str: +T.str.toFixed(3) };
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  // 1) kelola posisi: SL/TP/impas/trailing (satuan ATR H1), lalu keluar bila tren H1 berbalik, tren melemah, atau setup tampak gagal
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.be = true; p.sl = p.entry; }
      if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
    }
    p.lastT = lastT;
    if (!res && p.dir !== T.dir) { res = 'H1FLIP'; px = price; }                                                        // tren H1 berbalik: keluar (lalu ikut arah baru di langkah masuk)
    else if (!res && P.weak > 0 && T.str < P.weak && (p.str0 || 0) >= P.weak * 1.5) { res = 'LEMAH'; px = price; }          // tren melemah sebelum benar-benar berbalik
    else if (!res && P.early && p.bars >= P.early.bars && (p.mfe || 0) / (risk || 1e-9) < P.early.mfe && b * (price - p.entry) / (risk || 1e-9) <= -P.early.adv) { res = 'EARLY'; px = price; } // setup gagal
    if (res) { const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  // 2) masuk: pullback selesai searah tren H1, atau tren H1 baru berbalik (ikut arah baru). Tidak masuk di langkah pertama (tidak ada riwayat).
  if (!prevT || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} tren ${T.dir} terlewat (data terakhir ${Math.round(gap)} menit lalu)`); return; }
  const rev = prevT.dir !== T.dir, pb = !!prevS && prevS !== T.dir && state === T.dir;
  const go = P.sig === 'pb' ? pb : P.sig === 'rev' ? rev : (pb || rev);
  if (!go) return;
  if (!rev && (T.str < P.strMin || (P.slope && !T.slopeOk))) { ev(st, id, `${sym} pullback ${T.dir} dilewati: tren H1 belum cukup kuat (${T.str.toFixed(2)} ATR < ${P.strMin}${P.slope && !T.slopeOk ? ' atau EMA50 tidak searah' : ''})`); return; }
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { ev(st, id, `${sym} ${T.dir} dilewati: pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.sess && !inSess(P, lastT)) { ev(st, id, `${sym} ${T.dir} dilewati: di luar sesi`); return; }
  const unit = P.riskAtr * T.atr, buy = T.dir === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir: T.dir, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: T.atr, str0: T.str, hard: true, sig: rev ? 'h1flip' : 'pullback' });
  ev(st, id, `${sym} ${rev ? 'TREN H1 BERBALIK → ikut ' : 'PULLBACK searah tren '}${T.dir} @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''} (kuat ${T.str.toFixed(2)} ATR)`);
}

// ---------- 3 ACUAN: H4 tren, H1 sinyal siap, M15 pemicu entry (God 62 pada tiap timeframe) ----------
function stepMtf(st, id, P, cfg, sym, g, v, specs, asset, vh = []) {
  const x = v[v.length - 1], lastT = x.t, price = x.c, key = id + '|' + sym;
  st.open[id] = st.open[id] || []; st.mt = st.mt || {};
  const M = core.mtf(vh, v, { alt4: P.alt4, alt1: P.alt1, alt15: P.alt15 }); if (!M) return;
  const D = M.g4.state, s1 = M.g1.state, s15 = M.g15.state, prev = st.mt[key], seen = (st.last[sym] || {}).t; st.mt[key] = { D, s1, s15 };
  const ms = t => Date.parse(String(t).replace(' ', 'T') + 'Z'), gap = seen ? (ms(lastT) - ms(seen)) / 60000 : 0, d = price > 1000 ? 2 : price > 100 ? 3 : 5;
  let closedBy = null;
  for (const p of st.open[id].filter(o => o.s === sym)) {
    let res = null, px = null; const b = sgn(p.dir), news = v.filter(c => c.t > p.lastT), risk = Math.abs(p.entry - p.sl0);
    for (const c of news) {
      p.bars++;
      p.mae = Math.max(p.mae || 0, b > 0 ? p.entry - c.l : c.h - p.entry);
      if (b > 0 ? c.l <= p.sl : c.h >= p.sl) { res = p.trl ? 'TRAIL' : (p.be && Math.abs(p.sl - p.entry) < 1e-9) ? 'BE' : 'SL'; px = p.sl; break; }
      if (p.tp != null && (b > 0 ? c.h >= p.tp : c.l <= p.tp)) { res = 'TP'; px = p.tp; p.mfe = Math.max(p.mfe || 0, Math.abs(p.tp - p.entry)); break; }
      const fav = b > 0 ? c.h - p.entry : p.entry - c.l;
      p.mfe = Math.max(p.mfe || 0, fav);
      if (P.beR > 0 && !p.be && fav >= P.beR * risk) { p.be = true; p.sl = p.entry; }
      if (P.trail > 0 && p.atr && fav >= (P.trailAt || 1) * risk) { const ns = b > 0 ? c.h - P.trail * p.atr : c.l + P.trail * p.atr; if (b > 0 ? ns > p.sl : ns < p.sl) { p.sl = ns; p.trl = true; } }
    }
    p.lastT = lastT;
    if (!res && P.exit === 'h4' && D !== p.dir) { res = 'H4FLIP'; px = price; }
    else if (!res && P.exit === 'h1' && s1 !== p.dir) { res = 'H1FLIP'; px = price; }
    else if (!res && P.exit === 'm15' && s15 !== p.dir) { res = 'M15FLIP'; px = price; }
    else if (!res && P.early && p.bars >= P.early.bars && (p.mfe || 0) / (risk || 1e-9) < P.early.mfe && b * (price - p.entry) / (risk || 1e-9) <= -P.early.adv) { res = 'EARLY'; px = price; }
    if (res) { closedBy = res; const R = close(st, id, p, res, px, lastT, cfg.costR), t = st.trades[id][0]; ev(st, id, `${sym} ${p.dir} ditutup ${res} ${t.pct > 0 ? '+' : ''}${t.pct}% (${R > 0 ? '+' : ''}${R}R)`); }
  }
  if (!prev || st.open[id].some(o => o.s === sym)) return;
  if (gap > 3 * (cfg.tfMin || 15)) { ev(st, id, `${sym} 3-acuan terlewat (data terakhir ${Math.round(gap)} menit lalu)`); return; }
  const ready = P.ready === 'fresh' ? (s1 === D && M.g1.age <= P.freshBars) : s1 === D;
  let go = false, rev = false;
  if (closedBy && P.reverse && (closedBy === 'H4FLIP' || closedBy === 'H1FLIP') && ready) { go = true; rev = true; }   // ikut berbalik saat tren berbalik
  else if (ready) go = P.trigger === 'h1' ? (prev.s1 !== D && s1 === D && s15 === D) : (prev.s15 !== D && s15 === D);
  if (!go) return;
  if (P.erMin > 0) { const er = effRatio(v, 20); if (er < P.erMin) { ev(st, id, `${sym} ${D} dilewati: pasar sideways (efisiensi ${er.toFixed(2)} < ${P.erMin})`); return; } }
  if (P.sess && !inSess(P, lastT)) { ev(st, id, `${sym} ${D} dilewati: di luar sesi`); return; }
  const A = P.unit === 'h4' ? M.atr4 : M.atr1, unit = P.riskAtr * A, buy = D === 'BUY', sl0 = +(buy ? price - unit : price + unit).toFixed(d), tp0 = P.tpR > 0 ? +(buy ? price + P.tpR * unit : price - P.tpR * unit).toFixed(d) : null;
  st.open[id].push({ s: sym, a: asset, dir: D, entry: price, sl: sl0, sl0, tp: tp0, tOpen: Date.now(), t0: lastT, lastT, bars: 0, cost: costOf(specs, sym, unit, cfg.costR), hOk: g.h ? g.h.ok : null, mOk: g.m ? g.m.ok : null, be: false, atr: A, hard: true, sig: rev ? 'ikut-berbalik' : '3-acuan' });
  ev(st, id, `${sym} 3 ACUAN → ${D} @${price} SL ${sl0}${tp0 != null ? ' TP ' + tp0 : ''} (H4 ${D} · H1 ${s1} · M15 ${s15})`);
}

const STRAT = { flip: stepFlip, trend: stepTrend, mtf: stepMtf }; // jenis entry yang dipakai varian eksperimen (pembukuan sama)
// ---------- statistik ----------
function wilsonLow(w, n) { if (!n) return 0; const z = 1.96, p = w / n, d = 1 + z * z / n, c = p + z * z / (2 * n), a = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return Math.max(0, (c - a) / d); }
function stats(tr, minN = 30) {
  const n = tr.length; if (!n) return { n: 0, verdict: 'belum ada trade' };
  const w = tr.filter(x => x.R > 0).length, l = tr.filter(x => x.R <= 0).length, sw = tr.filter(x => x.R > 0).reduce((a, b) => a + b.R, 0), sl = -tr.filter(x => x.R <= 0).reduce((a, b) => a + b.R, 0);
  let eq = 0, pk = 0, dd = 0; [...tr].reverse().forEach(x => { eq += x.R; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); });
  const tot = tr.reduce((a, b) => a + b.R, 0), exp = tot / n, pf = sl > 0 ? sw / sl : (sw > 0 ? 99 : 0), lo = wilsonLow(w, n);
  const res = {}; tr.forEach(x => { res[x.res] = (res[x.res] || 0) + 1; });
  const SES = { asia: [0, 7], london: [7, 13], ny: [13, 20], malam: [20, 24] }, ses = {};
  for (const [k, [a, b]] of Object.entries(SES)) { const q = tr.filter(x => x.hour != null && x.hour >= a && x.hour < b); if (q.length) ses[k] = { n: q.length, wr: Math.round(q.filter(x => x.R > 0).length / q.length * 100), R: +q.reduce((s, x) => s + x.R, 0).toFixed(1) }; }
  const r20 = tr.slice(0, 20), wr20 = r20.length ? Math.round(r20.filter(x => x.R > 0).length / r20.length * 100) : null;
  const pr = tr.filter(x => x.pct != null), avg = a => (a.length ? +(a.reduce((s, x) => s + x.pct, 0) / a.length).toFixed(3) : null);
  const avgPct = avg(pr), avgWinPct = avg(pr.filter(x => x.pct > 0)), avgLossPct = avg(pr.filter(x => x.pct <= 0)), totPct = pr.length ? +pr.reduce((s, x) => s + x.pct, 0).toFixed(2) : null;
  const bySym = {}; tr.forEach(x => { const o = bySym[x.s] = bySym[x.s] || { n: 0, w: 0, R: 0 }; o.n++; if (x.R > 0) o.w++; o.R += x.R; }); Object.values(bySym).forEach(o => { o.wr = Math.round(o.w / o.n * 100); o.R = +o.R.toFixed(1); });
  const byDir = {}; for (const dname of ['BUY', 'SELL']) { const q = tr.filter(x => x.dir === dname); if (q.length) byDir[dname] = { n: q.length, wr: Math.round(q.filter(x => x.R > 0).length / q.length * 100), exp: +(q.reduce((s, x) => s + x.R, 0) / q.length).toFixed(2), R: +q.reduce((s, x) => s + x.R, 0).toFixed(1) }; }
  const sy = new Set(tr.map(x => x.s)).size, mean = a => (a.length ? a.reduce((s, x) => s + x.R, 0) / a.length : 0), hf = Math.floor(n / 2), expNew = mean(tr.slice(0, hf)), expOld = mean(tr.slice(hf));
  let verdict;
  if (n < minN) verdict = `data kurang (${n}/${minN})`;
  else if (exp > 0) {
    // Dengan banyak plan diuji bersamaan, ada yang tampak bagus hanya karena kebetulan. Karena itu 'layak' wajib: PF, batas bawah WR, minimal 3 simbol, dan positif di kedua paruh periode.
    const why = []; if (pf < 1.2) why.push('PF rendah'); if (lo < 0.35) why.push('WR belum meyakinkan'); if (sy < 3) why.push(`baru ${sy} simbol`); if (!(expNew > 0 && expOld > 0)) why.push('tidak konsisten antar-paruh');
    verdict = why.length ? 'positif, belum teruji: ' + why.join(', ') : 'layak dilanjutkan';
  } else verdict = 'belum layak';
  // Peluang edge nyata: bootstrap deterministik atas R tiap trade. pPos = % resampling dengan rata-rata R > 0; ci = rentang 95% rata-rata R.
  let pPos = null, ciLo = null, ciHi = null;
  if (n >= 5) {
    const rs = tr.map(x => x.R); let sd = ((n * 2654435761) ^ Math.round(tot * 1000)) >>> 0; const rnd = () => (sd = (sd * 1664525 + 1013904223) >>> 0) / 4294967296, B = 400, ms = []; let ps = 0;
    for (let b = 0; b < B; b++) { let s = 0; for (let i = 0; i < n; i++) s += rs[Math.floor(rnd() * n)]; ms.push(s / n); if (s > 0) ps++; }
    ms.sort((a, c) => a - c); pPos = Math.round(ps / B * 100); ciLo = +ms[Math.floor(0.025 * B)].toFixed(2); ciHi = +ms[Math.floor(0.975 * B)].toFixed(2);
  }
  const mfeA = tr.filter(x => x.mfe != null), avgMfe = mfeA.length ? +(mfeA.reduce((s, x) => s + x.mfe, 0) / mfeA.length).toFixed(2) : null;
  return { byDir, pPos, ciLo, ciHi, avgMfe, n, w, l, wr: Math.round(w / n * 100), wrLow: Math.round(lo * 100), exp: +exp.toFixed(2), pf: +pf.toFixed(2), dd: +dd.toFixed(1), tot: +tot.toFixed(1), res, ses, wr20, sy, avgPct, avgWinPct, avgLossPct, totPct, bySym, verdict };
}

// Baseline dari Control Tower (hanya dibaca): H1 plan dan M15 yang sedang berjalan, R dikurangi biaya yang sama.
function baseline(tst, costR) {
  const h = (tst.history || []).map(x => ({ ...x, R: +((+x.R || 0) - costR).toFixed(2), hour: hourOf(x.bar) }));
  const by = f => h.filter(f);
  return { h1: by(x => (x.kind || 'H1') === 'H1'), m15: by(x => x.kind === 'M15' || x.kind === 'KONF') };
}

async function summary(store, tstore, mt5, owner) {
  const cfg = await getCfg(store), st = await getState(store), tst = await tower.getState(tstore, await tower.getCfg(tstore)), b = baseline(tst, cfg.costR);
  const rows = [
    { id: 'base_h1', name: 'H1 plan (Control Tower, real-paper)', base: true, ...stats(b.h1) },
    { id: 'base_m15', name: 'M15 di Control Tower sekarang', base: true, ...stats(b.m15) }
  ];
  for (const [id, P] of Object.entries(cfg.profiles)) rows.push({ id, name: P.name, desc: P.desc, on: P.on, params: { fam: P.fam, weak: P.weak, early: P.early, strMin: P.strMin, erMin: P.erMin, trail: P.trail, trailAt: P.trailAt, riskAtr: P.riskAtr, hardSl: P.hardSl, trendFilter: P.trendFilter, entry: P.entry, sig: P.sig, hMin: P.hMin, mMin: P.mMin, exit: P.exit, tpR: P.tpR, beR: P.beR, room: P.room, sess: P.sess, cool: P.cool, reject: P.reject }, open: (st.open[id] || []).length, pend: (st.pend[id] || []).length, ...stats(st.trades[id] || []) });
  // kurva R kumulatif (lama -> baru, maks 200 trade terakhir) untuk proyeksi modal di dashboard
  for (const r of rows) if (r.params && STRAT[r.params.entry]) { const f = (st.trades[r.id] || []).filter(t => t.tOpen >= (st.fwd || Infinity)); r.fwd = { n: f.length, tot: +f.reduce((a, b) => a + b.R, 0).toFixed(2), wr: f.length ? Math.round(f.filter(x => x.R > 0).length / f.length * 100) : null }; }
  for (const r of rows) if (r.params && STRAT[r.params.entry]) { let c = 0; r.curve = [...(st.trades[r.id] || [])].reverse().map(t => +(c += t.R).toFixed(2)); }
  const rep = mt5 ? ((await mt5.get('account_report', { type: 'json' }).catch(() => null)) || {}) : {}, specsOut = (rep.specs || []).map(x => ({ s: x.s, vmin: x.vmin, pu: x.pu, spr: x.spr }));
  const openPos = {}; for (const [id, P] of Object.entries(cfg.profiles)) if (STRAT[P.entry]) openPos[id] = (st.open[id] || []).map(p => { const px = (st.last[p.s] || {}).price; return { s: p.s, dir: p.dir, entry: p.entry, since: p.t0, price: px != null ? px : null, pct: px ? +(sgn(p.dir) * (px - p.entry) / p.entry * 100).toFixed(2) : null }; });
  const pending = []; for (const [id, P] of Object.entries(cfg.profiles)) for (const q of (st.pend[id] || [])) { const px = (st.last[q.s] || {}).price; pending.push({ plan: P.name, s: q.s, dir: q.dir, entry: q.entry, sl: q.sl, tp: q.tp, bars: q.bars, price: px != null ? px : null, distPct: px ? +(Math.abs(px - q.entry) / px * 100).toFixed(2) : null }); }
  let liveX = {};
  if (owner) {
    const ack = mt5 ? await mt5.get('lablive_log', { type: 'json' }).catch(() => null) : null, qn = mt5 ? await liveq.count(mt5).catch(() => 0) : 0, L = cfg.live;
    liveX = { live: L, liveLog: (st.liveLog || []).slice(0, 25), liveAck: (Array.isArray(ack) ? ack : []).slice(0, 25), liveQueue: qn, liveGate: L.id && st.trades ? livelab.gate(st.trades[L.id], stats) : null,
      liveAcc: rep.receivedAt ? { equity: rep.equity, currency: rep.currency, active: rep.active || 0, positions: (rep.positions || []).map(p => ({ s: p.s, side: p.side, px: p.px, sl: p.sl })), tradeMode: rep.tradeMode, age: Math.round((Date.now() - rep.receivedAt) / 1000) } : null,
      liveEnv: { auto: process.env.AUTO_TRADE_ENABLED === 'true', orders: process.env.MT5_ORDERS_ENABLED === 'true', allowLive: process.env.MT5_ALLOW_LIVE === 'true' } };
  }
  return { ...liveX, fwd: st.fwd || null, specs: specsOut, cfg, since: st.since, lastRun: st.lastRun, symbols: st.last, skip: st.skip || {}, pending, rows, log: st.log.slice(0, 30), openPos, recent: Object.fromEntries(Object.keys(cfg.profiles).map(id => [id, (st.trades[id] || []).slice(0, 12)])) };
}

// ---------- pemindaian ----------
const defaultLoader = async (store, sym, tcfg, labCfg = {}) => {
  const ivs = [tcfg.ltf, tcfg.htf], src = await core.pickSource(sym, ivs);
  // Lab hanya memakai data Exness (bila EA dipakai) agar zona dan plan tidak berganti-ganti antara dua feed harga, dan agar kuota Twelve Data tidak terpakai.
  if (labCfg.onlyExness !== false && (process.env.DATA_SOURCE || 'twelve') !== 'twelve' && src !== 'exness') {
    const e = new Error('dilewati: data Exness belum siap (' + ((await core.sourceWhy(sym, ivs)) || 'tidak diketahui') + ')'); e.skip = true; throw e;
  }
  const v = (await core.candles(sym, tcfg.ltf, 100, 50000, src)).slice(0, -1), vh = await tower.htfData(store, sym, tcfg.htf, src);
  return { v, vh, src };
};
async function runLab(store, tstore, mt5, manual, loader = defaultLoader) {
  const lk = await store.get('run_lock', { type: 'json' }).catch(() => null);
  if (lk && Date.now() - lk.t < 100000) return { skipped: true };
  await store.setJSON('run_lock', { t: Date.now() }).catch(() => null);
  try {
    const cfg = await getCfg(store), tcfg = await tower.getCfg(tstore);
    if (!cfg.enabled || (!tcfg.enabled && !manual)) return { skipped: 'nonaktif' };
    core.setStore(tstore); // arahkan core ke penyimpanan data EA (px_*); tanpa ini pickSource selalu memilih Twelve Data
    const st = await getState(store); if (!st.fwd) st.fwd = Date.now(); // penanda awal uji maju bersih (varian baru dipilih setelah melihat data sebelum ini)
    const acc = mt5 ? await mt5.get('account_report', { type: 'json' }).catch(() => null) : null, specs = acc ? acc.specs : null;
    // konteks eksekusi real untuk varian live (satu kali per putaran)
    const L = cfg.live, liveOn = !!(L.on && L.id && cfg.profiles[L.id] && !!STRAT[cfg.profiles[L.id].entry]);
    const lctx = { far: +process.env.G62_TP_FAR_R || 10, opens: 0, kill: false, lossPct: 0, maxLoss: ((tcfg.auto || {}).maxDailyLossPct) || 25 };
    if (liveOn && mt5 && !L.dryRun) {
      const kl = await mt5.get('auto_kill', { type: 'json' }).catch(() => null), day = await mt5.get('auto_day', { type: 'json' }).catch(() => null), today = new Date().toISOString().slice(0, 10);
      lctx.kill = !!((tcfg.auto || {}).kill || (kl && kl.on));
      const d0 = day && day.d === today ? day.equity : (acc && acc.equity); lctx.lossPct = d0 > 0 && acc ? (d0 - acc.equity) / d0 * 100 : 0;
    }
    const syms = (Array.isArray(tcfg.symbols) ? tcfg.symbols : []).filter((it, i, a) => it && it.s && a.findIndex(x => x && String(x.s).toUpperCase().replace(/[^A-Z0-9]/g, '') === String(it.s).toUpperCase().replace(/[^A-Z0-9]/g, '')) === i).slice(0, 6);
    for (const it of syms) {
      const sym = it.s, asset = tower.assetOf(sym, it.a);
      if (!tower.marketOpen(asset)) continue;
      try {
        const { v, vh, src } = await loader(tstore, sym, tcfg, cfg), lastT = v[v.length - 1].t;
        if ((st.last[sym] || {}).t === lastT) continue; // belum ada candle M15 baru
        const g = core.god(vh, v, tcfg.rr, { h: tcfg.htf, l: tcfg.ltf, m15Min: 1 });
        for (const [id, P] of Object.entries(cfg.profiles)) {
          const isLive = liveOn && id === L.id; // varian live selalu dijalankan walau tombol 'on' lab-nya mati
          if (!(P.on || isLive)) continue;
          if (!STRAT[P.entry]) { stepProfile(st, id, P, cfg, sym, g, v, specs, asset, vh); continue; }
          const stepFn = STRAT[P.entry];
          const before = isLive ? livelab.snap(st, id, sym) : null, t0 = isLive ? (st.trades[id] || [])[0] : null;
          stepFn(st, id, P, cfg, sym, g, v, specs, asset, vh);
          if (isLive && mt5) {
            try { await livelab.handle({ st, L, id, P, sym, before, after: livelab.snap(st, id, sym), openPos: (st.open[id] || []).find(o => o.s === sym), tradeNew: (st.trades[id] || [])[0] !== t0 ? (st.trades[id] || [])[0] : null, price: v[v.length - 1].c, lastT, specs, acc, mt5, tcfg, ctx: lctx, exName: core.exName, stats }); }
            catch (e) { livelab.lg(st, 'ERR', `${sym}: ${String(e.message).slice(0, 100)}`); }
          }
        }
        st.last[sym] = { t: lastT, status: g.status, hOk: g.h.ok, mOk: g.m.ok, price: v[v.length - 1].c, dir: g.dir, atr: +core.atr(v).toFixed(8), atrH1: vh && vh.length > 20 ? +core.atr(vh.slice(0, -1)).toFixed(8) : null, atrH4: vh && vh.length > 70 ? +core.atr(core.resampleAlt(vh.slice(0, -1), 4)).toFixed(8) : null, src: src || null, vol: v.slice(-21).every(x => x.vol > 0) ? 'tick' : 'proxy', at: Date.now() };
        if (st.skip) delete st.skip[sym];
      } catch (e) {
        if (e.skip) { st.skip = st.skip || {}; if (st.skip[sym] !== e.message) { st.skip[sym] = e.message; ev(st, 'SKIP', `${sym} ${e.message}`.slice(0, 140)); } }
        else ev(st, 'ERR', `${sym}: ${String(e.message).slice(0, 80)}`);
      }
    }
    st.lastRun = Date.now(); await store.setJSON('state', st);
    return { ok: true };
  } finally { await store.setJSON('run_lock', { t: 0 }).catch(() => null); }
}

const clamp = (x, a, b) => Math.min(b, Math.max(a, +x));
// Simpan konfigurasi (daftar putih; hanya parameter yang aman).
async function setConfig(store, body, mt5) {
  const cur = (await store.get('config', { type: 'json' }).catch(() => null)) || {}, nx = { ...cur, profiles: { ...(cur.profiles || {}) } };
  if (typeof body.enabled === 'boolean') nx.enabled = body.enabled;
  if (isFinite(body.costR)) nx.costR = clamp(body.costR, 0, 1);
  if (typeof body.onlyExness === 'boolean') nx.onlyExness = body.onlyExness;
  if (body.live && typeof body.live === 'object') {
    const x = body.live, Lc = { ...livelab.LIVE_DEF, ...(cur.live || {}) };
    if (typeof x.on === 'boolean') Lc.on = x.on;
    if (typeof x.dryRun === 'boolean') Lc.dryRun = x.dryRun;
    if (typeof x.skipGate === 'boolean') Lc.skipGate = x.skipGate;
    if (isFinite(x.modal)) Lc.modal = Math.max(0, Math.round(x.modal));
    if (isFinite(x.riskPct)) Lc.riskPct = clamp(x.riskPct, 0.1, 10);
    if (['pct', 'sl'].includes(x.lotMode)) Lc.lotMode = x.lotMode;
    if (isFinite(x.maxSlCostPct)) Lc.maxSlCostPct = clamp(x.maxSlCostPct, 1, 50);
    if (isFinite(x.maxActive)) Lc.maxActive = Math.round(clamp(x.maxActive, 1, 6));
    if (typeof x.id === 'string' && x.id !== Lc.id) {
      if (x.id !== '' && !(PROFILES[x.id] && STRAT[PROFILES[x.id].entry])) throw new Error('Varian tidak dikenal untuk eksekusi.');
      const rep = mt5 ? await mt5.get('account_report', { type: 'json' }).catch(() => null) : null;
      if (Lc.id && rep && (rep.positions || []).length) throw new Error('Masih ada posisi real terbuka (' + rep.positions.map(p => p.s).join(', ') + '). Tutup posisi itu (atau tunggu kena SL/TP) sebelum mengganti varian: posisi dari varian lama tidak akan dikelola varian baru.');
      Lc.id = x.id;
    }
    if (Lc.on && !Lc.id) Lc.on = false;
    nx.live = Lc;
  }
  for (const [id, x] of Object.entries(body.profiles || {})) {
    if (!PROFILES[id] || !x || typeof x !== 'object') continue; const p = nx.profiles[id] = { ...(nx.profiles[id] || {}) };
    if (typeof x.on === 'boolean') p.on = x.on;
    if (['market', 'limit'].includes(x.entry) && !['sig', 'flip', 'trend', 'mtf'].includes(PROFILES[id].entry)) p.entry = x.entry;
    if (isFinite(x.riskAtr)) p.riskAtr = clamp(x.riskAtr, 1, 6);
    if (typeof x.hardSl === 'boolean') p.hardSl = x.hardSl;
    if (typeof x.trendFilter === 'boolean') p.trendFilter = x.trendFilter;
    if (isFinite(x.volX)) p.volX = clamp(x.volX, 1.1, 5);
    if (isFinite(x.trail)) p.trail = clamp(x.trail, 0, 5);
    if (isFinite(x.trailAt)) p.trailAt = clamp(x.trailAt, 0, 3);
    if (['g62', 'tp'].includes(x.exit)) p.exit = x.exit;
    if (isFinite(x.hMin)) p.hMin = Math.round(clamp(x.hMin, 3, 8));
    if (isFinite(x.mMin)) p.mMin = Math.round(clamp(x.mMin, 0, 7));
    if (isFinite(x.tpR)) p.tpR = clamp(x.tpR, 1, 5);
    if (isFinite(x.beR)) p.beR = clamp(x.beR, 0, 3);
    if (isFinite(x.cool)) p.cool = Math.round(clamp(x.cool, 0, 96));
    if (typeof x.room === 'boolean') p.room = x.room;
    if (typeof x.reject === 'boolean') p.reject = x.reject;
    if (x.sess === null) p.sess = null; else if (Array.isArray(x.sess) && x.sess.length === 2 && x.sess.every(isFinite)) p.sess = [Math.round(clamp(x.sess[0], 0, 24)), Math.round(clamp(x.sess[1], 0, 24))];
  }
  await store.setJSON('config', nx);
}
const reset = store => store.setJSON('state', fresh());

// History trade satu varian (maks 200 terbaru) untuk tampilan rinci dan unduh CSV.
async function history(store, id) {
  const cfg = await getCfg(store), st = await getState(store), P = cfg.profiles[id]; if (!P) return { id, error: 'varian tidak dikenal' };
  return { id, name: P.name, desc: P.desc, fwd: st.fwd || null, open: (st.open[id] || []).map(p => ({ s: p.s, dir: p.dir, entry: p.entry, sl: p.sl, tp: p.tp, since: p.t0, price: (st.last[p.s] || {}).price != null ? (st.last[p.s] || {}).price : null })), trades: (st.trades[id] || []).slice(0, 200) };
}
module.exports = { history, PROFILES, getCfg, getState, runLab, summary, setConfig, reset, stepProfile, stepFlip, stepTrend, stepMtf, stats, fresh, costOf };
