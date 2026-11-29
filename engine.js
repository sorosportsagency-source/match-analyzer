/* SOROSPORTS AI Match Analyzer · Fast Intelligence Engine (worker)
   Decodificación WebCodecs + detección YOLOX (ONNX Runtime Web: WebGPU / WASM)
   + seguimiento de tracklets + balón por regiones a resolución original + peticiones de OCR. */
'use strict';
const BASE = self.location.href.replace(/[^/]*$/, '');
importScripts(BASE + 'vendor/ort.webgpu.min.js', BASE + 'vendor/mp4box.all.min.js', BASE + 'remote.js');
ort.env.wasm.wasmPaths = BASE + 'vendor/';
// Varios hilos solo si la página está aislada (versión web con coi-serviceworker); dentro de Claude, un hilo.
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, ((self.navigator && navigator.hardwareConcurrency) || 2) - 1)) : 1;

const ENGINE_VERSION = 'v4-1.0.0';
const MODELS = {
  nano: { parts: ['models/yolox_nano.wasm'], fp16: ['models/yolox_nano_fp16.wasm'], size: 416, name: 'YOLOX-Nano (COCO, Apache-2.0)' },
  s: { parts: ['models/yolox_s.part0.wasm', 'models/yolox_s.part1.wasm'], fp16: ['models/yolox_s_fp16.wasm'], size: 640, name: 'YOLOX-S (COCO, Apache-2.0)' }
};
const REC = { parts: ['models/ppocr_rec.wasm'], name: 'PP-OCRv3 reconocimiento de texto (Apache-2.0)' };
const REC_DIG = { 0: [26, 5742], 1: [93, 5739], 2: [25, 5878], 3: [94, 5740], 4: [632, 6118], 5: [631, 6117], 6: [933, 5879], 7: [29, 5743], 8: [27, 5825], 9: [1109, 5741] };
const MODES = {
  fast:      { fps: 4, global: 'nano', roi: 'nano', roiMax: 1, ocrPerSample: 2, minFps: 3 },
  smart:     { fps: 6, global: 'nano', roi: 's',    roiMax: 2, ocrPerSample: 3, minFps: 4 },
  precision: { fps: 8, global: 's',    roi: 's',    roiMax: 4, ocrPerSample: 4, minFps: 6 }
};

let file = null, V = null, A = null, vcfg = null, meta = null;
const sessions = {}; let ep = null; const bench = {};
let cancelled = false, paused = false, pauseWake = null;
let ocrReplies = new Map();

const post = (m, t) => self.postMessage(m, t || []);
const log = (msg) => post({ type: 'log', msg });

/* ---------------- Modelos ----------------
   Carga rápida: los modelos se guardan en la caché del navegador tras la primera descarga (las siguientes cargas son
   locales), las partes se descargan en paralelo, solo se carga el modelo que hace falta y la prueba de rendimiento es corta. */
const CACHE_NAME = 'sorosports-models-v1';
// Caché persistente de modelos: Cache Storage y, si el navegador no la permite en esta vista, IndexedDB.
let idbP = null;
function idb() { if (!idbP) idbP = new Promise(res => { try { const q = indexedDB.open('sorosports-models', 1); q.onupgradeneeded = () => q.result.createObjectStore('f'); q.onsuccess = () => res(q.result); q.onerror = () => res(null); } catch (e) { res(null); } }); return idbP; }
const idbGet = async k => { const d = await idb(); if (!d) return null; return new Promise(res => { try { const r = d.transaction('f').objectStore('f').get(k); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); } catch (e) { res(null); } }); };
const idbPut = async (k, v) => { const d = await idb(); if (!d) return; return new Promise(res => { try { const t = d.transaction('f', 'readwrite'); t.objectStore('f').put(v, k); t.oncomplete = res; t.onerror = res; } catch (e) { res(); } }); };
async function cachedBytes(p) {
  const url = BASE + p; const key = CACHE_NAME + '|' + p; let c = null;
  try { c = await caches.open(CACHE_NAME); const hit = await c.match(url); if (hit) return new Uint8Array(await hit.arrayBuffer()); } catch (e) { c = null; }
  if (!c) { const v = await idbGet(key); if (v) return new Uint8Array(v); }
  post({ type: 'loadProgress', file: p, state: 'descargando' });
  const r = await fetch(url); if (!r.ok) throw new Error('No se pudo cargar ' + p + ' (' + r.status + ')');
  const buf = await r.arrayBuffer();
  if (c) { try { await c.put(url, new Response(buf.slice(0), { headers: { 'content-type': 'application/octet-stream' } })); } catch (e) { await idbPut(key, buf.slice(0)); } }
  else await idbPut(key, buf.slice(0));
  return new Uint8Array(buf);
}
async function loadParts(parts) {
  const bufs = await Promise.all(parts.map(cachedBytes));
  if (bufs.length === 1) return bufs[0];
  const out = new Uint8Array(bufs.reduce((x, y) => x + y.length, 0)); let o = 0; for (const q of bufs) { out.set(q, o); o += q.length; } return out;
}
async function makeSession(bytes, provider) {
  return ort.InferenceSession.create(bytes, { executionProviders: [provider], graphOptimizationLevel: 'all' });
}
async function timeSession(sess, S) {
  const x = new ort.Tensor('float32', new Float32Array(3 * S * S).fill(114), [1, 3, S, S]);
  disposeOut(await sess.run({ images: x })); // calentamiento
  const t0 = performance.now(); const N = 2;
  for (let i = 0; i < N; i++) disposeOut(await sess.run({ images: x }));
  return (performance.now() - t0) / N;
}
function disposeOut(r) { for (const k in r) { try { r[k].dispose && r[k].dispose(); } catch (e) {} } }

let wasmReady = null;
async function ensureWasmBinary() {
  // El binario de ONNX Runtime se sirve en dos partes (límite de tamaño por archivo) y se reensambla aquí.
  if (!wasmReady) wasmReady = loadParts(['vendor/ort-jsep.part0.wasm', 'vendor/ort-jsep.part1.wasm']).then(b => { ort.env.wasm.wasmBinary = b.buffer; });
  return wasmReady;
}
let adapterP = null; const loading = {}; const gpuTried = {};
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg || 'tiempo agotado')), ms))]);
const stage = msg => post({ type: 'stage', msg });
// opts.cpuOnly: carga rápida y segura en el procesador (detección de equipaciones). La tarjeta gráfica se prueba
// después, al empezar el análisis, siempre con límite de tiempo: si se cuelga o tarda, se sigue con el procesador.
async function init(need, opts) {
  opts = opts || {};
  stage('Preparando el motor de IA…'); await withTimeout(ensureWasmBinary(), 120000, 'La descarga del motor de IA no termina. Revisa la conexión y vuelve a intentarlo.');
  let adapter = null;
  if (!opts.cpuOnly) {
    if (!adapterP) adapterP = withTimeout((async () => { try { return self.navigator && navigator.gpu ? await navigator.gpu.requestAdapter() : null; } catch (e) { return null; } })(), 4000).catch(() => null);
    adapter = await adapterP;
  }
  if (!ep) ep = { providers: {}, models: {} };
  if (!opts.cpuOnly) ep.webgpu = !!adapter; ep.threads = ort.env.wasm.numThreads;
  for (const key of need) {
    if (sessions[key] && (opts.cpuOnly || !adapter || gpuTried[key])) continue;
    if (!loading[key]) loading[key] = loadOne(key, adapter).finally(() => { delete loading[key]; });
    await loading[key];
  }
  return ep;
}
async function loadOne(key, adapter) {
  const S = MODELS[key].size; let best = sessions[key] ? { sess: sessions[key], ms: bench[key], prov: ep.models[key] ? ep.models[key].provider : 'wasm' } : null;
  // Tarjeta gráfica (fp16), con límite de 40 s: algunos equipos tardan mucho o se bloquean al preparar la GPU dentro del navegador.
  if (adapter && !gpuTried[key]) {
    gpuTried[key] = true; stage('Probando la tarjeta gráfica…');
    try {
      const r = await withTimeout((async () => {
        let b, prec = 'fp16'; try { b = await loadParts(MODELS[key].fp16 || MODELS[key].parts); if (!MODELS[key].fp16) prec = 'fp32'; } catch (e) { b = await loadParts(MODELS[key].parts); prec = 'fp32'; }
        const sess = await makeSession(b, 'webgpu'); const ms = await timeSession(sess, S); return { sess, ms, prov: 'webgpu' + (prec === 'fp16' ? ' fp16' : '') };
      })(), 40000, 'la tarjeta gráfica no respondió a tiempo');
      ep.providers[key + ':' + r.prov] = Math.round(r.ms * 10) / 10;
      if (!best || r.ms < best.ms) { best = r; } else r.sess.release && r.sess.release();
    } catch (e) { ep.providers[key + ':webgpu'] = 'no usada: ' + (e.message || e); log('Tarjeta gráfica no disponible para ' + key + ' (' + (e.message || e) + '): se usa el procesador.'); }
  }
  if (!best || (best.ms > (key === 'nano' ? 60 : 250) && !/wasm/.test(best.prov))) {
    try {
      stage('Cargando el modelo de detección…'); const sess = await withTimeout(makeSession(await loadParts(MODELS[key].parts), 'wasm'), 120000, 'El modelo de detección no se pudo cargar a tiempo'); const ms = await timeSession(sess, S); ep.providers[key + ':wasm'] = Math.round(ms * 10) / 10;
      if (!best || ms < best.ms) { if (best) best.sess.release && best.sess.release(); best = { sess, ms, prov: 'wasm' }; } else sess.release && sess.release();
    } catch (e) { ep.providers[key + ':wasm'] = 'error: ' + (e.message || e); }
  }
  if (!best) throw new Error('No se pudo ejecutar el modelo ' + key + ' en este dispositivo');
  sessions[key] = best.sess; bench[key] = best.ms; ep.models[key] = { provider: best.prov, ms: Math.round(best.ms * 10) / 10, name: MODELS[key].name };
}
// Modelo para el balón por regiones: si YOLOX-S va lento en este equipo (sin tarjeta gráfica), se usa YOLOX-Nano y se avisa.
function roiModelFor(mode) {
  if (mode.roi === 's' && bench.s && bench.nano && bench.s > 250) return 'nano';
  return mode.roi;
}

