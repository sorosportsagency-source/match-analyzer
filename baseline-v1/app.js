/* SOROSPORTS AI Match Analyzer V2.0 · aplicación principal */
{
'use strict';
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtT = s => { s = Math.max(0, s || 0); const m = Math.floor(s / 60), x = Math.floor(s % 60); return m + ':' + String(x).padStart(2, '0'); };
const fmtMin = ms => ms == null ? '—' : (ms / 60000 < 1 ? Math.round(ms / 1000) + ' s' : (ms / 60000).toFixed(1) + ' min');
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ENGINE_VERSION = 'fie-1.0.0';
const LEARN_DEF = { contactMax: 0.55, minLevel: 'baja' }; let LEARN = Object.assign({}, LEARN_DEF);
const TEAM_NONE = -1;

/* ================= IndexedDB ================= */
const DB = {
  db: null,
  open() {
    return new Promise((res) => {
      let rq; try { rq = indexedDB.open('sorosports-analyzer-v1', 3); } catch (e) { res(null); return; }
      rq.onupgradeneeded = () => { const d = rq.result; for (const s of ['jobs', 'analysis', 'blocks', 'clips', 'stats', 'downloads', 'roster']) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: 'k' }); };
      rq.onsuccess = () => { this.db = rq.result; res(this.db); }; rq.onerror = () => res(null);
    });
  },
  tx(store, mode, fn) {
    return new Promise((res, rej) => {
      if (!this.db) { res(null); return; }
      try { const t = this.db.transaction(store, mode); const s = t.objectStore(store); const r = fn(s); t.oncomplete = () => res(r instanceof IDBRequest ? r.result : r); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); } catch (e) { rej(e); }
    });
  },
  put(store, v) { return this.tx(store, 'readwrite', s => s.put(v)).catch(e => { toast('Error de almacenamiento: ' + e.message); }); },
  get(store, k) { return this.tx(store, 'readonly', s => s.get(k)); },
  del(store, k) { return this.tx(store, 'readwrite', s => s.delete(k)); },
  all(store) { return this.tx(store, 'readonly', s => s.getAll()).then(r => r || []); },
  range(store, prefix) { return this.tx(store, 'readonly', s => s.getAll(IDBKeyRange.bound(prefix, prefix + '￿'))).then(r => r || []); },
  delRange(store, prefix) { return this.tx(store, 'readwrite', s => s.delete(IDBKeyRange.bound(prefix, prefix + '￿'))); }
};

/* ================= Estado ================= */
const S = { jobs: [], files: new Map(), tables: new Map(), metas: new Map(), worker: null, wfile: null, running: false, pauseQ: false, current: null,
  analysis: new Map(), clips: new Map(), tess: null, cfgJob: null, calib: null, downloads: null, review: { list: [], i: -1 }, logLines: [] };

/* ================= Utilidades UI ================= */
function toast(m, ms) { const t = $('#toast'); t.textContent = m; t.style.display = 'block'; clearTimeout(toast._t); toast._t = setTimeout(() => t.style.display = 'none', ms || 3500); }
function modal(title, bodyHtml, buttons) {
  return new Promise(res => {
    $('#mTitle').textContent = title; $('#mBody').innerHTML = bodyHtml;
    $('#mBtns').innerHTML = buttons.map((b, i) => `<button data-i="${i}" class="${b.cls || ''}">${esc(b.label)}</button>`).join('');
    $('#modal').classList.add('on');
    $('#mBtns').onclick = e => { const b = e.target.closest('button'); if (!b) return; $('#modal').classList.remove('on'); res(buttons[+b.dataset.i].v); };
  });
}
function show(v) {
  for (const s of $$('main>section')) s.classList.toggle('hide', s.id !== 'v-' + v);
  for (const b of $$('#nav button')) b.setAttribute('aria-current', b.dataset.v === v ? 'true' : 'false');
  if (v === 'player') renderPlayerSel(); if (v === 'downloads') renderDownloads(); if (v === 'review') renderReviewSelectors(); if (v === 'reports') renderReports(); if (v === 'storage') renderStorage(); if (v === 'queue') renderQueue();
}
function logLine(m) { const d = new Date(); S.logLines.push(d.toLocaleTimeString() + '  ' + m); if (S.logLines.length > 300) S.logLines.shift(); const el = $('#liveLog'); if (el) el.textContent = S.logLines.slice(-80).join('\n'); }

/* ================= Worker del motor ================= */
let wHandlers = [];
function worker() {
  if (S.worker) return S.worker;
  S.worker = new Worker('engine.js');
  S.worker.onmessage = e => { const m = e.data; if (m.type === 'log') logLine(m.msg); if (m.type === 'stage') { const cs = document.getElementById('calibState'); if (cs && S.calibBusy) cs.textContent = m.msg; logLine(m.msg); return; }
    if (m.type === 'framesProgress') { const cs = document.getElementById('calibState'); if (cs && S.calibBusy) cs.textContent = 'Analizando fotogramas del partido: ' + m.i + ' de ' + m.n + '…'; }
    if (m.type === 'loadProgress') { if (!S.dlNote) { S.dlNote = true; toast('Descargando los modelos de IA (solo la primera vez; después se cargan al instante desde este navegador)…', 6000); } logLine('Descargando ' + m.file); return; } if (m.type === 'ocr') { runOCR(m); return; } for (const h of wHandlers.slice()) h(m); };
  S.worker.onerror = e => { logLine('Error del worker: ' + (e.message || e)); for (const h of wHandlers.slice()) h({ type: 'error', msg: e.message || 'worker' }); };
  return S.worker;
}
function wCall(msg, doneType, onMsg) {
  return new Promise((res, rej) => {
    const h = m => {
      if (onMsg) onMsg(m);
      if (m.type === doneType && (msg.reqId == null || m.reqId === msg.reqId)) { wHandlers = wHandlers.filter(x => x !== h); res(m); }
      else if (m.type === 'error' && (!m.cmd || m.cmd === msg.cmd)) { wHandlers = wHandlers.filter(x => x !== h); rej(new Error(m.msg)); }
    };
    wHandlers.push(h); worker().postMessage(msg);
  });
}
async function ensureProbe(job) {
  const f = S.files.get(job.k); if (!f) throw new Error('Falta el archivo de vídeo');
  if (S.wfile === f && S.metas.has(job.k)) return S.metas.get(job.k);
  const r = await wCall({ cmd: 'probe', file: f.remote ? f.toJSON() : f }, 'probe'); S.wfile = f; S.metas.set(job.k, r.meta); S.tables.set(job.k, r.tables); job.meta = r.meta; return r.meta;
}

/* ================= Huella digital del archivo ================= */
async function fingerprint(f) {
  const parts = [f.slice(0, 2 << 20), f.slice(Math.max(0, f.size / 2 - (1 << 19)), f.size / 2 + (1 << 19)), f.slice(Math.max(0, f.size - (2 << 20)))];
  const bufs = await Promise.all(parts.map(p => p.arrayBuffer()));
  const all = new Uint8Array(bufs.reduce((a, b) => a + b.byteLength, 0) + 8); let o = 0; for (const b of bufs) { all.set(new Uint8Array(b), o); o += b.byteLength; }
  new DataView(all.buffer).setFloat64(o, f.size);
  const h = await crypto.subtle.digest('SHA-256', all); return [...new Uint8Array(h)].slice(0, 12).map(x => x.toString(16).padStart(2, '0')).join('');
}

/* ================= OCR de dorsales (Tesseract, dígito a dígito) ================= */
let tessQ = Promise.resolve();
async function tess() {
  if (S.tess) return S.tess;
  const abs = p => new URL(p, location.href).href;
  S.tess = await Tesseract.createWorker('eng', 1, { workerPath: abs('../tess/worker-wrap.js'), corePath: abs('../tess/'), langPath: abs('../tess/'), gzip: true, workerBlobURL: false, logger: () => {} });
  await S.tess.setParameters({ tessedit_char_whitelist: '0123456789', tessedit_pageseg_mode: '10' });
  return S.tess;
}
// Aísla los dígitos: binarización adaptativa en ambas polaridades + componentes conexas con forma de dígito alineados.
function isolateDigits(data, W, H) {
  const g = new Float32Array(W * H); for (let i = 0, j = 0; i < W * H; i++, j += 4) g[i] = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
  const results = [];
  for (const pol of [1, -1]) {
    const v = Float32Array.from(g, x => x * pol); const s = Array.from(v).sort((a, b) => a - b);
    const med = s[s.length >> 1], hi = s[Math.floor(s.length * 0.97)]; const th = med + 0.55 * (hi - med);
    if (hi - med < 25 * 1) continue;
    const lab = new Int32Array(W * H); const comps = []; let next = 1; const stack = [];
    for (let p = 0; p < W * H; p++) {
      if (v[p] <= th || lab[p]) continue;
      let minx = 1e9, maxx = -1, miny = 1e9, maxy = -1, n = 0, sx = 0, sy = 0; stack.push(p); lab[p] = next;
      while (stack.length) { const q = stack.pop(); const x = q % W, y = (q / W) | 0; n++; sx += x; sy += y; if (x < minx) minx = x; if (x > maxx) maxx = x; if (y < miny) miny = y; if (y > maxy) maxy = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const r = yy * W + xx; if (!lab[r] && v[r] > th) { lab[r] = next; stack.push(r); } } }
      comps.push({ id: next, x: minx, y: miny, w: maxx - minx + 1, h: maxy - miny + 1, n, cx: sx / n, cy: sy / n }); next++;
    }
    const keep = comps.filter(c => c.h > 0.22 * H && c.h < 0.78 * H && c.w / c.h > 0.12 && c.w / c.h < 1.1 && c.n > 0.15 * c.w * c.h && c.cx > 0.08 * W && c.cx < 0.92 * W);
    let best = [];
    for (const c of keep) {
      let grp = keep.filter(d => Math.abs(d.h - c.h) < 0.25 * c.h && Math.abs(d.cy - c.cy) < 0.3 * c.h && Math.abs(d.cx - c.cx) < 2.2 * c.h);
      if (grp.length > 2) grp = grp.sort((a, b) => b.n - a.n).slice(0, 2);
      if (grp.reduce((a, d) => a + d.n, 0) > best.reduce((a, d) => a + d.n, 0)) best = grp;
    }
    if (!best.length) continue;
    best.sort((a, b) => a.x - b.x);
    const digits = best.map(c => {
      // máscara nativa -> escalado suavizado (evita bordes en escalera que confunden al OCR)
      const m = document.createElement('canvas'); m.width = c.w; m.height = c.h; const mx = m.getContext('2d'); const md = mx.createImageData(c.w, c.h);
      for (let yy = 0; yy < c.h; yy++) for (let xx = 0; xx < c.w; xx++) { const on = lab[(c.y + yy) * W + c.x + xx] === c.id; const o = (yy * c.w + xx) * 4; const v = on ? 0 : 255; md.data[o] = md.data[o + 1] = md.data[o + 2] = v; md.data[o + 3] = 255; }
      mx.putImageData(md, 0, 0);
      const sc = 48 / c.h, w = Math.max(1, Math.round(c.w * sc)); const cv = document.createElement('canvas'); cv.width = w + 40; cv.height = 88;
      const x = cv.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height);
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high'; x.filter = 'blur(1px)'; x.drawImage(m, 20, 20, w, 48); x.filter = 'none';
      const id = x.getImageData(0, 0, cv.width, cv.height); for (let i = 0; i < id.data.length; i += 4) { const v = id.data[i] < 150 ? 0 : 255; id.data[i] = id.data[i + 1] = id.data[i + 2] = v; }
      x.putImageData(id, 0, 0); cv._bw = w; cv._bh = 48; cv._inv = true; return cv;
    });
    results.push(digits);
  }
  return results;
}
// Clasificador de dígitos por plantillas (tipografías deportivas) para complementar a Tesseract en dorsales pequeños
const TPL = { list: null };
function glyphVec(srcCanvas, bx, by, bw, bh) {
  const c = document.createElement('canvas'); c.width = 28; c.height = 32; const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = srcCanvas._inv ? '#fff' : '#000'; x.fillRect(0, 0, 28, 32); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  const s = 32 / bh, w = Math.min(28, Math.max(1, Math.round(bw * s))); x.drawImage(srcCanvas, bx, by, bw, bh, Math.floor((28 - w) / 2), 0, w, 32);
  const d = x.getImageData(0, 0, 28, 32).data; const v = new Float32Array(28 * 32);
  for (let i = 0; i < v.length; i++) v[i] = d[i * 4];
  if (srcCanvas._inv) for (let i = 0; i < v.length; i++) v[i] = 255 - v[i];
  const b = new Float32Array(v.length); // desenfoque 3x3 para tolerar la compresión
  for (let yy = 0; yy < 32; yy++) for (let xx = 0; xx < 28; xx++) { let a = 0, n = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = xx + dx, Y = yy + dy; if (X >= 0 && Y >= 0 && X < 28 && Y < 32) { a += v[Y * 28 + X]; n++; } } b[yy * 28 + xx] = a / n; }
  let m = 0; for (const q of b) m += q; m /= b.length; let nn = 0; for (let i = 0; i < b.length; i++) { b[i] -= m; nn += b[i] * b[i]; } nn = Math.sqrt(nn) || 1; for (let i = 0; i < b.length; i++) b[i] /= nn;
  return b;
}
async function templates() {
  if (TPL.list) return TPL.list;
  const fams = ['Anton', 'Archivo Black', 'Oswald', 'Roboto Condensed', 'Bebas Neue', 'Teko', 'Archivo Narrow'];
  try { await Promise.all(fams.map(f => document.fonts.load('700 100px "' + f + '"'))); } catch (e) {}
  const list = [];
  for (const f of fams.concat(['sans-serif'])) for (const d of '0123456789') {
    const c = document.createElement('canvas'); c.width = 120; c.height = 140; const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#000'; x.fillRect(0, 0, 120, 140); x.fillStyle = '#fff'; x.font = '700 100px "' + f + '", sans-serif'; x.textBaseline = 'top'; x.fillText(d, 10, 10);
    const id = x.getImageData(0, 0, 120, 140).data; let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
    for (let yy = 0; yy < 140; yy++) for (let xx = 0; xx < 120; xx++) if (id[(yy * 120 + xx) * 4] > 127) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
    if (x1 < 0) continue; list.push({ d, v: glyphVec(c, x0, y0, x1 - x0 + 1, y1 - y0 + 1) });
  }
  return (TPL.list = list);
}
function classifyGlyph(tpl, cv, bw, bh) {
  const v = glyphVec(cv, 20, 20, bw, bh); const sc = {};
  for (const t of tpl) { let c = 0; for (let i = 0; i < v.length; i++) c += v[i] * t.v[i]; if (!(t.d in sc) || c > sc[t.d]) sc[t.d] = c; }
  const r = Object.entries(sc).sort((a, b) => b[1] - a[1]); return { d: r[0][0], c: r[0][1], margin: r[0][1] - r[1][1], aspect: bw / bh };
}
async function ocrCore(data, w, h, dbg) {
  const t = await tess(); const tp = await templates(); const variants = isolateDigits(data, w, h);
  let best = null; const trace = [];
  for (const digits of variants) {
    let s = '', c = 100; const tr = [];
    for (const cv of digits) {
      const r = await t.recognize(cv); const ch = (r.data.text || '').trim().replace(/\D/g, ''); const tc = ch.length === 1 ? r.data.confidence : 0;
      const g = classifyGlyph(tp, cv, cv._bw, cv._bh);
      const gOk = g.d === '1' ? (g.c >= 0.8 && g.margin >= 0.15 && g.aspect < 0.5) : (g.c >= 0.6 && g.margin >= 0.02);
      const gStrong = g.d === '1' ? (g.c >= 0.85 && g.margin >= 0.2 && g.aspect < 0.45) : (gOk && g.c >= 0.68 && g.margin >= 0.025);
      const gVery = gStrong && g.c >= 0.85 && g.margin >= 0.08;
      let digit = '', dc = 0;
      if (ch.length === 1 && gOk && g.d === ch) { digit = ch; dc = Math.max(tc, 85); }                       // Tesseract y plantillas coinciden
      else if (ch.length === 1 && tc >= 90 && !(gVery && g.d !== ch)) { digit = ch; dc = 75; }               // Tesseract muy seguro
      else if (ch.length === 1 && tc >= 70 && !(gStrong && g.d !== ch)) { digit = ch; dc = 65; }
      else if (gStrong && ch.length !== 1) { digit = g.d; dc = Math.round(55 + 25 * Math.min(1, (g.c - 0.68) / 0.2)); } // solo plantillas
      tr.push([ch, Math.round(tc), g.d, Math.round(g.c * 100) / 100, Math.round(g.margin * 100) / 100, digit]);
      if (!digit) { s = ''; break; } s += digit; c = Math.min(c, dc);
    }
    trace.push(tr);
    if (s && (!best || c > best.c)) best = { s, c };
  }
  let num = '', conf = 0;
  if (best && best.s.length <= 2 && best.s !== '0' && !(best.s.length === 2 && best.s[0] === '0')) { num = best.s; conf = best.c >= 85 ? 70 : 45; }
  return dbg ? { num, conf, trace } : { num, conf };
}
function runOCR(m) {
  tessQ = tessQ.then(async () => {
    let num = '', conf = 0;
    try { const r = await ocrCore(new Uint8ClampedArray(m.data), m.w, m.h); num = r.num; conf = r.conf; } catch (e) { logLine('OCR: ' + e.message); }
    if (window.__ocrDump && window.__ocrDump.length < 80) { const c = document.createElement('canvas'); c.width = m.w; c.height = m.h; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(m.data), m.w, m.h), 0, 0); window.__ocrDump.push({ tid: m.tid, t: m.t, num, conf, img: c.toDataURL('image/png') }); }
    S.ocrStats = S.ocrStats || { n: 0, ok: 0 }; S.ocrStats.n++; if (num) S.ocrStats.ok++;
    worker().postMessage({ cmd: 'ocrRes', id: m.id, tid: m.tid, si: m.si, num, conf });
  });
}

/* ================= Datos de análisis (caché) ================= */
function newAnalysis(fp, meta, teams, mode) {
  return { k: fp, version: ENGINE_VERSION, meta, teams, mode, samples: new Map(), tracks: new Map(), skipped: [], reduced: [], tDone: meta.t0 || 0, tracker: null, si: 0, done: false, timing: null, elapsed: 0, blocks: 0, created: Date.now() };
}
function mergeTrack(A, tr) {
  const old = A.tracks.get(tr.id);
  if (!old) { A.tracks.set(tr.id, tr); return; }
  const seen = new Set(old.boxes.map(b => b[0])); for (const b of tr.boxes) if (!seen.has(b[0])) old.boxes.push(b);
  old.boxes.sort((a, b) => a[0] - b[0]);
  const rs = new Set(old.reads.map(r => r.join('|'))); for (const r of tr.reads || []) if (!rs.has(r.join('|'))) old.reads.push(r);
  old.t1 = Math.max(old.t1, tr.t1); old.t0 = Math.min(old.t0, tr.t0); old.hits = Math.max(old.hits || 0, tr.hits || 0); old.hist = tr.hist || old.hist; old.votes = tr.votes || old.votes; old.team = tr.team;
}
function applyBlock(A, m) {
  for (const s of m.samples) A.samples.set(s[0], s);
  for (const tr of m.closed) mergeTrack(A, tr);
  for (const tr of m.active) mergeTrack(A, tr);
  for (const [tid, reads] of (m.late || [])) { const t = A.tracks.get(tid); if (t) for (const r of reads) t.reads.push(r); }
  A.skipped.push(...m.skipped); A.reduced = m.reduced || A.reduced; A.tDone = m.tEnd; A.tracker = m.tracker; A.si = m.si; A.timing = m.timing; A.elapsed = m.elapsed; A.blocks++;
}
async function persistBlock(A, m) {
  await DB.put('blocks', { k: A.k + '|' + String(A.blocks).padStart(5, '0'), m });
  await persistMeta(A);
}
async function persistMeta(A) {
  await DB.put('analysis', { k: A.k, version: A.version, meta: A.meta, teams: A.teams, mode: A.mode, tDone: A.tDone, tracker: A.tracker, si: A.si, done: A.done, blocks: A.blocks, elapsed: A.elapsed, timing: A.timing, created: A.created, roiExtra: A.roiExtra || [] });
}
async function loadAnalysis(fp) {
  if (S.analysis.has(fp)) return S.analysis.get(fp);
  const rec = await DB.get('analysis', fp); if (!rec || rec.version !== ENGINE_VERSION) return null;
  const A = newAnalysis(fp, rec.meta, rec.teams, rec.mode); const blocks = await DB.range('blocks', fp + '|');
  for (const b of blocks) applyBlock(A, b.m);
  Object.assign(A, { done: rec.done, tracker: rec.tracker, si: rec.si, tDone: rec.tDone, elapsed: rec.elapsed, timing: rec.timing, blocks: rec.blocks, created: rec.created });
  for (const r of rec.roiExtra || []) applyRoiExtra(A, r);
  A.roiExtra = rec.roiExtra || [];
  S.analysis.set(fp, A); return A;
}
function applyRoiExtra(A, r) { const s = A.samples.get(r.si); if (!s) return; s[5] = s[5].concat(r.balls); s[6] = s[6].concat(r.rois); }

