/* ==========================================================================
   Tests de la fuente de datos Clima 2050 (auto/emulated/target).
   Se ejecutan con Node puro, sin dependencias:

     node --test tests/

   El fixture tests/fixtures/clima2050-target-valido.fixture.geojson es
   SINTÉTICO (está marcado así en su metadata): solo sirve para tests, no es
   un dato TARGET de producción.
   ========================================================================== */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const fuente = require('../js/clima-2050-source.js');

const raiz = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRuta = join(raiz, 'tests', 'fixtures', 'clima2050-target-valido.fixture.geojson');
const fixture = JSON.parse(readFileSync(fixtureRuta, 'utf8'));

// fetch falso: responde 200 con el fixture dado (o con lo que se pase).
function fetchFake(col, llamadas) {
  return function () {
    llamadas.n++;
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(col) });
  };
}

// fetch falso por URL: responde según el mapa { url: colección } (404 si no
// está). Sirve para probar la fusión TARGET + master (dos peticiones).
function fetchFakePorUrl(mapa, llamadas) {
  return function (url) {
    llamadas.n++;
    const col = mapa[url] || null;
    return Promise.resolve({ ok: !!col, status: col ? 200 : 404, json: () => Promise.resolve(col) });
  };
}

// Master emulado sintético: Sevilla (debe EXCLUIRSE, manda TARGET) + zonas
// de otros municipios con claves cortas (m/a/r) como el ligero real.
const masterFixture = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }, properties: { m: 'Sevilla', a: 'Sección 4109100001 · Distrito 01', r: 1 } },
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[2, 2], [3, 2], [3, 3], [2, 2]]] }, properties: { m: 'Mairena del Aljarafe', a: 'Área 1', r: 2 } },
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[4, 4], [5, 4], [5, 5], [4, 4]]] }, properties: { m: 'Écija', a: 'Distrito 02', r: 0 } }
  ]
};

test('target válido: carga, fusiona con el master NO-Sevilla y no inventa dias40 ausente', async () => {
  const llamadas = { n: 0 };
  const r = await fuente.resolverFuente({
    source: 'target',
    urlTarget: 'test-target',
    urlMaster: 'test-master',
    fetchImpl: fetchFakePorUrl({ 'test-target': fixture, 'test-master': masterFixture }, llamadas)
  });
  assert.equal(llamadas.n, 2, 'una petición al TARGET y otra al master emulado');
  assert.equal(r.source, 'target');
  assert.equal(r.aviso, null);
  assert.equal(r.geojson, fixture, 'el geojson validado se devuelve en línea (sin segunda descarga)');
  assert.equal(r.meta.scenario, 'SSP2-4.5');
  assert.equal(r.meta.year, 2050);
  assert.equal(r.meta.resolution_m, 100);
  // Fusión: 2 features TARGET (Sevilla) + 2 del master NO-Sevilla; la sección
  // Sevilla del master queda EXCLUIDA (manda TARGET).
  assert.equal(r.geojson.features.length, 4);
  assert.equal(r.geojson.features[0].properties._fuente, 'target');
  assert.equal(r.geojson.features[1].properties._fuente, 'target');
  const fusionadas = r.geojson.features.slice(2).map((f) => f.properties);
  assert.deepEqual(fusionadas.map((p) => p.municipio).sort(), ['Mairena del Aljarafe', 'Écija'].sort());
  for (const p of fusionadas) {
    assert.equal(p._fuente, 'emulated');
    assert.equal(typeof p.area, 'string');
    assert.ok(Number.isInteger(p.risk_level) && p.risk_level >= 0 && p.risk_level <= 3);
    assert.equal(p.m, undefined, 'las claves cortas se normalizan a las largas');
  }
  assert.equal(r.features.length, 4);
  assert.equal(r.features[0].source, 'target');
  assert.equal(r.features[0].dias40, fixture.features[0].properties.dias40);
  assert.equal(r.features[0].hazard_index, fixture.features[0].properties.hazard_index);
  assert.equal(r.features[0].h_gt_tt, fixture.features[0].properties.h_gt_tt);
  assert.equal(r.features[0].hne, fixture.features[0].properties.hne);
  assert.equal(r.features[0].cdh, fixture.features[0].properties.cdh);
  assert.equal(r.features[0].densidad_hab_km2, fixture.features[0].properties.densidad_hab_km2);
  // Segunda feature del fixture: SIN dias40 ni índices nuevos → null, jamás derivado.
  assert.equal(r.features[1].dias40, null);
  assert.equal(r.features[1].h_gt_tt, null);
  assert.equal(r.features[1].hne, null);
  assert.equal(r.features[1].cdh, null);
  assert.equal(r.features[1].risk_level, fixture.features[1].properties.risk_level);
  // Registros de las zonas fusionadas: emuladas, sin índices inventados.
  assert.equal(r.features[2].source, 'emulated');
  assert.equal(r.features[2].dias40, null);
  assert.equal(r.features[2].hazard_index, null);
  assert.equal(r.features[3].source, 'emulated');
});

