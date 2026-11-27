/* Archivo remoto leído por trozos (peticiones HTTP Range), con la misma forma que un File: size, name y slice(a,b).arrayBuffer().
   Permite analizar y cortar un vídeo de Veo sin descargarlo entero. Solo funciona fuera del entorno cerrado de claude.ai
   (por ejemplo, en la versión web publicada en GitHub Pages), porque allí el navegador no bloquea las conexiones a otras webs. */
'use strict';
class RemoteFile {
  constructor(url, size, name) { this.url = url; this.size = size; this.name = name || 'video.mp4'; this.type = 'video/mp4'; this.remote = true; }
  static async open(url, name) {
    let r;
    try { r = await fetch(url, { method: 'HEAD', cache: 'no-store' }); }
    catch (e) { const err = new Error('El navegador bloqueó la conexión con el servidor del vídeo. Dentro de Claude no se pueden cargar enlaces: usa la versión web de la herramienta.'); err.code = 'blocked'; throw err; }
    if (!r.ok) throw new Error('El servidor del vídeo respondió ' + r.status + '. Comprueba que el enlace es correcto y que el partido es público.');
    const size = +r.headers.get('content-length');
    if (!size) throw new Error('El servidor no indica el tamaño del vídeo.');
    const ct = r.headers.get('content-type') || ''; if (ct && !/video|octet-stream|mp4/i.test(ct)) throw new Error('El enlace no apunta a un archivo de vídeo (' + ct + ').');
    return new RemoteFile(url, size, name || decodeURIComponent((url.split('?')[0].split('/').pop()) || 'video.mp4'));
  }
  toJSON() { return { remote: this.url, size: this.size, name: this.name }; }
  slice(a, b) {
    a = Math.max(0, Math.floor(a || 0)); b = Math.min(this.size, Math.floor(b == null ? this.size : b)); const self = this;
    return {
      size: Math.max(0, b - a),
      async arrayBuffer() {
        if (b <= a) return new ArrayBuffer(0);
        let last;
        for (let i = 0; i < 5; i++) {
          try {
            const r = await fetch(self.url, { headers: { Range: 'bytes=' + a + '-' + (b - 1) } });
            if (r.status !== 206 && !(r.status === 200 && a === 0 && b >= self.size)) throw new Error('El servidor no permite lectura por partes (' + r.status + ')');
            const buf = await r.arrayBuffer();
            if (buf.byteLength !== b - a) throw new Error('Lectura incompleta (' + buf.byteLength + ' de ' + (b - a) + ' bytes)');
            return buf;
          } catch (e) { last = e; await new Promise(z => setTimeout(z, 700 * (i + 1))); }
        }
        throw last;
      }
    };
  }
}
self.RemoteFile = RemoteFile;
