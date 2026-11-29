# Baseline v1 (motor fie-1.0.0)

Copia ejecutable del motor anterior, conservada para comparar resultados con V4 sobre los mismos vídeos.

- Abrir: `/baseline-v1/` en la versión web. Guarda sus datos aparte (base de datos `sorosports-analyzer-v1`).
- Etiqueta git: `v1-baseline`.

## Modelos (compartidos por ambos motores)
| Archivo | Modelo | Licencia | Uso |
|---|---|---|---|
| models/yolox_nano.wasm (+ _fp16) | YOLOX-Nano, COCO, entrada 416 | Apache-2.0 | detección global de personas y balón |
| models/yolox_s.part0/1.wasm (+ _fp16) | YOLOX-S, COCO, entrada 640 | Apache-2.0 | balón por regiones / modo Precision |
| models/ppocr_rec.wasm | PP-OCRv3 rec (RapidOCR 1.2.3) | Apache-2.0 | lectura de dorsales |
| tess/* | Tesseract.js 6.0.1 + eng 4.0.0 | Apache-2.0 | respaldo de dorsales |

## Dependencias
onnxruntime-web 1.22.0 (MIT), mp4box.js 0.5.4 (BSD-3), mp4-muxer 5.2.1 (MIT), coi-serviceworker 0.1.7 (MIT).

## Configuración v1
Fast 3 fps (mín. 1,5) · Smart 5 fps (mín. 2) · Precision 8 fps. Contacto: distancia balón-pie ≤ 0,55 × altura.
