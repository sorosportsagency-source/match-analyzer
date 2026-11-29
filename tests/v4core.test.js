/* Pruebas unitarias del núcleo V4 con escenarios sintéticos.
   Verifican las REGLAS del software; no demuestran la precisión real de la visión artificial (eso exige vídeos reales anotados). */
const V = require('../v4core.js');
let pass = 0, fail = 0; const res = [];
function check(name, cond, info) { if (cond) pass++; else fail++; res.push((cond ? 'OK   ' : 'FALLO') + '  ' + name + (info ? '  · ' + info : '')); }

// Escenario: 10 muestras/s, jugadores de 100 px de alto (pies en (x,y)), balón con puntuación 0.6
function scene({ T = 4, fps = 10, players = {}, ball = () => null, team = {}, seg = {}, crowd = () => false, cam = () => [0, 0] }) {
  const order = [], pl = new Map();
  for (let i = 0; i <= T * fps; i++) {
    const t = i / fps, si = i; const b = ball(t); const c = cam(t);
    order.push({ si, t, cand: b ? [[b.x, b.y, 6, b.s || 0.6, 0]] : [], cam: c, active: 1 });
    pl.set(si, Object.entries(players).map(([tid, f]) => { const p = f(t); return p ? [+tid, p.x - 20, p.y - 100, 40, 100, 0] : null; }).filter(Boolean));
  }
  const ballT = V.buildBall(order, 720);
  return { order, ball: ballT, players: pl, H: 720, teamOf: tid => team[tid] ?? 0, segOf: (tid, t) => (seg[tid] ? { state: seg[tid] } : null), crowdedNear: crowd, targetTeam: 0 };
}
const still = (x, y) => () => ({ x, y });
const lin = (x0, y0, vx, vy) => t => ({ x: x0 + vx * t, y: y0 + vy * t });
const run = (sc) => V.analyzeContacts(sc);
const conf = r => r.events.filter(e => e.status === 'CONFIRMADO');

// 1. Balón cerca del jugador sin contacto (pasa rodando a 0,45 alturas, sin cambiar de movimiento)
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: lin(300, 445, 100, 0) })); check('Balón cerca sin contacto → ningún confirmado', conf(r).length === 0, r.events.map(e => e.status + '/' + e.evidence.level).join(',') || 'sin eventos'); }
// 2. Compañero realiza un pase (el objetivo está lejos)
{ const r = run(scene({ players: { 1: still(900, 400), 2: still(500, 400) }, team: { 1: 0, 2: 0 }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 400 } : { x: 500 + 400 * (t - 2), y: 400 - 150 * (t - 2) } })); check('Pase de un compañero lejos → sin eventos del objetivo', r.events.length === 0, r.events.length + ' eventos'); }
// 3. Rival realiza el pase con el objetivo cerca
{ const r = run(scene({ players: { 1: still(545, 400), 3: still(500, 400) }, team: { 1: 0, 3: 1 }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 400 } : { x: 500 - 300 * (t - 2), y: 400 - 200 * (t - 2) } }));
  check('Pase del rival con el objetivo cerca → no confirmado', conf(r).length === 0, r.events.map(e => e.status).join(',') + ' / descartados ' + r.discarded.length); }
// 4. Balón en otra zona del campo
{ const r = run(scene({ players: { 1: still(200, 400) }, seg: { 1: 'confirmed' }, ball: lin(900, 300, 50, 20) })); check('Balón en otra zona → sin eventos', r.events.length === 0 && r.discarded.length === 0); }
// 5. Jugador caminando / 6. corriendo sin balón cerca
{ const r1 = run(scene({ players: { 1: lin(200, 400, 30, 0) }, seg: { 1: 'confirmed' }, ball: still(900, 200) })); const r2 = run(scene({ players: { 1: lin(200, 400, 250, 0) }, seg: { 1: 'confirmed' }, ball: still(1100, 200) }));
  check('Jugador caminando → sin eventos', r1.events.length === 0); check('Jugador corriendo → sin eventos', r2.events.length === 0); }
// 7. Contacto rápido (pase de primera)
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 395 } : { x: 500 + 50 * (t - 2), y: 395 - 300 * (t - 2) } }));
  check('Contacto rápido → confirmado', conf(r).length === 1, r.events.map(e => e.status + '/' + e.type + '/' + e.reasons.join(';')).join(',')); }
// 8. Control suave (llega, se frena y se queda en los pies)
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 398 } : { x: 503, y: 398 } }));
  check('Control suave → confirmado como recepción', conf(r).length >= 1 && /Recepción|Conducción/.test(conf(r)[0].type), r.events.map(e => e.status + '/' + e.type).join(',')); }
// 9. Pase sencillo (controla y pasa)
{ const r = run(scene({ players: { 1: still(500, 400), 2: still(1000, 300) }, team: { 1: 0, 2: 0 }, seg: { 1: 'confirmed' }, ball: t => t < 1.5 ? { x: 350 + 100 * t, y: 398 } : t < 2.2 ? { x: 502, y: 398 } : { x: 502 + 500 * (t - 2.2), y: 398 - 70 * (t - 2.2) } }));
  check('Pase sencillo → confirmado', conf(r).length >= 1, r.events.map(e => e.status + '/' + e.type).join(',')); }