test('target válido sin master disponible: solo Sevilla, sin inventar nada', async () => {
  const llamadas = { n: 0 };
  const soloTarget = {
    type: 'FeatureCollection',
    metadata: { source: 'TARGET', scenario: 'RCP4.5', year: 2050, resolution_m: 100 },
    features: [{
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
      properties: { municipio: 'Sevilla', area: 'Sección X', risk_level: 2 }
    }]
  };
  const r = await fuente.resolverFuente({
    source: 'target',
    urlTarget: 'test-target',
    urlMaster: 'test-master',
    fetchImpl: fetchFakePorUrl({ 'test-target': soloTarget }, llamadas) // master → 404
  });
  assert.equal(llamadas.n, 2);
  assert.equal(r.source, 'target');
  assert.equal(r.aviso, null);
  assert.equal(r.geojson.features.length, 1, 'solo las features TARGET (Sevilla)');
  assert.equal(r.features.length, 1);
  assert.equal(r.geojson.features[0].properties._fuente, 'target');
});

test('fallback a emulated si el archivo no existe (HTTP 404)', async () => {
  const fetch404 = () => Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve(null) });
  const r = await fuente.resolverFuente({ source: 'target', fetchImpl: fetch404 });
  assert.equal(r.source, 'emulated');
  assert.match(r.aviso, /no existe/);
  assert.equal(r.geojson, null);
  assert.equal(r.features, null);
});

test('fallback a emulated si el esquema es inválido (risk_level 9, falta area)', async () => {
  const invalido = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] },
      properties: { municipio: 'Sevilla', risk_level: 9 } // sin area y risk fuera de rango
    }]
  };
  const llamadas = { n: 0 };
  const r = await fuente.resolverFuente({ source: 'target', fetchImpl: fetchFake(invalido, llamadas) });
  assert.equal(r.source, 'emulated');
  assert.match(r.aviso, /esquema inválido/);
});

test('fallback a emulated si el JSON está corrupto', async () => {
  const fetchCorrupto = () => Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.reject(new SyntaxError('Unexpected token'))
  });
  const r = await fuente.resolverFuente({ source: 'target', fetchImpl: fetchCorrupto });
  assert.equal(r.source, 'emulated');
  assert.match(r.aviso, /JSON corrupto/);
});

test('marcador de posición (placeholder, features vacío): emulated SIN aviso de esquema inválido', async () => {
  // data/clima2050/target/clima_2050_target.geojson existe como marcador para
  // que la sonda reciba HTTP 200 (consola sin 404); NO es un TARGET real.
  const marcador = {
    type: 'FeatureCollection',
    metadata: { placeholder: true, source: 'TARGET', year: 2050 },
    features: []
  };
  const llamadas = { n: 0 };
  const r = await fuente.resolverFuente({ source: 'target', fetchImpl: fetchFake(marcador, llamadas) });
  assert.equal(llamadas.n, 1);
  assert.equal(r.source, 'emulated');
  assert.match(r.aviso, /marcador de posición/);
  assert.doesNotMatch(r.aviso, /esquema inválido/);
  assert.equal(r.geojson, null);
  assert.equal(r.features, null);
});

test('modo emulated: nunca descarga el archivo TARGET', async () => {
  const llamadas = { n: 0 };
  const r = await fuente.resolverFuente({ source: 'emulated', fetchImpl: fetchFake(fixture, llamadas) });
  assert.equal(r.source, 'emulated');
  assert.equal(r.aviso, null);
  assert.equal(llamadas.n, 0, 'en modo emulated no se hace ninguna petición');
});

test('fórmula emulada: resultado idéntico al algoritmo original', () => {
  // Re-implementación INLINE de la fórmula que la capa lleva usando desde el
  // inicio (estaba en js/clima-2050.js): si el módulo la reprogramara mal,
  // este test lo detecta. NO CAMBIAR la fórmula.
  function hashOriginal(t) {
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
    return h;
  }
  function dias40Original(risk, area) {
    return 30 + risk * 5 + (hashOriginal(area) % 7);
  }
  const areas = [
    'Centro', 'Nervión', 'Triana', 'Los Remedios', 'Barrio León',
    'áéíóú ñü 漢字', 'A'.repeat(64), ''
  ];
  for (const area of areas) {
    for (let risk = 0; risk <= 3; risk++) {
      assert.equal(
        fuente.calcularDias40Emulados(risk, area),
        dias40Original(risk, area),
        `risk=${risk}, area=${JSON.stringify(area)}`
      );
    }
  }
});

test('validarGeojsonTarget acepta el fixture y rechaza una geometry Point', () => {
  const ok = fuente.validarGeojsonTarget(fixture);
  assert.equal(ok.ok, true);
  assert.equal(ok.meta.source, 'TARGET');

  const punto = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-5.99, 37.39] },
      properties: { municipio: 'Sevilla', area: 'Centro', risk_level: 2 }
    }]
  };
  const mal = fuente.validarGeojsonTarget(punto);
  assert.equal(mal.ok, false);
  assert.ok(mal.errores.some((e) => /Polygon o MultiPolygon/.test(e)));
});

test('CLI validate-target-geojson.mjs: VÁLIDO con el fixture (exit 0)', () => {
  const salida = execFileSync(
    process.execPath,
    [join(raiz, 'scripts', 'validate-target-geojson.mjs'), fixtureRuta],
    { encoding: 'utf8' }
  );
  assert.match(salida, /VÁLIDO/);
});
