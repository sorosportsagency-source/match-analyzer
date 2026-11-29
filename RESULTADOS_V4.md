# V4 (v4-1.0.0) — pruebas y comparación con v1 (fie-1.0.0)

## Pruebas unitarias e integración sintética
`node tests/v4core.test.js` → **32 correctas · 0 fallidas** (trayectoria del balón, huecos estimados, contacto fuerte/medio, pase/recepción/conducción/desvío, competencia entre jugadores cercanos, cruces, dorsal por segmentos y conflictos, enlace global de fragmentos, estados CONFIRMADO/DUDOSO/DESCARTADO, secuencias, firma de clip).

## Mismo vídeo, mismos ajustes (demo2.mp4, 46 s, 1080p, dorsal 8, modo Smart, Chrome sin GPU)
| | v1 (baseline) | V4 |
|---|---|---|
| Tiempo total | 80,8 s | 91,5 s (+13 %; incluye la segunda pasada) |
| Muestras analizadas | 234 | 280 |
| Muestras con balón | 62 | 74 |
| Lecturas OCR del dorsal | 2 | 7 |
| Anclajes de identidad | 1 | 3 (1 confirmado por consenso) |
| Fragmentos enlazados | 2 | 7 |
| Intervenciones | 3 (1 media, 2 baja) | 1 DUDOSO (pase, verificado a 15 fps) |
| Clips | 1 clip fusionado 0–33 s | 1 clip 0–20 s |
| Verificación MP4 final (tras lista de edición) | no existía | correcta |

**Lo que NO se puede afirmar todavía:** cuál de los dos acierta más. Sin vídeos anotados a mano (minuto, jugador y tipo de cada toque) no hay forma honesta de medir precisión ni de llegar a un 90 %. Las dos intervenciones «baja» de v1 tenían distancia balón-pie 0,28–0,29 sin cambio de trayectoria; V4 las descarta por esa razón, pero no está comprobado contra la realidad.

## Limitaciones
- Sin modelo ReID ni detector entrenado para fútbol (no hay pesos gratuitos utilizables en navegador): la identidad depende de dorsal, equipo y continuidad.
- En CPU el análisis es más lento que el tiempo real; con GPU (WebGPU) es bastante más rápido.
