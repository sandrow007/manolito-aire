# -*- coding: utf-8 -*-
"""
procesar_target_clima2050.py — Manolit∞ Aire (dic-2026)
==========================================================================
Genera data/clima2050/target/clima_2050_target.geojson a partir de la
salida de una simulación TARGET (temperatura del aire horaria por celda de
100 m), aplicando EXACTAMENTE el marco de riesgo climático del artículo:

  Sola-Caraballo, J., López-Cabeza, V. P., Serrano-Jiménez, A.,
  Rivera-Gómez, C. y Galán-Marín, C. (2026). «A predictive framework for
  urban climate risk: Mapping heat hazard and socioeconomic vulnerability
  at high resolution scenarios». Urban Climate, 70, 103156.
  doi.org/10.1016/j.uclim.2026.103156

UMBRALES (Tabla 4 del artículo, caso Sevilla):
  - H>Tt (hours above trigger temperature): horas con T > 40 °C, umbral de
    mortalidad epidemiológica de la provincia de Sevilla (Díaz et al., 2015).
  - HNe (nocturnal heat excess): exceso acumulado (°C·h) por encima de
    24 °C en todas las horas nocturnas (P95 de la Tmin estival;
    He et al., 2022 / Royé et al., 2021).
  - CDH (cooling degree hours): carga acumulada (°C·h) por encima de 22 °C,
    confort interior (Salata et al., 2022).
  - Exposición: filtro de densidad ≥ 1200 hab/km² (Eurostat: umbrales
    urbanos 300-1500; 1200 fijado empíricamente para Sevilla). Las zonas
    bajo el filtro quedan FUERA de la evaluación, igual que el artículo.
  - Vulnerabilidad: renta media/ud ≤ P20 residencial, % ≥65 años ≥ P80
    residencial, % viviendas <1979 (NBE-79) ≥ P80 residencial.

PUNTAJE (mismo que el artículo): cada índice da una puntuación binaria
(0 = bajo el percentil, 1 = en o sobre él); se suman sin pesos:
  hazard_index (H) = 0-3 → risk_level (clase ordinal que pinta la web)
  vulnerability_index (V) = 0-3
Los valores CONTINUOS de cada índice también se conservan por feature.

USO:
  python scripts/target/procesar_target_clima2050.py \
      --grid salida_target_grid.geojson \
      --master data/andalucia_clima_2050.geojson \
      [--poblacion poblacion_seccion.csv] \
      [--hora-inicio "2050-08-07T00:00:00"] \
      --salida data/clima2050/target/clima_2050_target.geojson

  --grid   GeoJSON de celdas de 100 m. Cada feature (Polygon/MultiPolygon)
           lleva properties.horas: lista de temperaturas horarias (°C) de
           la misma longitud para todas las celdas, y opcionalmente
           metadata.hora_inicio (ISO) en la colección (o se pasa por CLI).
  --master GeoJSON de polígonos (secciones/áreas), con las propiedades de
           siempre (municipio, area, risk_level) y, si ya cruzaron, las
           medidas oficiales renta_media_ud, mayores65_pct y
           pct_antes_1979 (preprocesar_ine_vulnerabilidad.py).
  --poblacion CSV opcional (cusec,poblacion) para el filtro de exposición
           por densidad. Si falta, todas las zonas cuentan como
           residenciales (se documenta en metadata.exposicion_filtro).

Nada se inventa: celdas sin serie horaria no entran; zonas sin celda
asignada se quedan fuera del archivo (la web no pinta un "no disponible"
inventado para la clase, solo la ausencia). Los percentiles se calculan con
interpolación lineal (método 'linear' de numpy) y quedan documentados en
metadata.percentiles.
"""

import argparse
import csv
import json
import math
import os
import sys
from datetime import datetime, timedelta