/* ================= Identidad: enlace de tracklets por jugador ================= */
function consensus(reads) {
  const c = {}; let tot = 0; for (const [n, cf] of reads || []) { if (!n || cf < 50) continue; c[n] = (c[n] || 0) + 1; tot++; }
  let best = null, bc = 0; for (const k in c) if (c[k] > bc) { bc = c[k]; best = k; }
  return { num: bc >= 2 && bc / tot >= 0.6 ? best : null, count: bc, total: tot, top: best };
}
// Evidencias de dorsal en una pista: lecturas completas, parciales (una cifra del dorsal) y contradictorias
function dorsalEvidence(reads, D) {
  let full = 0, partial = 0, conflict = 0, strong = 0; const two = D.length === 2;
  for (const [n, cf] of reads || []) {
    if (!n || cf < 50) continue;
    if (n === D) { full++; if (cf >= (two ? 70 : 80)) strong++; }
    else if (two && n.length === 1 && D.includes(n)) partial++;
    else if (n.length === 2 || !two) conflict++;
  }
  let state = null;
  if (!two) { if (full >= 3 && conflict === 0) state = 'confirmed'; else if ((full >= 2 || strong >= 1 && full >= 1) && conflict === 0) state = 'probable'; }
  else if ((full >= 2 && full >= 2 * conflict) || (full >= 1 && partial >= 2 && conflict === 0)) state = 'confirmed';
  else if (strong >= 1 && conflict === 0) state = 'probable';
  return { full, partial, conflict, state };
}
function hsim(a, b) { if (!a || !b) return 0.5; let s = 0; for (let i = 0; i < a.length; i++) s += Math.min(a[i], b[i]); return s; }
function boxAt(tr, si) { for (let i = tr.boxes.length - 1; i >= 0; i--) if (tr.boxes[i][0] === si) return tr.boxes[i]; return null; }
function link(A, pl) {
  const tracks = [...A.tracks.values()].filter(t => t.boxes.length >= 2);
  const team = pl.team; const dorsal = String(pl.dorsal || '');
  const excl = new Set(pl.exclude || []);
  const info = new Map();
  for (const t of tracks) info.set(t.id, consensus(t.reads));
  const inWin = t => (pl.tIn == null || t.t1 >= pl.tIn - 5) && (pl.tOut == null || t.t0 <= pl.tOut + 5);
  const teamOK = t => (team == null || team === '' || t.team === +team) && inWin(t);
  // Anclas: dorsal confirmado por consenso multifotograma, o selección manual
  const anchors = new Map();
  const win = new Map(); const tOf = si => { const sm = A.samples.get(si); return sm ? sm[1] : null; };
  for (const t of tracks) {
    if (excl.has(t.id) || !teamOK(t) || !dorsal) continue;
    const ev = dorsalEvidence(t.reads, dorsal);
    if (ev.state) { anchors.set(t.id, ev.state); continue; }
    // Pista con lecturas mezcladas (dos jugadores juntos o cambio de identidad): ancla solo el tramo alrededor de las lecturas de este dorsal
    const mine = (t.reads || []).filter(r => r[0] === dorsal && r[1] >= 50).map(r => tOf(r[2])).filter(x => x != null);
    const other = (t.reads || []).filter(r => r[0] && r[0] !== dorsal && r[1] >= 50 && !(dorsal.length === 2 && r[0].length === 1 && dorsal.includes(r[0]))).map(r => tOf(r[2])).filter(x => x != null);
    if (!mine.length) continue;
    const a = Math.min(...mine) - 2, b = Math.max(...mine) + 2;
    if (other.some(x => x >= a - 1 && x <= b + 1)) continue;
    const sub = dorsalEvidence((t.reads || []).filter(r => { const x = tOf(r[2]); return x != null && x >= a && x <= b; }), dorsal);
    if (sub.state) { anchors.set(t.id, 'probable'); win.set(t.id, [a, b]); }
  }
  for (const a of pl.manual || []) { if (A.tracks.has(a.tid) && !excl.has(a.tid)) anchors.set(a.tid, 'confirmed'); }
  const confirmedAnchors = [...anchors.values()].filter(v => v === 'confirmed').length;
  const conflict = t => dorsalEvidence(t.reads, dorsal).conflict >= 2;
  const chosen = [...anchors.keys()].map(id => A.tracks.get(id)).sort((a, b) => a.t0 - b.t0);
  // eliminar anclas solapadas en el tiempo (dos pistas no pueden ser el mismo jugador a la vez)
  const span = t => win.get(t.id) || [t.t0, t.t1];
  const final = []; for (const t of chosen) { const ov = final.find(f => span(t)[0] < span(f)[1] - 0.1 && span(t)[1] > span(f)[0] + 0.1); if (!ov) final.push(t); else if ((info.get(t.id).count || 0) > (info.get(ov.id).count || 0)) final[final.indexOf(ov)] = t; }
  const res = new Map(final.map(t => [t.id, anchors.get(t.id)]));
  if (!final.length) return { segs: res, anchors: 0, confirmed: 0, feat: null, win };
  const feat = new Array(20).fill(0); let fw = 0; for (const t of final) if (t.hist) { const w = t.boxes.length; for (let i = 0; i < 20; i++) feat[i] += t.hist[i] * w; fw += w; } if (fw) for (let i = 0; i < 20; i++) feat[i] /= fw;
  const used = () => [...res.keys()].map(id => A.tracks.get(id));
  const free = (t) => !res.has(t.id) && !excl.has(t.id) && teamOK(t) && !conflict(t) && !used().some(u => t.t0 < u.t1 - 0.1 && t.t1 > u.t0 + 0.1);
  const lastBox = t => t.boxes.filter(b => b[5]).slice(-1)[0] || t.boxes[t.boxes.length - 1];
  const firstBox = t => t.boxes.find(b => b[5]) || t.boxes[0];
  // Encadenar hacia delante y hacia atrás desde cada tramo conocido (evidencias: apariencia, continuidad temporal, posición)
  const grow = (dir) => {
    let changed = true, guard = 0;
    while (changed && guard++ < 2000) {
      changed = false;
      for (const cur of used()) { if (win.has(cur.id)) continue;
        const edgeT = dir > 0 ? cur.t1 : cur.t0; const eb = dir > 0 ? lastBox(cur) : firstBox(cur);
        let best = null;
        for (const t of tracks) {
          if (!free(t)) continue;
          const gap = dir > 0 ? t.t0 - edgeT : edgeT - t.t1; if (gap < -0.15 || gap > 8) continue;
          const tb = dir > 0 ? firstBox(t) : lastBox(t);
          // desplazamiento de cámara acumulado entre el final de un tramo y el inicio del otro
          let cx = 0, cy = 0; const s0 = Math.min(eb[0], tb[0]), s1 = Math.max(eb[0], tb[0]); for (let k = s0 + 1; k <= s1; k++) { const sm = A.samples.get(k); if (sm && sm[8] != null) { cx += sm[8]; cy += sm[9]; } }
          if (dir < 0) { cx = -cx; cy = -cy; }
          const ex = eb[1] + eb[3] / 2 + cx, ey = eb[2] + eb[4] + cy;
          const dist = Math.hypot((tb[1] + tb[3] / 2) - ex, (tb[2] + tb[4]) - ey) / Math.max(eb[4], tb[4]);
          const sim = hsim(t.hist, feat);
          const ev = dorsalEvidence(t.reads, dorsal); const partial = dorsal.length === 2 && (t.reads || []).some(r => r[0] && r[0].length === 1 && dorsal.includes(r[0]) && r[1] >= 60);
          if (ev.conflict >= 1 && !ev.full) continue; // tiene lecturas de otro dorsal
          if (sim < 0.6 || dist > 1.5 + 2.5 * gap) continue;
          const score = sim * 2 - dist * 0.15 - gap * 0.12 + (ev.full ? 0.8 : 0) + (partial ? 0.3 : 0);
          if (!best || score > best.score) best = { t, score };
        }
        if (best && best.score > 0.9) { res.set(best.t.id, 'probable'); changed = true; }
      }
    }
  };
  grow(1); grow(-1);
  return { segs: res, anchors: final.length, confirmed: final.filter(t => anchors.get(t.id) === 'confirmed').length, feat, win };
}
// Línea temporal del jugador: por muestra -> caja, observada/estimada, estado de identidad
function timeline(A, L) {
  const tl = new Map();
  for (const [tid, state] of L.segs) { const t = A.tracks.get(tid); const w = L.win && L.win.get(tid); for (const b of t.boxes) { if (w) { const sm = A.samples.get(b[0]); if (!sm || sm[1] < w[0] || sm[1] > w[1]) continue; } tl.set(b[0], { box: [b[1], b[2], b[3], b[4]], obs: !!b[5], state, tid }); } }
  return tl;
}
// Índice por muestra de todas las cajas observadas (para detectar disputas)
function sampleIndex(A) {
  if (A._idx && A._idxN === A.tracks.size + ':' + A.samples.size) return A._idx;
  const idx = new Map(); for (const t of A.tracks.values()) for (const b of t.boxes) { if (!b[5]) continue; let a = idx.get(b[0]); if (!a) idx.set(b[0], a = []); a.push([t.id, b[1], b[2], b[3], b[4]]); }
  A._idx = idx; A._idxN = A.tracks.size + ':' + A.samples.size; return idx;
}

/* ================= Detección de intervenciones ================= */
function validBalls(A, si) {
  const s = A.samples.get(si); if (!s) return [];
  const prev = A.samples.get(si - 1), next = A.samples.get(si + 1);
  return s[5].filter(b => {
    if (b[3] >= 0.25) return true;
    if (b[3] < 0.15) return false;
    const near = x => x && x[5].some(c => c[3] >= 0.15 && Math.hypot(c[0] - b[0], c[1] - b[1]) < 120);
    return near(prev) || near(next);
  });
}
function detectEvents(A, pl, upto) {
  const L = link(A, pl); const tl = timeline(A, L); const idx = sampleIndex(A); const contacts = [];
  for (const [si, p] of tl) {
    if (!p.obs) continue; // una posición estimada no prueba una intervención
    if (pl.tIn != null || pl.tOut != null) { const st0 = A.samples.get(si); if (st0 && ((pl.tIn != null && st0[1] < pl.tIn) || (pl.tOut != null && st0[1] > pl.tOut))) continue; }
    const s = A.samples.get(si); if (!s || !s[2]) continue; if (upto != null && s[1] > upto) continue;
    const [x, y, w, h] = p.box; const fx = x + w / 2, fy = y + h;
    for (const b of validBalls(A, si)) {
      const dFeet = Math.hypot(b[0] - fx, (b[1] - fy) * 1.3) / h;
      const inBody = LEARN.contactMax >= 0.5 && b[0] > x - 0.15 * w && b[0] < x + w * 1.15 && b[1] > y - 0.1 * h && b[1] < y + h;
      if (dFeet > LEARN.contactMax && !inBody) continue;
      let amb = false; for (const o of idx.get(si) || []) { if (o[0] === p.tid) continue; const od = Math.hypot(b[0] - (o[1] + o[3] / 2), (b[1] - (o[2] + o[4])) * 1.3) / o[4]; if (od < Math.min(dFeet, 0.55) + 0.05) amb = true; }
      contacts.push({ si, t: s[1], score: b[3], src: b[4], d: Math.round(Math.min(dFeet, 1) * 100) / 100, body: dFeet > 0.55, amb, state: p.state, tid: p.tid });
    }
  }
  contacts.sort((a, b) => a.t - b.t);
  const evs = [];
  for (const c of contacts) {
    const e = evs[evs.length - 1];
    if (e && c.t - e.tEnd <= 1.5) { e.tEnd = c.t; e.contacts.push(c); }
    else evs.push({ t: c.t, tEnd: c.t, contacts: [c] });
  }
  for (const e of evs) {
    const n = new Set(e.contacts.map(c => c.si)).size, maxS = Math.max(...e.contacts.map(c => c.score));
    const conf = e.contacts.some(c => c.state === 'confirmed') ? 'confirmed' : 'probable';
    const amb = e.contacts.filter(c => c.amb).length / e.contacts.length; const body = e.contacts.every(c => c.body);
    e.n = n; e.ball = Math.round(maxS * 100) / 100; e.identity = conf; e.amb = Math.round(amb * 100) / 100;
    e.type = amb > 0.5 ? 'Disputa con balón (posible duelo)' : body ? 'Contacto con balón (cuerpo/cabeza, posible)' : 'Intervención con balón';
    e.level = (n >= 2 && conf === 'confirmed' && amb < 0.5 && maxS >= 0.35) ? 'alta' : ((n >= 2 || maxS >= 0.4) ? 'media' : 'baja');
    e.review = e.level === 'alta' ? 'automática' : 'pendiente de revisión';
    e.key = pl.id + '@' + Math.round(e.t * 10);
  }
  classifyEvents(A, pl, L, evs);
  return { L, tl, events: evs };
}
/* ================= Clasificación por posesión del balón =================
   Para cada intervención se observa quién controla el balón antes y después (jugador observado más cercano al balón).
   Son resultados observables con interpretación posible: siempre quedan pendientes de revisión salvo confirmación manual. */
function possession(A) {
  const key = A.samples.size + ':' + A.tracks.size; if (A._poss && A._possK === key) return A._poss;
  const idx = sampleIndex(A); const poss = [];
  const sis = [...A.samples.keys()].sort((a, b) => a - b);
  for (const si of sis) {
    const s = A.samples.get(si); if (!s[2]) continue; const balls = validBalls(A, si); if (!balls.length) continue;
    const b = balls.sort((x, y) => y[3] - x[3])[0]; let best = null;
    for (const o of idx.get(si) || []) { const d = Math.hypot(b[0] - (o[1] + o[3] / 2), (b[1] - (o[2] + o[4])) * 1.3) / o[4]; if (d < 0.6 && (!best || d < best.d)) best = { tid: o[0], d }; }
    poss.push({ si, t: s[1], tid: best ? best.tid : null, team: best ? A.tracks.get(best.tid).team : null, bx: b[0], by: b[1] });
  }
  A._poss = poss; A._possK = key; return poss;
}
const POS_GROUP = { 'Portero': 'gk', 'Central': 'def', 'Lateral / carrilero': 'def', 'Mediocentro': 'mid', 'Mediapunta': 'att', 'Extremo': 'att', 'Delantero': 'att' };
function classifyEvents(A, pl, L, evs) {
  if (!evs.length) return; const poss = possession(A); const mine = new Set(L.segs.keys()); const team = +pl.team; const grp = POS_GROUP[pl.position] || null;
  for (const e of evs) {
    if (e.type.startsWith('Disputa')) { e.tag = 'neutra'; e.result = 'Duelo: resultado sin determinar'; }
    const after = poss.filter(p => p.t > e.tEnd + 0.05 && p.t <= e.tEnd + 4);
    const before = poss.filter(p => p.t < e.t - 0.05 && p.t >= e.t - 3);
    const nextOther = after.find(p => p.tid != null && !mine.has(p.tid));
    const prevOther = before.slice().reverse().find(p => p.tid != null && !mine.has(p.tid));
    const h = (e.contacts[0] && A.tracks.get(e.contacts[0].tid)) ? (boxAt(A.tracks.get(e.contacts[0].tid), e.contacts[0].si) || [0, 0, 0, 0, 80])[4] : 80;
    const c0 = e.contacts[0], cN = e.contacts[e.contacts.length - 1];
    let moved = 0; if (after.length) { const lastC = poss.find(p => p.si === cN.si) || after[0]; const fut = after.filter(p => p.t <= e.tEnd + 1.2); if (fut.length) moved = Math.max(...fut.map(p => Math.hypot(p.bx - lastC.bx, p.by - lastC.by))) / h; }
    let type = null, tag = 'neutra', result = '';
    if (nextOther && nextOther.team === team) { type = 'Pase completado (posible)'; tag = 'positiva'; result = 'El balón llega a un compañero'; }
    else if (nextOther && nextOther.team != null && nextOther.team !== team && nextOther.team >= 0) { type = 'Pérdida o pase no completado (posible)'; tag = 'a revisar'; result = 'El balón pasa al rival (no implica error individual)'; }
    else if (!nextOther && moved > 3) { type = grp === 'att' ? 'Golpeo largo: remate o pase largo (posible)' : grp === 'def' || grp === 'gk' ? 'Golpeo largo: despeje o pase largo (posible)' : 'Golpeo largo (posible)'; result = 'El balón sale lejos sin receptor visible'; }
    else if (cN.t - c0.t >= 1.2) { type = 'Conducción (posible)'; tag = 'positiva'; result = 'Mantiene el balón ' + (cN.t - c0.t).toFixed(1) + ' s'; }
    if (prevOther && prevOther.team != null && prevOther.team >= 0 && prevOther.team !== team && !e.type.startsWith('Disputa')) { e.recovery = true; if (!type || type.startsWith('Conducción')) { type = 'Recuperación o intercepción (posible)'; tag = 'positiva'; result = 'Venía del rival'; } else result += ' · venía del rival (recuperación)'; }
    if (e.type.startsWith('Disputa') && prevOther && prevOther.team !== team && nextOther && nextOther.team === team) { type = 'Duelo ganado (posible)'; tag = 'positiva'; result = 'Balón del rival a su equipo'; }
    if (e.type.startsWith('Disputa') && prevOther && prevOther.team === team && nextOther && nextOther.team != null && nextOther.team !== team) { type = 'Duelo perdido (posible)'; tag = 'a revisar'; result = 'Balón de su equipo al rival'; }
    if (grp === 'gk') { type = 'Intervención del portero' + (type ? ': ' + type.toLowerCase() : ' (parada, blocaje, salida o distribución; posible)'); }
    if (type) { e.type = type; e.tag = tag; e.result = result; } else { e.tag = e.tag || 'neutra'; e.result = e.result || ''; }
  }
}
function clipsFromEvents(A, pl, evs, job) {
  const d = A.meta.duration, out = [];
  for (const e of evs) {
    if (LEARN.minLevel === 'media' && e.level === 'baja') continue; // ajuste aprendido de tus correcciones (reversible en Sistema)
    const a = Math.max(A.meta.t0 || 0, e.t - 10), b = Math.min(d, e.tEnd + 10);
    const last = out[out.length - 1];
    if (last && a <= last.end) { last.end = Math.max(last.end, b); last.events.push(e); }
    else out.push({ start: a, end: b, events: [e] });
  }
  return out.map(c => {
    const lv = c.events.some(e => e.level === 'alta') ? 'alta' : c.events.some(e => e.level === 'media') ? 'media' : 'baja';
    const sig = c.events.map(e => e.key + ':' + e.type).join(',');
    return { k: job.k + '|' + pl.id + '|' + Math.round(c.start * 10), jobId: job.k, fp: job.fp, playerId: pl.id, start: c.start, end: c.end, events: c.events.map(e => ({ t: e.t, tEnd: e.tEnd, type: e.type, tag: e.tag, result: e.result, level: e.level, n: e.n, ball: e.ball, identity: e.identity, amb: e.amb, evidence: e.contacts.slice(0, 6).map(x => [x.t, x.score, x.d, x.src ? 'resolución original' : 'global']) })),
      type: c.events[0].type, level: lv, sig, review: lv === 'alta' ? 'auto' : 'pending' };
  });
}

/* ================= Exportación MP4 sin recodificación ================= */
function codecFamily(c) { c = (c || '').toLowerCase(); if (c.startsWith('avc')) return 'avc'; if (c.startsWith('hvc') || c.startsWith('hev')) return 'hevc'; if (c.startsWith('vp09')) return 'vp9'; if (c.startsWith('av01')) return 'av1'; return null; }
async function exportClip(job, clip) {
  const f = S.files.get(job.k); const T = S.tables.get(job.k); const meta = S.metas.get(job.k) || job.meta;
  if (!f || !T) throw new Error('Archivo original no disponible');
  const V = T.V; const n = V.n;
  // Inicio: fotograma clave anterior al inicio pedido. Final: siguiente fotograma clave tras el final (GOP completos, sin recodificar)
  let iS = 0; for (let i = 0; i < n; i++) { if (V.sync[i] && V.cts[i] <= clip.start + 1e-6) iS = i; if (V.dts[i] > clip.start + 10) break; }
  let iE = n; for (let i = iS + 1; i < n; i++) if (V.sync[i] && V.cts[i] >= clip.end - 1e-6) { iE = i; break; }
  const lo = V.off[iS]; let hi = 0; for (let i = iS; i < iE; i++) hi = Math.max(hi, V.off[i] + V.size[i]);
  const base = V.dts[iS]; const vEndDts = V.dts[iE - 1] + V.dur[iE - 1];
  const fam = codecFamily(meta.codec); if (!fam) throw new Error('Códec no compatible con la exportación: ' + meta.codec);
  let aIdx = [];
  const au = meta.audio; let aFam = null;
  if (T.A && au) { aFam = /mp4a/i.test(au.codec) ? 'aac' : /opus/i.test(au.codec) ? 'opus' : null; if (aFam) for (let i = 0; i < T.A.n; i++) { const t = T.A.dts[i]; if (t >= base - 1e-6 && t < vEndDts) aIdx.push(i); } }
  let aLo = Infinity, aHi = 0; for (const i of aIdx) { aLo = Math.min(aLo, T.A.off[i]); aHi = Math.max(aHi, T.A.off[i] + T.A.size[i]); }
  const rLo = Math.min(lo, aLo), rHi = Math.max(hi, aHi);
  const big = (rHi - rLo) < 600 * 1048576 ? new Uint8Array(await f.slice(rLo, rHi).arrayBuffer()) : null;
  const read = async (off, size) => big ? big.subarray(off - rLo, off - rLo + size) : new Uint8Array(await f.slice(off, off + size).arrayBuffer());
  const target = new Mp4Muxer.ArrayBufferTarget();
  const opts = { target, fastStart: 'in-memory', firstTimestampBehavior: 'cross-track-offset', video: { codec: fam, width: meta.width, height: meta.height } };
  if (aIdx.length) opts.audio = { codec: aFam, numberOfChannels: au.channels, sampleRate: au.sampleRate };
  const mux = new Mp4Muxer.Muxer(opts);
  const vdesc = T.vdesc ? new Uint8Array(T.vdesc) : undefined;
  const adesc = au && au.description ? new Uint8Array(au.description) : undefined;
  let ai = 0;
  for (let i = iS; i < iE; i++) {
    const dts = V.dts[i] - base, cts = V.cts[i] - base;
    while (ai < aIdx.length && T.A.dts[aIdx[ai]] - base <= dts) { const j = aIdx[ai++]; mux.addAudioChunkRaw(await read(T.A.off[j], T.A.size[j]), 'key', Math.round((T.A.dts[j] - base) * 1e6), Math.round(T.A.dur[j] * 1e6), ai === 1 ? { decoderConfig: { codec: au.codec, sampleRate: au.sampleRate, numberOfChannels: au.channels, description: adesc } } : undefined); }
    mux.addVideoChunkRaw(await read(V.off[i], V.size[i]), V.sync[i] ? 'key' : 'delta', Math.round(cts * 1e6), Math.round(V.dur[i] * 1e6), i === iS ? { decoderConfig: { codec: meta.codec, codedWidth: meta.width, codedHeight: meta.height, description: vdesc } } : undefined, Math.round((cts - dts) * 1e6));
  }
  while (ai < aIdx.length) { const j = aIdx[ai++]; mux.addAudioChunkRaw(await read(T.A.off[j], T.A.size[j]), 'key', Math.round((T.A.dts[j] - base) * 1e6), Math.round(T.A.dur[j] * 1e6), ai === 1 ? { decoderConfig: { codec: au.codec, sampleRate: au.sampleRate, numberOfChannels: au.channels, description: adesc } } : undefined); }
  mux.finalize();
  let out = target.buffer; const dataStart = V.cts[iS], dataEnd = V.cts[iE - 1] + V.dur[iE - 1];
  const check = await verifyMp4(out, iE - iS, meta);
  // Corte exacto sin recodificar: lista de edición MP4 que indica a los reproductores dónde empezar y acabar
  let exact = false; const s0 = Math.max(clip.start, dataStart), e0 = Math.min(clip.end, dataEnd);
  if (check.ok && clip.exact !== false && e0 > s0) { try { out = addEditLists(out, s0 - base, e0 - s0); exact = true; } catch (x) { logLine('Lista de edición no aplicada: ' + x.message); } }
  const blob = new Blob([out], { type: 'video/mp4' });
  return { blob, realStart: exact ? s0 : dataStart, realEnd: exact ? e0 : dataEnd, dataStart, dataEnd, base, exact, frames: iE - iS, audio: aIdx.length > 0, audioDropped: !!(T.A && !aIdx.length), check };
}
// Inserta edts/elst en cada pista de un MP4 (moov delante de mdat) y corrige tamaños, duraciones y offsets de fragmentos.
function addEditLists(buf, startSec, durSec) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  const box = o => ({ o, size: dv.getUint32(o), type: String.fromCharCode(u8[o + 4], u8[o + 5], u8[o + 6], u8[o + 7]) });
  const kids = (a, b) => { const r = []; let p = a; while (p + 8 <= b) { const x = box(p); if (x.size < 8) break; r.push(x); p += x.size; } return r; };
  const top = kids(0, u8.length); const moov = top.find(b => b.type === 'moov'), mdat = top.find(b => b.type === 'mdat');
  if (!moov || !mdat || mdat.o < moov.o) throw new Error('estructura MP4 no prevista');
  const mk = kids(moov.o + 8, moov.o + moov.size); const mvhd = mk.find(b => b.type === 'mvhd'); const mv1 = u8[mvhd.o + 8] === 1;
  const movieTs = dv.getUint32(mvhd.o + (mv1 ? 28 : 20)); const segDur = Math.round(durSec * movieTs);
  const ins = [];
  for (const t of mk.filter(b => b.type === 'trak')) {
    const tk = kids(t.o + 8, t.o + t.size); if (tk.some(b => b.type === 'edts')) continue;
    const tkhd = tk.find(b => b.type === 'tkhd'), mdia = tk.find(b => b.type === 'mdia'); const mdhd = kids(mdia.o + 8, mdia.o + mdia.size).find(b => b.type === 'mdhd');
    const ts = dv.getUint32(mdhd.o + (u8[mdhd.o + 8] === 1 ? 28 : 20));
    const e = new Uint8Array(36), ed = new DataView(e.buffer); ed.setUint32(0, 36); e.set([101, 100, 116, 115], 4); ed.setUint32(8, 28); e.set([101, 108, 115, 116], 12);
    ed.setUint32(16, 0); ed.setUint32(20, 1); ed.setUint32(24, segDur); ed.setInt32(28, Math.max(0, Math.round(startSec * ts))); ed.setInt16(32, 1); ed.setInt16(34, 0);
    ins.push({ at: tkhd.o + tkhd.size, data: e, trak: t, tkhd });
  }
  const delta = ins.length * 36; const out = new Uint8Array(u8.length + delta); const odv = new DataView(out.buffer);
  let src = 0, dst = 0; for (const x of ins.sort((a, b) => a.at - b.at)) { out.set(u8.subarray(src, x.at), dst); dst += x.at - src; out.set(x.data, dst); dst += 36; src = x.at; }
  out.set(u8.subarray(src), dst);
  const np = o => o + 36 * ins.filter(x => x.at <= o).length;
  odv.setUint32(np(moov.o), moov.size + delta);
  odv.setUint32(np(mvhd.o) + (mv1 ? 32 : 24), mv1 ? 0 : segDur); if (mv1) odv.setUint32(np(mvhd.o) + 36, segDur);
  for (const x of ins) {
    odv.setUint32(np(x.trak.o), x.trak.size + 36);
    const v1 = u8[x.tkhd.o + 8] === 1; const tp = np(x.tkhd.o); if (v1) { odv.setUint32(tp + 36, 0); odv.setUint32(tp + 40, segDur); } else odv.setUint32(tp + 28, segDur);
  }
  // offsets de fragmentos (stco/co64) desplazados por los bytes insertados
  const walk = (a, b) => { for (const x of (() => { const r = []; let p = a; while (p + 8 <= b) { const sz = odv.getUint32(p); if (sz < 8) break; r.push({ o: p, size: sz, type: String.fromCharCode(out[p + 4], out[p + 5], out[p + 6], out[p + 7]) }); p += sz; } return r; })()) {
      if (['trak', 'mdia', 'minf', 'stbl'].includes(x.type)) walk(x.o + 8, x.o + x.size);
      else if (x.type === 'stco') { const n = odv.getUint32(x.o + 12); for (let i = 0; i < n; i++) odv.setUint32(x.o + 16 + 4 * i, odv.getUint32(x.o + 16 + 4 * i) + delta); }
      else if (x.type === 'co64') { const n = odv.getUint32(x.o + 12); for (let i = 0; i < n; i++) { const p = x.o + 16 + 8 * i; const v = odv.getUint32(p) * 4294967296 + odv.getUint32(p + 4) + delta; odv.setUint32(p, Math.floor(v / 4294967296)); odv.setUint32(p + 4, v >>> 0); } }
    } };
  walk(np(moov.o) + 8, np(moov.o) + moov.size + delta);
  return out.buffer;
}
// Verificación: el MP4 se vuelve a leer y se decodifica su primer fotograma
async function verifyMp4(buf, expectFrames, meta) {
  const mp4 = MP4Box.createFile(); let info = null; mp4.onReady = i => info = i;
  const b = buf.slice(0); b.fileStart = 0; mp4.appendBuffer(b); mp4.flush();
  if (!info || !info.videoTracks.length) return { ok: false, why: 'sin pista de vídeo' };
  const vt = info.videoTracks[0]; if (vt.nb_samples !== expectFrames) return { ok: false, why: 'fotogramas ' + vt.nb_samples + '/' + expectFrames };
  const trak = mp4.getTrackById(vt.id); const e = trak.mdia.minf.stbl.stsd.entries[0]; const cb = e.avcC || e.hvcC || e.vpcC || e.av1C;
  let desc; if (cb) { const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); cb.write(ds); desc = new Uint8Array(ds.buffer, 8); }
  const s0 = trak.samples[0]; const data = new Uint8Array(buf, s0.offset, s0.size);
  let got = null, err = null;
  const dec = new VideoDecoder({ output: f => { got = { w: f.displayWidth, h: f.displayHeight }; f.close(); }, error: x => err = x });
  try { dec.configure({ codec: vt.codec, codedWidth: vt.video.width, codedHeight: vt.video.height, description: desc }); dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data })); await dec.flush(); } catch (x) { err = x; }
  try { dec.close(); } catch (x) {}
  if (!got) return { ok: false, why: 'no decodificable: ' + (err && err.message) };
  return { ok: true, w: got.w, h: got.h, frames: vt.nb_samples, duration: info.duration / info.timescale };
}