/* ---------------- YOLOX ---------------- */
const grids = {};
function getGrid(S) {
  if (grids[S]) return grids[S];
  const gx = [], gy = [], st = [];
  for (const k of [8, 16, 32]) { const n = S / k; for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { gx.push(x); gy.push(y); st.push(k); } }
  return (grids[S] = { gx: Float32Array.from(gx), gy: Float32Array.from(gy), st: Float32Array.from(st), n: gx.length });
}
const inCanvases = {};
function inputCanvas(S) { if (!inCanvases[S]) { const c = new OffscreenCanvas(S, S); inCanvases[S] = { c, ctx: c.getContext('2d', { willReadFrequently: true }), buf: new Float32Array(3 * S * S) }; } return inCanvases[S]; }

// Dibuja src (región sx,sy,sw,sh) escalada en el lienzo SxS (letterbox arriba-izquierda) y ejecuta el modelo.
async function detect(key, src, sx, sy, sw, sh, filter) {
  const S = MODELS[key].size; const ic = inputCanvas(S); const ctx = ic.ctx;
  const r = Math.min(S / sw, S / sh); const dw = Math.round(sw * r), dh = Math.round(sh * r);
  ctx.filter = 'none'; ctx.fillStyle = 'rgb(114,114,114)'; ctx.fillRect(0, 0, S, S);
  if (filter) ctx.filter = filter;
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, dw, dh); ctx.filter = 'none';
  const px = ctx.getImageData(0, 0, S, S).data; const b = ic.buf; const P = S * S;
  for (let i = 0, j = 0; i < P; i++, j += 4) { b[i] = px[j + 2]; b[P + i] = px[j + 1]; b[2 * P + i] = px[j]; } // BGR, 0-255
  const t = new ort.Tensor('float32', b, [1, 3, S, S]);
  const out = await sessions[key].run({ images: t });
  const o = out.output.data; const g = getGrid(S); const persons = [], balls = [];
  for (let i = 0; i < g.n; i++) {
    const q = i * 85, obj = o[q + 4]; if (obj < 0.05) continue;
    const ps = obj * o[q + 5], bs = obj * o[q + 5 + 32];
    if (ps < 0.3 && bs < 0.1) continue;
    const cx = (o[q] + g.gx[i]) * g.st[i], cy = (o[q + 1] + g.gy[i]) * g.st[i];
    const w = Math.exp(o[q + 2]) * g.st[i], h = Math.exp(o[q + 3]) * g.st[i];
    const box = [sx + (cx - w / 2) / r, sy + (cy - h / 2) / r, w / r, h / r];
    if (ps >= 0.3) persons.push([box[0], box[1], box[2], box[3], ps]);
    if (bs >= 0.1) balls.push([box[0] + box[2] / 2, box[1] + box[3] / 2, Math.max(box[2], box[3]) / 2, bs]);
  }
  disposeOut(out);
  return { persons: nms(persons, 0.45), balls: nmsPts(balls) };
}
function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1); return i / (a[2] * a[3] + b[2] * b[3] - i + 1e-9);
}
function nms(arr, th) { arr.sort((a, b) => b[4] - a[4]); const k = []; for (const a of arr) { if (k.every(b => iou(a, b) < th)) k.push(a); } return k; }
function nmsPts(arr) { arr.sort((a, b) => b[3] - a[3]); const k = []; for (const a of arr) { if (k.every(b => Math.hypot(a[0] - b[0], a[1] - b[1]) > Math.max(a[2], b[2]) * 1.5)) k.push(a); if (k.length >= 5) break; } return k; }

/* ---------------- Demux MP4 ---------------- */
function boxBytes(box) {
  const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN); box.write(ds); return new Uint8Array(ds.buffer, 8);
}
async function probe(f) {
  file = f; rb = { start: 0, end: 0, buf: null }; pre = null; const mp4 = MP4Box.createFile(); let info = null, err = null;
  mp4.onReady = i => info = i; mp4.onError = e => err = e;
  // Lectura rápida de la estructura: solo se leen las cajas de índice (moov y, en MP4 fragmentados, cada moof);
  // los datos de vídeo (mdat) se saltan sin leerlos, así que da igual que el archivo pese 300 MB o 4 GB.
  let pos = 0, frag = 0, vpos = 0; const moofs = []; const hdr = async (o) => new DataView(await f.slice(o, Math.min(f.size, o + 16)).arrayBuffer());
  while (pos + 8 <= f.size && !err) {
    const dv = await hdr(pos); let size = dv.getUint32(0); const type = String.fromCharCode(dv.getUint8(4), dv.getUint8(5), dv.getUint8(6), dv.getUint8(7));
    if (size === 1) size = dv.getUint32(8) * 4294967296 + dv.getUint32(12); else if (size === 0) size = f.size - pos;
    if (size < 8) break;
    if (type === 'mdat' || type === 'free' || type === 'skip' || type === 'mfra' || type === 'wide') { pos += size; continue; }
    if (size > 512 * 1048576) throw new Error('Caja ' + type + ' demasiado grande (' + size + ' bytes)');
    const buf = await f.slice(pos, pos + size).arrayBuffer();
    if (type === 'moof') { moofs.push({ pos, buf }); frag++; }
    else { buf.fileStart = vpos; vpos += buf.byteLength; mp4.appendBuffer(buf); } // posiciones virtuales contiguas: los offsets de muestras de moov son absolutos
    pos += size;
  }
  try { mp4.flush(); } catch (e) {}
  if (err) throw new Error('Archivo no válido: ' + err);
  if (!info) throw new Error('No se encontró la estructura MP4/MOV (moov). Formatos admitidos en esta versión: MP4 y MOV.');
  const vt = info.videoTracks[0]; if (!vt) throw new Error('El archivo no contiene pista de vídeo');
  const trak = mp4.getTrackById(vt.id); const entry = trak.mdia.minf.stbl.stsd.entries[0];
  const cbox = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  vcfg = { codec: vt.codec, codedWidth: vt.video.width, codedHeight: vt.video.height, hardwareAcceleration: 'prefer-hardware' };
  if (cbox) vcfg.description = boxBytes(cbox);
  const sup = await VideoDecoder.isConfigSupported(vcfg).catch(() => ({ supported: false }));
  if (!sup.supported) { delete vcfg.hardwareAcceleration; const s2 = await VideoDecoder.isConfigSupported(vcfg).catch(() => ({ supported: false })); if (!s2.supported) throw new Error('Este navegador no puede decodificar el códec ' + vt.codec + '. Prueba con Chrome o Edge en ordenador.'); }
  V = moofs.length ? fragTable(mp4, vt.id, trak, moofs) : tableOf(trak.samples);
  const at = info.audioTracks[0]; A = null; let acfg = null;
  if (at) {
    const atr = mp4.getTrackById(at.id); A = moofs.length ? fragTable(mp4, at.id, atr, moofs) : tableOf(atr.samples); const ae = atr.mdia.minf.stbl.stsd.entries[0];
    let desc = null; try { desc = ae.esds.esd.descs[0].descs[0].data; } catch (e) {}
    acfg = { codec: at.codec, sampleRate: at.audio.sample_rate, channels: at.audio.channel_count, description: desc ? Array.from(desc) : null, kind: (entry.type || '') };
  }
  const dur = V.n ? (V.cts[V.n - 1] + V.dur[V.n - 1]) : 0; // aproximado; se corrige con el máximo
  let maxEnd = 0; for (let i = 0; i < V.n; i++) maxEnd = Math.max(maxEnd, V.cts[i] + V.dur[i]);
  let minCts = Infinity; for (let i = 0; i < V.n; i++) minCts = Math.min(minCts, V.cts[i]);
  const fps = V.n / Math.max(0.001, maxEnd - minCts);
  const keys = []; for (let i = 0; i < V.n; i++) if (V.sync[i]) keys.push(i);
  meta = { width: vt.video.width, height: vt.video.height, codec: vt.codec, duration: maxEnd, t0: minCts, fps, frames: V.n, keyframes: keys.length,
    gop: keys.length > 1 ? (maxEnd - minCts) / keys.length : maxEnd, hasAudio: !!A, audio: acfg, sizeBytes: f.size, muxCodec: entry.type };
  // Tablas para exportación (hilo principal)
  const tables = { V: packTable(V), A: A ? packTable(A) : null, vdesc: vcfg.description ? Array.from(vcfg.description) : null };
  return { meta, tables };
}
// Índice de muestras de un MP4 fragmentado (moof/traf/tfhd/tfdt/trun), leído sin tocar los datos de vídeo.
function fragTable(mp4, tid, trak, moofs) {
  const ts = trak.mdia.mdhd.timescale; const trex = ((mp4.moov.mvex && mp4.moov.mvex.trexs) || []).find(t => t.track_id === tid) || {};
  const out = { off: [], size: [], dts: [], cts: [], dur: [], sync: [] };
  for (const s of trak.samples || []) { out.off.push(s.offset); out.size.push(s.size); out.dts.push(s.dts / ts); out.cts.push(s.cts / ts); out.dur.push(s.duration / ts); out.sync.push(s.is_sync ? 1 : 0); }
  let nextDts = 0;
  for (const { pos, buf } of moofs) {
    const dv = new DataView(buf); const kids = (a, b) => { const r = []; let p = a; while (p + 8 <= b) { let sz = dv.getUint32(p); const ty = String.fromCharCode(dv.getUint8(p + 4), dv.getUint8(p + 5), dv.getUint8(p + 6), dv.getUint8(p + 7)); if (sz < 8) break; r.push({ p, sz, ty }); p += sz; } return r; };
    for (const traf of kids(8, buf.byteLength).filter(b => b.ty === 'traf')) {
      const tk = kids(traf.p + 8, traf.p + traf.sz); const tfhd = tk.find(b => b.ty === 'tfhd'); if (!tfhd) continue;
      let q = tfhd.p + 8; const fl = dv.getUint32(q) & 0xffffff; q += 4; if (dv.getUint32(q) !== tid) continue; q += 4;
      let base = pos; if (fl & 1) { base = dv.getUint32(q) * 4294967296 + dv.getUint32(q + 4); q += 8; }
      if (fl & 2) q += 4; let dDur = trex.default_sample_duration || 0, dSize = trex.default_sample_size || 0, dFlags = trex.default_sample_flags || 0;
      if (fl & 8) { dDur = dv.getUint32(q); q += 4; } if (fl & 0x10) { dSize = dv.getUint32(q); q += 4; } if (fl & 0x20) { dFlags = dv.getUint32(q); q += 4; }
      const tfdt = tk.find(b => b.ty === 'tfdt'); let dts = nextDts;
      if (tfdt) { const v = dv.getUint8(tfdt.p + 8); dts = v === 1 ? dv.getUint32(tfdt.p + 12) * 4294967296 + dv.getUint32(tfdt.p + 16) : dv.getUint32(tfdt.p + 12); }
      let dataPos = base;
      for (const tr of tk.filter(b => b.ty === 'trun')) {
        let r = tr.p + 8; const tf = dv.getUint32(r) & 0xffffff, ver = dv.getUint8(r); r += 4; const n = dv.getUint32(r); r += 4;
        if (tf & 1) { dataPos = base + dv.getInt32(r); r += 4; } let first = null; if (tf & 4) { first = dv.getUint32(r); r += 4; }
        for (let i = 0; i < n; i++) {
          let du = dDur, sz = dSize, fg = dFlags, co = 0;
          if (tf & 0x100) { du = dv.getUint32(r); r += 4; } if (tf & 0x200) { sz = dv.getUint32(r); r += 4; } if (tf & 0x400) { fg = dv.getUint32(r); r += 4; } if (tf & 0x800) { co = ver ? dv.getInt32(r) : dv.getUint32(r); r += 4; }
          if (i === 0 && first != null) fg = first;
          out.off.push(dataPos); out.size.push(sz); out.dts.push(dts / ts); out.cts.push((dts + co) / ts); out.dur.push(du / ts); out.sync.push((fg & 0x10000) ? 0 : 1);
          dataPos += sz; dts += du;
        }
      }
      nextDts = dts;
    }
  }
  const n = out.off.length;
  return { n, off: Float64Array.from(out.off), size: Uint32Array.from(out.size), cts: Float64Array.from(out.cts), dts: Float64Array.from(out.dts), dur: Float64Array.from(out.dur), sync: Uint8Array.from(out.sync) };
}
function tableOf(samples) {
  const n = samples.length, T = { n, off: new Float64Array(n), size: new Uint32Array(n), cts: new Float64Array(n), dts: new Float64Array(n), dur: new Float64Array(n), sync: new Uint8Array(n) };
  for (let i = 0; i < n; i++) { const s = samples[i], ts = s.timescale; T.off[i] = s.offset; T.size[i] = s.size; T.cts[i] = s.cts / ts; T.dts[i] = s.dts / ts; T.dur[i] = s.duration / ts; T.sync[i] = s.is_sync ? 1 : 0; }
  return T;
}
function packTable(T) { return { n: T.n, off: T.off, size: T.size, cts: T.cts, dts: T.dts, dur: T.dur, sync: T.sync }; }

