# -*- coding: utf-8 -*-
"""
convertir_seville_heat_risk.py — Manolit∞ Aire (dic-2026)
==========================================================================
Convierte los resultados PUBLICADOS por los autores del estudio en el
GeoJSON que lee la capa "Clima 2050" (esquema TARGET alineado).

Fuente de los datos (resultados reales de la simulación TARGET del
artículo, ya con los scores calculados por sección censal):

  Sola-Caraballo, J., López-Cabeza, V. P., Serrano-Jiménez, A.,
  Rivera-Gómez, C. y Galán-Marín, C. (2026). «A predictive framework for
  urban climate risk». Urban Climate, 70, 103156.
  doi.org/10.1016/j.uclim.2026.103156
  Visor/datos: github.com/j-sola-caraballo/seville-heat-risk
  (data/secciones.geojson y data/estadisticas.json)

Mapeo al esquema de la web (data/clima2050/target/README.md):
  - risk_level      = H (score de peligrosidad 0-3, = hazard_index)
  - hazard_index    = H · vulnerability_index = V (0-3)
  - h_gt_tt         = h_sobre40 (horas >40 °C, umbral de mortalidad)
  - hne / cdh       = hne / cdh de los autores (°C·h)
  - densidad_hab_km2 = dens · poblacion = pob (extra)
  - renta_media_ud  = renta · mayores65_pct = p_mayor65
  - anyo_medio_construccion = anyo_edif (extra; el % de viviendas <1979 no
    existe en los datos de los autores: se omite, nunca se inventa)
  - cusec, distrito, barrio: identificadores tal cual.
  - Las 31 secciones que los autores marcan como excluidas (filtro de
    exposición, densidad < 1200 hab/km²) quedan FUERA del archivo, igual
    que el artículo.
  - dias40 y noches_tropicales no existen en los datos publicados: se
    omiten y la web los muestra como "no disponible".

USO:
  python scripts/target/convertir_seville_heat_risk.py \
      --entrada _sevilla_heat_secciones.geojson \
      --estadisticas _sevilla_heat_stats.json \
      --salida data/clima2050/target/clima_2050_target.geojson

El resultado se valida con: node scripts/validate-target-geojson.mjs
"""

import argparse
import json
import os


def numero(v):
    if v is None or v == '':
        return None
    try:
        n = float(v)
        return n if n == n and n not in (float('inf'), float('-inf')) else None
    except (TypeError, ValueError):
        return None


def entero_0_3(v):
    n = numero(v)
    return int(n) if n is not None and n in (0, 1, 2, 3) else None