/* ================= ZIP (sin compresión: el MP4 ya está comprimido) ================= */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function makeZip(files) {
  const parts = [], cd = []; let off = 0; const enc = new TextEncoder();
  for (const f of files) {
    const data = f.data instanceof Blob ? new Uint8Array(await f.data.arrayBuffer()) : (typeof f.data === 'string' ? enc.encode(f.data) : f.data);
    const name = enc.encode(f.name); const crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30)); lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true);
    parts.push(lh.buffer, name, data);
    const ch = new DataView(new ArrayBuffer(46)); ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    cd.push(ch.buffer, name); off += 30 + name.length + data.length;
  }
  const cdSize = cd.reduce((a, b) => a + (b.byteLength || b.length), 0);
  const end = new DataView(new ArrayBuffer(22)); end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...cd, end.buffer], { type: 'application/zip' });
}
async function download(name, data) {
  try {
    if (!S.downloads && window.claude && claude.use) S.downloads = await claude.use('downloads');
    if (S.downloads) { await S.downloads.save({ filename: name, data }); toast('Descarga preparada: ' + name); return true; }
  } catch (e) { if (e && e.code === 'declined') { toast('Descarga cancelada'); return false; } if (e && e.code === 'rate_limited') { toast('Espera un momento y vuelve a intentarlo'); return false; } }
  try { const a = document.createElement('a'); a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data])); a.download = name; document.body.appendChild(a); a.click(); a.remove(); return true; }
  catch (e) { toast('Este visor no permite descargas'); return false; }
}
const safe = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w\-]+/g, '_').replace(/_+/g, '_').slice(0, 60);
function clipName(job, pl, clip, i) { const e = clip.events[0]; return `${safe(pl.name || 'Jugador')}_${safe(job.matchName || job.fileName)}_${String(i + 1).padStart(2, '0')}_${fmtT(e.t).replace(':', 'm')}s_${safe(clip.type)}.mp4`; }

/* ================= Cola y ejecución ================= */
async function saveJob(job) { const c = Object.assign({}, job); delete c.meta; c.metaLite = job.meta ? { duration: job.meta.duration, width: job.meta.width, height: job.meta.height, fps: job.meta.fps, codec: job.meta.codec } : job.metaLite; await DB.put('jobs', c); }
async function runQueue() {
  if (S.running) return; S.running = true; S.pauseQ = false; renderQueue();
  try {
    while (!S.pauseQ) {
      const job = S.jobs.filter(j => j.status === 'queued').sort((a, b) => (a.priority || 0) - (b.priority || 0) || a.created - b.created)[0];
      if (!job) break;
      if (!S.files.has(job.k)) { job.status = 'needs-file'; await saveJob(job); continue; }
      try { await processJob(job); }
      catch (e) { job.status = 'error'; job.error = String(e.message || e); logLine('Error en ' + job.fileName + ': ' + job.error); await saveJob(job); }
      renderQueue();
    }
  } finally { S.running = false; S.current = null; renderQueue(); }
}
async function processJob(job) {
  S.current = job; job.status = 'running'; job.error = null; await saveJob(job); show('live');
  $('#liveTitle').textContent = job.matchName || job.fileName; logLine('Inicio: ' + job.fileName + ' · modo ' + job.mode);
  const t0 = performance.now();
  const meta = await ensureProbe(job);
  let A = await loadAnalysis(job.fp);
  if (A && A.mode !== job.mode && !A.done) { logLine('Hay un análisis parcial en modo ' + A.mode + '; se continúa en ese modo para no repetir trabajo.'); }
  if (!A) { A = newAnalysis(job.fp, meta, job.teams, job.mode); S.analysis.set(job.fp, A); }
  else logLine(A.done ? 'Partido ya analizado: se reutiliza la caché (detecciones, trayectorias, balón y dorsales).' : 'Se reanuda desde ' + fmtT(A.tDone) + '.');
  // Si el partido viene de la caché, los equipos de la caché mandan: se reasigna cada jugador al equipo de color más parecido
  if (A.teams && job.teams && JSON.stringify(A.teams) !== JSON.stringify(job.teams)) {
    for (const pl of job.players) { const jt = job.teams.find(t => t.idx === +pl.team); if (!jt) continue; let bi = pl.team, bd = 1e9; for (const t of A.teams) { const d = dl(t.lab, jt.lab); if (d < bd) { bd = d; bi = t.idx; } } pl.team = bi; }
    job.teams = A.teams; await saveJob(job);
  }
  const players = job.players;
  const exportState = { queue: [], busy: false };
  job.times = job.times || {}; job.coverage = null;
  // --- Pasada A: análisis completo (o reanudación) ---
  if (!A.done) {
    const teams = (A.teams || job.teams).map(t => ({ idx: t.idx, lab: t.lab, manual: !!t.manual }));
    const targets = players.map(p => ({ dorsal: p.dorsal, team: +p.team }));
    const cfg = { mode: A.mode || job.mode, teams, targets, budgetMin: job.budgetMin, analysisShare: 0.8 };
    if (A.tracker && A.tDone > (meta.t0 || 0)) cfg.resume = { tracker: A.tracker, t: A.tDone, si: A.si };
    const wall = performance.now();
    await wCall({ cmd: 'analyze', cfg }, 'done', async m => {
      if (m.type === 'progress') renderLive(job, A, m, wall);
      if (m.type === 'block') {
        applyBlock(A, m); if (m.final) A.done = true; await persistBlock(A, m);
        // Exportación progresiva: clips cuyo contexto posterior ya está analizado
        const hints = [];
        for (const pl of players) { const r = detectEvents(A, pl, A.tDone - 12); for (const id of r.L.segs.keys()) hints.push(id); queueClips(job, A, pl, r.events, A.tDone - 12, exportState, true); }
        worker().postMessage({ cmd: 'hints', ids: hints });
        renderTimeline(job, A); pumpExport(job, exportState);
      }
    });
    job.times.analysis = performance.now() - wall;
  }
  if (S.pauseQ && !A.done) { job.status = 'paused'; await saveJob(job); return; }
  // --- Pasada B: regiones a resolución original donde falten para estos jugadores ---
  const items = new Map();
  for (const pl of players) {
    const L = link(A, pl); const tl = timeline(A, L);
    for (const [si, p] of tl) {
      if (!p.obs) continue; const s = A.samples.get(si); if (!s || !s[2] || s[7]) continue;
      const fx = p.box[0] + p.box[2] / 2, fy = p.box[1] + p.box[3] * 0.85;
      if (s[6].some(r => fx > r[0] && fx < r[0] + r[2] && fy > r[1] && fy < r[1] + r[3])) continue;
      const it = items.get(si) || { si, t: s[1], centers: [] }; it.centers.push([fx, p.box[1] + p.box[3] * 0.85, p.box[3]]); items.set(si, it);
    }
  }
  if (items.size) {
    const list = [...items.values()].sort((a, b) => a.t - b.t); const segs = [];
    for (const it of list) { const l = segs[segs.length - 1]; if (l && it.t - l[1] < 3) l[1] = it.t; else segs.push([it.t, it.t]); }
    logLine('Pasada selectiva a resolución original: ' + list.length + ' muestras en ' + segs.length + ' tramos.');
    const wb = performance.now();
    const r = await wCall({ cmd: 'roiPass', cfg: { mode: A.mode || job.mode, items: list, segments: segs.map(s => [s[0] - 0.05, s[1] + 0.05]) } }, 'roiDone', m => { if (m.type === 'roiProgress') $('#liveSub').textContent = 'Pasada selectiva: ' + m.done + ' / ' + m.total + ' muestras'; });
    for (const x of r.results) { applyRoiExtra(A, x); A.roiExtra = (A.roiExtra || []).concat([x]); }
    await persistMeta(A); job.times.roi = performance.now() - wb;
  }
  // --- Eventos finales y exportación ---
  for (const pl of players) { const r = detectEvents(A, pl, null); pl.anchors = r.L.anchors; queueClips(job, A, pl, r.events, null, exportState, false); }
  await pumpExport(job, exportState, true);
  job.times.total = performance.now() - t0;
  job.coverage = qc(job, A); job.status = 'done'; job.finished = Date.now(); await saveJob(job);
  await DB.put('stats', { k: job.k, at: Date.now(), duration: meta.duration, analysisMs: job.times.analysis || 0, exportMs: job.times.export || 0, totalMs: job.times.total, mode: A.mode, clips: [...S.clips.values()].filter(c => c.jobId === job.k && c.status === 'ok').length, players: players.length, kind: meta.height <= 480 ? '≤480p' : meta.height <= 720 ? '720p' : '1080p+' });
  logLine('Terminado en ' + fmtMin(job.times.total) + '.');
  const missing = players.filter(p => !p.anchors);
  if (missing.length) toast('Sin identificación por dorsal para: ' + missing.map(p => p.name).join(', ') + '. Ve a Informes para seleccionarlo manualmente.', 7000);
}
function queueClips(job, A, pl, events, upto, st, provisional) {
  const clips = clipsFromEvents(A, pl, events, job);
  for (const c of clips) {
    if (upto != null && c.end > upto) continue;
    const old = S.clips.get(c.k);
    if (old && old.sig === c.sig && (old.status === 'ok' || old.status === 'queued')) continue;
    if (old && old.status === 'ok' && old.review && old.review !== 'pending' && old.review !== 'auto') continue; // respeta revisiones manuales
    c.provisional = provisional; c.status = 'queued'; c.replaced = !!old; if (old) { c.fav = old.fav; }
    S.clips.set(c.k, c); st.queue.push(c.k);
  }
  if (!provisional) { // retirar clips provisionales que ya no corresponden a ningún evento
    const keys = new Set(clips.map(c => c.k));
    for (const c of S.clips.values()) if (c.jobId === job.k && c.playerId === pl.id && !keys.has(c.k) && c.provisional && c.status === 'ok' && c.review !== 'ok') { c.status = 'retired'; DB.put('clips', Object.assign({}, c, { blob: null })); }
  }
}
async function pumpExport(job, st, wait) {
  if (st.busy) { if (wait) while (st.busy) await sleep(100); else return; }
  st.busy = true; const t0 = performance.now();
  try {
    while (st.queue.length) {
      const k = st.queue.shift(); const c = S.clips.get(k); if (!c || c.status !== 'queued') continue;
      try {
        const r = await exportClip(job, c);
        if (!r.check.ok) throw new Error('verificación fallida: ' + r.check.why);
        Object.assign(c, { status: 'ok', blob: r.blob, size: r.blob.size, realStart: r.realStart, realEnd: r.realEnd, dataStart: r.dataStart, dataBase: r.base, exact: r.exact, frames: r.frames, audio: r.audio, audioDropped: r.audioDropped, check: r.check, exportedAt: Date.now() });
        c.thumb = await thumbOf(r.blob, (c.events[0].t - r.realStart));
        await DB.put('clips', c); logLine('Clip ' + fmtT(c.start) + '–' + fmtT(c.end) + ' exportado (' + (r.blob.size / 1048576).toFixed(1) + ' MB, verificado).');
      } catch (e) { c.status = 'error'; c.error = String(e.message || e); await DB.put('clips', Object.assign({}, c, { blob: null })); logLine('Error de exportación: ' + c.error); }
    }
  } finally { st.busy = false; job.times = job.times || {}; job.times.export = (job.times.export || 0) + (performance.now() - t0); }
}
function thumbOf(blob, at) {
  return new Promise(res => {
    const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.preload = 'auto'; const u = URL.createObjectURL(blob); v.src = u;
    const done = (x) => { URL.revokeObjectURL(u); res(x); };
    const to = setTimeout(() => done(null), 6000);
    v.onloadeddata = () => { v.currentTime = Math.max(0, Math.min(v.duration - 0.1, at || 0)); };
    v.onseeked = () => { try { const c = document.createElement('canvas'); c.width = 240; c.height = Math.round(240 * v.videoHeight / v.videoWidth) || 135; c.getContext('2d').drawImage(v, 0, 0, c.width, c.height); clearTimeout(to); done(c.toDataURL('image/jpeg', 0.7)); } catch (e) { clearTimeout(to); done(null); } };
    v.onerror = () => { clearTimeout(to); done(null); };
  });
}

/* ================= Control de calidad ================= */
function qc(job, A) {
  const meta = A.meta; const samples = [...A.samples.values()].sort((a, b) => a[0] - b[0]);
  let activeT = 0, ballT = 0, analyzedT = 0;
  for (let i = 0; i < samples.length; i++) { const s = samples[i], nx = samples[i + 1]; const dt = nx ? Math.min(nx[1] - s[1], 3) : 0.2; analyzedT += dt; if (s[2]) { activeT += dt; if (s[5].some(b => b[3] >= 0.25)) ballT += dt; } }
  const skippedT = A.skipped.reduce((a, s) => a + (s[1] - s[0]), 0); const reducedT = (A.reduced || []).reduce((a, r) => a + ((r[1] || A.tDone) - r[0]), 0);
  const players = job.players.map(pl => {
    const r = detectEvents(A, pl, null); const tl = r.tl; let obs = 0, est = 0, conf = 0;
    const act = samples.filter(s => s[2]);
    const per = act.length ? (activeT / act.length) : 0;
    for (const s of act) { const p = tl.get(s[0]); if (!p) continue; if (p.obs) obs++; else est++; if (p.state === 'confirmed') conf++; }
    // intervalos sin seguimiento fiable (≥20 s de juego sin observar al jugador)
    const gaps = []; let g0 = null, lastT = null;
    for (const s of act) { const p = tl.get(s[0]); if (p && p.obs) { if (g0 != null && s[1] - g0 >= 20) gaps.push([g0, s[1]]); g0 = null; } else if (g0 == null) g0 = s[1]; lastT = s[1]; }
    if (g0 != null && lastT - g0 >= 20) gaps.push([g0, lastT]);
    const obsT = act.filter(x => { const p = tl.get(x[0]); return p && p.obs; }).map(x => x[1]);
    const t0m = act.length ? act[0][1] : 0, t1m = act.length ? act[act.length - 1][1] : 0; const presence = [];
    if (obsT.length && pl.tIn == null && obsT[0] - t0m > 600) presence.push('Posible entrada desde el banquillo hacia el min ' + Math.round(obsT[0] / 60) + ' (primera vez identificado)');
    if (obsT.length && pl.tOut == null && t1m - obsT[obsT.length - 1] > 600) presence.push('Posible salida (sustitución o expulsión) hacia el min ' + Math.round(obsT[obsT.length - 1] / 60) + ' (última vez identificado)');
    const clips = [...S.clips.values()].filter(c => c.jobId === job.k && c.playerId === pl.id && c.status !== 'retired');
    const reads = [...r.L.segs.keys()].flatMap(id => A.tracks.get(id).reads || []);
    return { id: pl.id, name: pl.name, dorsal: pl.dorsal, anchors: r.L.anchors, confirmedAnchors: r.L.confirmed || 0, tracklets: r.L.segs.size, observedT: obs * per, estimatedT: est * per, confirmedT: conf * per,
      events: r.events.length, byLevel: { alta: r.events.filter(e => e.level === 'alta').length, media: r.events.filter(e => e.level === 'media').length, baja: r.events.filter(e => e.level === 'baja').length },
      stats: (() => { const st = {}; for (const c of clips.filter(c => c.status === 'ok' && c.review !== 'no')) for (const e of c.events) { const k = e.type.replace(/ \(posible\)/g, ''); const o = st[k] || (st[k] = { v: 0, a: 0, p: 0, pos: 0, neg: 0 }); if (c.review === 'ok') o.v++; else if (e.level === 'alta') o.a++; else o.p++; if (e.tag === 'positiva') o.pos++; if (e.tag === 'a revisar') o.neg++; } return st; })(),
      clips: clips.filter(c => c.status === 'ok').length, exportErrors: clips.filter(c => c.status === 'error').length, gaps, ocrReads: reads.length, presence, tIn: pl.tIn, tOut: pl.tOut };
  });
  return { duration: meta.duration, analyzedT, activeT, skippedT, reducedT, ballT, analysisMs: job.times.analysis || A.elapsed, exportMs: job.times.export || 0, totalMs: job.times.total,
    skipped: A.skipped, reduced: A.reduced || [], players, mode: A.mode, engine: ENGINE_VERSION, samples: samples.length, tracks: A.tracks.size, ocr: S.ocrStats || null };
}

/* ================= Render: cola y panel ================= */
async function renderDash() {
  const stats = (await DB.all('stats')).filter(x => x.k !== 'learn'); const clips = [...S.clips.values()];
  const done = S.jobs.filter(j => j.status === 'done');
  const hours = stats.reduce((a, s) => a + (s.duration || 0), 0) / 3600;
  const avg = k => stats.length ? stats.reduce((a, s) => a + (s[k] || 0), 0) / stats.length : null;
  const pend = clips.filter(c => c.status === 'ok' && (c.review === 'pending')).length;
  const saved = stats.reduce((a, s) => a + (s.duration || 0), 0) / 60 - clips.filter(c => c.status === 'ok').reduce((a, c) => a + (c.realEnd - c.realStart), 0) / 60;
  const k = [['Partidos pendientes', S.jobs.filter(j => ['queued', 'config', 'needs-file', 'paused'].includes(j.status)).length], ['Partidos procesados', done.length],
    ['Jugadores analizados', done.reduce((a, j) => a + j.players.length, 0)], ['Clips generados', clips.filter(c => c.status === 'ok').length], ['Pendientes de revisión', pend],
    ['Horas de vídeo procesadas', hours.toFixed(1)], ['Tiempo medio por partido', fmtMin(avg('totalMs'))], ['Tiempo medio de exportación', fmtMin(avg('exportMs'))],
    ['Visionado ahorrado (estimado)', stats.length ? Math.max(0, saved).toFixed(0) + ' min' : '—']];
  $('#dash').innerHTML = k.map(([a, b]) => `<div class="kpi"><b>${esc(b)}</b><span>${esc(a)}</span></div>`).join('');
}
const STATUS = { config: ['Por configurar', ''], 'link-only': ['Solo enlace: falta el archivo', 'warn'], queued: ['En cola', ''], running: ['Analizando', 'warn'], paused: ['En pausa', ''], done: ['Completado', 'ok'], error: ['Error', 'err'], 'needs-file': ['Vuelve a seleccionar el vídeo', 'err'] };
function renderQueue() {
  renderDash();
  const el = $('#jobs');
  if (!S.jobs.length) { el.innerHTML = '<p class="muted">Todavía no hay partidos en la cola.</p>'; }
  else el.innerHTML = S.jobs.slice().sort((a, b) => (a.priority || 0) - (b.priority || 0) || a.created - b.created).map(j => {
    const [lab, cls] = STATUS[j.status] || [j.status, '']; const m = j.meta || j.metaLite;
    return `<div class="job"><div><h3>${esc(j.matchName || j.fileName)}</h3>
      <div class="muted small">${j.source ? `<span class="src">${j.source === 'youtube' ? 'YouTube' : j.source === 'veo' ? 'Veo' : 'Archivo'}</span> ` : ''}${j.link && /^https:\/\//.test(j.link) ? `<a href="${esc(j.link)}" target="_blank" rel="noopener">Abrir en ${j.source === 'youtube' ? 'YouTube' : 'Veo'}</a> · ` : ''}${esc(j.opfs ? 'Vídeo de Veo guardado en la aplicación' : j.remoteUrl ? 'Vídeo de Veo por enlace directo' : (j.fileName || 'Falta el archivo de vídeo'))}${m ? ' · ' + fmtT(m.duration) + ' · ' + m.width + '×' + m.height : ''} · modo ${esc(j.mode)} · objetivo ${esc(j.budgetMin)} min · ${j.players.length} jugador(es)</div>
      <div style="margin-top:6px"><span class="tag ${cls}">${esc(lab)}</span> ${j.error ? '<span class="small" style="color:var(--red)">' + esc(j.error) + '</span>' : ''} ${j.coverage ? '<span class="muted small">Total ' + fmtMin(j.coverage.totalMs) + '</span>' : ''}</div></div>
      <div class="acts">
        ${j.status !== 'running' && j.fp ? `<button data-a="cfg" data-k="${j.k}">Configurar</button>` : ''}
        ${j.status === 'needs-file' || j.status === 'link-only' ? `<button data-a="refile" data-k="${j.k}" class="w">${j.fp ? 'Seleccionar vídeo' : 'Añadir archivo'}</button>` : ''}
        ${['error', 'paused', 'done'].includes(j.status) ? `<button data-a="retry" data-k="${j.k}">${j.status === 'done' ? 'Repetir' : 'Reanudar'}</button>` : ''}
        ${j.status === 'queued' ? `<button data-a="up" data-k="${j.k}" aria-label="Subir prioridad">↑</button>` : ''}
        ${j.status !== 'running' ? `<button data-a="del" data-k="${j.k}" class="d">Quitar</button>` : ''}
      </div></div>`;
  }).join('');
  $('#queueState').textContent = S.running ? 'Procesando: ' + (S.current ? (S.current.matchName || S.current.fileName) : '') : (S.pauseQ ? 'Cola en pausa' : '');
}
function renderLive(job, A, m, wall) {
  if (m.ocr) S.ocrStats = { n: m.ocr.n, ok: m.ocr.ok };
  const span = Math.max(1, (m.tEnd || A.meta.duration));
  const pct = Math.min(100, 100 * m.t / span); const el = performance.now() - wall + (A.elapsed && !wall ? A.elapsed : 0);
  $('#liveSub').textContent = `Analizando ${fmtT(m.t)} de ${fmtT(span)} · ${m.active ? 'juego visible' : 'sin juego visible'} · ${m.persons} personas · balón ${m.ball ? 'visible' : 'no visible'} · ${m.fps.toFixed(1)} análisis/s de vídeo`;
  $('#liveTl .done').style.width = pct + '%';
  const rate = m.t > 0 ? el / m.t : 0; const eta = rate * (span - m.t);
  const tm = m.timing || {};
  const k = [['Transcurrido', fmtMin(el)], ['Restante estimado', fmtMin(eta)], ['Velocidad', (m.t / Math.max(1, el / 1000)).toFixed(1) + '× tiempo real'], ['Pistas activas', m.tracks],
    ['Inferencia global', fmtMin(tm.infer)], ['Balón (regiones)', fmtMin(tm.roi)], ['Decodificación', fmtMin(tm.decode)], ['Dorsales leídos', m.ocr ? m.ocr.ok + ' / ' + m.ocr.n : (S.ocrStats ? S.ocrStats.ok + ' / ' + S.ocrStats.n : '0')]];
  $('#liveKpi').innerHTML = k.map(([a, b]) => `<div class="kpi"><b>${esc(b)}</b><span>${esc(a)}</span></div>`).join('');
}
function renderTimeline(job, A) {
  const d = A.meta.duration || 1; const tl = $('#liveTl');
  let h = `<i class="done" style="width:${Math.min(100, 100 * A.tDone / d)}%"></i>`;
  for (const s of A.skipped) h += `<i class="skip" style="left:${100 * s[0] / d}%;width:${100 * (s[1] - s[0]) / d}%"></i>`;
  for (const r of A.reduced || []) h += `<i class="red" style="left:${100 * r[0] / d}%;width:${100 * ((r[1] || A.tDone) - r[0]) / d}%"></i>`;
  for (const c of S.clips.values()) if (c.jobId === job.k && c.status !== 'retired') for (const e of c.events) h += `<i class="ev" style="left:${100 * e.t / d}%"></i>`;
  tl.innerHTML = h;
}