/* ---------------- Lectura por bloques del archivo ---------------- */
let rb = { start: 0, end: 0, buf: null }, pre = null;
const fetchWin = (o, len) => { const end = Math.min(file.size, o + len); return { start: o, end, p: file.slice(o, end).arrayBuffer() }; };
async function readSample(i) {
  const o = V.off[i], s = V.size[i];
  if (!(rb.buf && o >= rb.start && o + s <= rb.end)) {
    const len = Math.max(s, (file.remote ? 16 : 8) << 20);
    let w = (pre && o >= pre.start && o + s <= pre.end) ? pre : fetchWin(o, len); pre = null;
    rb = { start: w.start, end: w.end, buf: new Uint8Array(await w.p) };
    // Lectura anticipada del siguiente bloque cuando el vídeo llega por red
    if (file.remote && rb.end < file.size) pre = fetchWin(rb.end, len);
  }
  return rb.buf.subarray(o - rb.start, o - rb.start + s);
}
function syncAtOrBefore(t) { let best = 0; for (let i = 0; i < V.n; i++) { if (V.sync[i] && V.cts[i] <= t + 1e-6) best = i; if (V.dts[i] > t + 5) break; } return best; }
function nextSync(i) { for (let j = i + 1; j < V.n; j++) if (V.sync[j]) return j; return V.n; }
function sampleIndexAfter(t) { for (let i = 0; i < V.n; i++) if (V.dts[i] > t) return i; return V.n; }

/* ---------------- Bucle de decodificación ---------------- */
// handler(frame) -> devuelve {keyOnly:bool} opcional. Cierra el frame.
async function decodeRange(i0, i1, handler, ctl) {
  ctl = ctl || {}; const q = []; let err = null;
  const dec = new VideoDecoder({ output: f => q.push(f), error: e => err = e });
  dec.configure(vcfg);
  let i = i0, keyOnly = false, lastKey = i0, skipUntil = -1;
  const proc = async () => {
    while (q.length) {
      const f = q.shift(); const t = f.timestamp / 1e6;
      if (t <= skipUntil) { f.close(); continue; }
      const r = await handler(f, t, keyOnly) || {};
      if (r.keyOnly === true && !keyOnly) { keyOnly = true; }
      else if (r.keyOnly === false && keyOnly) { keyOnly = false; i = lastKey; skipUntil = t; return 'rewind'; }
    }
  };
  while (true) {
    if (err) throw err;
    if (cancelled || ctl.abort) break;
    if (paused) await new Promise(r => pauseWake = r);
    if (q.length) { const s = await proc(); if (s === 'rewind') { await dec.flush().catch(() => {}); while (q.length) q.shift().close(); } continue; }
    if (i >= i1) { await dec.flush(); await proc(); break; }
    if (keyOnly) {
      if (!V.sync[i]) { i = nextSync(i); if (i >= i1) continue; }
      lastKey = i; const data = await readSample(i);
      dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: Math.round(V.cts[i] * 1e6), duration: Math.round(V.dur[i] * 1e6), data }));
      i++; await dec.flush(); ctl.onSkip && ctl.onSkip(V.cts[i - 1]);
      if (keyOnly) { i = nextSync(i - 1); }
      continue;
    }
    if (dec.decodeQueueSize < 8) {
      if (V.sync[i]) lastKey = i;
      const data = await readSample(i);
      dec.decode(new EncodedVideoChunk({ type: V.sync[i] ? 'key' : 'delta', timestamp: Math.round(V.cts[i] * 1e6), duration: Math.round(V.dur[i] * 1e6), data }));
      i++; ctl.onFed && ctl.onFed(i);
      continue;
    }
    await new Promise(r => { dec.addEventListener('dequeue', r, { once: true }); setTimeout(r, 20); });
  }
  while (q.length) q.shift().close();
  try { dec.close(); } catch (e) {}
}