// 10. Conducción (el balón avanza con el jugador)
{ const r = run(scene({ players: { 1: lin(300, 400, 120, 0) }, seg: { 1: 'confirmed' }, ball: t => t < 0.5 ? { x: 200 + 200 * t, y: 398 } : { x: 300 + 120 * t + 8, y: 398 } }));
  check('Conducción → confirmada', conf(r).some(e => /Conducción|Recepción/.test(e.type)), r.events.map(e => e.status + '/' + e.type).join(',')); }
// 11. Contacto aéreo (cabeza)
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 305 } : { x: 500 - 200 * (t - 2), y: 305 - 150 * (t - 2) } }));
  check('Contacto aéreo → detectado como aéreo', r.events.some(e => e.type === 'Contacto aéreo'), r.events.map(e => e.status + '/' + e.type + '/' + e.zone).join(',')); }
// 12. Parada de portero (balón rápido desviado)
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: t => t < 2 ? { x: 100 + 200 * t, y: 360 } : { x: 500 + 100 * (t - 2), y: 360 - 400 * (t - 2) } }));
  check('Parada de portero → contacto detectado', r.events.length >= 1, r.events.map(e => e.status + '/' + e.type).join(',')); }
// 13. Identidad probable / cruce → dudoso, nunca confirmado
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'probable' }, ball: t => t < 2 ? { x: 300 + 100 * t, y: 395 } : { x: 500 + 50 * (t - 2), y: 395 - 300 * (t - 2) } }));
  check('Identidad probable → dudoso', r.events.length === 1 && r.events[0].status === 'DUDOSO', r.events.map(e => e.status).join(','));
  const r2 = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, crowd: () => true, ball: t => t < 2 ? { x: 300 + 100 * t, y: 395 } : { x: 500 + 50 * (t - 2), y: 395 - 300 * (t - 2) } }));
  check('Contacto durante un cruce → dudoso', r2.events.length === 1 && r2.events[0].status === 'DUDOSO', r2.events.map(e => e.status).join(',')); }
// 14. Pérdida temporal del balón: el contacto ocurre mientras el balón no se ve → no confirmado
{ const r = run(scene({ players: { 1: still(500, 400) }, seg: { 1: 'confirmed' }, ball: t => (t > 1.8 && t < 2.4) ? null : t < 2 ? { x: 300 + 100 * t, y: 395 } : { x: 500 + 50 * (t - 2), y: 395 - 300 * (t - 2) } }));
  check('Balón no visible en el contacto → no confirmado', conf(r).length === 0, r.events.map(e => e.status + '/' + e.reasons.join(';')).join(',') || 'sin eventos'); }
// 15. Detecciones aisladas del balón (falsos positivos sueltos) se descartan
{ const order = [0, 0.1, 0.2, 0.3, 0.4].map((t, i) => ({ si: i, t, cand: i === 2 ? [[700, 300, 6, 0.3, 0]] : [], cam: [0, 0] })); const b = V.buildBall(order, 720); check('Detección aislada del balón → descartada', b.per.size === 0 && b.rejected === 1); }
// 16. Candidato con mayor puntuación que contradice la trayectoria no se elige
{ const order = []; for (let i = 0; i < 10; i++) order.push({ si: i, t: i / 10, cam: [0, 0], cand: [[100 + 20 * i, 300, 6, 0.4, 0]].concat(i === 5 ? [[800, 100, 6, 0.9, 1]] : []) }); const b = V.buildBall(order, 720); const p5 = b.per.get(5);
  check('Candidato fuerte incoherente → se mantiene la trayectoria', p5 && Math.abs(p5.x - 200) < 5 && p5.alt !== undefined, p5 ? 'x=' + p5.x : 'sin balón'); }
// 17. Dorsales: «7» repetido no confirma el 17; «18» impide confirmar el 8
{ const e = V.dorsalEvidence([['7', 90, 1], ['7', 92, 5], ['7', 95, 9]], '17'); check('«7» repetido no confirma el 17', !e.state, JSON.stringify(e));
  const e2 = V.dorsalEvidence([['8', 90, 1], ['8', 92, 5], ['8', 95, 9], ['18', 88, 12]], '8'); check('Lecturas de «18» impiden confirmar el 8', !e2.state, JSON.stringify(e2));
  const e3 = V.dorsalEvidence([['17', 80, 1.0], ['17', 82, 1.3], ['17', 85, 1.6]], '17'); check('Fotogramas casi idénticos no cuentan como evidencias independientes', e3.full === 1 && e3.state === 'probable', JSON.stringify(e3));
  const e4 = V.dorsalEvidence([['17', 80, 1], ['17', 85, 6]], '17'); check('Dos lecturas separadas del 17 → confirmado', e4.state === 'confirmed'); }
