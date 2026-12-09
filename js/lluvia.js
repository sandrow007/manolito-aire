/* ==========================================================================
   LLUVIA Y NIEVE — js/lluvia.js (módulo aditivo e independiente)
   --------------------------------------------------------------------------
   Dos piezas, dos escalas:

   1) DE LEJOS (zoom ≤ 12,5): mancha continua de precipitación real con las
      teselas precipitation_new de OpenWeatherMap, servidas por el Worker en
      /tiles/lluvia/... (misma clave, misma caché edge de 10 min y misma
      tesela transparente de respaldo que /tiles/nubes). Azul grisáceo,
      semitransparente, por debajo de etiquetas y edificios 3D. Se desvanece
      suavemente entre zoom 10 y 12,5 (interpolación de opacidad, GPU).
      Con nieve activa la MISMA tesela se pinta con una segunda capa de
      tratamiento propio (hielo/cian/lavanda; más blanca en modo oscuro) y
      con aguanieve se reparten las dos manchas al 60 %. El tipo se decide
      con la celda del CENTRO de la vista (~40 km, caché de 10 min): la
      nieve no cambia por calle.

   2) DE CERCA (zoom ≥ 13): ni mancha ni borrón. Solo partículas animadas
      en un canvas 2D superpuesto, y ÚNICAMENTE si en el centro de la vista
      precipita de verdad ahora (/clima, con su propia caché de 10 min por
      celda de 0,4°: mover el mapa no repite llamadas). Gotas si llueve,
      copos si nieva (precip_tipo del Worker, o la regla de temperatura:
      ≤0 °C => nieve, ≤1,5 °C => aguanieve) y las dos cosas a media
      intensidad con aguanieve. Los copos planean con vaivén, se posan con
      fundido suave y, a partir de zoom 15, se dibujan con brazos: la
      transición lluvia/aguanieve/nieve se lee nítida de cerca. Tope de
      partículas para no gastar batería, ~30 fps, pausa con la pestaña
      oculta y respeto total a prefers-reduced-motion (sin partículas).

   Leyenda: con la casilla encendida flota abajo a la izquierda una tarjeta
   con DOS barras de intensidad, Lluvia (azul→verde→amarillo→rojo) y Nieve
   (blanco→cian pálido→hielo→lavanda); la fila del tipo activo brilla y la
   otra se atenúa (con aguanieve brillan las dos). Textos en js/i18n.js
   (claves legendRain/legendSnow).

   Reglas:
   - Casilla "Lluvia" (rsToggleLluvia), APAGADA por defecto. Apagada = ni
     teselas ni partículas ni leyenda ni llamadas.
   - Con el reloj solar fuera del presente (futuro/pasado) no hay dato de
     precipitación: la capa se oculta sola y el estado lo dice con una frase
     corta.
   - Fallo silencioso: si una tesela o /clima fallan, simplemente no se
     muestra nada. Nada de esto rompe nubes, sombras, rutas, SQI ni chat.
   ========================================================================== */