/* ---------------- Utilidades de imagen ---------------- */
let work = null;
function workCanvas() {
  const WW = Math.min(meta.width, 960), WH = Math.round(meta.height * WW / meta.width);
  if (!work || work.c.width !== WW) { const c = new OffscreenCanvas(WW, WH); work = { c, ctx: c.getContext('2d', { willReadFrequently: true }), WW, WH, k: meta.width / WW }; }
  return work;
}
function rgb2lab(r, g, b) {
  const f = c => { c /= 255; return c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92; };
  r = f(r); g = f(g); b = f(b);
  let x = (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047, y = r * 0.2126 + g * 0.7152 + b * 0.0722, z = (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883;
  const h = t => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; x = h(x); y = h(y); z = h(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
function isGrass(r, g, b) { return g > r * 1.08 && g > b * 1.05 && g > 40; }
// Rasgos de equipación: color medio Lab del torso (sin césped) + histograma de tono/valor (ReID ligero)
function torsoFeature(img, W, H, box, k) {
  const x0 = Math.max(0, Math.floor((box[0] + box[2] * 0.25) / k)), x1 = Math.min(W - 1, Math.ceil((box[0] + box[2] * 0.75) / k));
  const y0 = Math.max(0, Math.floor((box[1] + box[3] * 0.15) / k)), y1 = Math.min(H - 1, Math.ceil((box[1] + box[3] * 0.5) / k));
  const yl0 = Math.max(0, Math.floor((box[1] + box[3] * 0.5) / k)), yl1 = Math.min(H - 1, Math.ceil((box[1] + box[3] * 0.8) / k));
  const hist = new Float32Array(20); let n = 0, R = 0, G = 0, B = 0;
  const acc = (ya, yb, off) => {
    for (let y = ya; y <= yb; y++) for (let x = x0; x <= x1; x++) {
      const p = (y * W + x) * 4, r = img[p], g = img[p + 1], b = img[p + 2]; if (isGrass(r, g, b)) continue;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), v = mx / 255, s = mx ? (mx - mn) / mx : 0;
      let hbin; if (s < 0.2) hbin = v < 0.33 ? 12 : v < 0.66 ? 13 : 14; else { let hh; const d = mx - mn || 1; if (mx === r) hh = ((g - b) / d) % 6; else if (mx === g) hh = (b - r) / d + 2; else hh = (r - g) / d + 4; hbin = Math.floor(((hh * 60 + 360) % 360) / 30); }
      if (off === 0) { hist[hbin] += 1; R += r; G += g; B += b; n++; } else { hist[15 + Math.min(4, Math.floor(hbin / 3))] += 0.5; }
    }
  };
  acc(y0, y1, 0); acc(yl0, yl1, 1);
  let s = 0; for (let i = 0; i < 20; i++) s += hist[i]; if (s) for (let i = 0; i < 20; i++) hist[i] /= s;
  return { lab: n ? rgb2lab(R / n, G / n, B / n) : null, hist, n };
}
function histSim(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.min(a[i], b[i]); return s; }
function sceneStats(img, W, H) {
  let g = 0, n = 0, L = 0, L2 = 0;
  for (let y = 0; y < H; y += 6) for (let x = 0; x < W; x += 6) { const p = (y * W + x) * 4, r = img[p], gg = img[p + 1], b = img[p + 2]; if (isGrass(r, gg, b) && gg > 50) g++; const l = 0.299 * r + 0.587 * gg + 0.114 * b; L += l; L2 += l * l; n++; }
  const m = L / n; return { green: g / n, luma: m, lstd: Math.sqrt(Math.max(0, L2 / n - m * m)) };
}
// Mejora interna (solo para inferencia) cuando la imagen es oscura o de bajo contraste.
function enhanceFilter(st) {
  const parts = [];
  if (st.luma < 85) parts.push('brightness(' + Math.min(1.8, 110 / Math.max(30, st.luma)).toFixed(2) + ')');
  if (st.lstd < 38) parts.push('contrast(' + Math.min(1.6, 45 / Math.max(15, st.lstd)).toFixed(2) + ')');
  return parts.length ? parts.join(' ') : null;
}
function laplaceVar(d, w, h) {
  let s = 0, s2 = 0, n = 0;
  for (let y = 1; y < h - 1; y += 1) for (let x = 1; x < w - 1; x += 1) {
    const g = (xx, yy) => { const p = (yy * w + xx) * 4; return 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]; };
    const v = 4 * g(x, y) - g(x - 1, y) - g(x + 1, y) - g(x, y - 1) - g(x, y + 1); s += v; s2 += v * v; n++;
  }
  const m = s / n; return s2 / n - m * m;
}

/* ---------------- Seguimiento (tracklets) ---------------- */
// Algoritmo húngaro (asignación de coste mínimo) para matrices rectangulares. Devuelve, por fila, la columna asignada o -1.
function hungarian(C) {
  const n = C.length, m = C[0] ? C[0].length : 0; if (!n || !m) return new Array(n).fill(-1);
  const N = Math.max(n, m); const a = []; for (let i = 0; i < N; i++) { a.push(new Float64Array(N)); for (let j = 0; j < N; j++) a[i][j] = (i < n && j < m) ? C[i][j] : 1e5; }
  const u = new Float64Array(N + 1), v = new Float64Array(N + 1), p = new Int32Array(N + 1), way = new Int32Array(N + 1);
  for (let i = 1; i <= N; i++) {
    p[0] = i; let j0 = 0; const minv = new Float64Array(N + 1).fill(Infinity); const used = new Uint8Array(N + 1);
    do { used[j0] = 1; const i0 = p[j0]; let delta = Infinity, j1 = 0;
      for (let j = 1; j <= N; j++) if (!used[j]) { const cur = a[i0 - 1][j - 1] - u[i0] - v[j]; if (cur < minv[j]) { minv[j] = cur; way[j] = j0; } if (minv[j] < delta) { delta = minv[j]; j1 = j; } }
      for (let j = 0; j <= N; j++) if (used[j]) { u[p[j]] += delta; v[j] -= delta; } else minv[j] -= delta;
      j0 = j1; } while (p[j0] !== 0);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  const res = new Array(n).fill(-1); for (let j = 1; j <= N; j++) if (p[j] && p[j] <= n && j <= m) res[p[j] - 1] = j - 1; return res;
}
class Tracker {
  constructor(state) {
    this.next = 1; this.active = []; this.lastT = null; this.closedOut = [];
    if (state) Object.assign(this, state, { closedOut: [] });
  }
  update(si, t, dets) {
    const dt = this.lastT == null ? 0.2 : Math.max(0.02, t - this.lastT); this.lastT = t;
    const trs = this.active;
    // Predicción con velocidad propia
    for (const tr of trs) { tr.px = tr.cx + tr.vx * dt; tr.py = tr.cy + tr.vy * dt; }
    // Compensación del movimiento de cámara: mediana de desplazamientos de emparejamientos inequívocos
    const dx = [], dy = [];
    for (const tr of trs) {
      let best = null, b2 = null;
      for (const d of dets) {
        if (tr.team >= 0 && d.team >= 0 && d.team !== tr.team) continue;
        const dd = Math.hypot(d.cx - tr.px, d.cy - tr.py) / tr.h;
        if (!best || dd < best.dd) { b2 = best; best = { d, dd }; } else if (!b2 || dd < b2.dd) b2 = { d, dd };
      }
      if (best && best.dd < 3 && (!b2 || b2.dd > best.dd * 2)) { dx.push(best.d.cx - tr.px); dy.push(best.d.cy - tr.py); }
    }
    const med = a => { if (a.length < 3) return 0; const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
    const cam = [med(dx), med(dy)]; this.cam = cam;
    for (const tr of trs) { tr.px += cam[0]; tr.py += cam[1]; }
    // Coste combinado: distancia normalizada + apariencia + equipo (infinito si no es compatible)
    const BIG = 1e6;
    const costOf = (tr, d, strict) => {
      if (tr.team >= 0 && d.team >= 0 && d.team !== tr.team) return BIG;
      const dist = Math.hypot(d.cx - tr.px, d.cy - tr.py) / Math.max(tr.h, d.h);
      const gate = (0.7 + 3.0 * Math.min(dt, 1.2) + 0.5 * tr.miss) * (strict ? 0.7 : 1);
      if (dist > gate) return BIG;
      const app = d.hist && tr.hist ? 1 - histSim(d.hist, tr.hist) : 0.5;
      const sz = Math.abs(Math.log(d.h / tr.h));
      const wApp = tr.crowd ? 0.5 : 1.2; // en cruces pesa más la continuidad del movimiento
      return dist / gate + wApp * app + 0.8 * sz;
    };
    // Asignación global de coste mínimo (algoritmo húngaro) en dos niveles de confianza, inspirado en ByteTrack:
    // 1º detecciones seguras con todas las pistas; 2º detecciones de baja confianza solo con pistas sin emparejar y puerta más estricta.
    const hi = [], lo = []; dets.forEach((d, b) => (d.s >= 0.5 ? hi : lo).push(b));
    const ua = new Set(), ub = new Set(); const match = [];
    const stage = (rows, cols, strict) => {
      if (!rows.length || !cols.length) return;
      const C = rows.map(a => cols.map(b => costOf(trs[a], dets[b], strict)));
      const asg = hungarian(C);
      asg.forEach((j, i) => { if (j >= 0 && C[i][j] < BIG) { match.push([rows[i], cols[j]]); ua.add(rows[i]); ub.add(cols[j]); } });
    };
    stage(trs.map((_, a) => a), hi, false);
    stage(trs.map((_, a) => a).filter(a => !ua.has(a)), lo, true);
    for (const [a, b] of match) {
      const tr = trs[a], d = dets[b];
      const vx = (d.cx - tr.cx - cam[0]) / dt, vy = (d.cy - tr.cy - cam[1]) / dt;
      tr.vx = 0.6 * tr.vx + 0.4 * vx; tr.vy = 0.6 * tr.vy + 0.4 * vy;
      const lim = 6 * tr.h; tr.vx = Math.max(-lim, Math.min(lim, tr.vx)); tr.vy = Math.max(-lim, Math.min(lim, tr.vy));
      tr.cx = d.cx; tr.cy = d.cy; tr.w = d.w; tr.h = d.h; tr.miss = 0; tr.hits++; tr.lastSeen = t;
      // En un cruce (otra persona solapada) no se actualiza la apariencia para no contaminarla con la del otro jugador
      const crowded = dets.some(o => o !== d && iou([o.x, o.y, o.w, o.h], [d.x, d.y, d.w, d.h]) > 0.2); tr.crowd = crowded ? (tr.crowd || 0) + 1 : 0;
      if (d.hist && !crowded) { if (!tr.hist) tr.hist = Array.from(d.hist); else for (let i = 0; i < 20; i++) tr.hist[i] = 0.85 * tr.hist[i] + 0.15 * d.hist[i]; }
      if (d.team >= 0) tr.votes[d.team] = (tr.votes[d.team] || 0) + 1;
      tr.team = majority(tr.votes);
      tr.boxes.push([si, r1(d.x), r1(d.y), r1(d.w), r1(d.h), 1, crowded ? 1 : 0]); d.tid = tr.id; tr.lastDet = d;
    }
    // Cruces entre compañeros: al separarse, si la apariencia no distingue con claridad quién es quién, la trayectoria se divide
    // (se cierran ambas y empiezan pistas nuevas) en lugar de continuar con una asociación arbitraria. El enlace posterior decide con dorsales.
    const matched = match.map(([a]) => trs[a]);
    for (let i = 0; i < matched.length; i++) for (let j = i + 1; j < matched.length; j++) {
      const A1 = matched[i], B1 = matched[j]; if (A1.team !== B1.team || A1.team < 0) continue;
      const ov = iou([A1.cx - A1.w / 2, A1.cy - A1.h / 2, A1.w, A1.h], [B1.cx - B1.w / 2, B1.cy - B1.h / 2, B1.w, B1.h]);
      if (ov > 0.3) { if (!A1.cross) A1.cross = { other: B1.id, hist: A1.hist ? A1.hist.slice() : null }; if (!B1.cross) B1.cross = { other: A1.id, hist: B1.hist ? B1.hist.slice() : null }; }
    }
    const splits = [];
    for (const tr of matched) {
      if (!tr.cross) continue; const o = trs.find(x => x.id === tr.cross.other);
      const sep = !o || iou([tr.cx - tr.w / 2, tr.cy - tr.h / 2, tr.w, tr.h], [o.cx - o.w / 2, o.cy - o.h / 2, o.w, o.h]) < 0.05;
      if (!sep) continue;
      let ambiguous = true;
      if (o && o.cross && tr.cross.hist && o.cross.hist && tr.lastDet && tr.lastDet.hist && o.lastDet && o.lastDet.hist) {
        const keep = (1 - histSim(tr.cross.hist, tr.lastDet.hist)) + (1 - histSim(o.cross.hist, o.lastDet.hist));
        const swap = (1 - histSim(tr.cross.hist, o.lastDet.hist)) + (1 - histSim(o.cross.hist, tr.lastDet.hist));
        ambiguous = !(swap - keep > 0.12);
      }
      if (ambiguous) splits.push(tr); else { tr.cross = null; if (o) o.cross = null; }
    }
    for (const tr of splits) {
      if (!trs.includes(tr) || tr.splitDone) continue; tr.splitDone = true;
      const last = tr.boxes.pop(); tr.crowdEnd = true; this.close(tr);
      const nt = { id: this.next++, cx: tr.cx, cy: tr.cy, w: tr.w, h: tr.h, vx: tr.vx, vy: tr.vy, miss: 0, hits: 1, lastSeen: t, t0: t, hist: tr.lastDet && tr.lastDet.hist ? Array.from(tr.lastDet.hist) : null,
        votes: {}, team: tr.team, boxes: [last], reads: [], ocrAt: -9, crowdStart: true };
      if (tr.team >= 0) nt.votes[tr.team] = 1; if (tr.lastDet) tr.lastDet.tid = nt.id; trs[trs.indexOf(tr)] = nt; this.splits = (this.splits || 0) + 1;
    }
    // Pistas no emparejadas: posición estimada o cierre
    const keep = [];
    trs.forEach((tr, a) => {
      if (ua.has(a)) { keep.push(tr); return; }
      tr.miss++; tr.cx = tr.px; tr.cy = tr.py;
      if (t - tr.lastSeen > 1.2 || tr.cx < -tr.w || tr.cx > meta.width + tr.w) { this.close(tr); return; }
      tr.boxes.push([si, r1(tr.cx - tr.w / 2), r1(tr.cy - tr.h / 2), r1(tr.w), r1(tr.h), 0]); keep.push(tr);
    });
    dets.forEach((d, b) => {
      if (ub.has(b) || d.s < 0.5) return; // las detecciones dudosas no crean pistas nuevas
      const tr = { id: this.next++, cx: d.cx, cy: d.cy, w: d.w, h: d.h, vx: 0, vy: 0, miss: 0, hits: 1, lastSeen: t, t0: t, hist: d.hist ? Array.from(d.hist) : null,
        votes: {}, team: d.team, boxes: [[si, r1(d.x), r1(d.y), r1(d.w), r1(d.h), 1]], reads: [], ocrAt: -9 };
      if (d.team >= 0) tr.votes[d.team] = 1; d.tid = tr.id; keep.push(tr);
    });
    this.active = keep;
  }
  close(tr) {
    // descartar estimaciones finales sin observación
    while (tr.boxes.length && !tr.boxes[tr.boxes.length - 1][5]) tr.boxes.pop();
    if (tr.hits >= 2) this.closedOut.push(exportTrack(tr));
  }
  closeAll() { for (const tr of this.active) this.close(tr); this.active = []; }
  state() { return { next: this.next, lastT: this.lastT, active: this.active.map(t => Object.assign({}, t, { boxes: t.boxes.slice(-3) })) }; }
}
function majority(v) { let b = -1, m = 0; for (const k in v) if (v[k] > m) { m = v[k]; b = +k; } return b; }
function r1(x) { return Math.round(x * 10) / 10; }
function exportTrack(tr) {
  return { id: tr.id, team: tr.team, votes: tr.votes, t0: tr.t0, t1: tr.lastSeen, hits: tr.hits, crowdEnd: !!tr.crowdEnd, crowdStart: !!tr.crowdStart, hist: tr.hist ? tr.hist.map(x => Math.round(x * 1000) / 1000) : null, boxes: tr.boxes, reads: tr.reads };
}

/* ---------------- OCR de dorsales ----------------
   1º) Aislamiento de las cifras (componentes conexas alineadas) y reconocimiento con PP-OCRv3 en este worker.
   2º) Si no hay lectura fiable, el recorte se envía al hilo principal (Tesseract + plantillas) como respaldo. */
let ocrSeq = 0; const ocrCanvas = new OffscreenCanvas(8, 8); const octx = ocrCanvas.getContext('2d', { willReadFrequently: true });
let recSess = null, recTried = false; const recCanvas = new OffscreenCanvas(320, 48); const rctx = recCanvas.getContext('2d', { willReadFrequently: true });
async function recSession() {
  if (recSess || recTried) return recSess; recTried = true;
  try {
    await ensureWasmBinary(); const bytes = await loadParts(REC.parts);
    for (const prov of (ep && ep.webgpu ? ['webgpu', 'wasm'] : ['wasm'])) {
      try { const sss = await makeSession(bytes, prov); const x = new ort.Tensor('float32', new Float32Array(3 * 48 * 96), [1, 3, 48, 96]); disposeOut(await sss.run({ x })); recSess = sss; if (ep) ep.models.rec = { provider: prov, name: REC.name }; break; } catch (e) {}
    }
  } catch (e) { log('Lector de dorsales PP-OCR no disponible: ' + e.message); }
  return recSess;
}
// Grupos de cifras candidatos (dos polaridades: cifra clara sobre camiseta oscura y al revés)
function digitGroups(d, W, H) {
  const g = new Float32Array(W * H); for (let i = 0, j = 0; i < W * H; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
  const out = [];
  for (const pol of [1, -1]) {
    const v = Float32Array.from(g, x => x * pol); const srt = Float32Array.from(v).sort();
    const med = srt[srt.length >> 1], hi = srt[Math.floor(srt.length * 0.97)]; if (hi - med < 25) continue; const th = med + 0.55 * (hi - med);
    const lab = new Int32Array(W * H); const comps = []; let next = 1; const st = [];
    for (let p = 0; p < W * H; p++) {
      if (v[p] <= th || lab[p]) continue; let x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1, n = 0, sx = 0, sy = 0; st.push(p); lab[p] = next;
      while (st.length) { const q = st.pop(); const x = q % W, y = (q / W) | 0; n++; sx += x; sy += y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue; const r = yy * W + xx; if (!lab[r] && v[r] > th) { lab[r] = next; st.push(r); } } }
      comps.push({ x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, n, cx: sx / n, cy: sy / n }); next++;
    }
    const keep = comps.filter(c => c.h > 0.22 * H && c.h < 0.78 * H && c.w / c.h > 0.12 && c.w / c.h < 1.1 && c.n > 0.15 * c.w * c.h && c.cx > 0.08 * W && c.cx < 0.92 * W);
    let best = [];
    for (const c of keep) { let grp = keep.filter(e => Math.abs(e.h - c.h) < 0.25 * c.h && Math.abs(e.cy - c.cy) < 0.3 * c.h && Math.abs(e.cx - c.cx) < 2.2 * c.h); if (grp.length > 2) grp = grp.sort((a, b) => b.n - a.n).slice(0, 2); if (grp.reduce((a, e) => a + e.n, 0) > best.reduce((a, e) => a + e.n, 0)) best = grp; }
    if (!best.length) continue;
    const x0 = Math.min(...best.map(c => c.x)), y0 = Math.min(...best.map(c => c.y)), x1 = Math.max(...best.map(c => c.x + c.w)), y1 = Math.max(...best.map(c => c.y + c.h)); const h = y1 - y0;
    // ¿Es un dorsal visible? Centrado en la espalda, sin tocar los bordes del recorte (publicidad, otro jugador, fondo),
    // con tamaño plausible respecto al cuerpo y contraste suficiente.
    const gcx = (x0 + x1) / 2 / W; if (gcx < 0.22 || gcx > 0.78) continue;
    if (x0 <= 1 || y0 <= 1 || x1 >= W - 1 || y1 >= H - 1) continue;
    if (h < 0.25 * H || h > 0.8 * H || hi - med < 40) continue;
    const mx = best.length === 1 ? 1.0 : 0.6; // una sola cifra aislada: margen mayor por si la otra (p. ej. un «1» fino) no se separó
    out.push([Math.max(0, x0 - h * mx), Math.max(0, y0 - h * 0.35), Math.min(W, x1 + h * mx), Math.min(H, y1 + h * 0.35)]);
  }
  return out;
}
async function recognizeDigits(srcCanvas, box) {
  const sess = await recSession(); if (!sess) return null;
  const [x0, y0, x1, y1] = box; const bw = x1 - x0, bh = y1 - y0; if (bw < 4 || bh < 6) return null;
  const W = Math.round(Math.min(320, Math.max(16, 48 * bw / bh))); rctx.drawImage(srcCanvas, x0, y0, bw, bh, 0, 0, W, 48);
  const px = rctx.getImageData(0, 0, W, 48).data; const P = 48 * W; const x = new Float32Array(3 * P);
  for (let i = 0, j = 0; i < P; i++, j += 4) { x[i] = px[j] / 127.5 - 1; x[P + i] = px[j + 1] / 127.5 - 1; x[2 * P + i] = px[j + 2] / 127.5 - 1; }
  const out = await sess.run({ x: new ort.Tensor('float32', x, [1, 3, 48, W]) }); const t = Object.values(out)[0]; const [, T, C] = t.dims; const p = t.data;
  let s = '', prev = -1, conf = 1;
  for (let k = 0; k < T; k++) {
    const o = k * C; let bi = -1, bp = p[o]; // blank
    for (let dgt = 0; dgt < 10; dgt++) { const v = p[o + REC_DIG[dgt][0]] + p[o + REC_DIG[dgt][1]]; if (v > bp) { bp = v; bi = dgt; } }
    if (bi >= 0 && bi !== prev) { s += bi; conf = Math.min(conf, bp); }
    prev = bi;
  }
  disposeOut(out);
  return s ? { num: s, conf } : null;
}
async function requestOCR(frame, tr, si, t) {
  // Zona de la espalda: 12%-55% de la altura, 18%-82% de la anchura.
  const sx = tr.cx - tr.w / 2 + tr.w * 0.18, sy = tr.cy - tr.h / 2 + tr.h * 0.12, sw = tr.w * 0.64, sh = tr.h * 0.43;
  if (sw < 12 || sh < 14) return false;
  const scale = Math.max(1, 110 / sh); const W = Math.round(sw * scale), H = Math.round(sh * scale);
  ocrCanvas.width = W; ocrCanvas.height = H;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(frame, Math.max(0, sx), Math.max(0, sy), sw, sh, 0, 0, W, H);
  const img = octx.getImageData(0, 0, W, H);
  const sharp = laplaceVar(img.data, W, H);
  if (sharp < 40) return false; // fotograma desfavorable (desenfoque)
  tr.ocrAt = t; ocrStat.n++;
  let best = null;
  for (const b of digitGroups(img.data, W, H)) { const r = await recognizeDigits(ocrCanvas, b); if (r && (!best || r.conf > best.conf)) best = r; }
  if (best && best.conf >= 0.5 && best.num.length <= 2 && best.num !== '0' && !(best.num.length === 2 && best.num[0] === '0')) {
    tr.reads.push([best.num, Math.round(best.conf * 100), si]); ocrStat.ok++; return true;
  }
  if (!recSess) { // respaldo: Tesseract en el hilo principal
    const id = ++ocrSeq; ocrPending.add(id);
    post({ type: 'ocr', id, tid: tr.id, si, t, w: W, h: H, sharp: Math.round(sharp), data: img.data.buffer }, [img.data.buffer]);
  }
  return true;
}
const ocrStat = { n: 0, ok: 0 };
function applyOcr(m, tracker) {
  ocrPending.delete(m.id);
  const tr = tracker.active.find(x => x.id === m.tid);
  if (tr) tr.reads.push([m.num, m.conf, m.si]);
  else ocrReplies.set(m.tid, (ocrReplies.get(m.tid) || []).concat([[m.num, m.conf, m.si]]));
}
function consensusOf(reads) {
  const c = {}; let tot = 0;
  for (const [n, cf] of reads) { if (cf < 50 || !n) continue; c[n] = (c[n] || 0) + 1; tot++; }
  let best = null, bc = 0; for (const k in c) if (c[k] > bc) { bc = c[k]; best = k; }
  return bc >= 2 && bc / tot >= 0.6 ? best : null;
}

/* ---------------- Análisis principal (Pasada A) ---------------- */
async function analyze(cfg) {
  cancelled = false; const mode = MODES[cfg.mode] || MODES.smart;
  const needs = [mode.global, mode.roi].filter((v, i, a) => a.indexOf(v) === i);
  await init([mode.global]); // aquí sí se prueba la tarjeta gráfica (con límite de tiempo)
  if (mode.roi === 's' && !sessions.s && !(bench.nano > 150)) { try { await init(['s']); } catch (e) {} }
  const roiKey = sessions[roiModelFor(mode)] ? roiModelFor(mode) : (sessions.nano ? 'nano' : mode.global);
  if (roiKey !== mode.roi) log('Balón por regiones con YOLOX-Nano: YOLOX-S es demasiado lento en este equipo (' + Math.round(bench.s || 0) + ' ms por imagen). Con tarjeta gráfica se usa YOLOX-S.');
  if (mode.global === 's' && !sessions.s) await init(['s']);
  const tracker = new Tracker(cfg.resume ? cfg.resume.tracker : null);
  const teams = cfg.teams || []; // [{lab:[L,a,b], idx}]
  const targets = cfg.targets || []; // [{dorsal, team}]
  let hints = new Set(cfg.hints || []); self._tracker = tracker; hintsUpdate = null;
  for (const m of pendingOcr.splice(0)) applyOcr(m, tracker);
  let fps = cfg.fpsOverride || mode.fps; const fpsMax = fps;
  const tStart = cfg.resume ? cfg.resume.t : meta.t0;
  const tEnd = cfg.tEnd != null ? Math.min(cfg.tEnd, meta.duration) : meta.duration;
  const blockLen = 60; let blockEnd = Math.floor(tStart / blockLen) * blockLen + blockLen;
  let si = cfg.resume ? cfg.resume.si : 0;
  let block = { samples: [], skipped: [] };
  let inactiveSince = null, lastActive = tStart, ball = null, rr = 0;
  let nextT = tStart; const wall0 = performance.now(); let timing = { decode: 0, infer: 0, roi: 0, track: 0, feat: 0 }; let lastFrameWall = performance.now();
  let reduced = []; let curReduced = null; let surveil = null;
  const budgetMs = (cfg.budgetMin || 20) * 60000 * (cfg.analysisShare || 0.8);
  const i0 = syncAtOrBefore(tStart), i1 = sampleIndexAfter(tEnd) ;
  const ocrMax = mode.ocrPerSample;
  const targetDorsals = new Set(targets.map(x => String(x.dorsal)));
  const targetTeams = new Set(targets.map(x => x.team));

  const flushBlock = (final) => {
    if (final) tracker.closeAll();
    const closed = tracker.closedOut.splice(0);
    for (const c of closed) { const extra = ocrReplies.get(c.id); if (extra) { c.reads = c.reads.concat(extra); ocrReplies.delete(c.id); } }
    const active = tracker.active.map(exportTrack);
    const late = [...ocrReplies.entries()]; ocrReplies.clear();
    post({ type: 'block', final: !!final, late, tEnd: Math.min(blockEnd, tEnd), samples: block.samples, skipped: block.skipped, closed, active,
      tracker: final ? null : tracker.state(), si, timing, elapsed: performance.now() - wall0, fps, reduced: reduced.slice() });
    block = { samples: [], skipped: [] };
  };

  await decodeRange(i0, i1, async (frame, t, keyOnly) => {
    const now = performance.now(); timing.decode += now - lastFrameWall;
    if (t < tStart - 1e-3 || (!keyOnly && t + 1e-4 < nextT)) { frame.close(); lastFrameWall = performance.now(); return; }
    nextT = t + 1 / fps;
    if (hintsUpdate) { hints = new Set(hintsUpdate); hintsUpdate = null; }
    // --- Escena ---
    const wc = workCanvas(); wc.ctx.drawImage(frame, 0, 0, wc.WW, wc.WH);
    const img = wc.ctx.getImageData(0, 0, wc.WW, wc.WH).data;
    const st = sceneStats(img, wc.WW, wc.WH); const enh = enhanceFilter(st);
    // --- Nivel 1: detección global ---
    let t1 = performance.now();
    const gm = (keyOnly ? 'nano' : mode.global); const G = await detect(sessions[gm] ? gm : mode.global, wc.c, 0, 0, wc.WW, wc.WH, enh);
    const kk = wc.k; for (const p of G.persons) { p[0] *= kk; p[1] *= kk; p[2] *= kk; p[3] *= kk; } for (const b of G.balls) { b[0] *= kk; b[1] *= kk; b[2] *= kk; }
    timing.infer += performance.now() - t1;
    // --- Rasgos y equipo ---
    t1 = performance.now();
    const dets = [];
    for (const p of G.persons) {
      if (p[3] < 12) continue;
      const ft = torsoFeature(img, wc.WW, wc.WH, p, kk);
      let team = -1;
      if (ft.lab && teams.length) {
        // Colores introducidos a mano: se asigna el equipo más parecido si está razonablemente cerca y claramente más cerca que el otro.
        // La referencia se adapta a cómo se ve realmente la camiseta en este vídeo (luz, sombra), partiendo siempre del color indicado.
        const ds = teams.map(tm => { const c = tm.eff || tm.lab; return Math.hypot(ft.lab[0] - c[0], 1.4 * (ft.lab[1] - c[1]), 1.4 * (ft.lab[2] - c[2])); });
        let bi = 0; for (let k = 1; k < ds.length; k++) if (ds[k] < ds[bi]) bi = k;
        const second = Math.min(...ds.filter((_, k) => k !== bi)); const manual = teams[bi].manual;
        if (manual ? (ds[bi] < 75 && second - ds[bi] >= 6) : ds[bi] <= 38) team = teams[bi].idx;
        if (manual && team >= 0 && second - ds[bi] >= 15 && ds[bi] < 55) { const tm = teams[bi]; tm.acc = tm.acc || [0, 0, 0]; tm.n = (tm.n || 0) + 1; for (let k = 0; k < 3; k++) tm.acc[k] += ft.lab[k];
          if (tm.n >= 30 && tm.n % 10 === 0) tm.eff = tm.lab.map((v, k) => 0.5 * v + 0.5 * tm.acc[k] / tm.n); }
      }
      dets.push({ x: p[0], y: p[1], w: p[2], h: p[3], s: p[4], cx: p[0] + p[2] / 2, cy: p[1] + p[3] / 2, team, hist: ft.n > 6 ? ft.hist : null, lab: ft.lab });
    }
    timing.feat += performance.now() - t1;
    const maxH = dets.length ? Math.max(...dets.map(d => d.h)) / meta.height : 0;
    // Estados de escena: 1 juego visible · 2 primer plano · 3 interrupción · 4 plano no clasificable (público, publicidad, banquillo)
    const scene = maxH >= 0.35 ? 2 : (st.green >= 0.3 && dets.length >= 4) ? 1 : (st.green >= 0.3 ? 3 : 4);
    const active = scene === 1;
    t1 = performance.now();
    tracker.update(si, t, (scene === 1 || scene === 2) ? dets : []); // en primeros planos también se siguen jugadores (dorsales grandes)
    timing.track += performance.now() - t1;
    // --- Balón: Nivel 2 (regiones a resolución original) ---
    t1 = performance.now();
    const rois = []; const ballC = G.balls.map(b => [r1(b[0]), r1(b[1]), r1(b[2]), Math.round(b[3] * 1000) / 1000, 0]);
    if (active && !keyOnly) {
      const centers = [];
      if (ball && t - ball.t < 1.2) centers.push([ball.x, ball.y, ball.h || 60, 'balón']);
      const trs = tracker.active.filter(tr => tr.miss === 0);
      const tgt = trs.filter(tr => hints.has(tr.id) || (targetTeams.has(tr.team) && tr.reads.some(r => targetDorsals.has(String(r[0])) && r[1] >= 50)));
      tgt.sort((a, b) => (hints.has(b.id) ? 1 : 0) - (hints.has(a.id) ? 1 : 0));
      for (const tr of tgt) centers.push([tr.cx, tr.cy + tr.h * 0.35, tr.h, 'objetivo']);
      for (const b of G.balls) if (b[3] >= 0.15) centers.push([b[0], b[1], 60, 'candidato']);
      if (centers.length < mode.roiMax) { // búsqueda rotatoria cuando el balón está perdido
        const cols = Math.max(2, Math.round(meta.width / 640)), rows = Math.max(1, Math.round(meta.height / 640));
        const c = rr++ % (cols * rows); centers.push([(c % cols + 0.5) * meta.width / cols, (Math.floor(c / cols) + 0.5) * meta.height / rows, meta.height / rows / 4, 'búsqueda']);
      }
      const roiS = MODELS[roiKey].size;
      for (const [cx, cy, h, why] of centers) {
        if (rois.length >= mode.roiMax) break;
        if (rois.some(r => cx > r[0] && cx < r[0] + r[2] && cy > r[1] && cy < r[1] + r[3])) continue;
        const side = Math.round(Math.max(128, Math.min(roiS, why === 'búsqueda' ? roiS : 4 * h)));
        const sx = Math.max(0, Math.min(meta.width - side, cx - side / 2)), sy = Math.max(0, Math.min(meta.height - side, cy - side / 2));
        const R = await detect(roiKey, frame, sx, sy, Math.min(side, meta.width), Math.min(side, meta.height), enh);
        rois.push([Math.round(sx), Math.round(sy), side, side]);
        for (const b of R.balls) ballC.push([r1(b[0]), r1(b[1]), r1(b[2]), Math.round(b[3] * 1000) / 1000, 1]);
      }
    }
    timing.roi += performance.now() - t1;
    // seguimiento del balón (para guiar las regiones)
    // Seguimiento temporal del balón para guiar las regiones: se elige el candidato coherente con la trayectoria anterior,
    // no el de mayor puntuación. Solo se reinicia con un candidato muy seguro tras perder el balón.
    let bestB = null;
    { const k = meta.height / 720; const cam = tracker.cam || [0, 0];
      const pred = ball ? { x: ball.x + (ball.vx || 0) * (t - ball.t) + cam[0], y: ball.y + (ball.vy || 0) * (t - ball.t) + cam[1] } : null;
      const gate = ball ? (30 + 90 * Math.min(1, t - ball.t)) * k + 0.6 * Math.hypot(ball.vx || 0, ball.vy || 0) * Math.min(1, t - ball.t) : 0;
      const cs = ballC.filter(b => b[3] >= 0.2);
      if (pred) { let bd = Infinity; for (const b of cs) { const d = Math.hypot(b[0] - pred.x, b[1] - pred.y); if (d < gate && d - 40 * b[3] < bd) { bd = d - 40 * b[3]; bestB = b; } } }
      if (!bestB && (!ball || t - ball.t > 0.5)) bestB = cs.filter(b => b[3] >= 0.45).sort((a, b) => b[3] - a[3])[0] || null;
      if (bestB) { const nb = { x: bestB[0], y: bestB[1], t, h: ball ? ball.h : 60, vx: 0, vy: 0 }; if (ball && t > ball.t) { nb.vx = 0.5 * (ball.vx || 0) + 0.5 * (bestB[0] - ball.x - cam[0]) / (t - ball.t); nb.vy = 0.5 * (ball.vy || 0) + 0.5 * (bestB[1] - ball.y - cam[1]) / (t - ball.t); } ball = nb; } }
    // --- OCR selectivo (también en primeros planos e interrupciones: aportan dorsales para identificar después) ---
    if ((scene === 1 || scene === 2 || scene === 3) && !keyOnly) {
      let n = 0;
      const ocrGap = tr => { const nums = new Set(tr.reads.filter(r => r[1] >= 60).map(r => r[0])); if (nums.size >= 2) return 0.5; /* conflicto: más lecturas */ if (consensusOf(tr.reads)) return 3; /* consenso: seguir comprobando a ritmo bajo */ return targetTeams.has(tr.team) ? 0.5 : 1.2; };
      const cands = tracker.active.filter(tr => tr.miss === 0 && tr.h >= 40 && t - tr.ocrAt > ocrGap(tr) && tr.reads.length < 40)
        .filter(tr => !tracker.active.some(o => o !== tr && o.miss === 0 && iou([o.cx - o.w / 2, o.cy - o.h / 2, o.w, o.h], [tr.cx - tr.w / 2, tr.cy - tr.h / 2, tr.w, tr.h]) > 0.15))
        .sort((a, b) => (targetTeams.has(b.team) - targetTeams.has(a.team)) || b.h - a.h);
      for (const tr of cands) { if (n >= ocrMax) break; if (await requestOCR(frame, tr, si, t)) n++; }
    }
    frame.close();
    block.samples.push([si, Math.round(t * 1000) / 1000, active ? 1 : 0, Math.round(st.green * 100) / 100, dets.length, ballC, rois, keyOnly ? 1 : 0, tracker.cam ? Math.round(tracker.cam[0]) : 0, tracker.cam ? Math.round(tracker.cam[1]) : 0, scene]);
    si++;
    // --- Inactividad y vigilancia ligera ---
    let ret = {};
    if (active) {
      if (inactiveSince != null && t - inactiveSince >= 8) block.skipped.push([inactiveSince, t, surveil || 'sin juego visible']);
      inactiveSince = null; lastActive = t; surveil = null; if (keyOnly) ret.keyOnly = false;
    } else {
      if (inactiveSince == null) { inactiveSince = t; surveil = scene === 2 ? 'primer plano (se siguen leyendo dorsales)' : scene === 4 ? 'plano no clasificable (público, banquillo, publicidad o posible repetición)' : 'interrupción o terreno de juego sin juego (descanso, antes o después del partido)'; }
      if (!keyOnly && t - inactiveSince >= 8 && cfg.mode !== 'precision' && scene !== 2) ret.keyOnly = true;
    }
    // --- Presupuesto de tiempo ---
    const el = performance.now() - wall0; const prog = (t - tStart) / Math.max(1, tEnd - tStart);
    if (prog > 0.05 && cfg.mode !== 'precision') {
      const proj = el / prog;
      if (proj > budgetMs && fps > mode.minFps) { fps = Math.max(mode.minFps, fps * 0.8); if (!curReduced) { curReduced = [t, null]; reduced.push(curReduced); } }
      else if (proj < budgetMs * 0.85 && fps < fpsMax) { fps = Math.min(fpsMax, fps * 1.1); if (fps >= fpsMax && curReduced) { curReduced[1] = t; curReduced = null; } }
    }
    if (si % 10 === 0) post({ type: 'progress', t, tEnd, elapsed: el, fps, active, persons: dets.length, ball: !!bestB, tracks: tracker.active.length, timing, ocr: ocrStat });
    if (t >= blockEnd) { if (curReduced) curReduced[1] = t; flushBlock(false); if (curReduced) { curReduced = [t, null]; reduced.push(curReduced); } blockEnd += blockLen; }
    lastFrameWall = performance.now();
    return ret;
  }, {});
  if (inactiveSince != null && meta.duration - inactiveSince >= 8) block.skipped.push([inactiveSince, meta.duration, surveil]);
  if (curReduced) curReduced[1] = tEnd;
  // Esperar las lecturas de dorsal pendientes para no perder evidencias del final del partido
  const w0 = performance.now(); while (ocrPending.size && performance.now() - w0 < 60000 && !cancelled) await new Promise(r => setTimeout(r, 100));
  flushBlock(true);
  self._tracker = null;
  post({ type: 'done', cancelled, elapsed: performance.now() - wall0, timing, fps });
}

/* ---------------- Pasada B: regiones adicionales en segmentos (otro jugador / refinamiento) ---------------- */
async function roiPass(cfg) {
  cancelled = false; const mode = MODES[cfg.mode] || MODES.smart; await init(['nano']); if (mode.roi === 's' && !(bench.nano > 150)) { try { await init(['s']); } catch (e) {} } const roiKey = sessions[roiModelFor(mode)] ? roiModelFor(mode) : 'nano';
  const want = new Map(cfg.items.map(it => [Math.round(it.t * 1000), it])); // t(ms) -> {si, centers:[[cx,cy,h]]}
  const out = []; const wall0 = performance.now();
  for (const [a, b] of cfg.segments) {
    if (cancelled) break;
    await decodeRange(syncAtOrBefore(a), sampleIndexAfter(b), async (frame, t) => {
      const it = want.get(Math.round(t * 1000));
      if (it) {
        const roiS = MODELS[roiKey].size; const res = { si: it.si, balls: [], rois: [] };
        for (const [cx, cy, h] of it.centers) {
          const side = Math.round(Math.max(128, Math.min(roiS, 4 * h)));
          const sx = Math.max(0, Math.min(meta.width - side, cx - side / 2)), sy = Math.max(0, Math.min(meta.height - side, cy - side / 2));
          const R = await detect(roiKey, frame, sx, sy, side, side, null);
          res.rois.push([Math.round(sx), Math.round(sy), side, side]);
          for (const bb of R.balls) res.balls.push([r1(bb[0]), r1(bb[1]), r1(bb[2]), Math.round(bb[3] * 1000) / 1000, 1]);
        }
        out.push(res);
      }
      frame.close();
    });
    post({ type: 'roiProgress', done: out.length, total: want.size });
  }
  post({ type: 'roiDone', results: out, elapsed: performance.now() - wall0 });
}

/* ---------------- Segunda pasada temporal: verificación de contactos a mayor frecuencia ----------------
   Recibe candidatos de contacto, vuelve a decodificar el vídeo original alrededor de cada uno (fotogramas nuevos, no las
   muestras de la primera pasada) y analiza balón y jugadores en la región a resolución original. */
async function verifyPass(cfg) {
  cancelled = false; const mode = MODES[cfg.mode] || MODES.smart; await init(['nano']);
  if (mode.roi === 's' && !(bench.nano > 150)) { try { await init(['s']); } catch (e) {} }
  const key = sessions[roiModelFor(mode)] ? roiModelFor(mode) : 'nano';
  const fps = cfg.fps || 15; const items = cfg.items.slice().sort((a, b) => a.t0 - b.t0);
  // fusionar ventanas cercanas para decodificar cada tramo una sola vez
  const wins = []; for (const it of items) { const l = wins[wins.length - 1]; if (l && it.t0 <= l.t1 + 0.5) { l.t1 = Math.max(l.t1, it.t1); l.items.push(it); } else wins.push({ t0: it.t0, t1: it.t1, items: [it] }); }
  const out = {}; for (const it of items) out[it.key] = { frames: [], fps };
  const w0 = performance.now(); let done = 0, inf = 0;
  for (const w of wins) {
    if (cancelled) break; let next = w.t0;
    await decodeRange(syncAtOrBefore(w.t0), Math.min(V.n, sampleIndexAfter(w.t1) + 2), async (frame, t) => {
      if (t + 1e-4 >= next && t >= w.t0 - 1e-3 && t <= w.t1 + 1e-3) {
        next = t + 1 / fps;
        for (const it of w.items) {
          if (t < it.t0 - 1e-3 || t > it.t1 + 1e-3) continue;
          const [rx, ry, rw, rh] = it.rect; const side = Math.round(Math.min(Math.max(meta.width, meta.height), Math.max(320, 1.25 * Math.max(rw, rh))));
          const sx = Math.max(0, Math.min(meta.width - side, rx + rw / 2 - side / 2)), sy = Math.max(0, Math.min(meta.height - side, ry + rh / 2 - side / 2));
          const R = await detect(key, frame, sx, sy, Math.min(side, meta.width), Math.min(side, meta.height), null); inf++;
          out[it.key].frames.push({ t: Math.round(t * 1000) / 1000, balls: R.balls.map(b => [r1(b[0]), r1(b[1]), r1(b[2]), Math.round(b[3] * 1000) / 1000]), persons: R.persons.map(p => [r1(p[0]), r1(p[1]), r1(p[2]), r1(p[3]), Math.round(p[4] * 100) / 100]) });
        }
      }
      frame.close();
    });
    done += w.items.length; post({ type: 'verifyProgress', done, total: items.length });
  }
  post({ type: 'verifyDone', results: out, elapsed: performance.now() - w0, inferences: inf, model: key, fps });
}

/* ---------------- Fotogramas concretos (calibración, miniaturas, selección manual) ---------------- */
async function grabFrames(cfg) {
  // cfg.times: [t], cfg.withDetect: bool, cfg.maxW
  const res = []; const times = cfg.times.slice().sort((a, b) => a - b);
  if (cfg.withDetect && !sessions.nano && !sessions.s) await init(['nano'], { cpuOnly: true });
  let i = 0;
  for (const t of times) {
    i++; post({ type: 'framesProgress', reqId: cfg.reqId, i, n: times.length });
    let got = null; const ctl = { abort: false }; const timer = setTimeout(() => { ctl.abort = true; }, 20000);
    try {
      await decodeRange(syncAtOrBefore(t), Math.min(V.n, sampleIndexAfter(t + 0.5) + 2), async (frame, ft) => {
        if (!got && ft + 1e-3 >= t) {
          const W = Math.min(cfg.maxW || 960, meta.width), H = Math.round(meta.height * W / meta.width);
          const c = new OffscreenCanvas(W, H); const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(frame, 0, 0, W, H);
          got = { t: ft, w: W, h: H, k: meta.width / W };
          if (cfg.withDetect) {
            const key = sessions.s ? 's' : 'nano';
            const G = await detect(key, frame, 0, 0, meta.width, meta.height, null);
            const img = x.getImageData(0, 0, W, H).data; got.players = [];
            for (const p of G.persons) { if (p[3] < 20) continue; const f = torsoFeature(img, W, H, p, got.k); if (f.lab && f.n > 8) got.players.push({ box: p.map(v => Math.round(v * 10) / 10), lab: f.lab, hist: Array.from(f.hist) }); }
          }
          got.bitmap = c.transferToImageBitmap(); ctl.abort = true; // ya tenemos el fotograma: no seguir decodificando
        }
        frame.close();
      }, ctl);
    } catch (e) { log('Fotograma en ' + Math.round(t) + ' s no disponible: ' + (e.message || e)); }
    clearTimeout(timer);
    if (got) res.push(got);
  }
  post({ type: 'frames', reqId: cfg.reqId, frames: res }, res.map(r => r.bitmap));
}

async function decodeBenchmark() {
  // Mide la velocidad real de decodificación en 3 segundos de vídeo desde la mitad del partido.
  const mid = meta.t0 + meta.duration * 0.5; const i0 = syncAtOrBefore(mid); const i1 = Math.min(V.n, sampleIndexAfter(mid + 3));
  let n = 0; const t0 = performance.now();
  await decodeRange(i0, i1, async (f) => { n++; f.close(); });
  const ms = performance.now() - t0; return { frames: n, ms, fps: n / (ms / 1000) };
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    
    if (m.cmd === 'init') post({ type: 'init', reqId: m.reqId, report: await init(m.models || ['nano'], { cpuOnly: !!m.cpuOnly }), version: ENGINE_VERSION });
    else if (m.cmd === 'probe') { const r = await probe(m.file && m.file.remote ? new RemoteFile(m.file.remote, m.file.size, m.file.name) : m.file); post({ type: 'probe', meta: r.meta, tables: r.tables }); }
    else if (m.cmd === 'benchDecode') post({ type: 'benchDecode', r: await decodeBenchmark() });
    else if (m.cmd === 'frames') await grabFrames(m);
    else if (m.cmd === 'analyze') await analyze(m.cfg);
    else if (m.cmd === 'roiPass') await roiPass(m.cfg);
    else if (m.cmd === 'verifyPass') await verifyPass(m.cfg);
    else if (m.cmd === 'ocrRes') { if (self._tracker) applyOcr(m, self._tracker); else pendingOcr.push(m); }
    else if (m.cmd === 'hints') { /* actualizado en analyze */ hintsUpdate = m.ids; }
    else if (m.cmd === 'pause') paused = true;
    else if (m.cmd === 'resume') { paused = false; pauseWake && pauseWake(); }
    else if (m.cmd === 'cancel') { cancelled = true; paused = false; pauseWake && pauseWake(); }
  } catch (err) { post({ type: 'error', cmd: m.cmd, msg: String(err && err.message || err) }); }
};
let pendingOcr = [], hintsUpdate = null; const ocrPending = new Set();
