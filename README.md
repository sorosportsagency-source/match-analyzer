# SOROSPORTS Match Analyzer

Herramienta de análisis de partidos y cortes de jugadores que funciona entera en el navegador (Chrome o Edge en ordenador).
Los vídeos se procesan en el dispositivo del usuario: no se suben a ningún servidor.

- Detección de jugadores y balón: YOLOX (Apache-2.0) con ONNX Runtime Web (WebGPU / WebAssembly).
- Lectura de dorsales: PP-OCRv3 (Apache-2.0); respaldo Tesseract.js (Apache-2.0).
- Lectura y exportación MP4 sin recodificar: mp4box.js (BSD-3) y mp4-muxer (MIT).
- Aislamiento para varios hilos: coi-serviceworker (MIT).

Publicado con GitHub Pages desde la rama `main`.