/* ================= Plantilla de jugadores de la agencia ================= */
async function renderRoster() {
  const r = (await DB.all('roster')).sort((a, b) => a.name.localeCompare(b.name));
  $('#rosterInfo').textContent = 'Plantilla de la agencia: ' + r.length + ' jugador(es) guardado(s). Escribe el nombre para rellenar dorsal y posición.';
  $('#rosterList').innerHTML = r.map(p => `<option value="${esc(p.name)}">${esc((p.dorsal ? '#' + p.dorsal + ' · ' : '') + (p.position || '') + (p.club ? ' · ' + p.club : ''))}</option>`).join('');
  S.roster = r;
}
async function importRoster(file) {
  const txt = await file.text(); const lines = txt.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim()); if (!lines.length) return;
  const sep = (lines[0].match(/;/g) || []).length >= (lines[0].match(/,/g) || []).length ? ';' : ',';
  const cells = l => l.split(sep).map(x => x.trim().replace(/^"|"$/g, ''));
  let head = cells(lines[0]).map(h => h.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')); let start = 1;
  const col = n => head.findIndex(h => n.some(x => h.includes(x)));
  let ci = { name: col(['nombre', 'jugador', 'name']), dorsal: col(['dorsal', 'numero', 'number']), pos: col(['posic', 'position']), club: col(['club', 'equipo', 'team']) };
  if (ci.name < 0) { ci = { name: 0, dorsal: 1, pos: 2, club: 3 }; start = 0; }
  const POS = ['Portero', 'Central', 'Lateral / carrilero', 'Mediocentro', 'Mediapunta', 'Extremo', 'Delantero'];
  let n = 0;
  for (const l of lines.slice(start)) {
    const c = cells(l); const name = c[ci.name]; if (!name) continue;
    const d = (c[ci.dorsal] || '').replace(/\D/g, '').slice(0, 2); const pr = (c[ci.pos] || '').toLowerCase();
    const position = POS.find(p => p.toLowerCase().split(' ')[0].startsWith(pr.slice(0, 5)) && pr) || '';
    await DB.put('roster', { k: name.toLowerCase(), name, dorsal: d, position, club: c[ci.club] || '' }); n++;
  }
  await renderRoster(); toast(n + ' jugador(es) importados a la plantilla');
}
/* ================= Configuración de partido ================= */
/* ================= Equipos y colores introducidos a mano ================= */
const KIT = [['Blanco', '#f2f2f2'], ['Negro', '#1e1e1e'], ['Gris', '#8a8f96'], ['Rojo', '#c8102e'], ['Granate', '#6e1f2e'], ['Naranja', '#f47a20'], ['Amarillo', '#f5d000'], ['Verde', '#1e8c45'], ['Verde claro', '#7bc043'], ['Celeste', '#6cace4'], ['Azul', '#1e5aa8'], ['Azul marino', '#1b2a4a'], ['Morado', '#5b2a86'], ['Rosa', '#e87ba8']];
function hexRgb(h) { h = h.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.substr(i, 2), 16)); }
function rgbLab(r, g, b) {
  const f = c => { c /= 255; return c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92; }; r = f(r); g = f(g); b = f(b);
  let x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047, y = r * 0.2126 + g * 0.7152 + b * 0.0722, z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const h = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; x = h(x); y = h(y); z = h(z); return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
// Color de referencia de la camiseta: con dos colores se usa la mezcla (lo que se ve de media en el torso a distancia)
function kitLab(c1, c2) {
  const a = hexRgb(c1); const b = c2 ? hexRgb(c2) : a; const [L, A, B] = rgbLab((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2);
  // En vídeo comprimido y a distancia las camisetas se ven menos saturadas y con menos contraste de luz que su color nominal:
  // se ajusta la referencia a cómo suele verse (medido con vídeo real de retransmisión).
  return [22 + 0.6 * L, 0.55 * A, 0.55 * B].map(v => Math.round(v * 10) / 10);
}
function kitCss(t) { return t.c2 ? `linear-gradient(90deg,${t.c1} 0 50%,${t.c2} 50% 100%)` : (t.c1 || labToCss(t.lab)); }
function colorName(h) { const k = KIT.find(x => x[1] === h); return k ? k[0] : h; }
function renderTeamForm() {
  const job = S.cfgJob; const sug = suggestTeams(job); const T = [0, 1].map(i => (job.teams || [])[i] || { name: sug[i] || '', c1: null, c2: null });
  S.kitDraft = T.map(t => ({ name: t.name, c1: t.c1 || null, c2: t.c2 || null }));
  const sw = (i, which) => KIT.map(([n, h]) => `<button type="button" data-t="${i}" data-w="${which}" data-c="${h}" title="${n}" aria-label="${n}" aria-pressed="${S.kitDraft[i][which] === h}" style="background:${h}"></button>`).join('')
    + `<label class="small" style="display:inline-flex;align-items:center;gap:6px;margin:0 0 0 4px">Otro <input type="color" data-t="${i}" data-w="${which}" value="${S.kitDraft[i][which] && !KIT.some(k => k[1] === S.kitDraft[i][which]) ? S.kitDraft[i][which] : '#888888'}" style="width:40px;min-height:34px;padding:0"></label>`
    + (which === 'c2' ? `<button type="button" class="none" data-t="${i}" data-w="c2" data-c="" aria-pressed="${!S.kitDraft[i].c2}">Un solo color</button>` : '');
  $('#teamForm').innerHTML = [0, 1].map(i => `<div class="kit"><label for="tn${i}">${i ? 'Equipo 2' : 'Equipo 1'}</label><input id="tn${i}" value="${esc(S.kitDraft[i].name)}" placeholder="Nombre del equipo">
    <div class="small muted" style="margin-top:10px"><span class="kitprev" id="kp${i}"></span><span id="kn${i}"></span></div>
    <div class="small" style="margin-top:8px">Color principal de la camiseta</div><div class="sws">${sw(i, 'c1')}</div>
    <div class="small">Segundo color (rayas, mitades…)</div><div class="sws">${sw(i, 'c2')}</div></div>`).join('');
  const upd = () => { for (const i of [0, 1]) { const d = S.kitDraft[i]; $('#kp' + i).style.background = d.c1 ? kitCss(d) : 'transparent'; $('#kn' + i).textContent = d.c1 ? colorName(d.c1) + (d.c2 ? ' y ' + colorName(d.c2) : '') : 'Elige el color'; } for (const b of $$('#teamForm .sws button')) b.setAttribute('aria-pressed', String((S.kitDraft[+b.dataset.t][b.dataset.w] || '') === b.dataset.c)); };
  $('#teamForm').onclick = e => { const b = e.target.closest('.sws button'); if (!b) return; S.kitDraft[+b.dataset.t][b.dataset.w] = b.dataset.c || null; upd(); };
  $('#teamForm').oninput = e => { const c = e.target.closest('input[type=color]'); if (c) { S.kitDraft[+c.dataset.t][c.dataset.w] = c.value; upd(); } };
  upd(); $('#teamsState').textContent = job.teams && job.teams.length ? 'Equipos guardados.' : '';
}
async function saveTeams() {
  const job = S.cfgJob; const d = S.kitDraft.map((t, i) => ({ name: $('#tn' + i).value.trim(), c1: t.c1, c2: t.c2 }));
  if (d.some(t => !t.name || !t.c1)) { toast('Pon el nombre y el color de camiseta de los dos equipos'); return; }
  const teams = d.map((t, i) => ({ idx: i, name: t.name, c1: t.c1, c2: t.c2, lab: kitLab(t.c1, t.c2), manual: true }));
  if (dl(teams[0].lab, teams[1].lab) < 20) { const ok = await modal('Colores muy parecidos', 'Los dos equipos tienen colores casi iguales: el sistema podría confundirlos. ¿Guardar igualmente?', [{ label: 'Cambiar colores', v: false }, { label: 'Guardar', v: true, cls: 'p' }]); if (!ok) return; }
  const A = await loadAnalysis(job.fp); const colorsChanged = !job.teams || job.teams.some((t, i) => t.c1 !== teams[i].c1 || t.c2 !== teams[i].c2);
  if (A && colorsChanged) {
    const ok = await modal('Volver a analizar con estos colores', 'Este partido ya tiene un análisis guardado hecho con otros colores. Para usar los nuevos hay que analizarlo de nuevo (los clips ya exportados no se borran).', [{ label: 'Cancelar', v: false }, { label: 'Analizar de nuevo', v: true, cls: 'p' }]);
    if (!ok) return; await DB.del('analysis', job.fp); await DB.delRange('blocks', job.fp + '|'); S.analysis.delete(job.fp);
  } else if (A) { A.teams = teams; await persistMeta(A); }
  job.teams = teams; await saveJob(job); renderTeamsFromJob(); $('#teamsState').textContent = 'Equipos guardados.'; toast('Equipos guardados'); updateEstimate();
}
async function openConfig(job) {
  S.cfgJob = job; show('config'); renderRoster(); $('#v-config').classList.remove('hide'); for (const s of $$('main>section')) if (s.id !== 'v-config') s.classList.add('hide');
  $('#cfgTitle').textContent = 'Configurar · ' + job.fileName; $('#cfgName').value = job.matchName || ''; $('#cfgDate').value = job.date || ''; $('#cfgMode').value = job.mode; $('#cfgBudget').value = job.budgetMin;
  renderTeamForm(); renderTeamsFromJob(); renderPlayers();
  $('#cfgMeta').textContent = 'Leyendo el vídeo…';
  try {
    const meta = await ensureProbe(job);
    $('#cfgMeta').textContent = `${fmtT(meta.duration)} · ${meta.width}×${meta.height} · ${meta.fps.toFixed(2)} fps · ${meta.codec} · fotograma clave cada ${meta.gop.toFixed(1)} s · ${meta.hasAudio ? 'con audio (' + (meta.audio && meta.audio.codec) + ')' : 'sin audio'} · ${(meta.sizeBytes / 1073741824).toFixed(2)} GB`;
    const A = await loadAnalysis(job.fp);
    if (A && A.teams && A.teams.every(t => t.manual)) { job.teams = A.teams; await saveJob(job); renderTeamForm(); renderTeamsFromJob(); $('#teamsState').textContent = 'Partido ya analizado en este navegador: se reutiliza su análisis.'; updateEstimate(); }
    else if (job.teams && job.teams.length) { renderTeamsFromJob(); updateEstimate(); }
  } catch (e) { $('#cfgMeta').textContent = 'No se puede leer este vídeo: ' + e.message; }
}
function renderTeamsFromJob() {
  const job = S.cfgJob;
  $('#plTeam').innerHTML = (job.teams || []).map(t => `<option value="${t.idx}">${esc(t.name + ' · ' + (t.c1 ? colorName(t.c1) + (t.c2 ? ' y ' + colorName(t.c2) : '') : 'color'))}</option>`).join('') || '<option value="">Guarda antes los equipos</option>';
}
function labToCss(lab) {
  if (!lab) return '#888'; let [L, a, b] = lab; let y = (L + 16) / 116, x = a / 500 + y, z = y - b / 200;
  const f = t => t ** 3 > 0.008856 ? t ** 3 : (t - 16 / 116) / 7.787; x = 0.95047 * f(x); y = f(y); z = 1.08883 * f(z);
  let r = x * 3.2406 + y * -1.5372 + z * -0.4986, g = x * -0.9689 + y * 1.8758 + z * 0.0415, bb = x * 0.0557 + y * -0.2040 + z * 1.0570;
  const c = v => Math.round(255 * Math.max(0, Math.min(1, v > 0.0031308 ? 1.055 * v ** (1 / 2.4) - 0.055 : 12.92 * v)));
  return `rgb(${c(r)},${c(g)},${c(bb)})`;
}
function kmeans(pts, k) {
  if (pts.length < k) k = pts.length; const C = [pts[0].lab.slice()];
  while (C.length < k) { let best = null, bd = -1; for (const p of pts) { const d = Math.min(...C.map(c => dl(c, p.lab))); if (d > bd) { bd = d; best = p; } } C.push(best.lab.slice()); }
  let as = [];
  for (let it = 0; it < 20; it++) {
    as = pts.map(p => { let bi = 0, bd = 1e9; C.forEach((c, i) => { const d = dl(c, p.lab); if (d < bd) { bd = d; bi = i; } }); return bi; });
    for (let i = 0; i < k; i++) { const m = pts.filter((_, j) => as[j] === i); if (m.length) C[i] = [0, 1, 2].map(d => m.reduce((a, p) => a + p.lab[d], 0) / m.length); }
  }
  return { C, as };
}
function dl(a, b) { return Math.hypot(a[0] - b[0], 1.4 * (a[1] - b[1]), 1.4 * (a[2] - b[2])); }
// Propone los dos equipos a partir del enlace de Veo o del nombre del partido (p. ej. «20261031-j9-cd-roda-eldense-va1025cf» → «CD Roda» y «Eldense»)
function suggestTeams(job) {
  const src = (job.link || '') + ' ' + (job.matchName || '') + ' ' + (job.fileName || '');
  let slug = ''; const m = /veo\.co\/(?:web-app\/)?matches\/([^/?#]+)/i.exec(src); if (m) slug = m[1]; else slug = (job.matchName || job.fileName || '').replace(/\.[a-z0-9]+$/i, '');
  if (/\s(-|vs\.?|v)\s/i.test(slug)) { const pr = slug.split(/\s(?:-|vs\.?|v)\s/i).map(x => x.trim()).filter(Boolean); if (pr.length === 2) return pr; }
  let w = slug.toLowerCase().split(/[-_\s]+/).filter(Boolean);
  w = w.filter((x, i) => !(i === 0 && /^\d{6,8}$/.test(x)) && !/^(j|jornada|r|md)\d+$/.test(x) && !/^\d{4}$/.test(x));
  if (w.length && /^[a-z]{2}[0-9a-f]{5,}$/.test(w[w.length - 1])) w.pop();
  if (w.length < 2) return [];
  const PRE = ['cd', 'ud', 'cf', 'sd', 'ad', 'rcd', 'sad', 'cp', 'ue', 'fc', 'ce', 'real', 'atletico', 'atlético', 'club', 'deportivo', 'racing', 'sporting', 'ca', 'rc', 'at', 'u', 'sp', 'cdf'];
  let cut = -1; for (let i = 1; i < w.length; i++) if (PRE.includes(w[i])) { cut = i; break; }
  if (cut < 0) cut = PRE.includes(w[0]) ? Math.min(2, w.length - 1) : Math.ceil(w.length / 2);
  const cap = arr => arr.map(x => x.length <= 3 && PRE.includes(x) ? x.toUpperCase() : x[0].toUpperCase() + x.slice(1)).join(' ');
  return [cap(w.slice(0, cut)), cap(w.slice(cut))];
}
function renderPlayers() {
  const job = S.cfgJob; const tn = i => { const t = (job.teams || []).find(t => t.idx === +i); return t ? t.name + (t.c1 ? ' · ' + colorName(t.c1) + (t.c2 ? ' y ' + colorName(t.c2) : '') : '') : '—'; };
  $('#plList').innerHTML = job.players.map(p => `<tr><td>${esc(p.name)}</td><td>${esc(tn(p.team))}</td><td>${esc(p.dorsal)}</td><td>${esc(p.position || '—')}</td><td>${p.tIn != null || p.tOut != null ? esc((p.tIn != null ? 'min ' + Math.round(p.tIn / 60) : 'inicio') + ' → ' + (p.tOut != null ? 'min ' + Math.round(p.tOut / 60) : 'final')) : 'Todo el partido'}</td><td><button class="d" data-rm="${p.id}">Quitar</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted">Añade al menos un jugador.</td></tr>';
  $('#cfgQueue').disabled = !(job.players.length && job.teams && job.teams.length);
}
async function updateEstimate() {
  const job = S.cfgJob; const meta = await ensureProbe(job);
  $('#estimate').textContent = 'Midiendo el rendimiento real de este dispositivo con este vídeo…';
  try {
    { const r = await wCall({ cmd: 'init', reqId: uid(), models: ['nano'], cpuOnly: true }, 'init'); S.engineReport = r.report; }
    const db = await wCall({ cmd: 'benchDecode' }, 'benchDecode'); S.decBench = db.r;
    const A = await loadAnalysis(job.fp);
    const est = estimate(meta, job.mode, S.engineReport, db.r, A);
    const mo = S.engineReport.models;
    $('#estimate').innerHTML = `${A && A.done ? '<b>Partido en caché:</b> solo se procesarán los elementos que faltan para estos jugadores. ' : ''}Estimación realista para el modo <b>${esc(job.mode)}</b>: <b>${fmtMin(est.total)}</b> (decodificación ${fmtMin(est.dec)}, inferencia ${fmtMin(est.inf)}, exportación ${fmtMin(est.exp)}).
      <br><span class="small">Medido aquí: decodificación ${db.r.fps.toFixed(0)} fps · YOLOX-Nano ${mo.nano ? mo.nano.ms + ' ms (' + mo.nano.provider + ')' : '—'} · YOLOX-S ${mo.s ? mo.s.ms + ' ms (' + mo.s.provider + ')' : 'se carga al analizar si este equipo lo mueve con rapidez'}. ${est.total > job.budgetMin * 60000 ? 'Supera el objetivo de ' + job.budgetMin + ' min: el motor reducirá la frecuencia de análisis donde sea necesario y lo indicará en el informe.' : 'Dentro del objetivo de ' + job.budgetMin + ' min.'}</span>`;
    job.estimateMs = est.total;
  } catch (e) { $('#estimate').textContent = 'No se pudo medir el rendimiento: ' + e.message; }
}
function estimate(meta, mode, rep, dec, A) {
  const M = { fast: { fps: 3, g: 'nano', r: 'nano', roi: 1 }, smart: { fps: 5, g: 'nano', r: 's', roi: 2 }, precision: { fps: 8, g: 's', r: 's', roi: 4 } }[mode];
  if (A && A.done) return { dec: 0, inf: 0, exp: 60000, total: 90000 };
  const play = meta.duration * 0.8; // aprox. tiempo con juego visible
  const decMs = meta.frames / Math.max(30, dec.fps) * 1000 * 0.85;
  const n = play * M.fps; const nano = rep.models.nano ? rep.models.nano.ms : 50;
  const g = M.g === 'nano' ? nano : (rep.models.s ? rep.models.s.ms : nano * 7);
  const r = M.r === 'nano' || nano > 150 || (rep.models.s && rep.models.s.ms > 250) ? nano : (rep.models.s ? rep.models.s.ms : nano * 4);
  const inf = n * (g + r * M.roi * 0.7 + 12);
  const exp = 40 * 1500;
  return { dec: decMs, inf, exp, total: decMs + inf + exp };
}

/* ================= Mejora visual de clips (opcional; el original se conserva siempre) =================
   Ajuste moderado sin IA generativa: reducción de ruido que respeta los bordes, nitidez (máscara de enfoque),
   contraste y saturación. Misma resolución y fotogramas; se recodifica en H.264 con tasa de bits alta. */
const ENH = {
  // Sin reducción de ruido (era lo que suavizaba la imagen): solo nitidez fina, contraste y color moderados
  suave: { sharp: 0.45, denoise: 0, k: 80, contrast: 1.03, sat: 1.04 },
  media: { sharp: 0.8, denoise: 0, k: 80, contrast: 1.06, sat: 1.07 }
};
function enhancer(W, H, p) {
  const c = new OffscreenCanvas(W, H); const gl = c.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true });
  if (!gl) throw new Error('WebGL2 no disponible en este navegador');
  const vs = `#version 300 es
in vec2 a; out vec2 uv; void main(){ uv=vec2(a.x*.5+.5, .5-a.y*.5); gl_Position=vec4(a,0.,1.); }`;
  const fs = `#version 300 es
precision highp float; uniform sampler2D t; uniform vec2 px; uniform float sharp,den,k,con,sat; in vec2 uv; out vec4 o;
void main(){ vec3 c=texture(t,uv).rgb; vec3 s=vec3(0.); float ws=0.;
 for(int i=-1;i<=1;i++) for(int j=-1;j<=1;j++){ vec3 n=texture(t,uv+vec2(float(i),float(j))*px).rgb; vec3 d=n-c; float w=exp(-dot(d,d)*k); s+=n*w; ws+=w; }
 vec3 d=den>0.?mix(c,s/ws,den):c;
 vec3 b=(texture(t,uv+vec2(px.x,0.)).rgb+texture(t,uv-vec2(px.x,0.)).rgb+texture(t,uv+vec2(0.,px.y)).rgb+texture(t,uv-vec2(0.,px.y)).rgb)*.25;
 vec3 r=d+(d-b)*sharp; r=(r-.5)*con+.5; float l=dot(r,vec3(.299,.587,.114)); r=mix(vec3(l),r,sat);
 o=vec4(clamp(r,0.,1.),1.); }`;
  const sh = (t, src) => { const x = gl.createShader(t); gl.shaderSource(x, src); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(x)); return x; };
  const pr = gl.createProgram(); gl.attachShader(pr, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(pr); gl.useProgram(pr);
  const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(pr, 'a'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  const tex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, tex);
  for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
  const u = n => gl.getUniformLocation(pr, n);
  gl.uniform2f(u('px'), 1 / W, 1 / H); gl.uniform1f(u('sharp'), p.sharp); gl.uniform1f(u('den'), p.denoise); gl.uniform1f(u('k'), p.k); gl.uniform1f(u('con'), p.contrast); gl.uniform1f(u('sat'), p.sat);
  gl.viewport(0, 0, W, H);
  return { canvas: c, draw(frame) { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.finish(); } };
}
async function enhanceClip(c, preset, onProg) {
  const buf = await c.blob.arrayBuffer();
  const mp4 = MP4Box.createFile(); let info = null; mp4.onReady = i => info = i; const b = buf.slice(0); b.fileStart = 0; mp4.appendBuffer(b); mp4.flush();
  if (!info) throw new Error('No se pudo leer el clip');
  const vt = info.videoTracks[0], at = info.audioTracks[0]; const vtrak = mp4.getTrackById(vt.id); const ve = vtrak.mdia.minf.stbl.stsd.entries[0]; const cb = ve.avcC || ve.hvcC || ve.vpcC || ve.av1C;
  let desc; if (cb) { const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); cb.write(ds); desc = new Uint8Array(ds.buffer, 8); }
  const W = vt.video.width, H = vt.video.height; const vs = vtrak.samples; const dur = info.duration / info.timescale;
  const srcBits = vs.reduce((a, x) => a + x.size, 0) * 8 / Math.max(1, dur);
  const bitrate = Math.round(Math.min(80e6, Math.max(srcBits * 2.5, W * H * 30 * 0.2))); // tasa alta para no perder detalle al recodificar
  let ecfg = null;
  for (const codec of ['avc1.640033', 'avc1.640028', 'avc1.4d0033', 'avc1.42e033']) { const cfg = { codec, width: W, height: H, bitrate, bitrateMode: 'variable', framerate: Math.round(vs.length / dur) || 30, hardwareAcceleration: 'prefer-hardware', latencyMode: 'quality', avc: { format: 'avc' } };
    const sup = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false })); if (sup.supported) { ecfg = cfg; break; } delete cfg.hardwareAcceleration; const s2 = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false })); if (s2.supported) { ecfg = cfg; break; } }
  if (!ecfg) throw new Error('Este navegador no puede codificar H.264 a ' + W + '×' + H);
  const target = new Mp4Muxer.ArrayBufferTarget(); const opts = { target, fastStart: 'in-memory', firstTimestampBehavior: 'cross-track-offset', video: { codec: 'avc', width: W, height: H } };
  let atrak = null; if (at && /mp4a/i.test(at.codec)) { atrak = mp4.getTrackById(at.id); opts.audio = { codec: 'aac', numberOfChannels: at.audio.channel_count, sampleRate: at.audio.sample_rate }; }
  const mux = new Mp4Muxer.Muxer(opts);
  let encErr = null; const enc = new VideoEncoder({ output: (ch, meta) => mux.addVideoChunk(ch, meta), error: e => encErr = e }); enc.configure(ecfg);
  const fx = enhancer(W, H, ENH[preset] || ENH.suave);
  let decErr = null, n = 0; const q = [];
  const dec = new VideoDecoder({ output: f => q.push(f), error: e => decErr = e }); dec.configure({ codec: vt.codec, codedWidth: W, codedHeight: H, description: desc });
  const gop = Math.max(1, Math.round((vs.length / dur) * 2));
  const drain = async () => { while (q.length) { const f = q.shift(); fx.draw(f); const nf = new VideoFrame(fx.canvas, { timestamp: f.timestamp, duration: f.duration || undefined }); f.close(); while (enc.encodeQueueSize > 6) await sleep(5); enc.encode(nf, { keyFrame: n % gop === 0 }); nf.close(); n++; if (n % 15 === 0) onProg && onProg(n / vs.length); } };
  for (const s of vs) {
    if (decErr || encErr) break;
    dec.decode(new EncodedVideoChunk({ type: s.is_sync ? 'key' : 'delta', timestamp: Math.round(s.cts / s.timescale * 1e6), duration: Math.round(s.duration / s.timescale * 1e6), data: new Uint8Array(buf, s.offset, s.size) }));
    while (dec.decodeQueueSize > 8) await sleep(2);
    await drain();
  }
  await dec.flush(); await drain(); await enc.flush(); dec.close(); enc.close();
  if (decErr || encErr) throw (decErr || encErr);
  if (atrak) { const ae = atrak.mdia.minf.stbl.stsd.entries[0]; let ad = null; try { ad = ae.esds.esd.descs[0].descs[0].data; } catch (e) {}
    atrak.samples.forEach((s, i) => mux.addAudioChunkRaw(new Uint8Array(buf, s.offset, s.size), 'key', Math.round(s.dts / s.timescale * 1e6), Math.round(s.duration / s.timescale * 1e6), i === 0 ? { decoderConfig: { codec: at.codec, sampleRate: at.audio.sample_rate, numberOfChannels: at.audio.channel_count, description: ad || undefined } } : undefined)); }
  mux.finalize();
  const check = await verifyMp4(target.buffer, n, { width: W, height: H });
  if (!check.ok) throw new Error('El clip mejorado no superó la verificación: ' + check.why);
  return { blob: new Blob([target.buffer], { type: 'video/mp4' }), frames: n, bitrate, codec: ecfg.codec };
}

/* ================= Vídeo resumen del jugador =================
   Une los clips elegidos en un único MP4 (H.264 de alta tasa de bits). Se recodifica una vez porque cada clip
   puede venir de un partido o cámara distintos; el audio original se copia si todos los clips lo comparten. */
async function demuxBlob(blob) {
  const buf = await blob.arrayBuffer(); const mp4 = MP4Box.createFile(); let info = null; mp4.onReady = i => info = i;
  const b = buf.slice(0); b.fileStart = 0; mp4.appendBuffer(b); mp4.flush(); if (!info) throw new Error('clip ilegible');
  const vt = info.videoTracks[0], at = info.audioTracks[0]; const vtrak = mp4.getTrackById(vt.id); const ve = vtrak.mdia.minf.stbl.stsd.entries[0]; const cb = ve.avcC || ve.hvcC || ve.vpcC || ve.av1C;
  let desc; if (cb) { const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); cb.write(ds); desc = new Uint8Array(ds.buffer, 8); }
  let audio = null; if (at) { const atr = mp4.getTrackById(at.id); const ae = atr.mdia.minf.stbl.stsd.entries[0]; let ad = null; try { ad = ae.esds.esd.descs[0].descs[0].data; } catch (e) {} audio = { codec: at.codec, rate: at.audio.sample_rate, ch: at.audio.channel_count, desc: ad, samples: atr.samples }; }
  return { buf, vt, desc, samples: vtrak.samples, audio };
}
async function buildReel(clips, onProg) {
  const D = []; for (const c of clips) D.push({ c, d: await demuxBlob(c.blob) });
  let W = Math.max(...D.map(x => x.d.vt.video.width)), H = Math.max(...D.map(x => x.d.vt.video.height)); W = Math.round(W / 2) * 2; H = Math.round(H / 2) * 2; // resolución del clip más grande, sin reducir
  const a0 = D[0].d.audio; const sameAudio = a0 && /mp4a/i.test(a0.codec) && D.every(x => x.d.audio && x.d.audio.codec === a0.codec && x.d.audio.rate === a0.rate && x.d.audio.ch === a0.ch);
  const fps = 30; const bitrate = Math.round(Math.min(80e6, Math.max(12e6, W * H * fps * 0.2)));
  let ecfg = null; for (const codec of ['avc1.640033', 'avc1.640034', 'avc1.640028', 'avc1.4d0033']) { const cfg = { codec, width: W, height: H, bitrate, framerate: fps, latencyMode: 'quality', avc: { format: 'avc' } }; if ((await VideoEncoder.isConfigSupported(cfg).catch(() => ({}))).supported) { ecfg = cfg; break; } }
  if (!ecfg) throw new Error('Este navegador no puede codificar H.264 a ' + W + '×' + H);
  const target = new Mp4Muxer.ArrayBufferTarget(); const opts = { target, fastStart: 'in-memory', firstTimestampBehavior: 'offset', video: { codec: 'avc', width: W, height: H } };
  if (sameAudio) opts.audio = { codec: 'aac', numberOfChannels: a0.ch, sampleRate: a0.rate };
  const mux = new Mp4Muxer.Muxer(opts); let encErr = null; const enc = new VideoEncoder({ output: (ch, m) => mux.addVideoChunk(ch, m), error: e => encErr = e }); enc.configure(ecfg);
  const cv = new OffscreenCanvas(W, H); const cx = cv.getContext('2d'); let acc = 0, n = 0, total = D.reduce((a, x) => a + x.d.samples.length, 0), done = 0, firstAudio = true;
  for (const { c, d } of D) {
    const ts = d.samples[0].timescale; const w0 = c.exact && c.dataBase != null ? c.realStart - c.dataBase : 0; const w1 = c.exact && c.dataBase != null ? c.realEnd - c.dataBase : Infinity;
    const q = []; let decErr = null; const dec = new VideoDecoder({ output: f => q.push(f), error: e => decErr = e });
    dec.configure({ codec: d.vt.codec, codedWidth: d.vt.video.width, codedHeight: d.vt.video.height, description: d.desc });
    let segEnd = 0;
    const drain = async () => { while (q.length) { const f = q.shift(); const t = f.timestamp / 1e6; if (t >= w0 - 1e-3 && t < w1) { const fw = f.displayWidth, fh = f.displayHeight, r = Math.min(W / fw, H / fh); cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H); cx.drawImage(f, (W - fw * r) / 2, (H - fh * r) / 2, fw * r, fh * r);
          const out = acc + (t - w0); segEnd = Math.max(segEnd, t - w0 + (f.duration || 33333) / 1e6); const nf = new VideoFrame(cv, { timestamp: Math.round(out * 1e6), duration: f.duration || undefined }); while (enc.encodeQueueSize > 6) await sleep(5); enc.encode(nf, { keyFrame: n % 60 === 0 }); nf.close(); n++; } f.close(); } };
    for (const sm of d.samples) { if (decErr || encErr) break; dec.decode(new EncodedVideoChunk({ type: sm.is_sync ? 'key' : 'delta', timestamp: Math.round(sm.cts / ts * 1e6), duration: Math.round(sm.duration / ts * 1e6), data: new Uint8Array(d.buf, sm.offset, sm.size) })); while (dec.decodeQueueSize > 8) await sleep(2); await drain(); done++; if (done % 20 === 0) onProg && onProg(done / total); }
    await dec.flush(); await drain(); dec.close(); if (decErr) throw decErr;
    if (sameAudio) for (const sm of d.audio.samples) { const t = sm.dts / sm.timescale; if (t < w0 - 1e-3 || t >= w1) continue; mux.addAudioChunkRaw(new Uint8Array(d.buf, sm.offset, sm.size), 'key', Math.round((acc + t - w0) * 1e6), Math.round(sm.duration / sm.timescale * 1e6), firstAudio ? { decoderConfig: { codec: a0.codec, sampleRate: a0.rate, numberOfChannels: a0.ch, description: a0.desc || undefined } } : undefined); firstAudio = false; }
    acc += segEnd;
  }
  await enc.flush(); enc.close(); if (encErr) throw encErr; mux.finalize();
  const check = await verifyMp4(target.buffer, n, { width: W, height: H }); if (!check.ok) throw new Error('El resumen no superó la verificación: ' + check.why);
  return { blob: new Blob([target.buffer], { type: 'video/mp4' }), duration: acc, frames: n, audio: !!sameAudio, W, H };
}

/* ================= Revisión rápida ================= */
function renderReviewSelectors() {
  const jobs = S.jobs.filter(j => [...S.clips.values()].some(c => c.jobId === j.k));
  const cur = $('#rvJob').value; $('#rvJob').innerHTML = jobs.map(j => `<option value="${j.k}">${esc(j.matchName || j.fileName)}</option>`).join('') || '<option value="">Sin clips todavía</option>';
  if (cur && jobs.some(j => j.k === cur)) $('#rvJob').value = cur;
  const job = S.jobs.find(j => j.k === $('#rvJob').value);
  const cp = $('#rvPlayer').value; $('#rvPlayer').innerHTML = '<option value="">Todos</option>' + (job ? job.players.map(p => `<option value="${p.id}">${esc(p.name)} (${esc(p.dorsal)})</option>`).join('') : '');
  if (cp) $('#rvPlayer').value = cp;
  buildReviewList();
}
function buildReviewList() {
  const jk = $('#rvJob').value, pk = $('#rvPlayer').value, f = $('#rvFilter').value;
  const list = [...S.clips.values()].filter(c => c.jobId === jk && c.status === 'ok' && (!pk || c.playerId === pk))
    .filter(c => f === 'all' || (f === 'doubt' && c.level !== 'alta') || (f === 'pending' && (c.review === 'pending' || c.review === 'auto')) || (f === 'ok' && c.review === 'ok') || (f === 'fav' && c.fav))
    .sort((a, b) => a.start - b.start);
  S.review.list = list; const job = S.jobs.find(j => j.k === jk);
  $('#rvList').innerHTML = list.map((c, i) => { const pl = job && job.players.find(p => p.id === c.playerId);
    const rv = c.review === 'ok' ? '<span class="tag ok">Aprobado</span>' : c.review === 'no' ? '<span class="tag err">Descartado</span>' : c.level === 'alta' ? '<span class="tag">Automático</span>' : '<span class="tag warn">Dudoso</span>';
    return `<div class="ci" data-i="${i}" aria-current="${i === S.review.i}">${c.thumb ? `<img src="${c.thumb}" alt="">` : '<img alt="">'}<div><b>${esc(fmtT(c.events[0].t))}</b> · ${esc(c.type)}${c.fav ? ' ★' : ''}<div class="small muted">${esc(pl ? pl.name : '')} · confianza ${esc(c.level)} · ${(c.realEnd - c.realStart).toFixed(0)} s</div>${rv}</div></div>`; }).join('') || '<p class="muted" style="padding:12px">No hay clips con este filtro.</p>';
  if (S.review.i >= list.length) S.review.i = list.length - 1;
}
function updEnhBtns() { const c = S.review.list[S.review.i]; $('#rvDlE').classList.toggle('hide', !(c && c.enhanced)); }
function playClip(i) {
  const list = S.review.list; if (!list.length) return; S.review.i = Math.max(0, Math.min(list.length - 1, i)); const c = list[S.review.i];
  const v = $('#rvVideo'); if (v._u) URL.revokeObjectURL(v._u); v._u = URL.createObjectURL(c.blob); v.src = v._u; v.playbackRate = +$('#rvSpeed').value;
  v.onloadedmetadata = () => { v.playbackRate = +$('#rvSpeed').value; v.play().catch(() => {}); };
  const e = c.events[0];
  $('#rvInfo').innerHTML = `<b>${esc(c.type)}</b> · minuto ${esc(fmtT(e.t))} · corte ${esc(fmtT(c.realStart))}–${esc(fmtT(c.realEnd))} · ${c.frames} fotogramas · ${c.check.w}×${c.check.h} original${c.audio ? ' · audio original' : c.audioDropped ? ' · audio no compatible para copia directa' : ''}<br>
    ${c.events.map(x => x.result ? `<b>${esc(x.tag === 'positiva' ? 'Acción positiva' : x.tag === 'a revisar' ? 'Susceptible de mejora' : 'Neutra')}</b> · ${esc(x.result)}` : '').filter(Boolean).join(' · ')} · pendiente de tu revisión<br>Evidencias: ${c.events.map(x => `${x.n} contacto(s), balón ${x.ball}, identidad ${x.identity === 'confirmed' ? 'confirmada' : 'probable'}${x.amb > 0.5 ? ', otro jugador igual de cerca' : ''}`).join(' · ')}`;
  updEnhBtns();
  for (const el of $$('.ci')) el.setAttribute('aria-current', +el.dataset.i === S.review.i ? 'true' : 'false');
  const cur = $('.ci[aria-current=true]'); cur && cur.scrollIntoView({ block: 'nearest' });
}
async function setReview(val) {
  const c = S.review.list[S.review.i]; if (!c) return;
  if (val === 'fav') c.fav = !c.fav; else { c.review = val; recordReview(c, val); }
  await DB.put('clips', c); buildReviewList();
  if (val !== 'fav' && $('#rvAuto').checked) playClip(S.review.i + 1); else playClip(S.review.i);
}
async function editClip() {
  const c = S.review.list[S.review.i]; if (!c) return; const job = S.jobs.find(j => j.k === c.jobId);
  const v = await modal('Editar clip', `<div class="row"><div><label for="edA">Segundos antes de la acción</label><input id="edA" type="number" value="10" min="0" max="60"></div><div><label for="edB">Segundos después</label><input id="edB" type="number" value="10" min="0" max="60"></div></div>
    <p class="muted small">Corte exacto sin recodificar: se conserva la calidad original y el reproductor empieza y acaba justo en esos segundos.</p>
    <label for="edT">Tipo de acción</label><select id="edT">${['Intervención con balón', 'Pase', 'Control', 'Conducción', 'Regate', 'Duelo', 'Recuperación', 'Intercepción', 'Despeje', 'Remate', 'Centro', 'Parada', 'Acción sin balón', 'Disputa con balón (posible duelo)', 'Contacto con balón (cuerpo/cabeza, posible)'].map(t => `<option ${t === c.type ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <label style="margin-top:10px">Identidad</label><label class="small" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="edWrong" style="width:auto;min-height:0"> Este clip no es del jugador (corregir la identidad en este tramo)</label>`,
    [{ label: 'Cancelar', v: null }, { label: 'Aplicar', v: 'ok', cls: 'p' }]);
  if (!v) return;
  const before = +$('#edA').value, after = +$('#edB').value, type = $('#edT').value, wrong = $('#edWrong').checked;
  if (wrong) { await correctIdentity(job, c); return; }
  if (type !== c.type) { if (!S.learn) await loadLearn(); S.learn.retype = (S.learn.retype || 0) + 1; DB.put('stats', S.learn); }
  c.type = type;
  const e = c.events; const ns = Math.max(0, e[0].t - before), ne = e[e.length - 1].tEnd + after;
  if (Math.abs(ns - c.start) > 0.01 || Math.abs(ne - c.end) > 0.01) {
    if (!S.files.has(job.k)) { toast('Vuelve a seleccionar el vídeo original para recortar'); return; }
    await ensureProbe(job); c.start = ns; c.end = ne;
    const r = await exportClip(job, c); if (!r.check.ok) { toast('Error al recortar: ' + r.check.why); return; }
    Object.assign(c, { blob: r.blob, size: r.blob.size, realStart: r.realStart, realEnd: r.realEnd, dataStart: r.dataStart, dataBase: r.base, exact: r.exact, frames: r.frames, check: r.check });
  }
  c.review = 'ok'; await DB.put('clips', c); buildReviewList(); playClip(S.review.i);
}
// Corrección localizada: excluye las pistas usadas en este clip para el jugador y recalcula solo sus eventos.
async function correctIdentity(job, c) {
  const pl = job.players.find(p => p.id === c.playerId); const A = await loadAnalysis(job.fp); if (!A) return;
  const tids = new Set(); const L = link(A, pl);
  for (const [tid] of L.segs) { const t = A.tracks.get(tid); if (t.t0 <= c.end && t.t1 >= c.start && c.events.some(e => e.t >= t.t0 - 0.5 && e.t <= t.t1 + 0.5)) tids.add(tid); }
  pl.exclude = [...new Set([...(pl.exclude || []), ...tids])]; await saveJob(job);
  if (!S.learn) await loadLearn(); S.learn.identity = (S.learn.identity || 0) + 1; DB.put('stats', S.learn);
  c.review = 'no'; c.status = 'retired'; await DB.put('clips', Object.assign({}, c, { blob: null }));
  await recomputePlayer(job, pl); toast('Identidad corregida en ese tramo; clips del jugador recalculados.');
}
async function recomputePlayer(job, pl) {
  const A = await loadAnalysis(job.fp); if (!A) return;
  if (!S.files.has(job.k)) { toast('Selecciona de nuevo el vídeo original para regenerar los clips'); return; }
  await ensureProbe(job); const st = { queue: [], busy: false };
  const r = detectEvents(A, pl, null); pl.anchors = r.L.anchors; queueClips(job, A, pl, r.events, null, st, false);
  await pumpExport(job, st, true); job.coverage = qc(job, A); await saveJob(job); buildReviewList();
}

/* ================= Informes ================= */
function renderReports() {
  const jobs = S.jobs.filter(j => j.coverage); const cur = $('#rpJob').value;
  $('#rpJob').innerHTML = jobs.map(j => `<option value="${j.k}">${esc(j.matchName || j.fileName)}</option>`).join('') || '<option value="">Sin partidos analizados</option>';
  if (cur && jobs.some(j => j.k === cur)) $('#rpJob').value = cur;
  const job = S.jobs.find(j => j.k === $('#rpJob').value); const b = $('#rpBody');
  if (!job) { b.innerHTML = '<div class="panel muted">Cuando termine un partido aparecerá aquí su informe de fiabilidad.</div>'; return; }
  const q = job.coverage; const p = x => (100 * x).toFixed(0) + '%';
  b.innerHTML = `<div class="panel"><h2>Informe de fiabilidad</h2><p class="muted">Métricas observables medidas en este análisis. La precisión y la sensibilidad reales solo pueden calcularse con anotaciones manuales de referencia; la cobertura del seguimiento no equivale a precisión.</p>
   <div class="kpis">${[['Duración del vídeo', fmtT(q.duration)], ['Duración analizada', fmtT(q.analyzedT)], ['Juego visible estimado', fmtT(q.activeT)], ['Omitido sin juego', fmtT(q.skippedT)], ['Intensidad reducida', fmtT(q.reducedT)], ['Balón visible (juego)', q.activeT ? p(q.ballT / q.activeT) : '—'], ['Tiempo de análisis', fmtMin(q.analysisMs)], ['Tiempo de exportación', fmtMin(q.exportMs)], ['Tiempo total', fmtMin(q.totalMs)], ['Modo', q.mode]].map(([a, v]) => `<div class="kpi"><b>${esc(v)}</b><span>${esc(a)}</span></div>`).join('')}</div>
   ${q.reducedT > 0 ? '<p class="tag warn" style="margin-top:12px">Análisis parcial: hubo tramos con frecuencia reducida para cumplir el tiempo objetivo. No se presenta como análisis completo.</p>' : ''}
   <h3 style="margin-top:18px">Intervalos omitidos y motivo</h3>
   <table class="stack"><thead><tr><th>Desde</th><th>Hasta</th><th>Motivo</th></tr></thead><tbody>${q.skipped.map(s => `<tr><td class="n">${fmtT(s[0])}</td><td class="n">${fmtT(s[1])}</td><td>${esc(s[2])}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Ninguno</td></tr>'}</tbody></table></div>
   ${q.players.map(pl => `<div class="panel"><h3>${esc(pl.name)} · dorsal ${esc(pl.dorsal)}</h3>
     ${pl.anchors ? (pl.confirmedAnchors ? `<p class="muted small">Identidad confirmada por consenso multifotograma del dorsal en ${pl.confirmedAnchors} tramo(s); ${pl.tracklets} tramos enlazados en total.</p>` : `<p><span class="tag warn">Identidad probable</span> Hay lecturas del dorsal, pero no alcanzan el consenso multifotograma necesario para confirmarla: revisa los clips. <button data-manual="${pl.id}">Confirmar seleccionando al jugador</button></p>`) : `<p><span class="tag err">Dorsal no identificado</span> El dorsal no pudo leerse con suficientes evidencias. <button data-manual="${pl.id}" class="w">Seleccionar jugador manualmente</button></p>`}
     <div class="kpis">${[['Observado en juego', fmtT(pl.observedT)], ['Posición estimada', fmtT(pl.estimatedT)], ['Identidad confirmada', fmtT(pl.confirmedT)], ['Intervenciones', pl.events], ['Fiables (alta)', pl.byLevel.alta], ['Dudosas', pl.byLevel.media + pl.byLevel.baja], ['Clips', pl.clips], ['Errores de exportación', pl.exportErrors]].map(([a, v]) => `<div class="kpi"><b>${esc(v)}</b><span>${esc(a)}</span></div>`).join('')}</div>
     ${pl.stats && Object.keys(pl.stats).length ? `<h3 style="margin-top:14px">Estadísticas derivadas de acciones</h3><p class="muted small">Calculadas solo a partir de los clips de este análisis. No son estadísticas oficiales completas del partido.</p>
     <table class="stack"><thead><tr><th>Acción</th><th class="n">Verificadas</th><th class="n">Automáticas</th><th class="n">Pendientes</th><th class="n">Positivas</th><th class="n">A revisar</th></tr></thead><tbody>${Object.entries(pl.stats).map(([k, o]) => `<tr><td>${esc(k)}</td><td class="n">${o.v}</td><td class="n">${o.a}</td><td class="n">${o.p}</td><td class="n">${o.pos}</td><td class="n">${o.neg}</td></tr>`).join('')}</tbody></table>` : ''}
     <p class="small" style="margin:10px 0 4px"><b>En el campo:</b> ${pl.tIn != null || pl.tOut != null ? esc((pl.tIn != null ? 'entra min ' + Math.round(pl.tIn / 60) : 'desde el inicio') + ' · ' + (pl.tOut != null ? 'sale min ' + Math.round(pl.tOut / 60) : 'hasta el final') + ' (indicado por ti)') : 'todo el partido'} <button data-mins="${pl.id}" style="min-height:36px">Corregir minutos</button></p>
     ${(pl.presence || []).length ? `<p class="muted small" style="margin:0">${pl.presence.map(esc).join(' · ')}. No se da por hecho solo porque desaparezca del plano: confírmalo con «Corregir minutos».</p>` : ''}
     <p class="muted small">Intervalos de juego sin seguimiento fiable (≥20 s): ${pl.gaps.length ? pl.gaps.map(g => fmtT(g[0]) + '–' + fmtT(g[1])).join(', ') : 'ninguno'}.</p>
     <div class="row"><button data-zip="${pl.id}" class="w" style="flex:0 0 auto">Descargar clips (ZIP)</button><button data-csv="${pl.id}" style="flex:0 0 auto">CSV del jugador</button></div></div>`).join('')}
   <div class="panel muted small">Detecciones de jugadores y balón: YOLOX (COCO) ejecutado en tu navegador. Acciones clasificadas en esta fase: intervención con balón, posible disputa y posible contacto con cuerpo/cabeza; los tipos de acción detallados (pase, regate…) se asignan en la revisión. Motor ${esc(q.engine)} · ${q.samples} muestras · ${q.tracks} tramos de seguimiento${q.ocr ? ' · OCR ' + q.ocr.ok + '/' + q.ocr.n + ' lecturas' : ''}.</div>`;
}
function reportRows(job, plId) {
  const rows = [];
  for (const c of [...S.clips.values()].filter(c => c.jobId === job.k && c.status === 'ok' && (!plId || c.playerId === plId)).sort((a, b) => a.start - b.start)) {
    const pl = job.players.find(p => p.id === c.playerId); const team = (job.teams || []).find(t => t.idx === +pl.team);
    const i = [...S.clips.values()].filter(x => x.jobId === job.k && x.playerId === c.playerId && x.status === 'ok').sort((a, b) => a.start - b.start).indexOf(c);
    for (const e of c.events) rows.push({ equipo: team ? team.name : '', dorsal: pl.dorsal, jugador: pl.name, partido: job.matchName || job.fileName, fecha: job.date || '', tiempo_intervencion: fmtT(e.t), tiempo_s: Math.round(e.t * 10) / 10, tipo_accion: e.type, valoracion: e.tag === 'positiva' ? 'positiva' : e.tag === 'a revisar' ? 'susceptible de mejora' : 'neutra', resultado_observado: e.result || '',
      inicio_corte: Math.round(c.realStart * 100) / 100, final_corte: Math.round(c.realEnd * 100) / 100, duracion: Math.round((c.realEnd - c.realStart) * 100) / 100, estado_revision: c.review === 'ok' ? 'aprobado' : c.review === 'no' ? 'descartado' : c.level === 'alta' ? 'detectado automáticamente' : 'pendiente de revisión',
      confianza: e.level, archivo_mp4: clipName(job, pl, c, i), evidencias: `${e.n} contactos; balon ${e.ball}; identidad ${e.identity}; disputa ${e.amb}`, favorito: c.fav ? 'si' : '' });
  }
  return rows;
}
const toCsv = rows => { if (!rows.length) return ''; const k = Object.keys(rows[0]); return '﻿' + k.join(';') + '\n' + rows.map(r => k.map(x => '"' + String(r[x]).replace(/"/g, '""') + '"').join(';')).join('\n'); };
async function zipPlayer(job, plId) {
  const v = await modal('Exportar clips en MP4', `<p class="muted small">Los clips se exportan con la resolución, fotogramas y audio del vídeo original, sin recomprimir.</p>
    <label for="zxMode">Tipo de corte</label><select id="zxMode"><option value="edit">Para editar en otro programa (recomendado para montar el vídeo de YouTube)</option><option value="exact">Exacto ±10 s (para ver o compartir directamente)</option></select>
    <p class="muted small">«Para editar»: el clip empieza en el fotograma clave anterior y termina en el siguiente, así funciona igual en cualquier editor (puede durar unos segundos más). «Exacto»: usa una lista de edición MP4 que respetan los reproductores, pero algunos editores la ignoran.</p>
    <label class="small" style="display:flex;gap:8px;align-items:center"><input type="checkbox" id="zxEnh" style="width:auto;min-height:0"> Incluir también las copias con mejora visual (si existen)</label>`, [{ label: 'Cancelar', v: null }, { label: 'Exportar ZIP', v: 'ok', cls: 'p' }]);
  if (!v) return; const mode = $('#zxMode').value, withEnh = $('#zxEnh').checked;
  const pls = plId ? job.players.filter(p => p.id === plId) : job.players; const files = [];
  const canReexport = S.files.has(job.k); if (mode === 'edit' && canReexport) await ensureProbe(job);
  if (mode === 'edit' && !canReexport) toast('El vídeo original no está disponible: se exportan los cortes exactos guardados.', 6000);
  let n = 0;
  for (const pl of pls) {
    const cl = [...S.clips.values()].filter(c => c.jobId === job.k && c.playerId === pl.id && c.status === 'ok' && c.review !== 'no').sort((a, b) => a.start - b.start);
    for (let i = 0; i < cl.length; i++) {
      const c = cl[i]; let data = c.blob;
      if (mode === 'edit' && canReexport) { try { const r = await exportClip(job, Object.assign({}, c, { exact: false })); if (r.check.ok) data = r.blob; } catch (e) {} toast('Preparando clips… ' + (++n)); }
      files.push({ name: `${safe(pl.name)}/${safe(job.matchName || job.fileName)}/${clipName(job, pl, c, i)}`, data });
      if (withEnh && c.enhanced) files.push({ name: `${safe(pl.name)}/${safe(job.matchName || job.fileName)}/mejorados/${clipName(job, pl, c, i).replace(/\.mp4$/, '_mejorado.mp4')}`, data: c.enhanced });
    }
    files.push({ name: `${safe(pl.name)}/${safe(job.matchName || job.fileName)}/informe.csv`, data: toCsv(reportRows(job, pl.id)) });
  }
  if (!files.some(f => /\.mp4$/.test(f.name))) { toast('No hay clips para descargar'); return; }
  toast('Preparando ZIP…'); const z = await makeZip(files);
  await download(`${safe(plId ? pls[0].name : 'Jugadores')}_${safe(job.matchName || job.fileName)}.zip`, z);
}
// Resumen sin recodificar: si todos los clips son del mismo partido y su vídeo está disponible, se copian los datos originales.
async function buildReelCopy(job, clips, onProg) {
  await ensureProbe(job); const T = S.tables.get(job.k), meta = S.metas.get(job.k) || job.meta, f = S.files.get(job.k), V = T.V;
  const fam = codecFamily(meta.codec); if (!fam) throw new Error('códec no compatible');
  const au = meta.audio; const aOk = T.A && au && /mp4a/i.test(au.codec);
  const target = new Mp4Muxer.ArrayBufferTarget(); const opts = { target, fastStart: 'in-memory', firstTimestampBehavior: 'cross-track-offset', video: { codec: fam, width: meta.width, height: meta.height } };
  if (aOk) opts.audio = { codec: 'aac', numberOfChannels: au.channels, sampleRate: au.sampleRate };
  const mux = new Mp4Muxer.Muxer(opts); const vdesc = T.vdesc ? new Uint8Array(T.vdesc) : undefined, adesc = au && au.description ? new Uint8Array(au.description) : undefined;
  let acc = 0, firstV = true, firstA = true, frames = 0; const ranges = [];
  for (const c of clips) { let iS = 0; for (let i = 0; i < V.n; i++) { if (V.sync[i] && V.cts[i] <= c.start + 1e-6) iS = i; if (V.dts[i] > c.start + 10) break; } let iE = V.n; for (let i = iS + 1; i < V.n; i++) if (V.sync[i] && V.cts[i] >= c.end - 1e-6) { iE = i; break; }
    const l = ranges[ranges.length - 1]; if (l && iS < l[1]) l[1] = Math.max(l[1], iE); else ranges.push([iS, iE]); } // fusiona clips solapados
  let k = 0;
  for (const [iS, iE] of ranges) {
    const base = V.dts[iS]; const endD = V.dts[iE - 1] + V.dur[iE - 1]; let lo = V.off[iS], hi = 0; for (let i = iS; i < iE; i++) hi = Math.max(hi, V.off[i] + V.size[i]);
    const aI = []; if (aOk) for (let i = 0; i < T.A.n; i++) { const t = T.A.dts[i]; if (t >= base - 1e-6 && t < endD) aI.push(i); }
    for (const i of aI) { lo = Math.min(lo, T.A.off[i]); hi = Math.max(hi, T.A.off[i] + T.A.size[i]); }
    const big = new Uint8Array(await f.slice(lo, hi).arrayBuffer()); const rd = (o, z) => big.subarray(o - lo, o - lo + z);
    let ai = 0;
    for (let i = iS; i < iE; i++) {
      const dts = V.dts[i] - base, cts = V.cts[i] - base;
      while (ai < aI.length && T.A.dts[aI[ai]] - base <= dts) { const j = aI[ai++]; mux.addAudioChunkRaw(rd(T.A.off[j], T.A.size[j]), 'key', Math.round((acc + T.A.dts[j] - base) * 1e6), Math.round(T.A.dur[j] * 1e6), firstA ? { decoderConfig: { codec: au.codec, sampleRate: au.sampleRate, numberOfChannels: au.channels, description: adesc } } : undefined); firstA = false; }
      mux.addVideoChunkRaw(rd(V.off[i], V.size[i]), V.sync[i] ? 'key' : 'delta', Math.round((acc + cts) * 1e6), Math.round(V.dur[i] * 1e6), firstV ? { decoderConfig: { codec: meta.codec, codedWidth: meta.width, codedHeight: meta.height, description: vdesc } } : undefined, Math.round((cts - dts) * 1e6)); firstV = false; frames++;
    }
    while (ai < aI.length) { const j = aI[ai++]; mux.addAudioChunkRaw(rd(T.A.off[j], T.A.size[j]), 'key', Math.round((acc + T.A.dts[j] - base) * 1e6), Math.round(T.A.dur[j] * 1e6), firstA ? { decoderConfig: { codec: au.codec, sampleRate: au.sampleRate, numberOfChannels: au.channels, description: adesc } } : undefined); firstA = false; }
    acc += endD - base; onProg && onProg(++k / ranges.length);
  }
  mux.finalize(); const check = await verifyMp4(target.buffer, frames, meta); if (!check.ok) throw new Error('El resumen no superó la verificación: ' + check.why);
  return { blob: new Blob([target.buffer], { type: 'video/mp4' }), duration: acc, frames, audio: !!aOk, W: meta.width, H: meta.height, copy: true };
}
async function manualSelect(job, plId) {
  const pl = job.players.find(p => p.id === plId); const A = await loadAnalysis(job.fp);
  if (!S.files.has(job.k)) { toast('Selecciona de nuevo el vídeo original'); return; }
  await ensureProbe(job);
  const cands = [...A.tracks.values()].filter(t => t.team === +pl.team && t.boxes.filter(b => b[5]).length >= 8).sort((a, b) => b.boxes.length - a.boxes.length).slice(0, 12);
  if (!cands.length) { toast('No hay candidatos de ese equipo'); return; }
  toast('Cargando candidatos…');
  const times = cands.map(t => { const ob = t.boxes.filter(b => b[5]); const b = ob[ob.length >> 1]; return A.samples.get(b[0])[1]; });
  const r = await wCall({ cmd: 'frames', reqId: uid(), times, maxW: 1280 }, 'frames');
  const html = '<p class="muted small">Pulsa sobre el recorte que corresponde a ' + esc(pl.name) + '. Se usará como ancla de identidad y se recalcularán solo sus clips.</p><div class="pick" id="pk"></div>';
  const p = modal('Selección manual · último recurso', html, [{ label: 'Cancelar', v: null }]);
  const pk = $('#pk');
  cands.forEach((t, i) => {
    const ob = t.boxes.filter(b => b[5]); const b = ob[ob.length >> 1]; const st = A.samples.get(b[0])[1];
    const f = r.frames.find(x => Math.abs(x.t - st) < 0.05) || r.frames[i]; if (!f) return;
    const c = document.createElement('canvas'); c.width = 120; c.height = 160; const k = f.k; const [x, y, w, h] = [b[1], b[2], b[3], b[4]];
    const cx = x + w / 2, cy = y + h / 2, sz = Math.max(w, h) * 1.6;
    c.getContext('2d').drawImage(f.bitmap, (cx - sz * 0.375) / k, (cy - sz / 2) / k, sz * 0.75 / k, sz / k, 0, 0, 120, 160);
    c.title = 'Minuto ' + fmtT(st); c.onclick = async () => { $('#modal').classList.remove('on'); pl.manual = (pl.manual || []).concat([{ tid: t.id, t: st }]); await saveJob(job); await recomputePlayer(job, pl); renderReports(); toast('Jugador asignado manualmente'); };
    pk.appendChild(c);
  });
  await p;
}

/* ================= Aprendizaje local de correcciones =================
   Ajusta reglas y umbrales (no reentrena ningún modelo neuronal). Todo queda en este navegador y se puede deshacer. */
async function loadLearn() { const r = await DB.get('stats', 'learn'); S.learn = (r && Array.isArray(r.reviews)) ? r : { k: 'learn', reviews: [], identity: 0, retype: 0 }; LEARN = Object.assign({}, LEARN_DEF, S.learn.adjust || {}); }
async function recordReview(c, val) {
  if (!S.learn) await loadLearn(); const dmin = Math.min(...c.events.flatMap(e => (e.evidence || []).map(x => x[2])), 1);
  S.learn.reviews.push({ level: c.level, d: dmin, ok: val === 'ok', at: Date.now() }); if (S.learn.reviews.length > 2000) S.learn.reviews.shift();
  const R = S.learn.reviews, adj = {};
  const low = R.filter(r => r.level === 'baja'); if (low.length >= 10 && low.filter(r => !r.ok).length / low.length >= 0.7) adj.minLevel = 'media';
  const far = R.filter(r => r.d > 0.42 && r.d <= 1); if (far.length >= 10 && far.filter(r => !r.ok).length / far.length >= 0.7) adj.contactMax = 0.42;
  S.learn.adjust = adj; LEARN = Object.assign({}, LEARN_DEF, adj); await DB.put('stats', S.learn);
}
async function renderLearn() {
  if (!S.learn) await loadLearn(); const R = S.learn.reviews; const by = l => { const x = R.filter(r => r.level === l); return x.length ? x.filter(r => r.ok).length + ' aprobadas / ' + x.filter(r => !r.ok).length + ' descartadas' : 'sin revisiones'; };
  const a = S.learn.adjust || {};
  $('#learnInfo').innerHTML = `<p>Revisiones registradas: ${R.length} · correcciones de identidad: ${S.learn.identity || 0} · tipos de acción corregidos: ${S.learn.retype || 0}.</p>
    <p class="small">Confianza alta: ${esc(by('alta'))} · media: ${esc(by('media'))} · baja: ${esc(by('baja'))}.</p>
    <p class="small"><b>Ajustes activos:</b> ${a.minLevel ? 'no se generan clips de confianza baja (descartas la mayoría); ' : ''}${a.contactMax ? 'distancia máxima balón–pie más estricta (0,42 en vez de 0,55); ' : ''}${!a.minLevel && !a.contactMax ? 'ninguno todavía (se activan con al menos 10 revisiones de un mismo tipo).' : ''}</p>
    <p class="muted small">Estos ajustes modifican reglas y umbrales del detector de acciones; los modelos de IA no se reentrenan. Las correcciones de identidad se aplican dentro de cada partido.</p>`;
}
/* ================= Banco de pruebas ================= */
async function runBench() {
  const job = S.jobs.find(j => j.k === $('#bnJob').value); if (!job || !S.files.has(job.k)) { toast('Elige un partido con su vídeo disponible'); return; }
  if (S.running) { toast('Espera a que termine el análisis en curso'); return; }
  const out = $('#bnOut'); $('#bnRun').disabled = true; const rows = [];
  try {
    const meta = await ensureProbe(job); const t0 = (meta.t0 || 0) + Math.max(0, meta.duration * 0.3); const len = Math.min(60, meta.duration - t0);
    for (const mode of ['fast', 'smart', 'precision']) {
      out.innerHTML = '<p class="muted">Ejecutando modo ' + mode + '…</p>' + benchTable(rows, meta, len);
      let samples = 0, balls = 0, persons = 0; const w0 = performance.now(); let done;
      await wCall({ cmd: 'analyze', cfg: { mode, teams: (job.teams || []).map(t => ({ idx: t.idx, lab: t.lab })), targets: [], budgetMin: 999, resume: { tracker: null, t: t0, si: 0 }, tEnd: t0 + len } }, 'done', m => { if (m.type === 'block') for (const sm of m.samples) { samples++; persons += sm[4]; if (sm[5].some(b => b[3] >= 0.25)) balls++; } if (m.type === 'done') done = m; });
      const ms = performance.now() - w0; const tm = done.timing || {};
      rows.push({ mode, ms, samples, ball: samples ? balls / samples : 0, persons: samples ? persons / samples : 0, tm });
    }
    out.innerHTML = benchTable(rows, meta, len);
  } catch (e) { out.innerHTML = '<p class="tag err">' + esc(e.message) + '</p>'; }
  $('#bnRun').disabled = false;
}
function benchTable(rows, meta, len) {
  if (!rows.length) return '';
  return `<table class="stack"><thead><tr><th>Modo</th><th class="n">Tiempo (60 s de vídeo)</th><th class="n">Velocidad</th><th class="n">Muestras</th><th class="n">Decodificación</th><th class="n">Detección</th><th class="n">Balón (regiones)</th><th class="n">Balón visible</th><th class="n">Proyección partido completo*</th></tr></thead><tbody>${rows.map(r => `<tr><td>${esc(r.mode)}</td><td class="n">${fmtMin(r.ms)}</td><td class="n">${(len / (r.ms / 1000)).toFixed(1)}×</td><td class="n">${r.samples}</td><td class="n">${fmtMin(r.tm.decode)}</td><td class="n">${fmtMin(r.tm.infer)}</td><td class="n">${fmtMin(r.tm.roi)}</td><td class="n">${Math.round(r.ball * 100)} %</td><td class="n">${fmtMin(r.ms * meta.duration / len)}</td></tr>`).join('')}</tbody></table>
    <p class="muted small">*Proyección lineal sin descontar los tramos sin juego (que el motor procesa más rápido) ni la exportación. El cuello de botella es la columna con más tiempo.</p>`;
}
/* ================= Sistema ================= */
async function renderCompat() {
  const r = [];
  r.push(['WebCodecs (decodificación)', typeof VideoDecoder === 'function']);
  let gpu = false; try { gpu = !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch (e) {}
  r.push(['WebGPU (aceleración)', gpu]); r.push(['WebAssembly (alternativa)', typeof WebAssembly === 'object']); r.push(['Web Workers', typeof Worker === 'function']);
  r.push(['IndexedDB (caché y recuperación)', !!DB.db]);
  let h264 = false; try { h264 = (await VideoDecoder.isConfigSupported({ codec: 'avc1.640028', codedWidth: 1920, codedHeight: 1080 })).supported; } catch (e) {}
  r.push(['H.264 hasta 1080p', h264]);
  let hevc = false; try { hevc = (await VideoDecoder.isConfigSupported({ codec: 'hvc1.1.6.L120.B0', codedWidth: 1920, codedHeight: 1080 })).supported; } catch (e) {}
  r.push(['H.265 / HEVC', hevc]);
  const dl = window.claude && claude.use ? await claude.use('downloads').catch(() => null) : null; S.downloads = dl;
  r.push(['Descarga directa al dispositivo', !!dl]);
  const mem = navigator.deviceMemory; const mobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  $('#compat').innerHTML = `<table class="stack"><thead><tr><th>Función</th><th>Estado</th></tr></thead><tbody>${r.map(([a, b]) => `<tr><td>${esc(a)}</td><td>${b ? '<span class="tag ok">Disponible</span>' : '<span class="tag err">No disponible</span>'}</td></tr>`).join('')}</tbody></table>
    <p class="small">${mem ? 'Memoria del dispositivo: ~' + mem + ' GB. ' : ''}${mobile ? 'Estás en un móvil: puedes revisar y descargar clips, pero el análisis completo de un partido se recomienda en ordenador.' : ''}</p>`;
  $('#envWarn').textContent = (typeof VideoDecoder !== 'function') ? 'Este navegador no tiene WebCodecs: usa Chrome o Edge actualizados en ordenador.' : (mobile ? 'Análisis completo recomendado en ordenador; en el móvil puedes revisar y descargar.' : '');
}
async function renderStorage() {
  renderCompat(); renderLearn();
  const bj = S.jobs.filter(j => j.fp); $('#bnJob').innerHTML = bj.map(j => `<option value="${j.k}">${esc(j.matchName || j.fileName)}${S.files.has(j.k) ? '' : ' (sin vídeo)'}</option>`).join('') || '<option value="">Sin partidos</option>';
  let est = null; try { est = await navigator.storage.estimate(); } catch (e) {}
  const clips = await DB.all('clips'); const an = await DB.all('analysis'); const blocks = await DB.all('blocks');
  const clipBytes = clips.reduce((a, c) => a + (c.blob ? c.blob.size : 0), 0); const blockBytes = blocks.reduce((a, b) => a + JSON.stringify(b.m).length, 0);
  const mb = x => (x / 1048576).toFixed(1) + ' MB';
  $('#storeInfo').innerHTML = `<div class="kpis">${[['Espacio usado', est ? mb(est.usage) : '—'], ['Espacio disponible', est ? mb(est.quota - est.usage) : '—'], ['Modelos (en caché del navegador)', '≈ 60 MB'], ['Caché de partidos', an.length + ' · ' + mb(blockBytes)], ['Clips guardados', clips.filter(c => c.blob).length + ' · ' + mb(clipBytes)], ['Partidos descargados (Veo)', (await DB.all('downloads')).filter(d => d.status === 'done').length + ' · ' + mb((await DB.all('downloads')).reduce((a, d) => a + (d.done || 0), 0))], ['Exportaciones pendientes', [...S.clips.values()].filter(c => c.status === 'queued').length]].map(([a, v]) => `<div class="kpi"><b>${esc(v)}</b><span>${esc(a)}</span></div>`).join('')}</div>
   ${est && est.quota - est.usage < 2 * 1073741824 ? '<p class="tag warn" style="margin-top:10px">Queda poco espacio local: descarga los clips y borra análisis antiguos.</p>' : ''}
   <table class="stack" style="margin-top:12px"><thead><tr><th>Partido en caché</th><th>Modo</th><th>Estado</th><th></th></tr></thead><tbody>${an.map(a => { const j = S.jobs.find(x => x.fp === a.k); return `<tr><td>${esc(j ? (j.matchName || j.fileName) : a.k)}</td><td>${esc(a.mode)}</td><td>${a.done ? 'completo' : 'parcial hasta ' + fmtT(a.tDone)}</td><td><button class="d" data-delan="${a.k}">Borrar</button></td></tr>`; }).join('') || '<tr><td colspan="4" class="muted">Sin datos</td></tr>'}</tbody></table>`;
}

/* ================= Límite de almacenamiento: 2 partidos ================= */
const MAX_MATCHES = 2;
async function enforceMatchLimit(newJob) {
  const ordered = S.jobs.slice().sort((a, b) => b.created - a.created);
  const keep = new Set(ordered.slice(0, MAX_MATCHES)); const removed = [];
  for (const j of ordered.slice(MAX_MATCHES)) {
    if (j.status === 'running') { keep.add(j); continue; }
    for (const c of [...S.clips.values()]) if (c.jobId === j.k) { S.clips.delete(c.k); await DB.del('clips', c.k); }
    if (j.fp && ![...keep].some(k => k.fp === j.fp)) { await DB.del('analysis', j.fp); await DB.delRange('blocks', j.fp + '|'); S.analysis.delete(j.fp); }
    if (j.opfs) await opfsRemove(j.opfs); for (const d of await DB.all('downloads')) if (d.jobId === j.k) await DB.del('downloads', d.k);
    S.jobs = S.jobs.filter(x => x !== j); S.files.delete(j.k); await DB.del('jobs', j.k); await DB.del('stats', j.k).catch(() => {}); removed.push(j.matchName || j.fileName || 'partido');
  }
  if (removed.length) toast('Límite de ' + MAX_MATCHES + ' partidos: se han borrado los cortes y datos de «' + removed.join('», «') + '». Los clips que ya descargaste no se ven afectados.', 7000);
}

/* ================= Reproductor de alta calidad (archivo original, sin recompresión) ================= */
const P = { z: 1, px: 0, py: 0, url: null, job: null, fps: 25 };
function renderPlayerSel() {
  const jobs = S.jobs.filter(j => j.fp); const cur = $('#plyJob').value;
  $('#plyJob').innerHTML = jobs.map(j => `<option value="${j.k}">${esc(j.matchName || j.fileName)}${S.files.has(j.k) ? '' : ' (vuelve a seleccionar el archivo)'}</option>`).join('') || '<option value="">Sin partidos</option>';
  if (cur && jobs.some(j => j.k === cur)) $('#plyJob').value = cur;
  loadPlayer();
}
async function loadPlayer() {
  const job = S.jobs.find(j => j.k === $('#plyJob').value); const v = $('#ply'); const msg = $('#plyMsg');
  $('#plyPl').innerHTML = '<option value="">Todos</option>' + (job ? job.players.map(p => `<option value="${p.id}">${esc(p.name)} (${esc(p.dorsal)})</option>`).join('') : '');
  if (!job) { msg.textContent = 'Añade un partido en la pestaña Partidos.'; msg.style.display = 'grid'; return; }
  const f = S.files.get(job.k);
  if (!f) { msg.innerHTML = 'Por seguridad, el navegador no conserva el acceso al vídeo al cerrar la página.<br>Vuelve a seleccionar el archivo en la pestaña Partidos.'; msg.style.display = 'grid'; v.removeAttribute('src'); return; }
  if (P.job === job.k && P.url) { drawMarks(); return; }
  if (P.url && P.url.startsWith('blob:')) URL.revokeObjectURL(P.url); P.url = f.remote ? f.url : URL.createObjectURL(f); P.job = job.k;
  msg.style.display = 'none'; if (f.remote) v.crossOrigin = 'anonymous'; else v.removeAttribute('crossorigin'); v.src = P.url; setZoom(1);
  let meta = S.metas.get(job.k) || job.meta || job.metaLite; if (!meta) { try { meta = await ensureProbe(job); } catch (e) {} }
  P.fps = meta && meta.fps ? meta.fps : 25; P.meta = meta;
  v.onloadedmetadata = () => {
    $('#plyQ').textContent = `${f.remote ? 'Vídeo original de Veo (por enlace)' : 'Archivo original'} reproducido sin recompresión · ${v.videoWidth}×${v.videoHeight}${meta ? ' · ' + meta.fps.toFixed(2) + ' fps · ' + meta.codec : ''}`;
    v.playbackRate = +$('#plySpeed').value; drawMarks(); tick();
  };
  v.onerror = () => { msg.textContent = 'Este navegador no puede reproducir el códec de este archivo (' + (meta ? meta.codec : 'desconocido') + '). Prueba con Chrome o Edge actualizados.'; msg.style.display = 'grid'; };
}
function drawMarks() {
  const v = $('#ply'), d = v.duration || (P.meta && P.meta.duration) || 0; if (!d) return;
  const pk = $('#plyPl').value; const tl = $('#plyTl');
  let h = '<i class="head"></i>';
  for (const c of S.clips.values()) if (c.jobId === P.job && c.status === 'ok' && (!pk || c.playerId === pk)) for (const e of c.events) h += `<i class="mk" style="left:calc(${100 * e.t / d}% - 2px)" data-t="${e.t}" title="${esc(fmtT(e.t) + ' · ' + e.type)}"></i>`;
  tl.innerHTML = h; tick();
}
function tick() {
  const v = $('#ply'), d = v.duration || 0; const head = $('#plyTl .head'); if (head && d) head.style.left = (100 * v.currentTime / d) + '%';
  $('#plyTime').textContent = fmtT(v.currentTime) + ' / ' + fmtT(d); $('#pPlay').textContent = v.paused ? 'Reproducir' : 'Pausa';
}
function setZoom(z) {
  P.z = z; const st = $('#stage'); st.classList.toggle('zoom', z > 1);
  if (z === 1) { P.px = 0; P.py = 0; } clampPan(); applyT(); $('#plyZoom').value = String(z);
}
function clampPan() { const st = $('#stage'); const W = st.clientWidth, H = st.clientHeight; P.px = Math.min(0, Math.max(W - W * P.z, P.px)); P.py = Math.min(0, Math.max(H - H * P.z, P.py)); }
function applyT() { $('#ply').style.transform = `translate(${P.px}px,${P.py}px) scale(${P.z})`; const ov = document.getElementById('plyOv'); if (ov) ov.style.transform = $('#ply').style.transform; }
function stepFrame(n) { const v = $('#ply'); v.pause(); v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + n / P.fps)); }
/* ---------- Seguimiento visible y corrección con un clic en el reproductor ---------- */
P.track = false;
async function trackData() {
  const job = S.jobs.find(j => j.k === P.job); if (!job || !job.fp) return null; const A = await loadAnalysis(job.fp); if (!A) return null;
  if (!A._times) { A._sis = [...A.samples.keys()].sort((a, b) => a - b); A._times = A._sis.map(k => A.samples.get(k)[1]); }
  const pk = $('#plyPl').value; const pl = job.players.find(p => p.id === pk) || null;
  let tl = null; if (pl) { const key = JSON.stringify([pl.manual, pl.exclude, pl.tIn, pl.tOut, A.tracks.size]); if (P._tlKey !== key || P._tlPl !== pk) { P._tl = timeline(A, link(A, pl)); P._tlKey = key; P._tlPl = pk; } tl = P._tl; }
  return { job, A, pl, tl };
}
function nearestSi(A, t) { const T = A._times; let lo = 0, hi = T.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (T[m] < t) lo = m + 1; else hi = m; } if (lo > 0 && Math.abs(T[lo - 1] - t) < Math.abs(T[lo] - t)) lo--; return Math.abs(T[lo] - t) < 0.6 ? A._sis[lo] : null; }
function videoRect() { const v = $('#ply'), st = $('#stage'); const W = st.clientWidth, H = st.clientHeight, vw = v.videoWidth || 16, vh = v.videoHeight || 9; const k = Math.min(W / vw, H / vh); return { k, ox: (W - vw * k) / 2, oy: (H - vh * k) / 2, W, H }; }
async function drawTrack() {
  const cv = $('#plyOv'); const st = $('#stage'); const dpr = devicePixelRatio || 1;
  if (cv.width !== Math.round(st.clientWidth * dpr)) { cv.width = Math.round(st.clientWidth * dpr); cv.height = Math.round(st.clientHeight * dpr); }
  const x = cv.getContext('2d'); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, cv.width, cv.height); cv.style.transform = $('#ply').style.transform;
  if (!P.track) return; const d = await trackData(); if (!d) { $('#pTrackInfo').textContent = 'Este partido aún no tiene análisis.'; return; }
  const si = nearestSi(d.A, $('#ply').currentTime); if (si == null) { $('#pTrackInfo').textContent = 'Sin análisis en este momento (tramo sin juego).'; return; }
  const r = videoRect(); const idx = sampleIndex(d.A).get(si) || []; const me = d.tl && d.tl.get(si);
  x.lineWidth = 1.5; x.strokeStyle = 'rgba(255,255,255,.75)';
  for (const o of idx) { if (me && o[0] === me.tid) continue; x.strokeRect(r.ox + o[1] * r.k, r.oy + o[2] * r.k, o[3] * r.k, o[4] * r.k); }
  if (me) {
    x.lineWidth = 3; x.strokeStyle = me.state === 'confirmed' ? '#35d07f' : '#f2c230'; if (!me.obs) x.setLineDash([6, 4]);
    const [bx, by, bw, bh] = me.box; x.strokeRect(r.ox + bx * r.k, r.oy + by * r.k, bw * r.k, bh * r.k); x.setLineDash([]);
    x.font = '600 13px Archivo, sans-serif'; x.fillStyle = x.strokeStyle; x.fillText((d.pl.dorsal ? '#' + d.pl.dorsal + ' ' : '') + (me.state === 'confirmed' ? 'confirmado' : 'probable') + (me.obs ? '' : ' (estimado)'), r.ox + bx * r.k, r.oy + by * r.k - 5);
  }
  $('#pTrackInfo').textContent = d.pl ? (me ? (me.state === 'confirmed' ? 'Identidad confirmada en este momento.' : 'Identidad probable en este momento.') : 'Aquí no se está siguiendo a ' + d.pl.name + '. Si está en pantalla, pausa y pulsa sobre él.') : 'Elige un jugador arriba para ver su seguimiento.';
}
async function trackClick(e) {
  if (!P.track) return; const d = await trackData(); if (!d || !d.pl) { toast('Elige el jugador en «Marcas del jugador»'); return; }
  const v = $('#ply'); v.pause(); const si = nearestSi(d.A, v.currentTime); if (si == null) return;
  const st = $('#stage').getBoundingClientRect(); const r = videoRect();
  const sx = (e.clientX - st.left - P.px) / P.z, sy = (e.clientY - st.top - P.py) / P.z; const vx = (sx - r.ox) / r.k, vy = (sy - r.oy) / r.k;
  const hit = (sampleIndex(d.A).get(si) || []).filter(o => vx >= o[1] && vx <= o[1] + o[3] && vy >= o[2] && vy <= o[2] + o[4]).sort((a, b) => a[3] * a[4] - b[3] * b[4])[0];
  if (!hit) { toast('Pulsa dentro del recuadro de un jugador'); return; }
  const me = d.tl && d.tl.get(si); const pl = d.pl; const t = d.A.samples.get(si)[1];
  if (me && me.tid === hit[0]) { pl.exclude = [...new Set([...(pl.exclude || []), hit[0]])]; pl.manual = (pl.manual || []).filter(m => m.tid !== hit[0]); toast('Marcado: ese no es ' + pl.name + '. Recalculando…'); }
  else { pl.manual = (pl.manual || []).concat([{ tid: hit[0], t }]); pl.exclude = (pl.exclude || []).filter(x => x !== hit[0]); for (const o of d.job.players) if (o !== pl && (o.manual || []).some(m => m.tid === hit[0])) o.manual = o.manual.filter(m => m.tid !== hit[0]); toast('Asignado a ' + pl.name + '. Recalculando sus clips…'); }
  if (!S.learn) await loadLearn(); S.learn.identity = (S.learn.identity || 0) + 1; DB.put('stats', S.learn);
  await saveJob(d.job); P._tlKey = null; drawTrack();
  if (S.files.has(d.job.k)) { await recomputePlayer(d.job, pl); drawMarks(); toast('Identidad corregida: clips de ' + pl.name + ' actualizados.'); }
}
function bindPlayer() {
  const v = $('#ply'), st = $('#stage');
  $('#plyJob').onchange = () => { P.job = null; loadPlayer(); };
  $('#plyPl').onchange = () => { drawMarks(); P._tlKey = null; drawTrack(); };
  $('#plySpeed').onchange = () => v.playbackRate = +$('#plySpeed').value;
  $('#plyZoom').onchange = () => { const z = +$('#plyZoom').value; const W = st.clientWidth, H = st.clientHeight; const cx = (W / 2 - P.px) / P.z, cy = (H / 2 - P.py) / P.z; P.z = z; P.px = W / 2 - cx * z; P.py = H / 2 - cy * z; setZoom(z); };
  v.ontimeupdate = () => { tick(); if (P.track) drawTrack(); }; v.onplay = tick; v.onpause = () => { tick(); drawTrack(); }; v.onseeked = () => { tick(); drawTrack(); };
  $('#pTrack').onchange = () => { P.track = $('#pTrack').checked; drawTrack(); };
  st.addEventListener('click', e => { if (P.track && !P.moved) trackClick(e); });
  $('#pPlay').onclick = () => v.paused ? v.play().catch(() => {}) : v.pause();
  $('#pBack').onclick = () => v.currentTime = Math.max(0, v.currentTime - 10); $('#pFwd').onclick = () => v.currentTime = Math.min(v.duration || 0, v.currentTime + 10);
  $('#pFrB').onclick = () => stepFrame(-1); $('#pFrF').onclick = () => stepFrame(1);
  $('#pFull').onclick = () => { const el = st; (el.requestFullscreen ? el.requestFullscreen() : Promise.reject()).catch(() => toast('Pantalla completa no disponible en esta vista')); };
  document.addEventListener('fullscreenchange', () => { clampPan(); applyT(); });
  $('#plyTl').onclick = e => { const mk = e.target.closest('.mk'); const r = $('#plyTl').getBoundingClientRect(); const d = v.duration || 0; if (!d) return; v.currentTime = mk ? Math.max(0, +mk.dataset.t - 3) : d * (e.clientX - r.left) / r.width; };
  let drag = null;
  st.onpointerdown = e => { P.moved = false; if (P.z <= 1) return; drag = { x: e.clientX, y: e.clientY, px: P.px, py: P.py }; st.setPointerCapture(e.pointerId); };
  st.onpointermove = e => { if (!drag) return; if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 5) P.moved = true; P.px = drag.px + e.clientX - drag.x; P.py = drag.py + e.clientY - drag.y; clampPan(); applyT(); };
  st.onpointerup = st.onpointercancel = () => drag = null;
  window.addEventListener('resize', () => { clampPan(); applyT(); });
  $('#pPng').onclick = async () => {
    if (!v.videoWidth) return; const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
    const job = S.jobs.find(j => j.k === P.job); const b = await new Promise(r => c.toBlob(r, 'image/png'));
    download(`${safe(job ? job.matchName || job.fileName : 'partido')}_${fmtT(v.currentTime).replace(':', 'm')}s_${c.width}x${c.height}.png`, b);
  };
  $('#pCut').onclick = async () => {
    const job = S.jobs.find(j => j.k === P.job); if (!job) return; const pk = $('#plyPl').value;
    if (!pk) { toast('Elige el jugador al que pertenece el corte'); return; }
    const t = v.currentTime; v.pause();
    const c = { k: job.k + '|' + pk + '|m' + Math.round(t * 10), jobId: job.k, fp: job.fp, playerId: pk, start: Math.max(0, t - 10), end: t + 10, manual: true,
      events: [{ t, tEnd: t, type: 'Acción marcada manualmente', level: 'alta', n: 0, ball: 0, identity: 'manual', amb: 0, evidence: [] }], type: 'Acción marcada manualmente', level: 'alta', sig: 'manual', review: 'ok', status: 'queued' };
    try { await ensureProbe(job); S.clips.set(c.k, c); const st2 = { queue: [c.k], busy: false }; toast('Creando corte con la calidad original…'); await pumpExport(job, st2, true); }
    catch (e) { toast('No se pudo crear el corte: ' + e.message); return; }
    if (c.status === 'ok') { toast('Corte creado (' + fmtT(c.realStart) + '–' + fmtT(c.realEnd) + '). Está en Revisión rápida.'); drawMarks(); } else toast('Error al crear el corte: ' + (c.error || ''));
  };
  document.addEventListener('keydown', e => {
    if ($('#v-player').classList.contains('hide') || e.target.matches('input,select,textarea') || $('#modal').classList.contains('on')) return;
    if (e.key === ' ') { e.preventDefault(); v.paused ? v.play().catch(() => {}) : v.pause(); }
    else if (e.key === 'ArrowRight') v.currentTime = Math.min(v.duration || 0, v.currentTime + 5); else if (e.key === 'ArrowLeft') v.currentTime = Math.max(0, v.currentTime - 5);
    else if (e.key === '.') stepFrame(1); else if (e.key === ',') stepFrame(-1);
  });
}

/* ================= Descargas de Veo (guardadas dentro de la aplicación) ================= */
const DLS = { running: new Map() }; // k -> {pause:bool}
const isVeoDirect = l => /^https:\/\/([a-z0-9-]+\.)*veocdn\.com\/.+\.mp4(\?|$)/i.test(l);
async function opfs() { if (!navigator.storage || !navigator.storage.getDirectory) throw new Error('Este navegador no permite guardar vídeos dentro de la aplicación (OPFS).'); return navigator.storage.getDirectory(); }
async function opfsRemove(name) { try { const d = await opfs(); await d.removeEntry(name); } catch (e) {} }
async function opfsFile(name) { const d = await opfs(); const h = await d.getFileHandle(name); return h.getFile(); }
const fmtGB = b => b >= 1073741824 ? (b / 1073741824).toFixed(2) + ' GB' : (b / 1048576).toFixed(0) + ' MB';
// Lee la cabecera MP4 (moov) por partes para mostrar resolución, duración y códec antes de descargar
async function probeRemoteMeta(f) {
  const mp4 = MP4Box.createFile(); let info = null, err = null; mp4.onReady = i => info = i; mp4.onError = e => err = e;
  let pos = 0, guard = 0;
  while (!info && !err && pos < f.size && guard++ < 200) { const buf = await f.slice(pos, Math.min(f.size, pos + (2 << 20))).arrayBuffer(); buf.fileStart = pos; const n = mp4.appendBuffer(buf); pos = (typeof n === 'number' && n > pos) ? n : pos + buf.byteLength; }
  if (!info) throw new Error('No se pudo leer la estructura del MP4' + (err ? ': ' + err : ''));
  const v = info.videoTracks[0], a = info.audioTracks[0];
  return { width: v ? v.video.width : 0, height: v ? v.video.height : 0, codec: v ? v.codec : '', fps: v ? v.nb_samples / (v.duration / v.timescale) : 0, duration: info.duration / info.timescale, audio: a ? a.codec : null };
}
async function dlCheck() {
  const l = $('#dlLink').value.trim(); const box = $('#dlInfo');
  if (/^https:\/\/([a-z0-9-]+\.)*veo\.co\//i.test(l)) { box.innerHTML = '<p class="tag warn">Ese es el enlace del partido, no el del vídeo.</p><p class="muted small">Veo no permite que otras webs lo conviertan en el archivo. En Veo pulsa Descargar y, en las descargas del navegador, copia el enlace de la descarga (empieza por https://c.veocdn.com/).</p>'; return; }
  if (!isVeoDirect(l)) { box.innerHTML = '<p class="tag err">Pega un enlace directo de vídeo de Veo (https://c.veocdn.com/…/video.mp4).</p>'; return; }
  box.innerHTML = '<p class="muted">Comprobando el vídeo en Veo…</p>'; $('#dlCheck').disabled = true;
  try {
    const rf = await RemoteFile.open(l, 'veo.mp4'); const meta = await probeRemoteMeta(rf);
    let est = null; try { est = await navigator.storage.estimate(); } catch (e) {}
    const free = est ? est.quota - est.usage : null; const enough = free == null || free > rf.size * 1.05;
    box.innerHTML = `<div class="kpis">${[['Resolución', meta.width + '×' + meta.height], ['Duración', fmtT(meta.duration)], ['Tamaño', fmtGB(rf.size)], ['Fotogramas/s', meta.fps ? meta.fps.toFixed(0) : '—'], ['Vídeo', meta.codec], ['Audio', meta.audio || 'sin audio'], ['Espacio libre', free == null ? '—' : fmtGB(free)]].map(([a, v]) => `<div class="kpi"><b>${esc(v)}</b><span>${esc(a)}</span></div>`).join('')}</div>
      <p class="muted small">Veo ofrece este vídeo en una única calidad: se descarga tal cual, sin recomprimir.</p>
      <div class="row"><div><label for="dlName">Nombre del partido</label><input id="dlName" placeholder="Local - Visitante"></div><div style="flex:0 1 180px"><label for="dlDate">Fecha</label><input id="dlDate" type="date"></div>
      <button class="p" id="dlGo" style="flex:0 0 auto" ${enough ? '' : 'disabled'}>Descargar a la aplicación</button></div>
      ${enough ? '' : '<p class="tag err" style="margin-top:8px">No hay espacio suficiente en el navegador. Libera espacio en Sistema o borra un partido.</p>'}`;
    $('#dlGo').onclick = () => dlStart({ url: l, size: rf.size, meta, name: $('#dlName').value.trim(), date: $('#dlDate').value });
  } catch (e) { box.innerHTML = `<p class="tag err">${esc(e.message)}</p>`; }
  $('#dlCheck').disabled = false;
}
async function dlStart(o) {
  const rec = { k: 'dl-' + uid(), url: o.url, size: o.size, meta: o.meta, matchName: o.name || ('Partido Veo ' + new Date().toLocaleDateString('es-ES')), date: o.date || '', done: 0, status: 'downloading', file: 'veo_' + uid() + '.mp4', created: Date.now() };
  await DB.put('downloads', rec); $('#dlInfo').innerHTML = ''; $('#dlLink').value = ''; renderDownloads(); dlRun(rec);
}
async function dlRun(rec) {
  if (DLS.running.has(rec.k)) return; const ctl = { pause: false, cancel: false }; DLS.running.set(rec.k, ctl);
  rec.status = 'downloading'; rec.error = null; await DB.put('downloads', rec); renderDownloads();
  const rf = new RemoteFile(rec.url, rec.size, rec.file); const CH = 32 << 20, COMMIT = 512 << 20;
  try {
    const dir = await opfs(); const h = await dir.getFileHandle(rec.file, { create: true });
    // Reanudar desde lo ya guardado en disco
    const cur = await h.getFile(); rec.done = Math.min(cur.size, rec.size);
    let w = await h.createWritable({ keepExistingData: true }); await w.seek(rec.done);
    let sinceCommit = 0, t0 = performance.now(), b0 = rec.done; let next = null;
    const get = a => rf.slice(a, Math.min(rec.size, a + CH)).arrayBuffer();
    while (rec.done < rec.size) {
      if (ctl.pause || ctl.cancel) break;
      const cur = next || get(rec.done); const nextStart = Math.min(rec.size, rec.done + CH);
      next = nextStart < rec.size ? get(nextStart) : null; // una petición por delante
      const buf = await cur; await w.write(buf); rec.done += buf.byteLength; sinceCommit += buf.byteLength;
      if (sinceCommit >= COMMIT) { await w.close(); await DB.put('downloads', rec); w = await h.createWritable({ keepExistingData: true }); await w.seek(rec.done); sinceCommit = 0; }
      const el = (performance.now() - t0) / 1000; rec.speed = (rec.done - b0) / Math.max(0.5, el); dlProgress(rec);
    }
    await w.close();
    if (ctl.cancel) { await opfsRemove(rec.file); await DB.del('downloads', rec.k); DLS.running.delete(rec.k); renderDownloads(); toast('Descarga cancelada'); return; }
    if (ctl.pause) { rec.status = 'paused'; await DB.put('downloads', rec); DLS.running.delete(rec.k); renderDownloads(); return; }
    // Completada: verificar tamaño y crear el partido con el archivo guardado
    const file = await h.getFile(); if (file.size !== rec.size) throw new Error('El archivo descargado no tiene el tamaño esperado (' + file.size + ' de ' + rec.size + ' bytes)');
    const fp = await fingerprint(file);
    const job = { k: uid(), fp, fileName: rec.matchName + '.mp4', size: rec.size, source: 'veo', link: rec.url, opfs: rec.file, matchName: rec.matchName, date: rec.date, mode: 'smart', budgetMin: 20, teams: [], players: [], status: 'config', created: Date.now(), priority: 0 };
    S.jobs.push(job); S.files.set(job.k, file); await saveJob(job);
    rec.status = 'done'; rec.jobId = job.k; rec.finished = Date.now(); await DB.put('downloads', rec);
    await enforceMatchLimit(job); toast('Partido descargado y guardado en la aplicación: ya puedes configurarlo.', 6000);
  } catch (e) { rec.status = 'error'; rec.error = String(e.message || e); await DB.put('downloads', rec); }
  DLS.running.delete(rec.k); renderDownloads(); renderQueue();
}
function dlProgress(rec) {
  const row = document.querySelector(`[data-dl="${rec.k}"]`); if (!row) return;
  const pct = 100 * rec.done / rec.size; const eta = rec.speed ? (rec.size - rec.done) / rec.speed : 0;
  row.querySelector('.bar i').style.width = pct.toFixed(1) + '%';
  row.querySelector('.dlst').textContent = `${fmtGB(rec.done)} de ${fmtGB(rec.size)} · ${pct.toFixed(1)} % · ${rec.speed ? (rec.speed / 1048576).toFixed(1) + ' MB/s · quedan ' + fmtMin(eta * 1000) : ''}`;
}
async function renderDownloads() {
  const list = (await DB.all('downloads')).sort((a, b) => b.created - a.created); const el = $('#dlList');
  if (!list.length) { el.innerHTML = '<p class="muted">Todavía no hay descargas.</p>'; return; }
  const lab = { downloading: ['Descargando', 'warn'], paused: ['En pausa', ''], done: ['Guardado en la aplicación', 'ok'], error: ['Error', 'err'] };
  el.innerHTML = list.map(d => { const [l, c] = lab[d.status] || [d.status, '']; const running = DLS.running.has(d.k);
    return `<div class="job" data-dl="${d.k}"><div><h3>${esc(d.matchName)}</h3><div class="muted small">${d.meta ? esc(d.meta.width + '×' + d.meta.height + ' · ' + fmtT(d.meta.duration)) + ' · ' : ''}${fmtGB(d.size)}</div>
      <div class="bar" style="margin:8px 0"><i style="width:${(100 * d.done / d.size).toFixed(1)}%"></i></div>
      <span class="tag ${c}">${esc(running ? 'Descargando' : l)}</span> <span class="small muted dlst">${fmtGB(d.done)} de ${fmtGB(d.size)}</span>${d.error ? ` <span class="small" style="color:var(--red)">${esc(d.error)}</span>` : ''}</div>
      <div class="acts">${running ? `<button data-dla="pause" data-k="${d.k}">Pausar</button>` : ''}${!running && d.status !== 'done' ? `<button data-dla="resume" data-k="${d.k}" class="p">Reanudar</button>` : ''}${d.status === 'done' && d.jobId ? `<button data-dla="cfg" data-k="${d.k}" class="p">Configurar análisis</button>` : ''}${d.status !== 'done' ? `<button data-dla="cancel" data-k="${d.k}" class="d">Cancelar</button>` : ''}</div></div>`; }).join('');
}
function bindDownloads() {
  $('#dlCheck').onclick = dlCheck;
  $('#dlList').onclick = async e => {
    const b = e.target.closest('[data-dla]'); if (!b) return; const rec = await DB.get('downloads', b.dataset.k); if (!rec) return; const ctl = DLS.running.get(rec.k);
    if (b.dataset.dla === 'pause' && ctl) ctl.pause = true;
    if (b.dataset.dla === 'resume') dlRun(rec);
    if (b.dataset.dla === 'cancel') { if (ctl) ctl.cancel = true; else { await opfsRemove(rec.file); await DB.del('downloads', rec.k); renderDownloads(); } }
    if (b.dataset.dla === 'cfg') { const job = S.jobs.find(j => j.k === rec.jobId); if (job) openConfig(job); else toast('Ese partido ya no está (se borró por el límite de 2 partidos).'); }
  };
}

/* ================= Eventos de la interfaz ================= */
function bind() {
  bindPlayer(); bindDownloads();
  $('#nav').onclick = e => { const b = e.target.closest('button'); if (b) show(b.dataset.v); };
  const SRC_HELP = {
    file: 'Sube el archivo de vídeo del partido (MP4 o MOV) que tengas en tu dispositivo, por ejemplo el descargado de la cámara Veo. Es la vía que permite reproducir, analizar y cortar con la calidad original.',
    youtube: 'Pega el enlace de YouTube y guárdalo con el partido. Aviso: este artefacto no puede reproducir ni analizar vídeos desde un enlace (el navegador bloquea el contenido de otras webs). Para analizarlo, añade después el archivo: si el vídeo es de tu canal, descárgalo desde YouTube Studio (Contenido → menú ⋮ → Descargar); si es de un club, pídele el archivo original.',
    veo: 'Pega el enlace directo del vídeo de Veo (empieza por https://c.veocdn.com/ y termina en .mp4; lo obtienes en Veo → Descargar → copiar el enlace de la descarga). Con ese enlace la versión web analiza y corta el partido en su calidad original leyéndolo por partes, sin descargarlo entero. Si pegas el enlace normal del partido (app.veo.co/matches/…), se guarda como referencia y tendrás que añadir el archivo o el enlace directo. Dentro de Claude el navegador bloquea los enlaces: usa la versión web.'
  };
  const PH = { youtube: 'https://www.youtube.com/watch?v=…', veo: 'https://c.veocdn.com/…/video.mp4  o  https://app.veo.co/matches/…' };
  S.src = 'file';
  const setSrc = v => {
    S.src = v; for (const b of $$('#srcSeg button')) b.setAttribute('aria-pressed', b.dataset.src === v ? 'true' : 'false');
    const isLink = v !== 'file'; $('#linkBox').classList.toggle('hide', !isLink); $('#linkOnly').classList.toggle('hide', !isLink);
    $('#addBtn').textContent = isLink ? 'Guardar enlace y subir el archivo ahora' : 'Subir archivo del partido'; $('#addBtn').classList.toggle('p', !isLink);
    $('#linkOnly').textContent = v === 'veo' ? 'Cargar partido desde el enlace' : 'Guardar enlace';
    $('#srcLinkLab').textContent = v === 'veo' ? 'Enlace de Veo (directo del vídeo o del partido)' : 'Enlace del vídeo de YouTube'; $('#srcLink').placeholder = PH[v] || '';
    $('#srcHelp').textContent = SRC_HELP[v];
  };
  setSrc('file');
  $('#srcSeg').onclick = e => { const b = e.target.closest('button'); if (b) setSrc(b.dataset.src); };
  const linkOf = () => {
    if (S.src === 'file') return { ok: true, link: '' };
    const l = $('#srcLink').value.trim(); if (!l) { toast('Pega el enlace de ' + (S.src === 'veo' ? 'Veo' : 'YouTube')); return { ok: false }; }
    const kind = /^https:\/\/([a-z0-9-]+\.)*(veo\.co|veocdn\.com)(\/|$)/i.test(l) ? 'veo' : /^https:\/\/((www|m)\.)?(youtube\.com\/(watch|live|shorts)|youtu\.be\/)/i.test(l) ? 'youtube' : null;
    if (!kind) { toast('Ese enlace no es de ' + (S.src === 'veo' ? 'Veo (veo.co)' : 'YouTube')); return { ok: false }; }
    if (kind !== S.src) setSrc(kind);
    return { ok: true, link: l };
  };
  $('#addBtn').onclick = () => { if (linkOf().ok) $('#fileIn').click(); };
  const isDirectVeo = l => /^https:\/\/([a-z0-9-]+\.)*veocdn\.com\/.+\.mp4(\?|$)/i.test(l);
  $('#linkOnly').onclick = async () => {
    const L = linkOf(); if (!L.ok) return;
    if (S.src === 'veo' && isDirectVeo(L.link)) {
      $('#linkOnly').disabled = true; toast('Conectando con el vídeo de Veo…');
      try {
        const rf = await RemoteFile.open(L.link, 'veo_' + (L.link.split('/')[3] || 'partido').slice(0, 8) + '.mp4');
        const fp = await fingerprint(rf);
        const dup = S.jobs.find(j => j.fp === fp);
        if (dup) { S.files.set(dup.k, rf); dup.remoteUrl = L.link; if (['needs-file', 'link-only'].includes(dup.status)) dup.status = dup.players.length ? 'queued' : 'config'; await saveJob(dup); renderQueue(); toast('Ese partido ya estaba: se ha vinculado al enlace.'); }
        else {
          const job = { k: uid(), fp, fileName: rf.name, size: rf.size, source: 'veo', link: L.link, remoteUrl: L.link, matchName: 'Partido Veo ' + new Date().toLocaleDateString('es-ES'), date: '', mode: 'smart', budgetMin: 20, teams: [], players: [], status: 'config', created: Date.now(), priority: 0 };
          S.jobs.push(job); S.files.set(job.k, rf); await saveJob(job); await enforceMatchLimit(job); renderQueue(); openConfig(job);
        }
        $('#srcLink').value = '';
      } catch (e) { toast(e.message, 9000); }
      $('#linkOnly').disabled = false; return;
    }
    const job = { k: uid(), fp: null, fileName: '', size: 0, source: S.src, link: L.link, matchName: 'Partido ' + new Date().toLocaleDateString('es-ES'), date: '', mode: 'smart', budgetMin: 20, teams: [], players: [], status: 'link-only', created: Date.now(), priority: 0 };
    S.jobs.push(job); await saveJob(job); $('#srcLink').value = ''; await enforceMatchLimit(job); renderQueue(); toast('Enlace guardado. Añade el archivo cuando lo tengas.');
  };
  $('#fileIn').onchange = async e => {
    const files = [...e.target.files]; e.target.value = ''; const L = linkOf(); if (!L.ok) return;
    for (const f of files) {
      const fp = await fingerprint(f);
      const dup = S.jobs.find(j => j.fp === fp && j.status !== 'done');
      if (dup) { S.files.set(dup.k, f); if (dup.status === 'needs-file') dup.status = dup.prevStatus || 'queued'; if (L.link) { dup.link = L.link; dup.source = S.src; } toast('Ese vídeo ya estaba en la cola: se ha vinculado de nuevo.'); await saveJob(dup); continue; }
      const prev = S.jobs.find(j => j.fp === fp);
      const job = { k: uid(), fp, fileName: f.name, size: f.size, source: S.src, link: L.link, matchName: prev ? prev.matchName : f.name.replace(/\.[^.]+$/, ''), date: prev ? prev.date : '', mode: 'smart', budgetMin: 20, teams: prev ? prev.teams : [], players: [], status: 'config', created: Date.now(), priority: 0 };
      S.jobs.push(job); S.files.set(job.k, f); await saveJob(job); await enforceMatchLimit(job);
      if (prev && S.jobs.includes(prev)) toast('Este partido ya se analizó antes: se reutilizará la caché.');
    }
    $('#srcLink').value = '';
    renderQueue(); if (files.length === 1) openConfig(S.jobs[S.jobs.length - 1]);
  };
  $('#jobs').onclick = async e => {
    const b = e.target.closest('button'); if (!b) return; const job = S.jobs.find(j => j.k === b.dataset.k); if (!job) return;
    if (b.dataset.a === 'cfg') openConfig(job);
    if (b.dataset.a === 'del') { const ok = await modal('Quitar partido', 'Se quitará de la cola. El vídeo original no se toca y la caché de análisis se conserva (puedes borrarla en Sistema).', [{ label: 'Cancelar', v: false }, { label: 'Quitar', v: true, cls: 'd' }]); if (ok) { S.jobs = S.jobs.filter(j => j !== job); await DB.del('jobs', job.k); renderQueue(); } }
    if (b.dataset.a === 'retry') { job.status = 'queued'; await saveJob(job); renderQueue(); }
    if (b.dataset.a === 'up') { job.priority = Math.min(...S.jobs.map(j => j.priority || 0)) - 1; await saveJob(job); renderQueue(); }
    if (b.dataset.a === 'refile') { const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'video/mp4,video/quicktime,.mp4,.mov,.m4v'; inp.onchange = async () => { const f = inp.files[0]; if (!f) return; const fp = await fingerprint(f); if (job.fp && fp !== job.fp) { toast('No es el mismo archivo de vídeo'); return; } const fresh = !job.fp; if (fresh) { job.fp = fp; job.fileName = f.name; job.size = f.size; if (/^Partido \d/.test(job.matchName)) job.matchName = f.name.replace(/\.[^.]+$/, ''); } S.files.set(job.k, f); job.status = fresh ? 'config' : 'queued'; await saveJob(job); renderQueue(); if (fresh) openConfig(job); else toast('Vídeo vinculado: se continuará desde el último punto guardado.'); }; inp.click(); }
  };
  $('#runQueue').onclick = () => runQueue();
  $('#pauseQueue').onclick = () => { S.pauseQ = true; worker().postMessage({ cmd: 'cancel' }); toast('Se detendrá en el próximo punto de recuperación'); renderQueue(); };
  $('#livePause').onclick = () => { if (!S.livePaused) { worker().postMessage({ cmd: 'pause' }); S.livePaused = true; $('#livePause').textContent = 'Continuar'; } else { worker().postMessage({ cmd: 'resume' }); S.livePaused = false; $('#livePause').textContent = 'Pausar'; } };
  $('#liveCancel').onclick = async () => { const ok = await modal('Cancelar análisis', 'El progreso guardado se conserva y podrás reanudarlo más tarde.', [{ label: 'Seguir analizando', v: false }, { label: 'Cancelar', v: true, cls: 'd' }]); if (ok) { S.pauseQ = true; worker().postMessage({ cmd: 'cancel' }); } };
  $('#cfgBack').onclick = () => show('queue');
  for (const id of ['cfgName', 'cfgDate', 'cfgMode', 'cfgBudget']) $('#' + id).onchange = () => { const j = S.cfgJob; j.matchName = $('#cfgName').value; j.date = $('#cfgDate').value; j.mode = $('#cfgMode').value; j.budgetMin = Math.max(5, +$('#cfgBudget').value || 20); saveJob(j); if (id === 'cfgMode' && j.teams.length) updateEstimate(); };
  $('#teamsSave').onclick = saveTeams;
  $('#rosterBtn').onclick = () => $('#rosterIn').click();
  $('#rosterIn').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importRoster(f); };
  $('#plName').oninput = () => { const r = (S.roster || []).find(p => p.name.toLowerCase() === $('#plName').value.trim().toLowerCase()); if (r) { if (r.dorsal) $('#plDorsal').value = r.dorsal; if (r.position) $('#plPos').value = r.position; } };
  $('#plAdd').onclick = () => { const j = S.cfgJob; const name = $('#plName').value.trim(), d = $('#plDorsal').value.trim(); if (!name || !/^\d{1,2}$/.test(d) || $('#plTeam').value === '') { toast('Indica nombre, equipo y dorsal (1-2 cifras)'); return; } const mn = v => { v = String(v).trim().replace(',', '.'); return v === '' || isNaN(+v) ? null : Math.max(0, +v * 60); };
    j.players.push({ id: uid(), name, team: +$('#plTeam').value, dorsal: d, position: $('#plPos').value, tIn: mn($('#plIn').value), tOut: mn($('#plOut').value) }); $('#plIn').value = ''; $('#plOut').value = ''; DB.put('roster', Object.assign({ club: '' }, (S.roster || []).find(p => p.k === name.toLowerCase()) || {}, { k: name.toLowerCase(), name, dorsal: d, position: $('#plPos').value })).then(renderRoster); $('#plName').value = ''; $('#plDorsal').value = ''; saveJob(j); renderPlayers(); };
  $('#plList').onclick = e => { const b = e.target.closest('[data-rm]'); if (!b) return; S.cfgJob.players = S.cfgJob.players.filter(p => p.id !== b.dataset.rm); saveJob(S.cfgJob); renderPlayers(); };
  $('#cfgQueue').onclick = async () => { const j = S.cfgJob; j.status = 'queued'; await saveJob(j); show('queue'); toast('Partido en cola'); };
  // Revisión
  $('#rvJob').onchange = () => { S.review.i = -1; renderReviewSelectors(); };
  $('#rvPlayer').onchange = $('#rvFilter').onchange = () => { S.review.i = -1; buildReviewList(); };
  $('#rvSpeed').onchange = () => $('#rvVideo').playbackRate = +$('#rvSpeed').value;
  $('#rvList').onclick = e => { const it = e.target.closest('.ci'); if (it) playClip(+it.dataset.i); };
  $('#rvPrev').onclick = () => playClip(S.review.i - 1); $('#rvNext').onclick = () => playClip(S.review.i + 1);
  $('#rvOk').onclick = () => setReview('ok'); $('#rvNo').onclick = () => setReview('no'); $('#rvFav').onclick = () => setReview('fav'); $('#rvEdit').onclick = editClip;
  $('#rvDl').onclick = () => { const c = S.review.list[S.review.i]; if (!c) return; const job = S.jobs.find(j => j.k === c.jobId), pl = job.players.find(p => p.id === c.playerId); download(clipName(job, pl, c, S.review.i), c.blob); };
  $('#rvEnh').onclick = async () => {
    const c = S.review.list[S.review.i]; if (!c) return;
    const v = await modal('Mejora visual del clip', `<p class="muted">Crea una copia del clip con reducción de ruido, nitidez, contraste y color ajustados. No añade resolución ni detalle real ni usa IA generativa: los dorsales y jugadores no se modifican. El clip original se conserva.</p>
      <label for="enP">Intensidad</label><select id="enP"><option value="suave">Suave (recomendada)</option><option value="media">Media</option></select>`, [{ label: 'Cancelar', v: null }, { label: 'Crear copia mejorada', v: 'ok', cls: 'p' }]);
    if (!v) return; const preset = $('#enP').value; const btn = $('#rvEnh'); btn.disabled = true;
    try { const r = await enhanceClip(c, preset, x => btn.textContent = 'Mejorando… ' + Math.round(x * 100) + ' %'); c.enhanced = r.blob; c.enhancedInfo = { preset, bitrate: r.bitrate, at: Date.now() }; await DB.put('clips', c); toast('Copia mejorada lista (' + (r.blob.size / 1048576).toFixed(1) + ' MB). Se reproduce ahora; el original sigue guardado.'); const vid = $('#rvVideo'); if (vid._u) URL.revokeObjectURL(vid._u); vid._u = URL.createObjectURL(r.blob); vid.src = vid._u; vid.play().catch(() => {}); }
    catch (e) { toast('No se pudo mejorar el clip: ' + e.message, 7000); }
    btn.disabled = false; btn.textContent = 'Mejora visual'; updEnhBtns();
  };
  $('#rvDlE').onclick = () => { const c = S.review.list[S.review.i]; if (!c || !c.enhanced) return; const job = S.jobs.find(j => j.k === c.jobId), pl = job.players.find(p => p.id === c.playerId); download(clipName(job, pl, c, S.review.i).replace(/\.mp4$/, '_mejorado.mp4'), c.enhanced); };
  $('#rvReel').onclick = async () => {
    const job = S.jobs.find(j => j.k === $('#rvJob').value); const pk = $('#rvPlayer').value; if (!job) return;
    if (!pk) { toast('Elige un jugador para su vídeo resumen'); return; } const pl = job.players.find(p => p.id === pk);
    const v = await modal('Vídeo resumen · ' + pl.name, `<label for="rsScope">Partidos</label><select id="rsScope"><option value="one">Solo este partido</option><option value="all">Todos los partidos guardados de este jugador (mismo nombre y dorsal)</option></select>
      <label for="rsInc" style="margin-top:10px">Clips</label><select id="rsInc"><option value="ok">Solo aprobados</option><option value="okauto">Aprobados y automáticos fiables</option><option value="all">Todos menos descartados</option></select>
      <label class="small" style="display:flex;gap:8px;align-items:center;margin-top:10px"><input type="checkbox" id="rsEnh" style="width:auto;min-height:0"> Usar la copia con mejora visual cuando exista</label>
      <p class="muted small">Se crea un único MP4 en orden cronológico. Con clips de un solo partido se copian los datos originales (misma calidad, sin recomprimir). Con varios partidos se recodifica una vez a alta tasa de bits, sin reducir la resolución.</p>`, [{ label: 'Cancelar', v: null }, { label: 'Crear resumen', v: 'ok', cls: 'p' }]);
    if (!v) return; const scope = $('#rsScope').value, inc = $('#rsInc').value, useEnh = $('#rsEnh').checked;
    const same = S.jobs.filter(j => scope === 'one' ? j.k === job.k : true).flatMap(j => j.players.filter(p => scope === 'one' ? p.id === pk : (p.name === pl.name && String(p.dorsal) === String(pl.dorsal))).map(p => [j, p]));
    const list = []; for (const [j, p] of same) for (const c of [...S.clips.values()].filter(c => c.jobId === j.k && c.playerId === p.id && c.status === 'ok' && c.review !== 'no').sort((a, b) => a.start - b.start)) if (inc === 'all' || c.review === 'ok' || (inc === 'okauto' && c.level === 'alta')) list.push(useEnh && c.enhanced ? Object.assign({}, c, { blob: c.enhanced }) : c);
    if (!list.length) { toast('No hay clips con ese criterio (aprueba algunos con la tecla A)'); return; }
    const btn = $('#rvReel'); btn.disabled = true;
    const sameJob = list.every(c => c.jobId === list[0].jobId) && !useEnh; const srcJob = S.jobs.find(j => j.k === list[0].jobId);
    try { const prog = x => btn.textContent = 'Creando… ' + Math.round(x * 100) + ' %'; const r = sameJob && srcJob && S.files.has(srcJob.k) ? await buildReelCopy(srcJob, list, prog) : await buildReel(list, prog); toast('Resumen listo: ' + list.length + ' clips · ' + fmtT(r.duration) + ' · ' + r.W + '×' + r.H + (r.copy ? ' · calidad original sin recomprimir' : ' · recodificado a alta calidad (clips de varios partidos)') + (r.audio ? '' : ' · sin audio (los clips no comparten el mismo formato de audio)'), 7000);
      const vid = $('#rvVideo'); if (vid._u) URL.revokeObjectURL(vid._u); vid._u = URL.createObjectURL(r.blob); vid.src = vid._u; vid.play().catch(() => {});
      await download(`Resumen_${safe(pl.name)}_${safe(scope === 'one' ? (job.matchName || job.fileName) : 'varios_partidos')}.mp4`, r.blob); }
    catch (e) { toast('No se pudo crear el resumen: ' + e.message, 7000); }
    btn.disabled = false; btn.textContent = 'Vídeo resumen';
  };
  $('#rvZip').onclick = () => { const job = S.jobs.find(j => j.k === $('#rvJob').value); if (job) zipPlayer(job, $('#rvPlayer').value || null); };
  $('#rvVideo').onended = () => { if ($('#rvAuto').checked) playClip(S.review.i + 1); };
  document.addEventListener('keydown', e => {
    if ($('#v-review').classList.contains('hide') || e.target.matches('input,select,textarea') || $('#modal').classList.contains('on')) return;
    const k = e.key.toLowerCase();
    if (k === 'a') setReview('ok'); else if (k === 'd') setReview('no'); else if (k === 'f') setReview('fav'); else if (k === 'e') editClip();
    else if (k === ' ') { e.preventDefault(); const v = $('#rvVideo'); v.paused ? v.play() : v.pause(); }
    else if (e.key === 'ArrowRight') playClip(S.review.i + 1); else if (e.key === 'ArrowLeft') playClip(S.review.i - 1);
  });
  // Informes
  $('#rpJob').onchange = renderReports;
  $('#rpBody').onclick = async e => { const job = S.jobs.find(j => j.k === $('#rpJob').value); if (!job) return; const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.zip) zipPlayer(job, b.dataset.zip); if (b.dataset.csv) download(`${safe(job.players.find(p => p.id === b.dataset.csv).name)}_${safe(job.matchName)}.csv`, toCsv(reportRows(job, b.dataset.csv))); if (b.dataset.manual) manualSelect(job, b.dataset.manual);
    if (b.dataset.mins) { const pl = job.players.find(p => p.id === b.dataset.mins); const v = await modal('Minutos en el campo · ' + pl.name, `<p class="muted small">Minutos del vídeo. Déjalo vacío si estuvo desde el inicio o hasta el final.</p><div class="row"><div><label for="mIn">Entra (min)</label><input id="mIn" inputmode="decimal" value="${pl.tIn != null ? Math.round(pl.tIn / 6) / 10 : ''}"></div><div><label for="mOut">Sale (min)</label><input id="mOut" inputmode="decimal" value="${pl.tOut != null ? Math.round(pl.tOut / 6) / 10 : ''}"></div></div>`, [{ label: 'Cancelar', v: null }, { label: 'Guardar y recalcular', v: 'ok', cls: 'p' }]);
      if (v) { const mn = x => { x = String(x).trim().replace(',', '.'); return x === '' || isNaN(+x) ? null : Math.max(0, +x * 60); }; pl.tIn = mn($('#mIn').value); pl.tOut = mn($('#mOut').value); await saveJob(job); await recomputePlayer(job, pl); renderReports(); toast('Minutos guardados: solo se ha recalculado este jugador.'); } } };
  $('#rpCsv').onclick = () => { const job = S.jobs.find(j => j.k === $('#rpJob').value); if (job) download(`informe_${safe(job.matchName || job.fileName)}.csv`, toCsv(reportRows(job))); };
  $('#rpJson').onclick = () => { const job = S.jobs.find(j => j.k === $('#rpJob').value); if (!job) return; download(`informe_${safe(job.matchName || job.fileName)}.json`, JSON.stringify({ partido: job.matchName, fecha: job.date, archivo: job.fileName, motor: ENGINE_VERSION, cobertura: job.coverage, acciones: reportRows(job) }, null, 2)); };
  // Sistema
  $('#stRefresh').onclick = renderStorage;
  $('#bnRun').onclick = runBench;
  $('#learnReset').onclick = async () => { const ok = await modal('Restaurar valores originales', 'Se borra lo aprendido de tus revisiones y se vuelve a los umbrales iniciales.', [{ label: 'Cancelar', v: false }, { label: 'Restaurar', v: true, cls: 'd' }]); if (!ok) return; S.learn = { k: 'learn', reviews: [], identity: 0, retype: 0 }; LEARN = Object.assign({}, LEARN_DEF); await DB.put('stats', S.learn); renderLearn(); toast('Valores originales restaurados'); };
  $('#stClearCache').onclick = async () => { const ok = await modal('Borrar caché de análisis', 'Se borrarán las detecciones, trayectorias y dorsales guardados. No se puede deshacer: volver a analizar un partido llevará el tiempo completo. Los clips y los vídeos originales no se tocan.', [{ label: 'Cancelar', v: false }, { label: 'Borrar', v: true, cls: 'd' }]); if (!ok) return; await DB.tx('analysis', 'readwrite', s => s.clear()); await DB.tx('blocks', 'readwrite', s => s.clear()); S.analysis.clear(); renderStorage(); };
  $('#stClearClips').onclick = async () => { const ok = await modal('Borrar clips guardados', 'Se borrarán los clips guardados en este navegador (los ya descargados a tu dispositivo no se ven afectados).', [{ label: 'Cancelar', v: false }, { label: 'Borrar', v: true, cls: 'd' }]); if (!ok) return; await DB.tx('clips', 'readwrite', s => s.clear()); S.clips.clear(); renderStorage(); };
  $('#storeInfo').onclick = async e => { const b = e.target.closest('[data-delan]'); if (!b) return; const ok = await modal('Borrar análisis', 'Estos datos no se pueden recuperar sin volver a analizar el partido.', [{ label: 'Cancelar', v: false }, { label: 'Borrar', v: true, cls: 'd' }]); if (!ok) return; await DB.del('analysis', b.dataset.delan); await DB.delRange('blocks', b.dataset.delan + '|'); S.analysis.delete(b.dataset.delan); renderStorage(); };
  $('#benchBtn').onclick = async () => { $('#benchOut').textContent = 'Midiendo (YOLOX-Nano y YOLOX-S en WebGPU y WebAssembly)…'; try { const r = await wCall({ cmd: 'init', reqId: uid(), models: ['nano', 's'] }, 'init'); S.engineReport = r.report; $('#benchOut').textContent = 'Medido: ' + Object.entries(r.report.providers).map(([k, v]) => k + ' = ' + (typeof v === 'number' ? v + ' ms/inferencia' : v)).join(' · ') + '. Seleccionado: ' + Object.entries(r.report.models).map(([k, v]) => k + '→' + v.provider).join(', ') + '.'; } catch (e) { $('#benchOut').textContent = 'Error: ' + e.message; } };
}

/* ================= Arranque y recuperación ================= */
(async () => {
  bind(); await DB.open(); await loadLearn();
  S.jobs = (await DB.all('jobs')).map(j => Object.assign(j, { meta: null }));
  for (const c of await DB.all('clips')) S.clips.set(c.k, c);
  for (const j of S.jobs) if (j.remoteUrl && j.size) S.files.set(j.k, new RemoteFile(j.remoteUrl, j.size, j.fileName));
  for (const j of S.jobs) if (j.opfs) { try { S.files.set(j.k, await opfsFile(j.opfs)); } catch (e) {} }
  for (const j of S.jobs) if (!S.files.has(j.k) && ['running', 'queued', 'paused', 'config'].includes(j.status)) { j.prevStatus = j.status === 'running' ? 'queued' : j.status; if (j.status !== 'config') j.status = 'needs-file'; }
  for (const j of S.jobs) if (S.files.has(j.k) && j.status === 'running') j.status = 'queued';
  for (const d of await DB.all('downloads')) if (d.status === 'downloading') { d.status = 'paused'; await DB.put('downloads', d); }
  renderQueue(); renderCompat();
  // Precarga en segundo plano del modelo de detección para que esté listo al configurar el primer partido
  setTimeout(() => { if (!S.running) wCall({ cmd: 'init', reqId: uid(), models: ['nano'], cpuOnly: true }, 'init').then(r => { S.engineReport = r.report; }).catch(() => {}); }, 1200);
  if (S.jobs.some(j => j.status === 'needs-file')) toast('Hay trabajos interrumpidos: vuelve a seleccionar sus vídeos para continuar desde el último punto guardado.', 7000);
  window.__app = { kitLab, suggestTeams, buildReelCopy, zipPlayer, buildReel, addEditLists, enhanceClip, dlStart, probeRemoteMeta, ocrDebug: (d, w, h) => ocrCore(d, w, h, true), recomputePlayer, S, wCall, ensureProbe, kmeans, loadAnalysis, link, detectEvents, exportClip, qc, runQueue, processJob, fingerprint, saveJob, makeZip, isolateDigits };
})();
}