# ---------------- Umbrales del artículo (Tabla 4, Sevilla) ----------------
TRIGGER_GT_TT = 40.0       # °C, H>Tt (Díaz et al., 2015)
UMBRAL_HNE = 24.0          # °C, estrés nocturno (He et al., 2022)
BASE_CDH = 22.0            # °C, confort interior (Salata et al., 2022)
DENSIDAD_MIN = 1200.0      # hab/km², filtro de exposición (Eurostat)
HORAS_NOCHE_DEF = [21, 22, 23, 0, 1, 2, 3, 4, 5, 6]  # hora local de cada registro

KM2_POR_M2 = 1e-6
GRADO_LAT_M = 111320.0


# ---------------------------------------------------------------------------
# Percentil con interpolación lineal (método por defecto de numpy)
# ---------------------------------------------------------------------------
def percentil_lineal(valores, q):
    xs = sorted(v for v in valores if v is not None)
    if not xs:
        return None
    if len(xs) == 1:
        return xs[0]
    pos = (len(xs) - 1) * (q / 100.0)
    lo = int(pos)
    hi = min(lo + 1, len(xs) - 1)
    frac = pos - lo
    return xs[lo] + (xs[hi] - xs[lo]) * frac


def numero(v):
    if v is None or v == '':
        return None
    try:
        n = float(v)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Punto en polígono por ray casting (anillos completos, coords planar)
# ---------------------------------------------------------------------------
def punto_en_anillo(lon, lat, anillo):
    dentro = False
    j = len(anillo) - 1
    for i in range(len(anillo)):
        xi, yi = anillo[i]
        xj, yj = anillo[j]
        if (yi > lat) != (yj > lat):
            x_int = (xj - xi) * (lat - yi) / (yj - yi) + xi
            if lon < x_int:
                dentro = not dentro
        j = i
    return dentro


def punto_en_multi(lon, lat, multi):
    """multi: lista de polígonos, cada uno lista de anillos [exterior, huecos]."""
    for poli in multi:
        if not poli:
            continue
        if not punto_en_anillo(lon, lat, poli[0]):
            continue
        hueco = any(punto_en_anillo(lon, lat, h) for h in poli[1:])
        if not hueco:
            return True
    return False


def multi_de_geometry(geom):
    if not geom:
        return None
    if geom.get('type') == 'Polygon':
        return [geom.get('coordinates') or []]
    if geom.get('type') == 'MultiPolygon':
        return geom.get('coordinates') or []
    return None


def centroide_de_multi(multi):
    """Centroide barato: media de los vértices del primer anillo del primer
    polígono. Suficiente para asignar una celda a su zona por centroide."""
    anillo = multi and multi[0] and multi[0][0]
    if not anillo:
        return None
    sx = sy = 0.0
    for x, y in anillo:
        sx += x
        sy += y
    n = len(anillo)
    return (sx / n, sy / n)


def area_m2_de_multi(multi, lat_ref):
    """Área planar aproximada en m² (fórmula de Gauss con escala por
    latitud). Solo se usa para la densidad de exposición."""
    esc_x = math.cos(math.radians(lat_ref)) * GRADO_LAT_M
    esc_y = GRADO_LAT_M
    total = 0.0
    for poli in multi or []:
        for k, anillo in enumerate(poli or []):
            if len(anillo) < 3:
                continue
            s = 0.0
            for i in range(len(anillo)):
                x1, y1 = anillo[i]
                x2, y2 = anillo[(i + 1) % len(anillo)]
                s += (x1 * esc_x) * (y2 * esc_y) - (x2 * esc_x) * (y1 * esc_y)
            s = abs(s) / 2.0
            total += s if k == 0 else -s
    return total