def main():
    ap = argparse.ArgumentParser(description='Convierte data/secciones.geojson de seville-heat-risk al esquema TARGET de la web.')
    ap.add_argument('--entrada', required=True, help='secciones.geojson descargado del repositorio de los autores')
    ap.add_argument('--estadisticas', help='estadisticas.json del mismo repositorio (para metadata.percentiles)')
    ap.add_argument('--salida', default='data/clima2050/target/clima_2050_target.geojson')
    args = ap.parse_args()

    with open(args.entrada, encoding='utf-8') as f:
        secciones = json.load(f)

    percentiles = {}
    if args.estadisticas and os.path.exists(args.estadisticas):
        with open(args.estadisticas, encoding='utf-8') as f:
            stats = json.load(f)
        for k in ('h_sobre40', 'hne', 'cdh', 'renta', 'p_mayor65', 'anyo_edif', 'dens'):
            if isinstance(stats.get(k), dict):
                percentiles[k] = {'p20': stats[k].get('p20'), 'p80': stats[k].get('p80')}

    features = []
    for f in secciones.get('features', []):
        p = f.get('properties', {})
        if p.get('excluida'):
            continue  # filtro de exposición del artículo: fuera
        H = entero_0_3(p.get('H'))
        V = entero_0_3(p.get('V'))
        if H is None:
            continue  # sin score: fuera, nada se inventa
        props = {
            'municipio': 'Sevilla',
            'area': p.get('barrio') or str(p.get('cusec') or 'Zona sin identificar'),
            'risk_level': H,
            'hazard_index': H,
        }
        if V is not None:
            props['vulnerability_index'] = V
        # Identificadores y suplementos (extras tolerados por el esquema).
        if p.get('cusec'):
            props['cusec'] = p['cusec']
        if p.get('distrito'):
            props['distrito'] = p['distrito']
        # Índices continuos del marco (Tabla 4).
        pares = {
            'h_gt_tt': 'h_sobre40',
            'hne': 'hne',
            'cdh': 'cdh',
            'densidad_hab_km2': 'dens',
            'renta_media_ud': 'renta',
            'mayores65_pct': 'p_mayor65',
            'poblacion': 'pob',
            'anyo_medio_construccion': 'anyo_edif',
        }
        for destino, origen in pares.items():
            n = numero(p.get(origen))
            if n is not None:
                props[destino] = round(n, 1) if n != int(n) else int(n)
        # Binarios publicados por los autores (transparencia).
        for destino, origen in (('c_h_gt_tt', 'c_h40'), ('c_hne', 'c_hne'),
                                ('c_cdh', 'c_cdh'), ('c_renta', 'c_renta'),
                                ('c_mayores65', 'c_65'), ('c_edif', 'c_edif')):
            n = numero(p.get(origen))
            if n is not None:
                props[destino] = int(n)
        features.append({
            'type': 'Feature',
            'properties': props,
            'geometry': f.get('geometry'),
        })

    coleccion = {
        'type': 'FeatureCollection',
        'metadata': {
            'source': 'TARGET',
            'scenario': 'RCP4.5',
            'year': 2050,
            'resolution_m': 100,
            'placeholder': False,
            'framework': 'Sola-Caraballo et al. (2026), Urban Climate 70, 103156 (doi.org/10.1016/j.uclim.2026.103156): Hazard (H>Tt + HNe + CDH) × Vulnerabilidad (renta + 65+ + edificación <1979), binario vs percentiles residenciales, scores sin pesos.',
            'procedencia': 'Resultados PUBLICADOS por los autores del estudio en github.com/j-sola-caraballo/seville-heat-risk (data/secciones.geojson): simulación TARGET horaria a 100 m, TMY transformado a 2050 RCP4.5, periodo representativo 7-20 de agosto, calibrado con estaciones ciudadanas.',
            'atribucion': 'Sola-Caraballo et al. (2026), grupo TEP-206 SATH, Universidad de Sevilla. Artículo CC BY-NC-ND 4.0.',
            'risk_level_significado': 'score H (0-3): número de índices de peligrosidad en o sobre el P80 residencial (h_gt_tt, hne, cdh). vulnerability_index es el score V (0-3) aparte.',
            'umbrales': {
                'h_gt_tt_c': 40,
                'hne_c': 24,
                'cdh_base_c': 22,
                'densidad_min_hab_km2': 1200,
                'nbe_79': 1979,
                'renta_p20': 'score binario de renta: P20 de la distribución residencial',
            },
            'percentiles_publicados': percentiles or 'no disponibles',
            'exclusion_exposicion': 'Las 31 secciones marcadas excluida=true por los autores (densidad < 1200 hab/km²) quedan fuera del archivo.',
            'campos_ausentes': 'dias40 y noches_tropicales no existen en los datos publicados; la web los muestra como "no disponible". pct_antes_1979 no existe (los autores publican el año medio de construcción, anyo_medio_construccion).',
            'nota': 'Cobertura solo del municipio de Sevilla (el estudio no publica resultados para Mairena del Aljarafe, Bollullos de la Mitación, Écija ni Tiflis).',
        },
        'features': features,
    }

    os.makedirs(os.path.dirname(args.salida) or '.', exist_ok=True)
    with open(args.salida, 'w', encoding='utf-8') as f:
        json.dump(coleccion, f, ensure_ascii=False, separators=(',', ':'))
    print(f'Guardado {args.salida}: {len(features)} secciones (de {len(secciones.get("features", []))} en la fuente)')


if __name__ == '__main__':
    main()
