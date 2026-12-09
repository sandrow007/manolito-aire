# -*- coding: utf-8 -*-
"""
cruzar_con_master.py — Manolit∞ Aire (dic-2026)
==========================================================================
Cruza el GeoJSON TARGET real (data/clima2050/target/clima_2050_target.geojson,
convertido desde los datos publicados de Sola-Caraballo et al.) con el master
local data/andalucia_clima_2050.geojson, usando el CUSEC (10 dígitos) como
clave. Por cada sección de Sevilla del TARGET que coincide con el master:

  - GEOMETRÍA: se sustituye por la del master (los polígonos que pinta el
    resto de la app), no la del repositorio de los autores.
  - AREA: se adopta el texto del master ("Sección CUSEC · Distrito 0X"),
    para que el popup y el informe hablen con el mismo idioma que el resto
    de la web. El barrio/distrito de los autores se conserva aparte.
  - VULNERABILIDAD: renta_media_ud, mayores65_pct y pct_antes_1979 del
    master (INE/Catastro, preprocesar_ine_vulnerabilidad.py) se copian SOLO
    cuando el TARGET no las trae ya; los datos publicados de los autores
    nunca se pisan por los nuestros.
  - Scores e índices del artículo (H, V, h_gt_tt, hne, cdh, binarios)
    quedan INTACTOS: son los datos reales.

USO (después de convertir_seville_heat_risk.py):
  python scripts/target/cruzar_con_master.py \
      --target data/clima2050/target/clima_2050_target.geojson \
      --master data/andalucia_clima_2050.geojson \
      --salida data/clima2050/target/clima_2050_target.geojson

El cruce queda documentado en metadata.cruce_master del archivo resultante.
Nada se inventa: lo que falte en una de las dos fuentes queda ausente.
"""

import argparse
import json
import os
import re


def cusec_de_feature_master(props):
    c = str(props.get('cusec') or props.get('seccion') or '').strip()
    if c.isdigit():
        return c
    m = re.search(r'\b(\d{10})\b', str(props.get('area') or ''))
    return m.group(1) if m else None


def main():
    ap = argparse.ArgumentParser(description='Cruza el GeoJSON TARGET con el master por CUSEC.')
    ap.add_argument('--target', default='data/clima2050/target/clima_2050_target.geojson')
    ap.add_argument('--master', default='data/andalucia_clima_2050.geojson')
    ap.add_argument('--salida', default='data/clima2050/target/clima_2050_target.geojson')
    args = ap.parse_args()

    with open(args.target, encoding='utf-8') as f:
        target = json.load(f)
    with open(args.master, encoding='utf-8') as f:
        master = json.load(f)

    indice = {}
    for f in master.get('features', []):
        p = f.get('properties', {})
        if p.get('municipio') != 'Sevilla':
            continue
        c = cusec_de_feature_master(p)
        if c:
            indice[c] = f

    emparejadas = sin_pareja = vuln_copiadas = 0
    for f in target.get('features', []):
        p = f.get('properties', {})
        c = str(p.get('cusec') or '').strip()
        fm = indice.get(c)
        if not fm:
            sin_pareja += 1
            continue
        emparejadas += 1
        pm = fm.get('properties', {})
        # Geometría y área del master (las de la app).
        f['geometry'] = fm.get('geometry')
        if pm.get('area'):
            p['area_master'] = pm['area']
            p['area'] = pm['area']
        # Vulnerabilidad oficial solo si el TARGET no la trae ya.
        for k in ('renta_media_ud', 'mayores65_pct', 'pct_antes_1979'):
            if p.get(k) is None and pm.get(k) is not None:
                p[k] = pm[k]
                vuln_copiadas += 1

    meta = target.setdefault('metadata', {})
    meta['cruce_master'] = {
        'fecha': 'dic-2026',
        'clave': 'CUSEC (10 dígitos) extraído del área del master',
        'emparejadas': emparejadas,
        'sin_pareja': sin_pareja,
        'regla': 'geometría y área del master; scores e índices del artículo intactos; vulnerabilidad INE/Catastro solo donde el TARGET no la traía.',
    }

    os.makedirs(os.path.dirname(args.salida) or '.', exist_ok=True)
    with open(args.salida, 'w', encoding='utf-8') as f:
        json.dump(target, f, ensure_ascii=False, separators=(',', ':'))
    print(f'Cruce: {emparejadas} emparejadas, {sin_pareja} sin pareja, {vuln_copiadas} campos de vulnerabilidad copiados')
    print(f'Guardado {args.salida}')


if __name__ == '__main__':
    main()