# ---------------------------------------------------------------------------
# Índices horarios por celda (Tabla 4 del artículo)
# ---------------------------------------------------------------------------
def indices_celda(horas, hora_inicio, horas_noche):
    """Devuelve dict con h_gt_tt (h), hne (°C·h), cdh (°C·h), dias40 (días)
    y noches_tropicales (noches Tmin>20 °C, suplemento legado documentado)."""
    h_gt_tt = 0
    hne = 0.0
    cdh = 0.0
    dias_max = {}
    noches_min = {}
    t0 = hora_inicio
    for i, t in enumerate(horas):
        t = numero(t)
        if t is None:
            continue
        hora_local = (t0 + timedelta(hours=i)).hour if t0 else None
        dia = (t0 + timedelta(hours=i)).date().isoformat() if t0 else i // 24
        if t > TRIGGER_GT_TT:
            h_gt_tt += 1
        exceso_cdh = t - BASE_CDH
        if exceso_cdh > 0:
            cdh += exceso_cdh
        es_noche = hora_local in horas_noche if hora_local is not None else (i % 24) in horas_noche
        if es_noche and t > UMBRAL_HNE:
            hne += t - UMBRAL_HNE
        # máximas por día y mínimas por noche (suplemento, no del artículo)
        if dia not in dias_max or t > dias_max[dia]:
            dias_max[dia] = t
        if es_noche and (dia not in noches_min or t < noches_min[dia]):
            noches_min[dia] = t
    dias40 = sum(1 for v in dias_max.values() if v > 40.0)
    noches_trop = sum(1 for v in noches_min.values() if v > 20.0)
    return {
        'h_gt_tt': h_gt_tt,
        'hne': round(hne, 1),
        'cdh': round(cdh, 1),
        'dias40': dias40,
        'noches_tropicales': noches_trop,
    }


def media_indices(lista):
    """Media de los índices continuos de las celdas de una zona (criterio
    documentado: media por celda, como el artículo agrega a sección)."""
    if not lista:
        return None
    n = len(lista)
    def media(k):
        vals = [d[k] for d in lista if d.get(k) is not None]
        return round(sum(vals) / len(vals), 2) if vals else None
    return {k: media(k) for k in ('h_gt_tt', 'hne', 'cdh', 'dias40', 'noches_tropicales') if media(k) is not None}, n


