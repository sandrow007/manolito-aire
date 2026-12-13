/* ==========================================================================
   Tests de la capa de ruido de calle (js/ruido-calle.js): funciones puras.
   Se ejecutan con Node puro, sin dependencias:

     node --test tests/

   El módulo exporta, en Node, SOLO la parte matemática (ponderación A, Leq
   espectral, clasificación de niveles y tope de puntos en memoria): el DOM,
   el mapa, el micrófono y el GPS quedan fuera de estas pruebas.
   ========================================================================== */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ruido = require('../js/ruido-calle.js');

/* ---------------- Ponderación A ----------------------------------------- */
test('ponderacionA: 1000 Hz ronda 0 dB (referencia de la curva A)', () => {
  const a = ruido.ponderacionA(1000);
  assert.ok(Math.abs(a) < 0.5, `A(1000) = ${a} debería estar cerca de 0 dB`);
});

test('ponderacionA: atenúa claramente las frecuencias graves y agudas', () => {
  const grave = ruido.ponderacionA(50);   // ronroneo del tráfico
  const agudo = ruido.ponderacionA(16000); // agudos y silbidos
  assert.ok(grave < -20, `A(50) = ${grave} debería atenuar mucho`);
  assert.ok(agudo < -3, `A(16000) = ${agudo} debería atenuar`);
});

test('ponderacionA: entrada inválida devuelve -Infinity sin lanzar', () => {
  assert.equal(ruido.ponderacionA(0), -Infinity);
  assert.equal(ruido.ponderacionA(-5), -Infinity);
  assert.equal(ruido.ponderacionA(NaN), -Infinity);
});

/* ---------------- Leq espectral ----------------------------------------- */
test('leqEspectral: espectro plano suma la energía de todos sus bins', () => {
  // 10 bins de 1000 Hz con el mismo nivel: el Leq total es ese nivel más
  // 10·log10(10) = +10 dB (ponderación A a 1000 Hz ~0 dB). Es una SUMA
  // energética, no una media: la media restaba ~30 dB con el FFT real y
  // todo salía verde aunque subieras la voz (fallo corregido el 14-dic-2026).
  const niveles = new Array(10).fill(-60);
  const freqs = new Array(10).fill(1000);
  const leq = ruido.leqEspectral(niveles, freqs);
  assert.ok(Math.abs(leq - -50) < 0.5, `leq = ${leq}, esperado ~-50`);
});

test('regresión verde eterno: subir la voz cambia la clasificación', () => {
  // Espectro realista de 1024 bins. Ambiente tranquilo y voz alta, con la
  // energía repartida en las frecuencias de habla. El nivel bajo debe salir
  // 'bajo' y el de voz alta, 'alto'. Si la fórmula volviera a promediar por
  // bins, ambos caerían por debajo del umbral y este test lo cazaría.
  const freqs = Array.from({ length: 1024 }, (_, i) => i * 21.5);
  function espectroVoz(nivelPico) {
    return freqs.map(f => (f >= 300 && f <= 3400) ? nivelPico : -Infinity);
  }
  const tranquilo = ruido.leqEspectral(espectroVoz(-85), freqs);
  const vozAlta = ruido.leqEspectral(espectroVoz(-35), freqs);
  assert.equal(ruido.nivelDesdeLeq(tranquilo), 'bajo', `tranquilo = ${tranquilo}`);
  assert.equal(ruido.nivelDesdeLeq(vozAlta), 'alto', `vozAlta = ${vozAlta}`);
  assert.ok(vozAlta - tranquilo > 30, 'la diferencia debe ser clara');
});

test('leqEspectral: más nivel en el espectro, más Leq (monótono)', () => {
  const freqs = [125, 250, 500, 1000, 2000, 4000];
  const leqBajo = ruido.leqEspectral([-70, -70, -70, -70, -70, -70], freqs);
  const leqAlto = ruido.leqEspectral([-50, -50, -50, -50, -50, -50], freqs);
  assert.ok(leqAlto > leqBajo, `${leqAlto} debería ser mayor que ${leqBajo}`);
});

test('leqEspectral: bins de silencio (-Infinity) no rompen el cálculo', () => {
  const niveles = [-Infinity, -60, -Infinity, -60];
  const freqs = [100, 1000, 5000, 2000];
  const leq = ruido.leqEspectral(niveles, freqs);
  assert.ok(Number.isFinite(leq), `leq = ${leq} debería ser finito`);
});

test('leqEspectral: todo silencio devuelve null (no NaN)', () => {
  const niveles = new Array(5).fill(-Infinity);
  const freqs = [100, 500, 1000, 2000, 4000];
  assert.equal(ruido.leqEspectral(niveles, freqs), null);
  assert.equal(ruido.leqEspectral([], []), null);
});

/* ---------------- Clasificación de niveles ------------------------------- */
test('nivelDesdeLeq: baja < media < alta según los umbrales', () => {
  const u = { medio: ruido.UMBRAL_MEDIO_DB, alto: ruido.UMBRAL_ALTO_DB };
  assert.equal(ruido.nivelDesdeLeq(u.medio - 10, u), 'bajo');
  assert.equal(ruido.nivelDesdeLeq(u.medio - 0.1, u), 'bajo');
  assert.equal(ruido.nivelDesdeLeq(u.medio + 0.1, u), 'medio');
  assert.equal(ruido.nivelDesdeLeq(u.alto - 0.1, u), 'medio');
  assert.equal(ruido.nivelDesdeLeq(u.alto + 0.1, u), 'alto');
  assert.equal(ruido.nivelDesdeLeq(u.alto + 40, u), 'alto');
});

test('nivelDesdeLeq: entrada inválida devuelve null', () => {
  assert.equal(ruido.nivelDesdeLeq(NaN), null);
  assert.equal(ruido.nivelDesdeLeq(Infinity), null);
});

/* ---------------- Tope de puntos en memoria ------------------------------ */
test('agregarPunto: nunca pasa del tope y conserva los más nuevos', () => {
  const MAX = 5;
  const puntos = [];
  for (let i = 0; i < 12; i++) {
    ruido.agregarPunto(puntos, { i }, MAX);
    assert.ok(puntos.length <= MAX, `longitud ${puntos.length} > ${MAX}`);
  }
  assert.equal(puntos.length, MAX);
  assert.deepEqual(puntos.map(p => p.i), [7, 8, 9, 10, 11]); // se borró el más viejo
});

test('agregarPunto: usa MAX_PUNTOS del módulo si no se pasa tope', () => {
  const puntos = [];
  for (let i = 0; i < ruido.MAX_PUNTOS + 10; i++) ruido.agregarPunto(puntos, { i });
  assert.equal(puntos.length, ruido.MAX_PUNTOS);
  assert.equal(puntos[puntos.length - 1].i, ruido.MAX_PUNTOS + 9);
});