(function () {
  'use strict';
  if (window.manolitAireLluvia) return;

  var FUENTE_ID = 'lluvia-owm';
  var CAPA_ID = 'capa-lluvia-owm';
  var CAPA_NIEVE_ID = 'capa-nieve-owm'; // mismas teselas, tratamiento de nieve
  var REFRESCO_MS = 10 * 60 * 1000;   // OWM renueva sus tiles cada ~10 min
  var CELDA_GRADOS = 0.4;             // ~40 km: la lluvia no cambia por calle
  var ZOOM_GOTAS = 13;                // a partir de aquí: partículas, no mancha
  var ZOOM_COPOS_NITIDOS = 15;        // a partir de aquí el copo lleva brazos
  var UMBRAL_NIEVE_C = 0;             // ≤0 °C con precipitación => nieve
  var UMBRAL_AGUANIEVE_C = 1.5;       // ≤1,5 °C => aguanieve
  var RELOJ_TOLERANCIA_MS = 45 * 60 * 1000; // presente = ±45 min del reloj
  var MAX_GOTAS = 150;                // tope de batería
  var MAX_GOTAS_FLOJO = 70;           // móviles modestos (hardwareConcurrency)

  var mapa = null;
  var selloTiles = Date.now();
  var cacheLluvia = new Map();        // celda -> { t, datos:{mmh,nieve,temp,tipo} }
  var lluviaMmH = 0;                  // último dato conocido en el centro
  var nieveMmH = 0;                   // nieve (mm/h de agua equivalente)
  var precipTipo = null;              // 'lluvia' | 'aguanieve' | 'nieve' | null
  var avisoRelojDado = false;         // la frase del estado solo se dice una vez por episodio

  /* ---------------- utilidades ---------------- */

  function t(clave, fallback) {
    try {
      var fn = window.getMessages;
      if (typeof fn === 'function') {
        var msg = fn();
        if (msg && msg[clave] != null) return msg[clave];
      }
    } catch (e) { /* seguimos con el fallback */ }
    return fallback != null ? fallback : clave;
  }

  function toggle() { return document.getElementById('rsToggleLluvia'); }
  function encendida() { var el = toggle(); return !!(el && el.checked); }

  function contenedorMapa() {
    var el = document.getElementById('shadowRouteMap');
    return (el && el.parentElement) || el;
  }

  // El reloj solar puede viajar al futuro/pasado: entonces no tenemos dato
  // de lluvia real. "Ahora" = hora efectiva dentro de ±45 min del presente.
  function relojEnAhora() {
    try {
      if (typeof window.manolitAireHoraEfectiva === 'function') {
        var h = window.manolitAireHoraEfectiva();
        var ms = (h instanceof Date) ? h.getTime() : new Date(h).getTime();
        if (isFinite(ms)) return Math.abs(ms - Date.now()) <= RELOJ_TOLERANCIA_MS;
      }
    } catch (e) { /* reloj aún no listo: se asume presente */ }
    return true;
  }

  function movilFlojo() {
    try {
      var hc = navigator.hardwareConcurrency;
      if (isFinite(hc) && hc > 0 && hc <= 4) return true;
    } catch (e) { }
    return false;
  }

  function reduceMovimiento() {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }

  /* ---------------- lluvia actual (/clima, con caché propia) ---------------- */

  function celdaDe(lat, lon) {
    return Math.floor(lat / CELDA_GRADOS) + ',' + Math.floor(lon / CELDA_GRADOS);
  }

  // Normaliza la respuesta de /clima (o una entrada vieja de caché) a
  // { mmh, nieve, temp, tipo }. Con un Worker viejo (sin nieve_mm_h ni
  // precip_tipo) el tipo se deduce con la regla de temperatura: precipitación
  // a ≤0 °C => nieve, a ≤1,5 °C => aguanieve. Sin precipitación: tipo null.
  function normalizarDatos(d) {
    var mmh = Math.max(0, Number(d && d.mmh) || 0);
    var nieve = Math.max(0, Number(d && d.nieve) || 0);
    var temp = (d && isFinite(Number(d.temp))) ? Number(d.temp) : null;
    var tipo = (d && typeof d.tipo === 'string') ? d.tipo : null;
    if (tipo !== 'lluvia' && tipo !== 'aguanieve' && tipo !== 'nieve') {
      if (nieve > 0) tipo = 'nieve';
      else if (mmh > 0 && temp !== null && temp <= UMBRAL_NIEVE_C) tipo = 'nieve';
      else if (mmh > 0 && temp !== null && temp <= UMBRAL_AGUANIEVE_C) tipo = 'aguanieve';
      else if (mmh > 0) tipo = 'lluvia';
      else tipo = null;
    }
    return { mmh: mmh, nieve: nieve, temp: temp, tipo: tipo };
  }

  function cacheLocalObtener(clave) {
    try {
      var crudo = localStorage.getItem('manolito_cache_lluvia_' + clave);
      if (!crudo) return null;
      var obj = JSON.parse(crudo);
      if (!obj || Date.now() - obj.t >= REFRESCO_MS) return null;
      if (obj.d) return normalizarDatos(obj.d);           // formato nuevo
      if (isFinite(obj.mmh)) return normalizarDatos(obj); // formato viejo {t,mmh}
    } catch (e) { }
    return null;
  }

  function cacheLocalGuardar(clave, datos) {
    try { localStorage.setItem('manolito_cache_lluvia_' + clave, JSON.stringify({ t: Date.now(), d: datos })); } catch (e) { }
  }

  function consultarLluvia(lat, lon) {
    var clave = celdaDe(lat, lon);
    var enMemoria = cacheLluvia.get(clave);
    if (enMemoria && Date.now() - enMemoria.t < REFRESCO_MS) return Promise.resolve(enMemoria.datos);
    var persistente = cacheLocalObtener(clave);
    if (persistente !== null) {
      cacheLluvia.set(clave, { t: Date.now(), datos: persistente });
      return Promise.resolve(persistente);
    }
    return fetch('/clima?lat=' + lat.toFixed(3) + '&lon=' + lon.toFixed(3))
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) {
        // Worker nuevo: lluvia_mm_h + nieve_mm_h + precip_tipo + temperatura.
        // Worker viejo (aún sin desplegar): solo lluvia_mm_h y temperatura;
        // normalizarDatos deduce el tipo por temperatura sin romper nada.
        var datos = normalizarDatos({
          mmh: d && d.lluvia_mm_h,
          nieve: d && d.nieve_mm_h,
          temp: d && d.temperatura,
          tipo: d && d.precip_tipo
        });
        cacheLluvia.set(clave, { t: Date.now(), datos: datos });
        cacheLocalGuardar(clave, datos);
        return datos;
      })
      .catch(function () {
        // Sin worker/clave/red: no precipita a efectos de dibujo, en silencio.
        return enMemoria ? enMemoria.datos : normalizarDatos(null);
      });
  }

  // Intensidad que manda en el nº de partículas del canvas: con nieve manda
  // nieve_mm_h; con aguanieve, el mayor de los dos; con lluvia, lluvia_mm_h.
  function intensidadActiva() {
    if (precipTipo === 'nieve') return nieveMmH;
    if (precipTipo === 'aguanieve') return Math.max(lluviaMmH, nieveMmH);
    return lluviaMmH;
  }

  /* ---------------- capa raster de precipitación ---------------- */

  function urlTiles() {
    return ['/tiles/lluvia/{z}/{x}/{y}.png?v=' + selloTiles];
  }

  function mapaOscuro() {
    var c = contenedorMapa();
    return !!(c && c.classList && c.classList.contains('rs-mapa-oscuro-activo'));
  }

  function aplicarEstiloRaster() {
    if (!mapa) return;
    var oscuro = mapaOscuro();
    // Con aguanieve las dos manchas se reparten la pantalla al 60 %; con un
    // solo tipo activo, ese lleva el 100 % de la opacidad de siempre.
    var reparto = precipTipo === 'aguanieve' ? 0.6 : 1;
    function opacidad(factor) {
      // Radar profesional (dic-2026): la mancha se LEÍ como los mapas de
      // precipitación de verdad. Opacidad alta de lejos, desvanecida entre
      // zoom 8 y 11,5 para ceder el sitio a las partículas de cerca.
      return ['interpolate', ['linear'], ['zoom'],
        8, (oscuro ? 0.55 : 0.6) * factor,
        9.5, (oscuro ? 0.42 : 0.48) * factor,
        11.5, 0];
    }
    try {
      if (mapa.getLayer(CAPA_ID)) {
        // LLUVIA: paleta nativa de OWM (azul→verde→amarillo→rojo) SIN
        // desaturar, potenciada (saturación y contraste positivos) para que
        // las bandas de intensidad se vean nítidas como en un radar
        // profesional. Antes se grisaba todo (saturation -0,6) y en mapa
        // claro apenas se leía.
        // Modo oscuro: el canvas lleva filtro invert(1) hue-rotate(180)…
        // (el hue se conserva, la luminosidad se invierte), así que la
        // mancha "nace oscura" (brightness-max bajo) y tras el filtro las
        // bandas lucen brillantes con sus colores nativos.
        mapa.setPaintProperty(CAPA_ID, 'raster-opacity', opacidad(reparto));
        mapa.setPaintProperty(CAPA_ID, 'raster-brightness-max', oscuro ? 0.3 : 1);
        mapa.setPaintProperty(CAPA_ID, 'raster-brightness-min', 0);
        mapa.setPaintProperty(CAPA_ID, 'raster-saturation', oscuro ? 0.35 : 0.25);
        mapa.setPaintProperty(CAPA_ID, 'raster-hue-rotate', 0);
        mapa.setPaintProperty(CAPA_ID, 'raster-contrast', oscuro ? 0.22 : 0.18);
      }
      if (mapa.getLayer(CAPA_NIEVE_ID)) {
        // NIEVE: la misma tesela azul de OWM se gira hacia hielo/cian/lavanda
        // y se aclara (brightness-min alto = blancos brillantes), como las
        // paletas de nieve de los radares profesionales. En modo oscuro nace
        // más oscura aún para lucir MÁS blanca que la lluvia tras el invert().
        mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-opacity', opacidad(reparto));
        if (oscuro) {
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-brightness-max', 0.12);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-brightness-min', 0);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-saturation', -0.3);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-hue-rotate', 0);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-contrast', 0.18);
        } else {
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-brightness-max', 1);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-brightness-min', 0.22);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-saturation', -0.25);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-hue-rotate', 55);
          mapa.setPaintProperty(CAPA_NIEVE_ID, 'raster-contrast', 0.1);
        }
      }
    } catch (e) { /* capa a medio crear */ }
  }

  function aplicarVisibilidadRaster() {
    if (!mapa) return;
    var base = encendida() && relojEnAhora();
    // El tipo decide qué mancha se ve: lluvia solo lluvia, nieve solo nieve,
    // aguanieve las dos. Sin precipitación en el centro (tipo null) la mancha
    // de lluvia queda visible como siempre (puede llover en los bordes).
    var verLluvia = base && precipTipo !== 'nieve';
    var verNieve = base && (precipTipo === 'nieve' || precipTipo === 'aguanieve');
    try {
      if (mapa.getLayer(CAPA_ID)) mapa.setLayoutProperty(CAPA_ID, 'visibility', verLluvia ? 'visible' : 'none');
      if (mapa.getLayer(CAPA_NIEVE_ID)) mapa.setLayoutProperty(CAPA_NIEVE_ID, 'visibility', verNieve ? 'visible' : 'none');
    } catch (e) { }
  }

  function instalarRaster() {
    if (!mapa) return;
    try {
      if (!mapa.getSource(FUENTE_ID)) {
        mapa.addSource(FUENTE_ID, {
          type: 'raster',
          tiles: urlTiles(),
          tileSize: 256,
          maxzoom: 12, // OWM no sirve más allá; MapLibre hace overzoom suave
          attribution: 'Lluvia © OpenWeatherMap',
        });
      }
      if (!mapa.getLayer(CAPA_ID) || !mapa.getLayer(CAPA_NIEVE_ID)) {
        // Por debajo de los edificios 3D y de las etiquetas: la mancha es
        // terreno, no cielo. beforeId = primera capa fill-extrusion (los
        // edificios); si no la hay, la primera de símbolos; si no, encima.
        var antes = null;
        try {
          var capas = (mapa.getStyle() && mapa.getStyle().layers) || [];
          // Orden preferido: bajo edificios 3D; si no hay, bajo etiquetas;
          // si tampoco, bajo la primera capa fill (carreteras, polígonos).
          // Sin NINGUNA de las tres, antes sigue null y la capa va al final
          // PERO con el techo de opacidad de aplicarEstiloRaster (0,45) ya
          // no puede tapar el mapa aunque llegue arriba.
          for (var i = 0; i < capas.length; i++) {
            if (capas[i].type === 'fill-extrusion') { antes = capas[i].id; break; }
          }
          if (!antes) {
            for (var j = 0; j < capas.length; j++) {
              if (capas[j].type === 'symbol') { antes = capas[j].id; break; }
            }
          }
          if (!antes) {
            for (var k = 0; k < capas.length; k++) {
              if (capas[k].type === 'fill') { antes = capas[k].id; break; }
            }
          }
        } catch (e) { /* sin estilo aún: el styledata lo reinstalará */ }
        if (!mapa.getLayer(CAPA_ID)) {
          mapa.addLayer({
            id: CAPA_ID,
            type: 'raster',
            source: FUENTE_ID,
            layout: { visibility: 'none' },
            paint: { 'raster-opacity': 0, 'raster-fade-duration': 400 },
          }, antes || undefined);
        }
        if (!mapa.getLayer(CAPA_NIEVE_ID)) {
          // Segunda mancha sobre las MISMAS teselas (misma fuente: ni una
          // descarga extra) con el tratamiento de nieve. Nace oculta: solo
          // se ve cuando el tipo activo es nieve o aguanieve.
          mapa.addLayer({
            id: CAPA_NIEVE_ID,
            type: 'raster',
            source: FUENTE_ID,
            layout: { visibility: 'none' },
            paint: { 'raster-opacity': 0, 'raster-fade-duration': 400 },
          }, antes || undefined);
        }
      }
      aplicarEstiloRaster();
      aplicarVisibilidadRaster();
    } catch (e) { /* estilo a medio cargar: styledata lo reintentará */ }
  }

  /* ---------------- gotas de cerca (canvas 2D) ---------------- */

  var lienzo = null, ctx = null, dpr = 1;
  var gotas = [], salpicaduras = [], copos = [];
  var animando = false, rafId = 0, ultimoFrameMs = 0, ultimoTickMs = 0;
  var ultimoNitido = null;          // para reconstruir copos al cruzar zoom 15
  var lienzoEnPantalla = true; // batería: la pintura se pausa si el mapa sale del viewport
  var FRAME_MS = 33; // ~30 fps

  function asegurarLienzo() {
    if (lienzo) return true;
    var cont = contenedorMapa();
    if (!cont) return false;
    try {
      lienzo = document.createElement('canvas');
      lienzo.id = 'rsLluviaGotas';
      lienzo.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:3;display:none;';
      cont.appendChild(lienzo);
      ctx = lienzo.getContext('2d');
      redimensionarLienzo();
      window.addEventListener('resize', redimensionarLienzo);
      // Batería: si el usuario baja el scroll y el mapa queda fuera de
      // pantalla, se deja de pintar (la animación sigue "viva" y retoma al
      // volver, pero la GPU no trabaja para un canvas que nadie ve). Sin
      // IntersectionObserver o con cualquier fallo, todo sigue como antes.
      try {
        if ('IntersectionObserver' in window) {
          new IntersectionObserver(function (entradas) {
            try { lienzoEnPantalla = !!(entradas[0] && entradas[0].isIntersecting); } catch (e) { }
          }, { rootMargin: '80px' }).observe(lienzo);
        }
      } catch (e) { /* sin observer: se pinta siempre, comportamiento previo */ }
      return !!ctx;
    } catch (e) { lienzo = null; ctx = null; return false; }
  }

  function redimensionarLienzo() {
    if (!lienzo) return;
    try {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      var r = lienzo.getBoundingClientRect();
      lienzo.width = Math.max(1, Math.round(r.width * dpr));
      lienzo.height = Math.max(1, Math.round(r.height * dpr));
    } catch (e) { }
  }

  function nuevaGota() {
    var w = lienzo.width, h = lienzo.height;
    var intensidad = Math.min(1, lluviaMmH / 6); // 6 mm/h ya es mamparo
    return {
      x: Math.random() * w,
      y: -20 * dpr - Math.random() * h * 0.3,
      largo: (7 + Math.random() * 9 + intensidad * 5) * dpr,
      vel: (260 + Math.random() * 240 + intensidad * 160) * dpr, // px/s
      deriva: (28 + Math.random() * 42) * dpr,                   // diagonal ligera
      suelo: h * (0.55 + Math.random() * 0.45),                  // dónde "aterriza"
      alfa: 0.28 + Math.random() * 0.3,
    };
  }

  function reconstruirGotas() {
    if (!lienzo) return;
    var tope = movilFlojo() ? MAX_GOTAS_FLOJO : MAX_GOTAS;
    // Nieve: ni una gota. Aguanieve: gotas al 55 % (el resto son copos).
    var mmhEf = precipTipo === 'nieve' ? 0
      : (precipTipo === 'aguanieve' ? lluviaMmH * 0.55 : lluviaMmH);
    var n = mmhEf > 0 ? Math.max(12, Math.min(tope, Math.round(14 + mmhEf * 28))) : 0;
    gotas = [];
    for (var i = 0; i < n; i++) {
      var g = nuevaGota();
      g.y = Math.random() * lienzo.height; // arranque repartido, sin chaparrón inicial
      gotas.push(g);
    }
    salpicaduras = [];
  }

  function nuevoCopo(arranqueRepartido) {
    var w = lienzo.width, h = lienzo.height;
    // De cerca (zoom ≥15) el copo crece y se dibuja con brazos: más nítido.
    var detalle = (mapa && mapa.getZoom() >= ZOOM_COPOS_NITIDOS) ? 1.5 : 1;
    return {
      x: Math.random() * w,
      y: arranqueRepartido ? Math.random() * h : (-16 * dpr - Math.random() * h * 0.25),
      r: (1.4 + Math.random() * 2.1) * dpr * detalle, // radio del copo
      vel: (34 + Math.random() * 52) * dpr,           // cae lento: la nieve planea
      fase: Math.random() * Math.PI * 2,              // fase del vaivén
      amp: (10 + Math.random() * 22) * dpr,           // amplitud del vaivén
      giro: (Math.random() - 0.5) * 2.4,              // rotación (rad/s)
      ang: Math.random() * Math.PI,
      alfa: 0.5 + Math.random() * 0.4,
    };
  }

  function reconstruirCopos() {
    if (!lienzo) return;
    var tope = movilFlojo() ? MAX_GOTAS_FLOJO : MAX_GOTAS;
    // Lluvia: ni un copo. Aguanieve: copos al 55 % (el resto son gotas).
    var nvEf = precipTipo === 'nieve' ? Math.max(nieveMmH, 0.6)
      : (precipTipo === 'aguanieve' ? Math.max(lluviaMmH, nieveMmH) * 0.55 : 0);
    var n = nvEf > 0 ? Math.max(10, Math.min(tope, Math.round(10 + nvEf * 26))) : 0;
    copos = [];
    for (var i = 0; i < n; i++) copos.push(nuevoCopo(true)); // repartidos, sin ventisca inicial
  }

  function pintarFrame(ahora) {
    if (!animando || !ctx || !lienzo) return;
    rafId = requestAnimationFrame(pintarFrame);
    if (ahora - ultimoFrameMs < FRAME_MS) return;
    var dt = Math.min(0.1, (ahora - (ultimoTickMs || ahora)) / 1000);
    ultimoFrameMs = ahora;
    ultimoTickMs = ahora;
    // Fuera de pantalla (scroll): no se pinta nada este frame. El bucle
    // sigue para retomar al instante al volver; dt viene acotado (0,1 s),
    // así que las gotas no dan saltos al reanudar.
    if (!lienzoEnPantalla) return;

    var w = lienzo.width, h = lienzo.height;
    ctx.clearRect(0, 0, w, h);

    // Gotas: rayitas finas blancas semitransparentes en diagonal ligera.
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, 1 * dpr);
    for (var i = 0; i < gotas.length; i++) {
      var g = gotas[i];
      g.y += g.vel * dt;
      g.x += g.deriva * dt;
      if (g.y >= g.suelo) {
        // Aterriza: nace una salpicadura pequeña (arco que crece y se apaga).
        if (salpicaduras.length < 24) {
          salpicaduras.push({ x: g.x, y: g.suelo, r: 1.5 * dpr, vida: 0.32 });
        }
        gotas[i] = nuevaGota();
        continue;
      }
      var kx = g.deriva / g.vel; // pendiente de la caída
      // Dos pasadas: una gruesa y tenue (velo de agua) y una fina y clara
      // (el hilo de la gota). Misma geometría, doble lectura de profundidad.
      ctx.strokeStyle = 'rgba(210,225,242,' + (g.alfa * 0.55).toFixed(3) + ')';
      ctx.lineWidth = Math.max(1.4, 1.8 * dpr);
      ctx.beginPath();
      ctx.moveTo(g.x, g.y);
      ctx.lineTo(g.x - kx * g.largo, g.y - g.largo);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(240,247,255,' + g.alfa.toFixed(3) + ')';
      ctx.lineWidth = Math.max(1, 0.9 * dpr);
      ctx.beginPath();
      ctx.moveTo(g.x, g.y);
      ctx.lineTo(g.x - kx * g.largo, g.y - g.largo);
      ctx.stroke();
    }

    // Salpicaduras: arcos tenues de vida corta.
    for (var s = salpicaduras.length - 1; s >= 0; s--) {
      var p = salpicaduras[s];
      p.vida -= dt;
      if (p.vida <= 0) { salpicaduras.splice(s, 1); continue; }
      p.r += 26 * dpr * dt;
      var aS = Math.max(0, p.vida / 0.32) * 0.35;
      ctx.strokeStyle = 'rgba(235,242,250,' + aS.toFixed(3) + ')';
      ctx.beginPath();
      ctx.ellipse(p.x, p.y, p.r, p.r * 0.35, 0, Math.PI, 2 * Math.PI);
      ctx.stroke();
    }

    // Copos de nieve: blancos, lentos y con vaivén; se posan con un fundido
    // suave en el último tramo. A zoom ≥15 se dibujan con seis brazos
    // (nítidos); por debajo, discos blandos con halo. El canvas va sobre el
    // mapa sin filtro: el blanco luce igual en modo claro y oscuro.
    var nitido = mapa && mapa.getZoom() >= ZOOM_COPOS_NITIDOS;
    for (var c = 0; c < copos.length; c++) {
      var f = copos[c];
      f.fase += dt * 1.6;
      f.ang += f.giro * dt;
      f.y += f.vel * dt;
      f.x += Math.sin(f.fase) * f.amp * dt;
      if (f.x < -12 * dpr) f.x = w + 10 * dpr; else if (f.x > w + 12 * dpr) f.x = -10 * dpr;
      if (f.y > h + 12 * dpr) { copos[c] = nuevoCopo(false); continue; }
      // Fundido al posarse: el 12 % final de la caída baja la opacidad.
      var fundido = Math.min(1, Math.max(0, (h - f.y) / (h * 0.12)));
      var aC = f.alfa * (0.35 + 0.65 * fundido);
      if (nitido) {
        ctx.strokeStyle = 'rgba(255,255,255,' + aC.toFixed(3) + ')';
        ctx.lineWidth = Math.max(1, 0.9 * dpr);
        ctx.beginPath();
        for (var b = 0; b < 3; b++) {
          var a0 = f.ang + b * Math.PI / 3;
          var dx = Math.cos(a0) * f.r * 1.9, dy = Math.sin(a0) * f.r * 1.9;
          ctx.moveTo(f.x - dx, f.y - dy);
          ctx.lineTo(f.x + dx, f.y + dy);
        }
        ctx.stroke();
        ctx.fillStyle = 'rgba(255,255,255,' + Math.min(1, aC + 0.15).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(f.x, f.y, Math.max(0.8, f.r * 0.45), 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.fillStyle = 'rgba(255,255,255,' + (aC * 0.35).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r * 2.1, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(255,255,255,' + aC.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  function pararGotas() {
    animando = false;
    if (rafId) { try { cancelAnimationFrame(rafId); } catch (e) { } rafId = 0; }
    if (lienzo) lienzo.style.display = 'none';
  }

  function arrancarGotas() {
    if (animando || reduceMovimiento()) return;
    if (!asegurarLienzo()) return;
    // Primero visible, LUEGO medir: con display:none el rectángulo es 0x0
    // y las gotas nacerían en un lienzo de 1x1 píxel.
    lienzo.style.display = 'block';
    redimensionarLienzo();
    reconstruirGotas();
    reconstruirCopos();
    animando = true;
    ultimoFrameMs = 0;
    ultimoTickMs = 0;
    rafId = requestAnimationFrame(pintarFrame);
  }

  /* ---------------- leyenda de precipitación (lluvia + nieve) ---------------- */

  var leyenda = null;

  function asegurarLeyenda() {
    if (leyenda) return true;
    var cont = contenedorMapa();
    if (!cont) return false;
    try {
      leyenda = document.createElement('div');
      leyenda.className = 'rs-leyenda-precip';
      leyenda.setAttribute('aria-hidden', 'true');
      leyenda.innerHTML =
        '<div class="rs-leyenda-precip-fila" data-tipo="lluvia"><i class="rs-leyenda-barra rs-leyenda-barra-lluvia"></i><span></span></div>' +
        '<div class="rs-leyenda-precip-fila" data-tipo="nieve"><i class="rs-leyenda-barra rs-leyenda-barra-nieve"></i><span></span></div>';
      /* (dic-2026, v2) El estilo se aplica EN LÍNEA, no por hoja CSS: el
         Service Worker cachea css/style.css y el usuario veía la tarjeta
         vieja (grande, con marco oscuro detrás del widget de la sombra).
         Así no depende de ninguna caché: sin tarjeta, sin marco, solo las
         dos microbarras con texto diminuto, abajo a la derecha junto al
         botón ⓘ, lejos del widget de la sombra. */
      leyenda.style.cssText = 'position:absolute;z-index:4;right:58px;bottom:44px;display:flex;'
        + 'flex-direction:column;gap:2px;pointer-events:none;'
        + 'font:600 9px/1.1 "Segoe UI",system-ui,sans-serif;color:#fff;'
        + 'text-shadow:0 1px 2px rgba(0,0,0,.75);letter-spacing:.01em;';
      var filas = leyenda.querySelectorAll('.rs-leyenda-precip-fila');
      var estilosBarra = {
        lluvia: 'linear-gradient(90deg,#bfe3f2,#4aa3df,#2e8b57,#e8d44d,#d94f30)',
        nieve: 'linear-gradient(90deg,#ffffff,#d9f1ff,#9fd4f5,#b8a7e8)'
      };
      for (var i = 0; i < filas.length; i++) {
        filas[i].style.cssText = 'display:flex;align-items:center;gap:4px;transition:opacity .25s ease;';
        var barra = filas[i].querySelector('.rs-leyenda-barra');
        if (barra) {
          barra.style.cssText = 'display:inline-block;width:34px;height:5px;border-radius:3px;'
            + 'box-shadow:0 0 0 1px rgba(255,255,255,.35);background:'
            + estilosBarra[filas[i].getAttribute('data-tipo')] + ';';
        }
      }
      cont.appendChild(leyenda);
      return true;
    } catch (e) { leyenda = null; return false; }
  }

  function actualizarLeyenda() {
    var ver = encendida() && relojEnAhora();
    if (!ver) { if (leyenda) leyenda.style.display = 'none'; return; }
    if (!asegurarLeyenda()) return;
    leyenda.style.display = '';
    var filas = leyenda.querySelectorAll('.rs-leyenda-precip-fila');
    for (var i = 0; i < filas.length; i++) {
      var tipo = filas[i].getAttribute('data-tipo');
      var span = filas[i].querySelector('span');
      // La fila del tipo activo brilla y la otra se atenúa; con aguanieve
      // brillan las dos; sin precipitación (null) ninguna se marca.
      var activa = precipTipo === 'aguanieve' || precipTipo === tipo;
      // (dic-2026) Lectura de radar profesional: la fila activa lleva los
      // mm/h reales del centro de la vista («Lluvia · 2,5 mm/h»), como los
      // mapas de precipitación de MSN/meteociel de la referencia.
      if (span) {
        var mm = tipo === 'nieve' ? nieveMmH : lluviaMmH;
        var texto = tipo === 'nieve' ? t('legendSnow', 'Nieve') : t('legendRain', 'Lluvia');
        if (activa && mm > 0) {
          texto += ' · ' + (mm < 0.1 ? '<0,1' : mm.toFixed(1).replace('.', ',')) + ' mm/h';
        }
        span.textContent = texto;
      }
      filas[i].classList.toggle('activa', activa);
      filas[i].classList.toggle('inactiva', !activa && precipTipo != null);
    }
  }

  /* ---------------- ciclo de decisión ---------------- */

  function avisarRelojSiToca() {
    if (relojEnAhora()) { avisoRelojDado = false; return; }
    if (avisoRelojDado || !encendida()) return;
    avisoRelojDado = true;
    try {
      if (typeof window.manolitAireEstado === 'function') {
        window.manolitAireEstado(t('rainLayerOnlyNow', 'Lluvia: solo hay datos del momento actual; con el reloj en otra hora la capa se oculta.'));
      }
    } catch (e) { /* el aviso es opcional */ }
  }

  function evaluar() {
    if (!mapa) return;
    aplicarVisibilidadRaster();
    avisarRelojSiToca();
    actualizarLeyenda();
    var tocan = encendida() && relojEnAhora() && mapa.getZoom() >= ZOOM_GOTAS &&
      intensidadActiva() > 0 && !document.hidden && !reduceMovimiento();
    if (tocan) {
      // Cruzar el zoom 15 reconstruye los copos con/sin brazos (nitidez).
      var nitido = mapa.getZoom() >= ZOOM_COPOS_NITIDOS;
      if (animando && nitido !== ultimoNitido) reconstruirCopos();
      ultimoNitido = nitido;
      arrancarGotas();
    } else {
      pararGotas();
    }
  }

  function refrescarLluvia() {
    if (!mapa || !encendida()) return;
    var c = mapa.getCenter();
    consultarLluvia(c.lat, c.lng).then(function (datos) {
      var cambio = datos.mmh !== lluviaMmH || datos.nieve !== nieveMmH || datos.tipo !== precipTipo;
      lluviaMmH = datos.mmh;
      nieveMmH = datos.nieve;
      precipTipo = datos.tipo;
      if (cambio && animando) { reconstruirGotas(); reconstruirCopos(); } // la intensidad manda en el nº de partículas
      aplicarEstiloRaster(); // el tipo decide tratamiento (lluvia/nieve/aguanieve)
      evaluar();
    });
  }

  /* ---------------- arranque y enganches ---------------- */

  function arrancar(m) {
    if (mapa || !m) return;
    mapa = m;

    // La capa nace con la casilla apagada: ni una tesela hasta que la pidan.
    instalarRaster();
    mapa.on('styledata', function () {
      try {
        if (mapa.isStyleLoaded() && !mapa.getSource(FUENTE_ID)) instalarRaster();
      } catch (e) { }
    });

    var el = toggle();
    if (el) el.addEventListener('change', function () {
      instalarRaster(); // por si el estilo aún no estaba listo al marcar
      refrescarLluvia();
      evaluar();
    });

    // Zoom: cruzar el umbral de 13 enciende/apaga las gotas.
    mapa.on('zoomend', evaluar);
    // Movimiento: solo repite la llamada si caducó la caché o cambió la celda.
    mapa.on('moveend', function () { if (encendida()) refrescarLluvia(); });
    // Reloj solar: la vigilia de 30 s de abajo reevalúa sola; un listener
    // global de 'input' en captura disparaba evaluar() decenas de veces por
    // segundo con cada slider (rehacer setLayoutProperty en ráfaga) y eso
    // se notaba como mapa colgado. Eliminado (nov-2026).
    // Pestaña oculta: paramos la animación; al volver, evaluamos de nuevo.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) pararGotas(); else evaluar();
    });
    // Modo oscuro del mapa: mismas reglas de pintura que las nubes.
    var cont = contenedorMapa();
    if (cont && window.MutationObserver) {
      try {
        new MutationObserver(function () { aplicarEstiloRaster(); })
          .observe(cont, { attributes: true, attributeFilter: ['class'] });
      } catch (e) { }
    }

    // i18n re-traduce al cambiar de idioma: la leyenda se repinta sola.
    document.addEventListener('langChanged', function () { actualizarLeyenda(); });

    // Refrescos periódicos, dormidos con la pestaña oculta (mismo patrón
    // que la capa de nubes: intervalos registrados en manolitIntervalos).
    window.manolitIntervalos = window.manolitIntervalos || [];
    window.manolitIntervalos.push(setInterval(function () {
      if (document.hidden) return;
      // Sello de teselas: OWM renueva cada ~10 min, pedimos la versión nueva.
      if (mapa.getSource(FUENTE_ID)) {
        selloTiles = Date.now();
        try { mapa.getSource(FUENTE_ID).setTiles(urlTiles()); } catch (e) { }
      }
      if (encendida()) refrescarLluvia();
    }, REFRESCO_MS));
    // Vigilia del reloj solar (solo lecturas de fecha, nada de red).
    window.manolitIntervalos.push(setInterval(function () {
      if (document.hidden) return;
      evaluar();
    }, 30 * 1000));
  }

  // window.manolitAireMap lo asigna shadows-route.js al crear el mapa. Como
  // este módulo carga detrás en la cadena, casi siempre ya está; si no,
  // unos pocos reintentos cortos y, si no hay mapa, no se hace nada.
  var intentos = 0;
  (function esperarMapa() {
    var m = window.manolitAireMap;
    if (m) { arrancar(m); return; }
    if (++intentos < 40) setTimeout(esperarMapa, 250);
  })();

  window.manolitAireLluvia = true;
})();
