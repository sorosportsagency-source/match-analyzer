/* SOROSPORTS Elite Football Intelligence V4 · núcleo de interpretación (funciones puras, sin DOM).
   Se usa en el navegador (window.V4) y en Node para las pruebas (module.exports).
   Unidades: posiciones en píxeles del vídeo original; tiempos en segundos; distancias de contacto normalizadas por la altura del jugador. */
(function (root) {
  'use strict';
  const V4_VERSION = 'v4-1.0.0';
  const hyp = (a, b) => Math.hypot(a, b);

  /* ============ 1. Trayectoria del balón (multi-hipótesis con coherencia temporal) ============ */
  // samples: [{si, t, cand:[[x,y,r,score,src]], cam:[dx,dy], active}] ordenadas por tiempo. H: altura del vídeo.
  function buildBall(samples, H) {
    const k = (H || 720) / 720; const hyps = []; let nid = 1; const per = new Map();
    for (const s of samples) {
      // fusionar duplicados (análisis global + regiones) quedándose con la mejor puntuación
      const c = []; for (const b of (s.cand || []).slice().sort((p, q) => q[3] - p[3])) if (b[3] >= 0.12 && !c.some(o => hyp(o[0] - b[0], o[1] - b[1]) < Math.max(12 * k, 1.2 * Math.max(o[2], b[2])))) c.push(b);
      const cam = s.cam || [0, 0]; const used = new Set();
      const live = hyps.filter(h => !h.dead);
      // predicción compensando el movimiento de cámara
      for (const h of live) { const dt = Math.max(0.02, s.t - h.t); h.px = h.x + h.vx * dt + cam[0]; h.py = h.y + h.vy * dt + cam[1]; h.dt = dt; }
      const pairs = [];
      live.forEach((h, i) => c.forEach((b, j) => { const gate = (28 + 70 * Math.min(h.dt, 1)) * k + 0.6 * hyp(h.vx, h.vy) * Math.min(h.dt, 1); const d = hyp(b[0] - h.px, b[1] - h.py); if (d <= gate) pairs.push([d / gate - 0.3 * b[3], i, j, d]); }));
      pairs.sort((p, q) => p[0] - q[0]); const ui = new Set();
      for (const [, i, j] of pairs) {
        if (ui.has(i) || used.has(j)) continue; ui.add(i); used.add(j); const h = live[i], b = c[j];
        const dt = h.dt, nvx = (b[0] - h.x - cam[0]) / dt, nvy = (b[1] - h.y - cam[1]) / dt;
        h.ax = (nvx - h.vx) / dt; h.ay = (nvy - h.vy) / dt; h.vx = h.hits > 1 ? 0.5 * h.vx + 0.5 * nvx : nvx; h.vy = h.hits > 1 ? 0.5 * h.vy + 0.5 * nvy : nvy;
        h.x = b[0]; h.y = b[1]; h.r = b[2]; h.t = s.t; h.hits++; h.miss = 0; h.q = 0.7 * h.q + 0.3 * b[3]; h.pts.push({ si: s.si, t: s.t, x: b[0], y: b[1], r: b[2], s: b[3], obs: true });
      }
      live.forEach((h, i) => { if (ui.has(i)) return; h.miss++; if (s.t - h.t > 1.0) h.dead = true; });
      c.forEach((b, j) => { if (used.has(j) || b[3] < 0.2) return; hyps.push({ id: nid++, x: b[0], y: b[1], r: b[2], vx: 0, vy: 0, ax: 0, ay: 0, t: s.t, hits: 1, miss: 0, q: b[3], pts: [{ si: s.si, t: s.t, x: b[0], y: b[1], r: b[2], s: b[3], obs: true }] }); });
    }
    // hipótesis confirmadas: al menos 3 observaciones, o 2 muy seguras; el resto se descarta (detecciones aisladas)
    const conf = hyps.filter(h => h.hits >= 3 || (h.hits >= 2 && h.q >= 0.45) || h.pts.some(p => p.s >= 0.6));
    for (const h of conf) {
      h.confirmed = true; const P = h.pts;
      for (let i = 0; i < P.length; i++) {
        const p = P[i], prev = P[i - 1], next = P[i + 1];
        const vx = next ? (next.x - p.x) / Math.max(0.02, next.t - p.t) : prev ? (p.x - prev.x) / Math.max(0.02, p.t - prev.t) : 0;
        const vy = next ? (next.y - p.y) / Math.max(0.02, next.t - p.t) : prev ? (p.y - prev.y) / Math.max(0.02, p.t - prev.t) : 0;
        const st = { x: p.x, y: p.y, r: p.r, t: p.t, vx, vy, q: p.s, hid: h.id, obs: true, cont: h.hits };
        const better = (a, b) => (a.cont !== b.cont ? a.cont > b.cont : a.q > b.q); // primero la continuidad de la trayectoria, luego la puntuación
        const cur = per.get(p.si); if (!cur || better(st, cur)) { const alt = cur ? [cur].concat(cur.alt || []) : []; st.alt = alt; per.set(p.si, st); } else { (cur.alt = cur.alt || []).push(st); }
      }
    }
    // posiciones estimadas en huecos cortos (≤ 0,6 s) dentro de una misma hipótesis: nunca cuentan como prueba de contacto
    for (const h of conf) for (let i = 1; i < h.pts.length; i++) {
      const a = h.pts[i - 1], b = h.pts[i]; if (b.t - a.t > 0.6) continue;
      for (const s of samples) { if (s.t <= a.t || s.t >= b.t || per.has(s.si)) continue; const f = (s.t - a.t) / (b.t - a.t); per.set(s.si, { x: a.x + f * (b.x - a.x), y: a.y + f * (b.y - a.y), r: a.r, t: s.t, vx: (b.x - a.x) / (b.t - a.t), vy: (b.y - a.y) / (b.t - a.t), q: 0, hid: h.id, obs: false }); }
    }
    return { per, hyps: conf, rejected: hyps.length - conf.length };
  }

  /* ============ Utilidades de jugadores ============ */
  // players: Map si -> [[tid, x, y, w, h, crowded]]
  function feetDist(b, p) { // distancia normalizada balón-jugador y zona corporal
    const [, x, y, w, h] = p; const fx = x + w / 2, fy = y + h;
    const dFeet = hyp(b.x - fx, (b.y - fy) * 1.3) / h;
    const inX = b.x > x - 0.2 * w && b.x < x + 1.2 * w; const rel = (b.y - y) / h;
    const dBody = inX && rel > -0.15 && rel < 1.05 ? Math.max(0, Math.abs(b.x - fx) / w - 0.5) * 0.5 : 9;
    const zone = rel < 0.25 ? 'cabeza' : rel < 0.7 ? 'cuerpo' : 'pie';
    return { d: zone === 'pie' ? dFeet : Math.min(dFeet, dBody + 0.15), zone, h };
  }

  /* ============ 7. Posesión: máquina de estados temporal ============ */
  function possessionStates(order, ball, players, H) {
    const out = new Map(); let run = { tid: null, n: 0, t0: 0 };
    for (let i = 0; i < order.length; i++) {
      const s = order[i]; const b = ball.per.get(s.si);
      if (!b || !b.obs) { out.set(s.si, { state: b ? 'balón estimado' : 'balón no visible', actor: null }); run = { tid: null, n: 0, t0: 0 }; continue; }
      const near = (players.get(s.si) || []).map(p => ({ tid: p[0], ...feetDist(b, p) })).filter(x => x.d < 0.9).sort((a, c) => a.d - c.d);
      const hMed = near.length ? near[0].h : (H || 720) / 8; const sp = hyp(b.vx, b.vy) / hMed; // velocidad en alturas de jugador por segundo
      let state, actor = null;
      if (near.length >= 2 && near[1].d < 0.6 && near[0].d < 0.6) { state = 'balón disputado'; actor = null; run = { tid: null, n: 0, t0: s.t }; }
      else if (near.length && near[0].d < 0.5) {
        actor = near[0].tid; if (run.tid === actor) run.n++; else run = { tid: actor, n: 1, t0: s.t };
        state = (s.t - run.t0 >= 0.8 && run.n >= 3) ? 'control establecido' : run.n >= 2 ? 'control probable' : 'posible recepción';
        const nx = order[i + 1] && ball.per.get(order[i + 1].si); if (nx && nx.obs && hyp(nx.vx, nx.vy) / hMed > Math.max(4, sp * 1.8)) state = 'posible golpeo';
      } else { run = { tid: null, n: 0, t0: s.t }; state = sp > 3 ? 'balón en desplazamiento' : 'balón libre'; }
      out.set(s.si, { state, actor, speed: sp });
    }
    return out;
  }

  /* ============ 2. Candidatos de contacto (la proximidad solo abre un candidato) ============ */
  function generateContactCandidates(order, ball, players, poss) {
    const cands = [];
    for (let i = 1; i < order.length - 1; i++) {
      const s = order[i]; const b = ball.per.get(s.si); if (!b || !b.obs) continue;
      const near = (players.get(s.si) || []).map(p => ({ tid: p[0], ...feetDist(b, p) })).filter(x => x.d < 0.9);
      if (!near.length) continue;
      const pv = ball.per.get(order[i - 1].si), nv = ball.per.get(order[i + 1].si);
      let change = 0; if (pv && nv && pv.obs && nv.obs) { const a1 = Math.atan2(b.y - pv.y, b.x - pv.x), a2 = Math.atan2(nv.y - b.y, nv.x - b.x); let da = Math.abs(a2 - a1); if (da > Math.PI) da = 2 * Math.PI - da; const s1 = hyp(b.x - pv.x, b.y - pv.y) / Math.max(0.02, b.t - pv.t), s2 = hyp(nv.x - b.x, nv.y - b.y) / Math.max(0.02, nv.t - b.t); change = Math.max(da / Math.PI, Math.abs(Math.log((s2 + 1) / (s1 + 1))) / 2); }
      const ps = poss.get(s.si) || {}; const pps = poss.get(order[i - 1].si) || {};
      const trans = ps.state !== pps.state && /recepción|control|golpeo|disputado/.test(ps.state || '');
      cands.push({ si: s.si, t: s.t, actors: near.map(n => n.tid), minD: Math.min(...near.map(n => n.d)), change, trans });
    }
    // agrupar en ventanas de 0,6 s: un candidato por posible contacto
    const out = []; for (const c of cands) { const l = out[out.length - 1]; if (l && c.t - l.tEnd <= 0.6) { l.tEnd = c.t; l.sis.push(c.si); for (const a of c.actors) if (!l.actors.includes(a)) l.actors.push(a); if (c.minD < l.minD) { l.minD = c.minD; l.t = c.t; l.si = c.si; } l.change = Math.max(l.change, c.change); l.trans = l.trans || c.trans; } else out.push({ key: 'c' + c.si, t: c.t, si: c.si, tStart: c.t, tEnd: c.t, sis: [c.si], actors: c.actors.slice(), minD: c.minD, change: c.change, trans: c.trans }); }
    return out;
  }

  /* ============ Trayectoria alrededor del candidato ============ */
  function verifyBallTrajectory(c, order, ball, dense) {
    const pts = []; for (const s of order) { if (s.t < c.tStart - 1.0 || s.t > c.tEnd + 1.0) continue; const b = ball.per.get(s.si); if (b) pts.push(b); }
    if (dense) for (const f of dense.frames) for (const b of f.ball ? [f.ball] : []) pts.push(b);
    pts.sort((a, b) => a.t - b.t);
    const before = pts.filter(p => p.obs && p.t < c.tStart - 0.05).length, after = pts.filter(p => p.obs && p.t > c.tEnd + 0.05).length;
    const atContact = pts.some(p => p.obs && Math.abs(p.t - c.t) <= 0.25);
    // continuidad: sin saltos imposibles entre observaciones consecutivas (tras un golpeo es normal que cambie la hipótesis)
    const ob = pts.filter(p => p.obs); let continuous = true; for (let i = 1; i < ob.length; i++) { const dt = Math.max(0.02, ob[i].t - ob[i - 1].t); if (hyp(ob[i].x - ob[i - 1].x, ob[i].y - ob[i - 1].y) / dt > 4000) continuous = false; }
    return { ok: before >= 1 && after >= 1 && atContact, before, after, atContact, continuous, pts };
  }

  /* ============ 6. Evidencia de contacto por actor ============ */
  // seq: [{t, ball:{x,y,obs}, box:[tid,x,y,w,h]}] del actor alrededor del candidato (muestras + fotogramas densos)
  function evaluateContactEvidence(c, seq) {
    const obs = seq.filter(e => e.ball && e.ball.obs && e.box);
    if (!obs.length) return { level: 'sin datos', d: 9 };
    const ds = obs.map(e => ({ t: e.t, ...feetDist(e.ball, e.box), bx: e.ball.x, by: e.ball.y, cx: e.box[1] + e.box[3] / 2, cy: e.box[2] + e.box[4] }));
    const dmin = Math.min(...ds.map(x => x.d));
    // instante del contacto: entre las muestras más cercanas, la de mayor cambio del movimiento relativo del balón
    const relV = (i) => { const a = ds[i - 1], b = ds[i], c = ds[i + 1]; if (!a || !c) return 0; const v1 = [(b.bx - b.cx) - (a.bx - a.cx), (b.by - b.cy) - (a.by - a.cy)], v2 = [(c.bx - c.cx) - (b.bx - b.cx), (c.by - c.cy) - (b.by - b.cy)]; return hyp(v2[0] - v1[0], v2[1] - v1[1]); };
    let mi = -1; ds.forEach((x, i) => { if (x.d <= dmin + 0.1 && (mi < 0 || relV(i) > relV(mi))) mi = i; }); const m = ds[mi];
    const pre = ds.filter(x => x.t < m.t - 0.05), post = ds.filter(x => x.t > m.t + 0.05);
    const gapAtContact = (post.length && post[0].t - m.t > 0.3) || (pre.length && m.t - pre[pre.length - 1].t > 0.3);
    const approach = pre.length >= 1 && pre[0].d - m.d > 0.25;
    const departs = post.length >= 1 && post[post.length - 1].d - m.d > 0.6;
    const stayNear = post.filter(x => x.d < 0.6); const controlT = stayNear.length ? stayNear[stayNear.length - 1].t - m.t : 0;
    // cambio de movimiento del balón (posiciones relativas al jugador → compensa cámara y movimiento del jugador)
    let dirChange = 0, speedRatio = 1;
    if (pre.length && post.length) {
      const p0 = pre[pre.length - 1], p1 = post[0]; const v1 = [(m.bx - m.cx) - (p0.bx - p0.cx), (m.by - m.cy) - (p0.by - p0.cy)], v2 = [(p1.bx - p1.cx) - (m.bx - m.cx), (p1.by - p1.cy) - (m.by - m.cy)];
      const n1 = hyp(...v1), n2 = hyp(...v2); if (n1 > 1 && n2 > 1) { dirChange = Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / (n1 * n2)))) / Math.PI; } speedRatio = (n2 + 1) / (n1 + 1);
    }
    const motion = dirChange > 0.25 || speedRatio > 1.8 || speedRatio < 0.5;
    const close = m.d <= 0.35, mid = m.d <= 0.6;
    let level = 'débil';
    // la proximidad sola (aunque el balón se acerque y se aleje) nunca basta: hace falta cambio de movimiento o control
    if (close && (motion || controlT >= 0.5)) level = 'fuerte';
    else if (mid && (motion || controlT >= 0.3)) level = 'media';
    if (level === 'fuerte' && gapAtContact) level = 'media'; // el balón no se ve justo en el contacto
    // tipo de contacto (cuando las evidencias lo permiten)
    let type = 'Contacto con balón';
    if (m.zone === 'cabeza') type = 'Contacto aéreo';
    else if (controlT >= 1.2) type = 'Conducción';
    else if (approach && controlT >= 0.4) type = 'Recepción y control';
    else if (departs && speedRatio > 2.5) type = 'Golpeo';
    else if (departs) type = 'Pase';
    else if (motion && controlT < 0.3) type = 'Desvío';
    return { level, d: Math.round(m.d * 100) / 100, t: m.t, zone: m.zone, approach, departs, controlT: Math.round(controlT * 10) / 10, dirChange: Math.round(dirChange * 100) / 100, speedRatio: Math.round(speedRatio * 100) / 100, type, n: obs.length, gapAtContact: !!gapAtContact };
  }

  /* ============ 8. Atribución competitiva ============ */
  const RANK = { 'fuerte': 3, 'media': 2, 'débil': 1, 'sin datos': 0 };
  function compareContactActors(evs) { // evs: [{tid, team, ev}]
    const s = evs.filter(e => e.ev).sort((a, b) => (RANK[b.ev.level] - RANK[a.ev.level]) || (a.ev.d - b.ev.d));
    if (!s.length) return { winner: null, ambiguous: true, ranking: [] };
    const w = s[0], r = s[1];
    const ambiguous = !!r && RANK[r.ev.level] === RANK[w.ev.level] && r.ev.d - w.ev.d < 0.12;
    return { winner: w, runnerUp: r || null, ambiguous, ranking: s.map(x => ({ tid: x.tid, team: x.team, level: x.ev.level, d: x.ev.d })) };
  }

  /* ============ Identidad en el instante del contacto ============ */
  function validatePlayerIdentity(seg, crowdedNear) { // seg: {state} del enlace por segmentos
    if (!seg) return { level: 'sin identidad' };
    if (seg.state === 'confirmed' && !crowdedNear) return { level: 'confirmada' };
    if (seg.state === 'confirmed' && crowdedNear) return { level: 'probable', why: 'cruce con otro jugador' };
    return { level: 'probable' };
  }

  /* ============ 18. Resolución con evaluaciones independientes (sin promedios) ============ */
  function resolveContactEvent(x) { // {identity, traj, cmp, targetTid, targetTeam}
    const reasons = []; const w = x.cmp.winner; const mine = w && w.tid === x.targetTid;
    const tEv = (x.cmp.ranking || []).find(r => r.tid === x.targetTid);
    if (!tEv) return { status: 'DESCARTADO', reasons: ['el jugador no está junto al balón'] };
    if (w && !mine && !x.cmp.ambiguous) { reasons.push(w.team === x.targetTeam ? 'un compañero tiene evidencias más sólidas' : 'la acción es de un rival'); return { status: 'DESCARTADO', reasons }; }
    if (tEv.level === 'débil' || tEv.level === 'sin datos') return { status: 'DESCARTADO', reasons: ['solo hay proximidad, sin evidencia de contacto'] };
    const checks = { identidad: x.identity.level === 'confirmada', contacto: tEv.level === 'fuerte', atribución: mine && !x.cmp.ambiguous, trayectoria: x.traj.ok && x.traj.continuous };
    for (const [k, v] of Object.entries(checks)) if (!v) reasons.push(k + ' insuficiente');
    if (Object.values(checks).every(Boolean)) return { status: 'CONFIRMADO', reasons: [], checks };
    return { status: 'DUDOSO', reasons, checks };
  }

  /* ============ 12. Evidencia de dorsal por segmentos, con diversidad de fotogramas ============ */
  // reads: [[num, conf, t]] (t en segundos). Las lecturas a menos de 1 s entre sí cuentan como una sola evidencia.
  function dorsalEvidence(reads, D) {
    const two = D.length === 2; const good = (reads || []).filter(r => r[0] && r[1] >= 50).sort((a, b) => a[2] - b[2]);
    const distinct = (arr) => { const o = []; for (const r of arr) if (!o.length || r[2] - o[o.length - 1][2] >= 1) o.push(r); return o; };
    const full = distinct(good.filter(r => r[0] === D)); const strong = full.filter(r => r[1] >= 75);
    const partial = good.filter(r => two && r[0].length === 1 && D.includes(r[0])).length; // solo evidencia auxiliar
    const conflicts = distinct(good.filter(r => r[0] !== D && !(two && r[0].length === 1 && D.includes(r[0])) && (r[0].length === 2 || !two) && r[1] >= 60));
    const containing = !two ? distinct(good.filter(r => r[0].length === 2 && r[0].includes(D) && r[1] >= 70)).length : 0; // «8» podría ser parte de «18»
    let state = null;
    if (two) { if (full.length >= 2 && conflicts.length === 0) state = 'confirmed'; else if (strong.length >= 1 && conflicts.length === 0) state = 'probable'; }
    else { if (full.length >= 3 && conflicts.length === 0 && containing === 0) state = 'confirmed'; else if (full.length >= 1 && strong.length >= 1 && conflicts.length === 0 && containing === 0) state = 'probable'; }
    return { full: full.length, strong: strong.length, partial, conflict: conflicts.length, containing, state, t0: full.length ? full[0][2] : null, t1: full.length ? full[full.length - 1][2] : null };
  }

  /* ============ 11. Asociación global de fragmentos (cadena de evidencia máxima) ============ */
  // frags: [{id, team, t0, t1, hist, first:{x,y,h,si}, last:{x,y,h,si}, ev (dorsalEvidence), crowdEnd, crowdStart}]
  // camShift(siA, siB) -> [dx, dy] acumulado. Devuelve Map id -> {state, hops, why}
  function linkGlobal(frags, opts) {
    const D = opts.dorsal; const cam = opts.camShift || (() => [0, 0]); const excl = new Set(opts.exclude || []); const manual = new Set(opts.manual || []);
    const F = frags.filter(f => !excl.has(f.id) && (opts.team == null || f.team === opts.team) && (!opts.tIn || f.t1 >= opts.tIn - 5) && (!opts.tOut || f.t0 <= opts.tOut + 5)).sort((a, b) => a.t0 - b.t0);
    const anchors = F.filter(f => manual.has(f.id) || f.ev.state);
    const res = new Map();
    if (!anchors.length) return { segs: res, anchors: 0, confirmed: 0, candidates: F.filter(f => f.ev.partial > 0 || f.ev.full > 0).map(f => f.id) };
    const feat = (() => { const v = new Array(20).fill(0); let w = 0; for (const a of anchors) if (a.hist) { const k = a.t1 - a.t0 + 0.5; for (let i = 0; i < 20; i++) v[i] += a.hist[i] * k; w += k; } return w ? v.map(x => x / w) : null; })();
    const sim = (h) => { if (!h || !feat) return 0.5; let s = 0; for (let i = 0; i < 20; i++) s += Math.min(h[i], feat[i]); return s; };
    // aristas a→b: b empieza después de que a termine, hueco ≤ 8 s, posición compatible (con cámara compensada)
    const edge = (a, b) => {
      const gap = b.t0 - a.t1; if (gap < -0.15 || gap > 8) return null;
      if (b.ev.conflict >= 1 && !b.ev.full && !manual.has(b.id)) return null;
      const [cx, cy] = cam(a.last.si, b.first.si); const dist = hyp(b.first.x - (a.last.x + cx), b.first.y - (a.last.y + cy)) / Math.max(a.last.h, b.first.h);
      if (dist > 1.5 + 2.5 * Math.max(0, gap)) return null;
      const s = sim(b.hist); if (s < 0.55) return null;
      if ((a.crowdEnd || b.crowdStart) && s < 0.8) return null; // tras un cruce solo se continúa con apariencia muy coincidente
      const w = s * 2 - dist * 0.2 - Math.max(0, gap) * 0.15 + (a.crowdEnd || b.crowdStart ? -0.6 : 0);
      return w > 0.5 ? w : null;
    };
    // programación dinámica: mejor cadena que pasa por cada ancla, sin solapes temporales
    const n = F.length, best = new Array(n).fill(null);
    const anchorBonus = f => (manual.has(f.id) ? 6 : f.ev.state === 'confirmed' ? 5 : f.ev.state === 'probable' ? 3 : 0);
    for (let i = 0; i < n; i++) {
      const f = F[i]; let b = { score: anchorBonus(f) + (f.ev.partial ? 0.3 : 0), prev: -1, hops: anchorBonus(f) ? 0 : Infinity };
      for (let j = 0; j < i; j++) { if (!best[j]) continue; const w = edge(F[j], f); if (w == null) continue; const sc = best[j].score + w + anchorBonus(f); const hops = anchorBonus(f) ? 0 : best[j].hops + 1; if (sc > b.score) b = { score: sc, prev: j, hops }; }
      best[i] = b;
    }
    // reconstrucción desde el final de mayor puntuación que contenga al menos un ancla
    let end = -1; for (let i = 0; i < n; i++) { let k = i, has = false; while (k >= 0) { if (anchorBonus(F[k])) { has = true; break; } k = best[k].prev; } if (has && (end < 0 || best[i].score > best[end].score)) end = i; }
    const chain = []; for (let k = end; k >= 0; k = best[k].prev) chain.unshift(k);
    // hacia atrás: los fragmentos antes de la primera ancla también tienen saltos contados desde ella
    let lastAnchorT = null, hopsFwd = Infinity;
    for (const k of chain) { const f = F[k]; if (anchorBonus(f)) { hopsFwd = 0; lastAnchorT = f.t1; } else hopsFwd++; f._hf = hopsFwd; f._dt = lastAnchorT == null ? Infinity : f.t0 - lastAnchorT; }
    let nextAnchorT = null, hopsBack = Infinity;
    for (let q = chain.length - 1; q >= 0; q--) { const f = F[chain[q]]; if (anchorBonus(f)) { hopsBack = 0; nextAnchorT = f.t0; } else hopsBack++; f._hb = hopsBack; f._db = nextAnchorT == null ? Infinity : nextAnchorT - f.t1; }
    for (const k of chain) {
      const f = F[k]; const anch = anchorBonus(f);
      const hops = Math.min(f._hf, f._hb), dt = Math.min(f._dt, f._db);
      // no propagar indefinidamente: más de 3 saltos o 45 s desde un ancla → fuera
      if (!anch && (hops > 3 || dt > 45)) continue;
      res.set(f.id, { state: manual.has(f.id) ? 'confirmed' : anch ? f.ev.state : 'probable', hops, why: anch ? 'dorsal' : 'enlace (' + hops + ' salto' + (hops > 1 ? 's' : '') + ')' });
    }
    const confirmed = [...res.values()].filter(v => v.state === 'confirmed').length;
    return { segs: res, anchors: anchors.length, confirmed, candidates: [] };
  }

  /* ============ 19. Secuencias: agrupar solo contactos de una misma posesión ============ */
  // events: [{t, tStart, tEnd, status, key, actorBetween?}] ordenados; otherTouches: tiempos de contactos de otros jugadores
  function groupSequences(events, otherTouches, maxGap) {
    maxGap = maxGap || 3; const out = [];
    for (const e of events.slice().sort((a, b) => a.tStart - b.tStart)) {
      const l = out[out.length - 1];
      const interrupted = l && otherTouches.some(t => t > l.tEnd + 0.1 && t < e.tStart - 0.1);
      if (l && !interrupted && e.tStart - l.tEnd <= maxGap && l.status === e.status) { l.tEnd = Math.max(l.tEnd, e.tEnd); l.events.push(e); }
      else out.push({ tStart: e.tStart, tEnd: e.tEnd, status: e.status, events: [e] });
    }
    return out;
  }


  /* ============ Canal completo de contactos para un jugador objetivo ============ */
  // ctx: {order, ball, players (Map si->[[tid,x,y,w,h,crowded]]), teamOf(tid), segOf(tid,t)->{state}|null, crowdedNear(tid,t), targetTeam, dense(key)->{frames:[{t, ball, persons:[[x,y,w,h]]}]}|null}
  function analyzeContacts(ctx) {
    const poss = possessionStates(ctx.order, ctx.ball, ctx.players, ctx.H);
    const cands = generateContactCandidates(ctx.order, ctx.ball, ctx.players, poss);
    const events = [], discarded = [], others = [];
    const bySi = new Map(ctx.order.map(o => [o.si, o]));
    for (const c of cands) {
      const tids = c.actors; const mine = tids.filter(tid => ctx.segOf(tid, c.t)); const dense = ctx.dense ? ctx.dense(c.key) : null;
      // secuencia por actor: muestras de la primera pasada (y fotogramas densos de la segunda, si existen)
      const seqOf = (tid) => {
        const seq = [];
        for (const o of ctx.order) { if (o.t < c.tStart - 1.0 || o.t > c.tEnd + 1.0) continue; const b = ctx.ball.per.get(o.si); const box = (ctx.players.get(o.si) || []).find(p => p[0] === tid); if (b && box) seq.push({ t: o.t, ball: b, box }); }
        if (dense && dense.frames) for (const f of dense.frames) { if (!f.ball) continue; const ref = seq.filter(e => Math.abs(e.t - f.t) < 0.4).sort((a, b) => Math.abs(a.t - f.t) - Math.abs(b.t - f.t))[0]; if (!ref) continue; const cx = ref.box[1] + ref.box[3] / 2, cy = ref.box[2] + ref.box[4] / 2;
          const pb = (f.persons || []).map(p => [tid, p[0], p[1], p[2], p[3]]).sort((a, b) => hyp(a[1] + a[3] / 2 - cx, a[2] + a[4] / 2 - cy) - hyp(b[1] + b[3] / 2 - cx, b[2] + b[4] / 2 - cy))[0];
          if (pb && hyp(pb[1] + pb[3] / 2 - cx, pb[2] + pb[4] / 2 - cy) < 0.8 * ref.box[4]) seq.push({ t: f.t, ball: f.ball, box: pb, dense: true }); }
        return seq.sort((a, b) => a.t - b.t);
      };
      const evs = tids.map(tid => ({ tid, team: ctx.teamOf(tid), ev: evaluateContactEvidence(c, seqOf(tid)) }));
      const cmp = compareContactActors(evs);
      if (!mine.length) { if (cmp.winner && RANK[cmp.winner.ev.level] >= 2) others.push(c.t); continue; }
      const tTid = mine.sort((a, b) => { const ea = evs.find(e => e.tid === a).ev, eb = evs.find(e => e.tid === b).ev; return ea.d - eb.d; })[0];
      const traj = verifyBallTrajectory(c, ctx.order, ctx.ball, dense);
      const seg = ctx.segOf(tTid, c.t); const identity = validatePlayerIdentity(seg, ctx.crowdedNear(tTid, c.t));
      const r = resolveContactEvent({ identity, traj, cmp, targetTid: tTid, targetTeam: ctx.targetTeam });
      const ev = evs.find(e => e.tid === tTid).ev;
      const tc = ev.t != null ? ev.t : c.t;
      const e = { key: c.key, t: tc, tStart: Math.min(c.tStart, tc), tEnd: Math.max(c.tEnd, tc + (ev.controlT || 0)), status: r.status, reasons: r.reasons, checks: r.checks || null, type: ev.type, zone: ev.zone, evidence: ev, identity: identity.level, ranking: cmp.ranking, traj: { before: traj.before, after: traj.after, atContact: traj.atContact }, dense: !!(dense && dense.frames && dense.frames.length), tid: tTid, prevState: (bySi.get(c.si) && poss.get(c.si)) ? poss.get(c.si).state : null };
      if (r.status === 'DESCARTADO') discarded.push(e); else events.push(e);
      if (cmp.winner && cmp.winner.tid !== tTid && RANK[cmp.winner.ev.level] >= 2) others.push(c.t);
    }
    return { events, discarded, otherTouches: others, candidates: cands.length, poss };
  }
  // Firma de un clip: identidad, estado, intervalo, versión de evidencias y carácter provisional/definitivo
  function clipSignature(c) { return [V4_VERSION, c.playerId, c.identity || '', c.status, Math.round(c.start * 10), Math.round(c.end * 10), (c.events || []).map(e => e.key + ':' + e.status + ':' + e.type + ':' + (e.tid || '')).join(','), c.provisional ? 'P' : 'D'].join('|'); }
  const api = { clipSignature, analyzeContacts, V4_VERSION, buildBall, feetDist, possessionStates, generateContactCandidates, verifyBallTrajectory, evaluateContactEvidence, compareContactActors, validatePlayerIdentity, resolveContactEvent, dorsalEvidence, linkGlobal, groupSequences };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.V4 = api;
})(typeof self !== 'undefined' ? self : this);
