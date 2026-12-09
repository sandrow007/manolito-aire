# GeoJSON TARGET para la capa Clima 2050

Este directorio es el punto de entrega del archivo **precalculado fuera de la
web** con TARGET/UMEP. La capa "Clima 2050" del frontend lo consume ya
generado; **TARGET no se ejecuta en el navegador** (sin Python ni WASM en el
frontend).

## Qué hay ahora mismo (dic-2026)

`clima_2050_target.geojson` YA NO es un marcador de posición: contiene los
**resultados reales publicados por los autores del estudio** (500 secciones
censales residenciales de Sevilla, de las 531 totales — las 31 marcadas como
excluidas por el filtro de exposición quedan fuera, igual que el artículo).
Procedencia y atribución en el `metadata` del propio archivo:

- Sola-Caraballo et al. (2026), *Urban Climate* 70:103156
  (doi.org/10.1016/j.uclim.2026.103156), grupo TEP-206 SATH, Universidad de
  Sevilla.
- Datos descargados del repositorio oficial del visor:
  github.com/j-sola-caraballo/seville-heat-risk (`data/secciones.geojson`
  y `data/estadisticas.json`).
- Conversión reproducible: `scripts/target/convertir_seville_heat_risk.py`.

Cobertura: **solo Sevilla** (el estudio no publica resultados para Mairena
del Aljarafe, Bollullos de la Mitación, Écija ni Tiflis; esas zonas simplemente
no aparecen en el archivo y la web no inventa su clase).

## Esquema mínimo

`FeatureCollection` con una feature por polígono. Geometría `Polygon` o
`MultiPolygon`.

Obligatorias en `properties` de cada feature:

| Propiedad    | Tipo           | Descripción                          |
| ------------ | -------------- | ------------------------------------ |
| `municipio`  | string         | Nombre del municipio                 |
| `area`       | string         | Nombre de la zona/área               |
| `risk_level` | entero 0–3     | Clase ordinal de riesgo              |

Opcionales (si faltan, la web muestra "no disponible" y no inventa nada).
El primer bloque son los índices del marco de Sola-Caraballo et al. (2026),
Urban Climate 70:103156, con los umbrales de Sevilla (Tabla 4 del artículo):

| Propiedad             | Tipo   | Descripción                                         |
| --------------------- | ------ | --------------------------------------------------- |
| `hazard_index`        | número | Score H (0–3): nº de índices ≥ P80 residencial      |
| `vulnerability_index` | número | Score V (0–3): nº de indicadores en su umbral       |
| `h_gt_tt`             | número | Horas >40 °C (umbral de mortalidad provincial)      |
| `hne`                 | número | Estrés nocturno: exceso >24 °C en horas nocturnas (°C·h) |
| `cdh`                 | número | Grados-hora >22 °C (demanda de refrigeración)       |
| `dias40`              | número | Días con máxima >40 °C                              |
| `noches_tropicales`   | número | Legado: noches Tmin>20 °C (NO es el HNe)            |
| `densidad_hab_km2`    | número | Densidad de población (filtro de exposición)        |
| `renta_media_ud`      | número | Renta media por unidad de consumo (INE)             |
| `mayores65_pct`       | número | % de personas de 65 años o más (INE)                |
| `pct_antes_1979`      | número | % de viviendas anteriores a 1979 (Catastro, NBE-79) |

`risk_level` es el score H (0–3) del marco: número de índices de
peligrosidad (h_gt_tt, hne, cdh) en o sobre el P80 de las zonas
residenciales. Los percentiles y umbrales aplicados quedan documentados en
`metadata.percentiles` y `metadata.umbrales` del archivo.

El archivo lo genera `scripts/target/procesar_target_clima2050.py` a partir
de la salida horaria de TARGET (rejilla de 100 m), aplicando ese marco
exacto; ver `scripts/target/README.md`.

Metadatos (se leen del primer feature que los declare, o del
`FeatureCollection`):

| Campo          | Valor esperado                    |
| -------------- | --------------------------------- |
| `source`       | `"TARGET"`                        |
| `scenario`     | `"RCP4.5"` o `"SSP2-4.5"`         |
| `year`         | `2050`                            |
| `resolution_m` | `100`                             |

## Validación

Antes de desplegar, compruébalo con el mismo validador que usa la web:

```bash
node scripts/validate-target-geojson.mjs
# o contra otra ruta:
node scripts/validate-target-geojson.mjs data/clima2050/target/clima_2050_target.geojson
```

`VÁLIDO` (exit 0) = la web lo usará como fuente TARGET. `NO VÁLIDO` (exit 1)
= la web caerá automáticamente a la emulación actual, con un aviso discreto
en consola, y nada se rompe.

## Comportamiento si el archivo falta o es inválido

- La capa, el popup y el informe PDF siguen con la **emulación actual**,
  byte a byte como antes.
- No se muestran errores en la interfaz; solo un `console.info` discreto.
- Jamás se inventan datos TARGET: los campos ausentes se muestran como
  "no disponible".