// Fragmentos para el enlace global
const frag = (id, t0, t1, x0, x1, ev, extra) => Object.assign({ id, team: 0, t0, t1, hist: [0.5, 0.5, ...new Array(18).fill(0)], first: { x: x0, y: 400, h: 100, si: Math.round(t0 * 10) }, last: { x: x1, y: 400, h: 100, si: Math.round(t1 * 10) }, ev: ev || { state: null, conflict: 0, full: 0, partial: 0 } }, extra || {});
const ANCH = { state: 'confirmed', conflict: 0, full: 2, partial: 0 };
// 18. Dorsal visible al inicio / al final / varios minutos después
{ const L1 = V.linkGlobal([frag(1, 0, 10, 100, 300, ANCH), frag(2, 10.5, 20, 320, 500), frag(3, 21, 30, 520, 700)], { dorsal: '8', team: 0 }); check('Dorsal al inicio → se enlazan los tramos siguientes', L1.segs.size === 3, [...L1.segs.keys()].join(','));
  const L2 = V.linkGlobal([frag(1, 0, 10, 100, 300), frag(2, 10.5, 20, 320, 500), frag(3, 21, 30, 520, 700, ANCH)], { dorsal: '8', team: 0 }); check('Dorsal al final → se reconstruyen los tramos anteriores', L2.segs.size === 3, [...L2.segs.keys()].join(','));
  const fr = [frag(1, 0, 10, 100, 120, ANCH)]; let x = 120; for (let i = 0; i < 12; i++) { fr.push(frag(10 + i, 10.5 + i * 10.5, 20 + i * 10.5, x + 5, x + 20)); x += 20; }
  const L3 = V.linkGlobal(fr, { dorsal: '8', team: 0 }); check('Sin nuevas lecturas, la identidad no se propaga indefinidamente', L3.segs.size <= 5, L3.segs.size + ' tramos'); }
// 19. Cruce entre compañeros e intercambio de identidad
{ const L = V.linkGlobal([frag(1, 0, 10, 100, 300, ANCH), frag(2, 10.5, 20, 320, 500, { state: null, conflict: 2, full: 0, partial: 0 })], { dorsal: '8', team: 0 }); check('Tramo con lecturas de otro dorsal → no se enlaza', !L.segs.has(2));
  const Lc = V.linkGlobal([frag(1, 0, 10, 100, 300, ANCH, { crowdEnd: true }), frag(2, 10.2, 20, 310, 500, null, { crowdStart: true, hist: [0.3, 0.3, 0.4, ...new Array(17).fill(0)] })], { dorsal: '8', team: 0 }); check('Tras un cruce con apariencia dudosa → no se continúa arbitrariamente', !Lc.segs.has(2)); }
// 20. Cambio de cámara compensado
{ const fr = [frag(1, 0, 10, 100, 300, ANCH), frag(2, 10.5, 20, 900, 1000)]; const L0 = V.linkGlobal(fr, { dorsal: '8', team: 0 }); const L1 = V.linkGlobal(fr, { dorsal: '8', team: 0, camShift: () => [600, 0] });
  check('Movimiento de cámara compensado al enlazar', !L0.segs.has(2) && L1.segs.has(2)); }
// 21. Dos intervenciones independientes con márgenes solapados
{ const g = V.groupSequences([{ key: 'a', tStart: 10, tEnd: 10.5, status: 'CONFIRMADO' }, { key: 'b', tStart: 14, tEnd: 14.3, status: 'CONFIRMADO' }], [12]); check('Dos intervenciones separadas por un contacto ajeno → dos clips', g.length === 2);
  const g2 = V.groupSequences([{ key: 'a', tStart: 10, tEnd: 10.5, status: 'CONFIRMADO' }, { key: 'b', tStart: 11.5, tEnd: 13, status: 'CONFIRMADO' }], []); check('Recepción y conducción de una misma posesión → una secuencia', g2.length === 1);
  const g3 = V.groupSequences([{ key: 'a', tStart: 10, tEnd: 10.5, status: 'CONFIRMADO' }, { key: 'b', tStart: 11, tEnd: 11.5, status: 'DUDOSO' }], []); check('Confirmado y dudoso no se mezclan en un clip', g3.length === 2); }
// 22. Clip provisional posteriormente invalidado: la firma cambia con el estado o la identidad
{ const c = { playerId: 'p', identity: 'confirmada', status: 'CONFIRMADO', start: 1, end: 21, events: [{ key: 'c1', status: 'CONFIRMADO', type: 'Pase', tid: 4 }], provisional: true };
  const s1 = V.clipSignature(c), s2 = V.clipSignature(Object.assign({}, c, { provisional: false })), s3 = V.clipSignature(Object.assign({}, c, { events: [{ key: 'c1', status: 'DUDOSO', type: 'Pase', tid: 4 }] }));
  check('Firma distinta al pasar de provisional a definitivo', s1 !== s2); check('Firma distinta si cambia la evidencia', s1 !== s3); }

console.log(res.join('\n')); console.log(`\n${pass} correctas · ${fail} fallidas`); process.exitCode = fail ? 1 : 0;