# ---------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description='Genera el GeoJSON TARGET de Clima 2050 aplicando el marco de Sola-Caraballo et al. (2026), Urban Climate 70, 103156.')
    ap.add_argument('--grid', required=True, help='GeoJSON de celdas 100 m con properties.horas (serie horaria de AT °C)')
    ap.add_argument('--master', default='data/andalucia_clima_2050.geojson')
    ap.add_argument('--poblacion', help='CSV opcional cusec,poblacion (filtro de exposición por densidad)')
    ap.add_argument('--hora-inicio', help='ISO del primer registro horario (si la colección grid no lo declara)')
    ap.add_argument('--salida', default='data/clima2050/target/clima_2050_target.geojson')
    args = ap.parse_args()

    with open(args.grid, encoding='utf-8') as f:
        grid = json.load(f)
    with open(args.master, encoding='utf-8') as f:
        master = json.load(f)

    hora_inicio = None
    iso = (grid.get('metadata') or {}).get('hora_inicio') or args.hora_inicio
    if iso:
        try:
            hora_inicio = datetime.fromisoformat(iso)
        except ValueError:
            sys.exit('hora_inicio no es ISO válida: ' + str(iso))

    poblacion = {}
    if args.poblacion:
        with open(args.poblacion, encoding='utf-8-sig', newline='') as f:
            lector = csv.reader(f, delimiter=';' if ';' in f.read(2048) else ',')
            f.seek(0)
            cab = next(lector, None) or []
            cols = [c.strip().lower() for c in cab]
            try:
                i_id = cols.index('cusec')
                i_pob = next(i for i, c in enumerate(cols) if 'pob' in c or 'hab' in c)
            except (ValueError, StopIteration):
                sys.exit('El CSV de población necesita columnas cusec y población. Cabecera: ' + str(cab))
            for fila in lector:
                if len(fila) > max(i_id, i_pob):
                    p = numero(fila[i_pob].replace('.', '').replace(',', '.'))
                    if p is not None:
                        poblacion[fila[i_id].strip()] = p

    # Celdas válidas con su serie horaria.
    celdas = []
    for f in grid.get('features', []):
        horas = f.get('properties', {}).get('horas')
        if not isinstance(horas, list) or len(horas) < 24:
            continue
        multi = multi_de_geometry(f.get('geometry'))
        cen = centroide_de_multi(multi)
        if not multi or not cen:
            continue
        celdas.append({'multi': multi, 'cen': cen, 'horas': horas})
    print(f'{len(celdas)} celdas con serie horaria válida')

    # Zonas del master.
    zonas = []
    for f in master.get('features', []):
        multi = multi_de_geometry(f.get('geometry'))
        if not multi:
            continue
        zonas.append({'props': f.get('properties', {}), 'multi': multi})

    # Asignar celdas a zonas por centroide (bboxes primero para no recorrer todo).
    bboxes = []
    for z in zonas:
        xs, ys = [], []
        def pasear(c):
            if isinstance(c[0], float) or isinstance(c[0], int):
                xs.append(c[0]); ys.append(c[1])
            else:
                for cc in c:
                    pasear(cc)
        for poli in z['multi']:
            for anillo in poli:
                for x, y in anillo:
                    xs.append(x); ys.append(y)
        bboxes.append((min(xs), min(ys), max(xs), max(ys)) if xs else None)

    for zi, z in enumerate(zonas):
        z['celdas'] = []
        if bboxes[zi] is None:
            continue
        w, s, e, n = bboxes[zi]
        for cel in celdas:
            cx, cy = cel['cen']
            if cx < w or cx > e or cy < s or cy > n:
                continue
            if punto_en_multi(cx, cy, z['multi']):
                z['celdas'].append(cel)

    # Índices por celda y agregación por zona.
    for cel in celdas:
        cel['idx'] = indices_celda(cel['horas'], hora_inicio, HORAS_NOCHE_DEF)

    # Filtro de exposición por densidad (si hay población).
    for z in zonas:
        p = z['props']
        cen = centroide_de_multi(z['multi'])
        lat_ref = cen[1] if cen else 37.4
        pob = None
        cusec = str(p.get('cusec') or p.get('seccion') or '').strip()
        if cusec and cusec in poblacion:
            pob = poblacion[cusec]
        if pob is None:
            import re as _re
            m = _re.search(r'\b(\d{10})\b', str(p.get('area') or ''))
            if m and m.group(1) in poblacion:
                pob = poblacion[m.group(1)]
        if pob is not None:
            km2 = area_m2_de_multi(z['multi'], lat_ref) * KM2_POR_M2
            z['densidad'] = round(pob / km2, 1) if km2 > 0 else None
        else:
            z['densidad'] = None

    filtro_activo = bool(poblacion)
    residenciales = [z for z in zonas
                     if not filtro_activo or (z['densidad'] is not None and z['densidad'] >= DENSIDAD_MIN)]

    # Percentiles P80/P20 sobre las distribuciones RESIDENCIALES (artículo).
    def p80(k):
        return percentil_lineal([z['media'].get(k) for z in residenciales if z.get('media') and z['media'].get(k) is not None], 80)
    def p20_prop(k):
        return percentil_lineal([z['props'].get(k) for z in residenciales if z['props'].get(k) is not None], 20)
    def p80_prop(k):
        return percentil_lineal([z['props'].get(k) for z in residenciales if z['props'].get(k) is not None], 80)

    for z in zonas:
        m, n = media_indices([cel['idx'] for cel in z['celdas']]) if z['celdas'] else (None, 0)
        z['media'] = m
        z['n_celdas'] = n

    percentiles = {
        'h_gt_tt_p80': p80('h_gt_tt'),
        'hne_p80': p80('hne'),
        'cdh_p80': p80('cdh'),
        'renta_media_ud_p20': p20_prop('renta_media_ud'),
        'mayores65_pct_p80': p80_prop('mayores65_pct'),
        'pct_antes_1979_p80': p80_prop('pct_antes_1979'),
    }

    features_salida = []
    for z in residenciales:
        if not z.get('media'):
            continue  # sin celda TARGET: fuera, nada se inventa
        m = z['media']
        p = z['props']
        binarios_h = []
        for k, p80v in (('h_gt_tt', percentiles['h_gt_tt_p80']),
                        ('hne', percentiles['hne_p80']),
                        ('cdh', percentiles['cdh_p80'])):
            if m.get(k) is None or p80v is None:
                continue
            binarios_h.append(1 if m[k] >= p80v else 0)
        if len(binarios_h) < 3:
            continue  # falta un índice: sin score, fuera (nada inventado)
        H = sum(binarios_h)

        binarios_v = []
        renta = p.get('renta_media_ud')
        if renta is not None and percentiles['renta_media_ud_p20'] is not None:
            binarios_v.append(1 if renta <= percentiles['renta_media_ud_p20'] else 0)
        may65 = p.get('mayores65_pct')
        if may65 is not None and percentiles['mayores65_pct_p80'] is not None:
            binarios_v.append(1 if may65 >= percentiles['mayores65_pct_p80'] else 0)
        a79 = p.get('pct_antes_1979')
        if a79 is not None and percentiles['pct_antes_1979_p80'] is not None:
            binarios_v.append(1 if a79 >= percentiles['pct_antes_1979_p80'] else 0)
        V = sum(binarios_v) if binarios_v else None

        props_salida = {
            'municipio': p.get('municipio') or p.get('m') or '',
            'area': p.get('area') or p.get('a') or '',
            'risk_level': H,
            'hazard_index': H,
            'vulnerability_index': V,
        }
        for k in ('h_gt_tt', 'hne', 'cdh', 'dias40', 'noches_tropicales'):
            if m.get(k) is not None:
                props_salida[k] = m[k]
        if z['densidad'] is not None:
            props_salida['densidad_hab_km2'] = z['densidad']
        for k in ('renta_media_ud', 'mayores65_pct', 'pct_antes_1979'):
            if p.get(k) is not None:
                props_salida[k] = p[k]
        features_salida.append({
            'type': 'Feature',
            'properties': props_salida,
            'geometry': {'type': 'MultiPolygon', 'coordinates': z['multi']}
            if len(z['multi']) > 1 else {'type': 'Polygon', 'coordinates': z['multi'][0]},
        })

    coleccion = {
        'type': 'FeatureCollection',
        'metadata': {
            'source': 'TARGET',
            'scenario': 'RCP4.5',
            'year': 2050,
            'resolution_m': 100,
            'placeholder': False,
            'framework': 'Sola-Caraballo et al. (2026), Urban Climate 70, 103156 (doi.org/10.1016/j.uclim.2026.103156): Hazard (H>Tt + HNe + CDH) × Vulnerabilidad (renta + 65+ + <1979), binario vs percentiles residenciales, scores sin pesos.',
            'risk_level_significado': 'score H (0-3): número de índices de peligrosidad en o sobre el P80 residencial (h_gt_tt, hne, cdh). Es el hazard_index del marco; la vulnerabilidad va aparte en vulnerability_index.',
            'umbrales': {
                'h_gt_tt_c': TRIGGER_GT_TT,
                'hne_c': UMBRAL_HNE,
                'cdh_base_c': BASE_CDH,
                'densidad_min_hab_km2': DENSIDAD_MIN,
                'nbe_79': 1979,
            },
            'horas_noche': HORAS_NOCHE_DEF,
            'hora_inicio': iso or 'no indicada',
            'percentiles': percentiles,
            'exposicion_filtro': ('densidad ≥ 1200 hab/km² aplicada; zonas bajo el umbral excluidas' if filtro_activo else 'sin CSV de población: todas las zonas cuentan como residenciales'),
            'agregacion': 'media de celdas de 100 m por zona (criterio documentado)',
            'noches_tropicales_nota': 'suplemento legado (noches con Tmin > 20 °C); NO es el HNe del artículo, que es el campo hne.',
        },
        'features': features_salida,
    }

    os.makedirs(os.path.dirname(args.salida) or '.', exist_ok=True)
    with open(args.salida, 'w', encoding='utf-8') as f:
        json.dump(coleccion, f, ensure_ascii=False, separators=(',', ':'))
    print(f'Guardado {args.salida}: {len(features_salida)} zonas residenciales con score (de {len(zonas)} del master)')


if __name__ == '__main__':
    main()
