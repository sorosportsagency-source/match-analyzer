/* Envoltorio del worker de Tesseract: los datos de idioma se sirven con extensión admitida por el alojamiento. */
const __f = self.fetch.bind(self);
self.fetch = (u, o) => { const s = String(u && u.url || u); return __f(s.endsWith('eng.traineddata.gz') ? s.replace('eng.traineddata.gz', 'eng-traineddata.wasm') : u, o); };
importScripts('worker.min.js');
