/* ==========================================================================
   RUIDO DE CALLE, js/ruido-calle.js (módulo aditivo e independiente)
   --------------------------------------------------------------------------
   Capa "Ruido": mide el nivel sonoro RELATIVO del ambiente mientras caminas
   y lo pinta como puntos sobre el mapa. Todo ocurre en el dispositivo:

   - El audio se analiza en memoria y se descarta al instante: NO se graba,
     NO se guarda y NO se envía a ningún sitio (sin MediaRecorder).
   - La ubicación (watchPosition) y los niveles medidos tampoco salen del
     dispositivo. Los puntos viven solo en memoria y se pierden al cerrar.
   - El micrófono y el GPS solo se piden al activar la casilla, y se apagan
     al desactivarla, al ocultar la página (document.hidden) o al salir
     (pagehide). Al volver a la página el micrófono NO se reactiva solo.
   - La medida es un nivel relativo SIN CALIBRAR (no es un sonómetro): la
     interfaz nunca lo muestra como una cifra oficial de dB.

   Funciones puras exportadas para Node (tests): ponderacionA,
   leqEspectral, nivelDesdeLeq, agregarPunto y las constantes de umbrales.
   ========================================================================== */
(function (global) {
  'use strict';

  /* ---------------- Constantes ajustables -------------------------------- */
  // 14-dic-2026 (orden del jefe): RECALIBRADO. La fórmula dividía la energía
  // entre los 1024 bins del FFT y eso restaba unos 30 dB al resultado, así
  // que TODO salía "bajo" (verde) aunque subieras la voz. Ahora el Leq es la
  // SUMA energética de todos los bins (como un sonómetro, nivel total) y los
  // umbrales van acordes a ese rango. Sigue siendo nivel relativo sin
  // calibrar, pero responde: ambiente tranquilo en verde, conversación en
  // ámbar y voz alta o tráfico fuerte en rojo.
  var UMBRAL_MEDIO_DB = -40; // por debajo: nivel bajo
  var UMBRAL_ALTO_DB = -20;  // entre medio y alto: nivel medio; por encima: alto
  var MAX_PUNTOS = 3600;     // los datos viven solo en memoria
  var PRECISION_MAX_M = 100; // lecturas GPS peores se descartan (100 m: en móvil urbano 25 m descartaba casi todo)
  var POSICION_MAX_EDAD_MS = 10000; // 14-dic-2026: 5 s cortaba la huella al caminar (el GPS del móvil a veces tarda más); 10 s dibuja continuo sin perder fiabilidad
  var FFT_SIZE = 2048;
  var INTERVALO_MS = 250;

  var SOURCE_ID = 'ruido-calle-source';
  var LAYER_ID = 'ruido-calle-puntos';
  // 14-dic-2026 (orden del jefe): las mediciones se dibujan como ONDAS
  // ACÚSTICAS suaves y translúcidas (halo + anillos de opacidad baja +
  // núcleo pequeño), no como manchas sólidas que tapan los árboles. La
  // medición más reciente lleva además un pulso discreto.
  var PULSO_SOURCE_ID = 'ruido-calle-pulso-source';
  var CAPA_HALO = 'ruido-calle-halo';
  var CAPA_ANILLO_1 = 'ruido-calle-anillo-1';
  var CAPA_ANILLO_2 = 'ruido-calle-anillo-2';
  var CAPA_NUCLEO = 'ruido-calle-nucleo';
  var CAPA_PULSO = 'ruido-calle-pulso';
  var PULSO_PERIODO_MS = 2400; // un ciclo suave, sin estridencias
  var PULSO_PASO_MS = 90;      // ~11 Hz con transición de 150 ms: fluido y barato

  var COLORES = { bajo: '#2f9e44', medio: '#f08c00', alto: '#e03131' };

  // Color por nivel reutilizable en cualquier paint (anillos, núcleo, pulso).
  var COLOR_POR_NIVEL = function () {
    return [
      'match', ['get', 'nivel'],
      'bajo', COLORES.bajo,
      'medio', COLORES.medio,
      'alto', COLORES.alto,
      COLORES.medio
    ];
  };

  /* ---------------- Funciones puras (también para tests) ----------------- */

  // Ponderación A en dB (IEC 61672): A(f) = 20·log10(Ra(f)) + 2.00
  // Ra(f) = 12194²·f⁴ / ((f²+20.6²)·(f²+107.7²)^½·(f²+737.9²)^½·(f²+12194²))
  function ponderacionA(f) {
    if (!Number.isFinite(f) || f <= 0) return -Infinity;
    var f2 = f * f;
    var ra = (Math.pow(12194, 2) * f2 * f2) /
      ((f2 + Math.pow(20.6, 2)) *
        Math.sqrt(f2 + Math.pow(107.7, 2)) *
        Math.sqrt(f2 + Math.pow(737.9, 2)) *
        (f2 + Math.pow(12194, 2)));
    return 20 * Math.log10(ra) + 2.0;
  }

  // Leq de una ventana a partir del espectro en dB (una entrada por bin FFT)
  // y la frecuencia de cada bin. Suma energética con ponderación A:
  // Leq = 10·log10( SUMA( 10^((dB_i + A(f_i))/10) ) ). Devuelve dBFS-A
  // relativos (0 = fondo de escala digital), sin calibración acústica.
  // 14-dic-2026: es SUMA, no media. La media por bin restaba ~30 dB con un
  // FFT de 2048 y dejaba todo en verde. El nivel total de una escena es la
  // energía de todas sus frecuencias sumadas, no repartida.
  function leqEspectral(nivelesDb, frecuencias) {
    var n = Math.min(nivelesDb.length, frecuencias.length);
    if (!n) return null;
    var suma = 0;
    for (var i = 0; i < n; i++) {
      var db = nivelesDb[i];
      if (!Number.isFinite(db)) continue; // silencio del analizador (-Infinity)
      var a = ponderacionA(frecuencias[i]);
      if (!Number.isFinite(a)) continue;
      suma += Math.pow(10, (db + a) / 10);
    }
    if (suma <= 0) return null;
    return 10 * Math.log10(suma);
  }

  // Clasificación en tres niveles con los umbrales ajustables de arriba.
  function nivelDesdeLeq(leq, umbrales) {
    if (!Number.isFinite(leq)) return null;
    var u = umbrales || { medio: UMBRAL_MEDIO_DB, alto: UMBRAL_ALTO_DB };
    if (leq < u.medio) return 'bajo';
    if (leq < u.alto) return 'medio';
    return 'alto';
  }

  // Añade un punto a la lista en memoria sin pasar nunca del tope: se borra
  // el más viejo (la lista es cronológica). Devuelve la misma lista.
  function agregarPunto(puntos, punto, max) {
    var limite = max || MAX_PUNTOS;
    puntos.push(punto);
    while (puntos.length > limite) puntos.shift();
    return puntos;
  }

  // Cronómetro: "0:37" (m:s) o "1:02:37" con horas. Legible a primera vista.
  function formatearDuracion(ms) {
    var total = Math.max(0, Math.floor((ms || 0) / 1000));
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var mm = (m < 10 ? '0' : '') + m;
    var ss = (s < 10 ? '0' : '') + s;
    return h > 0 ? h + ':' + mm + ':' + ss : m + ':' + ss;
  }

  const api = {
    UMBRAL_MEDIO_DB: UMBRAL_MEDIO_DB,
    UMBRAL_ALTO_DB: UMBRAL_ALTO_DB,
    MAX_PUNTOS: MAX_PUNTOS,
    PRECISION_MAX_M: PRECISION_MAX_M,
    ponderacionA: ponderacionA,
    leqEspectral: leqEspectral,
    nivelDesdeLeq: nivelDesdeLeq,
    agregarPunto: agregarPunto,
    formatearDuracion: formatearDuracion
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api; // Node: solo las funciones puras, sin tocar el DOM
    return;
  }

  /* ===================== A partir de aquí, solo navegador ================= */

  if (global.__manolitoRuidoCalle) return; // doble carga: jamás
  global.__manolitoRuidoCalle = true;

  var map = null;
  var toggle = null;
  var midiendo = false;
  var stream = null;
  var audioCtx = null;
  var analyser = null;
  var intervalo = 0;
  var watchId = null;
  var wakeLock = null;
  var wakeLockAvisado = false;
  var puntos = [];
  var ultimaPos = null;
  var energiaSegundo = { suma: 0, n: 0 };
  var inicioSegundo = 0;
  var nivelActual = null;
  var mensajeError = null; // mensaje del último fallo (se muestra en el indicador)
  var inicioMedicion = 0;  // desde cuándo se mide (para el cronómetro)
  var paradoEn = 0;        // cuándo se paró (cronómetro fijo en pausa)
  var cronoId = 0;         // intervalo de 1 s que avanza el cronómetro
  var indicador = null;
  var avisoEl = null;
  var toastTimer = 0;
  var reintentoCapa = 0;
  var oyentesPuestos = false;

  function t(clave, fallback) {
    try {
      var fn = global.getMessages;
      if (typeof fn === 'function') {
        var msg = fn();
        if (msg && msg[clave] != null) return msg[clave];
      }
    } catch (e) { /* seguimos con el fallback */ }
    return fallback != null ? fallback : clave;
  }

  /* ---------------- Estilos propios (autocontenidos) --------------------- */
  // 14-dic-2026 (orden del jefe): PIEL DE MARCA MANOLIT, nada inventado.
  // Todo usa las variables globales de css/style.css (--surface, --ink,
  // --border, --hover, --accent, --paper, --ux-radius-*, --ux-shadow-float),
  // así el widget cambia solo con el modo claro/oscuro y con cada paleta,
  // igual que el resto de la web. Y UNA SOLA LÍNEA siempre: flex-wrap
  // nowrap, el texto del estado se encoge con puntos suspensivos y en
  // pantalla estrecha los botones usan su versión corta. Prohibido que un
  // botón caiga huérfano a una segunda línea.
  function inyectarEstilos() {
    if (document.getElementById('ruido-calle-styles')) return;
    var estilo = document.createElement('style');
    estilo.id = 'ruido-calle-styles';
    estilo.textContent =
      '.rc-indicador{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);z-index:60;display:flex;align-items:center;flex-wrap:nowrap;gap:8px;max-width:calc(100vw - 24px);padding:8px 12px;border-radius:var(--ux-radius-pill,999px);border:1px solid var(--border,rgba(14,59,71,.14));background:var(--surface,rgba(255,255,255,.92));color:var(--ink,#0D1F26);font-family:var(--ux-font-sans,system-ui,sans-serif);font-size:12px;line-height:1.3;box-shadow:var(--ux-shadow-float,0 8px 24px rgba(0,0,0,.2));}' +
      '.rc-punto-vivo{width:8px;height:8px;border-radius:50%;background:#e03131;flex:0 0 auto;}' +
      '.rc-nivel{font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex:0 1 auto;}' +
      '.rc-crono{font-variant-numeric:tabular-nums;opacity:.85;font-size:11px;padding:2px 7px;border-radius:var(--ux-radius-control,8px);background:var(--hover,rgba(14,59,71,.08));flex:0 0 auto;}' +
      '.rc-tag{opacity:.7;font-size:10px;white-space:nowrap;flex:0 0 auto;}' +
      '.rc-btn{border:0;border-radius:var(--ux-radius-pill,999px);padding:6px 12px;background:var(--accent,#FF6B1A);color:var(--paper,#F6FAF7);font-family:inherit;font-weight:650;font-size:11px;line-height:1.2;cursor:pointer;white-space:nowrap;flex:0 0 auto;transition:filter 200ms ease;}' +
      '.rc-btn:hover{filter:brightness(1.06);}' +
      '.rc-btn:disabled{opacity:.45;cursor:default;}' +
      '.rc-btn-sec{background:var(--hover,rgba(14,59,71,.08));color:var(--ink,#0D1F26);border:1px solid var(--border,rgba(14,59,71,.14));}' +
      '.rc-txt-corto{display:none;}' +
      '.rc-aviso-fondo{position:fixed;inset:0;z-index:70;display:flex;align-items:center;justify-content:center;background:rgba(13,31,38,.45);padding:16px;}' +
      '.rc-aviso{max-width:min(340px, calc(100vw - 32px));padding:16px 18px;border-radius:var(--ux-radius-card,16px);border:1px solid var(--border,rgba(14,59,71,.14));background:var(--paper,#F6FAF7);color:var(--ink,#0D1F26);font-family:var(--ux-font-sans,system-ui,sans-serif);font-size:14px;line-height:1.45;box-shadow:var(--ux-shadow-float,0 12px 32px rgba(22,35,46,.25));}' +
      '.rc-aviso h3{margin:0 0 6px;font-size:15px;}' +
      '.rc-aviso p{margin:0 0 12px;}' +
      '.rc-aviso-acciones{display:flex;gap:8px;justify-content:flex-end;}' +
      '.rc-toast{position:fixed;left:50%;bottom:70px;transform:translateX(-50%);z-index:70;max-width:calc(100vw - 32px);padding:9px 14px;border-radius:var(--ux-radius-panel,12px);border:1px solid var(--border,rgba(14,59,71,.14));background:var(--surface,rgba(255,255,255,.94));color:var(--ink,#0D1F26);font-family:var(--ux-font-sans,system-ui,sans-serif);font-size:12px;line-height:1.4;text-align:center;}' +
      '@media (max-width:640px){' +
        '.rc-indicador{bottom:10px;padding:7px 10px;gap:6px;font-size:11px;}' +
        '.rc-tag{display:none;}' + // "Sin calibrar" sigue visible en la casilla del panel de capas
        '.rc-txt-largo{display:none;}' +
        '.rc-txt-corto{display:inline;}' +
        '.rc-btn{padding:5px 9px;font-size:11px;}' +
        '.rc-crono{font-size:10px;padding:2px 5px;}' +
      '}';
    document.head.appendChild(estilo);
  }

  /* ---------------- Mensajes ---------------------------------------------- */
  function mostrarToast(texto) {
    inyectarEstilos();
    var viejo = document.getElementById('rc-toast');
    if (viejo) viejo.remove();
    var el = document.createElement('div');
    el.id = 'rc-toast';
    el.className = 'rc-toast';
    el.setAttribute('role', 'status');
    el.textContent = texto;
    document.body.appendChild(el);
    global.clearTimeout(toastTimer);
    toastTimer = global.setTimeout(function () { el.remove(); }, 6000);
  }

  // Aviso breve antes de empezar: viento, roces y voz alteran la medida.
  function mostrarAviso(alAceptar) {
    inyectarEstilos();
    if (avisoEl) avisoEl.remove();
    var fondo = document.createElement('div');
    fondo.className = 'rc-aviso-fondo';
    var caja = document.createElement('div');
    caja.className = 'rc-aviso';
    caja.setAttribute('role', 'dialog');
    caja.setAttribute('aria-modal', 'true');
    var titulo = document.createElement('h3');
    titulo.textContent = t('noiseAvisoTitulo', 'Antes de medir');
    var texto = document.createElement('p');
    texto.textContent = t('noiseAvisoTexto',
      'El viento, los roces con la ropa y tu propia voz alteran la medida. El nivel es relativo y sin calibrar.');
    var acciones = document.createElement('div');
    acciones.className = 'rc-aviso-acciones';
    var cancelar = document.createElement('button');
    cancelar.type = 'button';
    cancelar.className = 'rc-btn rc-btn-sec';
    cancelar.textContent = t('noiseAvisoCancelar', 'Ahora no');
    var aceptar = document.createElement('button');
    aceptar.type = 'button';
    aceptar.className = 'rc-btn';
    aceptar.textContent = t('noiseAvisoAceptar', 'Empezar a medir');
    function cerrar() { fondo.remove(); avisoEl = null; }
    cancelar.addEventListener('click', function () {
      cerrar();
      if (toggle) toggle.checked = false;
    });
    aceptar.addEventListener('click', function () {
      cerrar();
      alAceptar();
    });
    acciones.appendChild(cancelar);
    acciones.appendChild(aceptar);
    caja.appendChild(titulo);
    caja.appendChild(texto);
    caja.appendChild(acciones);
    fondo.appendChild(caja);
    document.body.appendChild(fondo);
    avisoEl = fondo;
    aceptar.focus();
  }

  function falloPermiso(error) {
    // Un permiso denegado o una petición de micrófono fallida (sin permiso,
    // permiso cancelado, dispositivo ocupado, mala señal GPS...) no es "no
    // soportado": es algo que puede resolverse. Se da un mensaje claro y se
    // deja a mano "Volver a medir" siempre, haya o no puntos, sin cerrar nada.
    var nombre = error && error.name ? String(error.name) : '';
    var codigo = error && error.code;
    var denegado = nombre === 'NotAllowedError' || nombre === 'SecurityError' ||
      nombre === 'PermissionDeniedError' || nombre === 'NotReadableError' ||
      nombre === 'AbortError' || codigo === 1 || codigo === 2 || codigo === 3;
    var mensaje;
    if (global.isSecureContext === false) {
      mensaje = t('noiseSinHttps', 'El micrófono requiere HTTPS. Abre la web con HTTPS o usa localhost.');
    } else if (denegado) {
      mensaje = t('noisePermisoDenegado', 'Sin permiso de micrófono no se puede medir el ruido. Pulsa Volver a medir y acepta el permiso.');
    } else {
      mensaje = t('noiseNoSoportado', 'Este navegador no permite medir el ruido.');
    }
    mostrarToast(mensaje);
    if (toggle) toggle.checked = false;
    detener();
    // Deja el indicador en estado Parado con salida (Volver a medir / Cerrar)
    // aunque no haya ni un punto, para que no quede uno atrapado.
    mensajeError = mensaje;
    asegurarIndicador();
    indicador.hidden = false;
    actualizarIndicador();
    // Diagnóstico: por qué falló el arranque (sin ensuciar la consola en
    // producción: solo un aviso corto de una línea).
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('[ruido] arranque fallido:', nombre || (error && error.message) || 'desconocido');
    }
  }

  /* ---------------- Indicador de micrófono activo ------------------------- */
  // Estado del indicador: 'midiendo' | 'parado'. El indicador es UNA pieza
  // que cambia de botones según el estado, para que después de Parar siempre
  // haya salida clara: Volver a medir, Nueva medición, Descargar y Cerrar.
  function asegurarIndicador() {
    if (indicador) { indicador.hidden = false; return; }
    inyectarEstilos();
    var el = document.createElement('div');
    el.className = 'rc-indicador';
    el.id = 'rc-indicador';
    var punto = document.createElement('span');
    punto.className = 'rc-punto-vivo';
    punto.setAttribute('aria-hidden', 'true');
    var texto = document.createElement('span');
    texto.className = 'rc-nivel';
    var crono = document.createElement('span');
    crono.className = 'rc-crono';
    crono.id = 'rc-crono';
    crono.textContent = '0:00';
    var tag = document.createElement('span');
    tag.className = 'rc-tag';
    tag.textContent = t('noiseRelativoTag', 'Nivel relativo, sin calibrar');
    // Botón de Parar (mientras mide).
    var btnParar = document.createElement('button');
    btnParar.type = 'button';
    btnParar.className = 'rc-btn rc-btn-sec';
    btnParar.id = 'rc-btn-parar';
    btnParar.textContent = t('noiseParar', 'Parar');
    btnParar.addEventListener('click', function () {
      if (toggle) toggle.checked = false;
      detener();
    });
    // Botones del estado Parado.
    var btnReanudar = document.createElement('button');
    btnReanudar.type = 'button';
    btnReanudar.className = 'rc-btn rc-btn-sec';
    btnReanudar.id = 'rc-btn-reanudar';
    btnReanudar.hidden = true;
    // Texto largo en pantalla normal y corto en móvil, para que el widget
    // quepa en UNA línea. Misma frase, mismo idioma, sin inventar etiquetas.
    btnReanudar.innerHTML = '<span class="rc-txt-largo"></span><span class="rc-txt-corto"></span>';
    btnReanudar.querySelector('.rc-txt-largo').textContent = t('noiseReanudar', 'Volver a medir');
    btnReanudar.querySelector('.rc-txt-corto').textContent = t('noiseReanudarCorto', 'Medir');
    btnReanudar.addEventListener('click', reanudar);
    var btnNueva = document.createElement('button');
    btnNueva.type = 'button';
    btnNueva.className = 'rc-btn rc-btn-sec';
    btnNueva.id = 'rc-btn-nueva';
    btnNueva.hidden = true;
    btnNueva.innerHTML = '<span class="rc-txt-largo"></span><span class="rc-txt-corto"></span>';
    btnNueva.querySelector('.rc-txt-largo').textContent = t('noiseNuevaMedicion', 'Nueva medición');
    btnNueva.querySelector('.rc-txt-corto').textContent = t('noiseNuevaMedicionCorta', 'Nueva');
    btnNueva.addEventListener('click', function () {
      puntos = [];
      // FIX 14-dic-2026 (orden del jefe): Nueva medición empieza DE CERO.
      // Antes llamaba a reanudar() conservando inicioMedicion, así que el
      // cronómetro seguía desde la sesión anterior ("empieza desde donde lo
      // dejé"). Poniendo inicioMedicion a 0, iniciar() lo arranca en el
      // instante actual y el cronómetro nace en 0:00, como debe ser.
      inicioMedicion = 0;
      paradoEn = 0;
      pintarPuntos();
      reanudar();
    });
    var btnCsv = document.createElement('button');
    btnCsv.type = 'button';
    btnCsv.className = 'rc-btn';
    btnCsv.id = 'rc-btn-csv';
    btnCsv.innerHTML = '<span class="rc-txt-largo"></span><span class="rc-txt-corto"></span>';
    btnCsv.querySelector('.rc-txt-largo').textContent = t('noiseDescargar', 'Descargar mediciones');
    btnCsv.querySelector('.rc-txt-corto').textContent = t('noiseDescargarCorto', 'Descargar');
    btnCsv.disabled = true;
    btnCsv.addEventListener('click', descargarCsv);
    var btnCerrar = document.createElement('button');
    btnCerrar.type = 'button';
    btnCerrar.className = 'rc-btn rc-btn-sec';
    btnCerrar.id = 'rc-btn-cerrar';
    btnCerrar.textContent = t('noiseCerrar', 'Cerrar');
    btnCerrar.hidden = true;
    btnCerrar.addEventListener('click', function () {
      puntos = [];
      mensajeError = null;
      paradoEn = 0;
      inicioMedicion = 0;
      pintarPuntos();
      if (indicador) { indicador.remove(); indicador = null; }
      if (toggle) toggle.checked = false;
    });
    el.appendChild(punto);
    el.appendChild(texto);
    el.appendChild(crono);
    el.appendChild(tag);
    el.appendChild(btnParar);
    el.appendChild(btnReanudar);
    el.appendChild(btnNueva);
    el.appendChild(btnCsv);
    el.appendChild(btnCerrar);
    document.body.appendChild(el);
    indicador = el;
    actualizarIndicador();
  }

  // Cambia qué botones se ven y qué dice el texto según se esté midiendo o no.
  function pintarEstadoIndicador(midiendoAhora) {
    if (!indicador) return;
    var ver = function (id, visible) {
      var b = document.getElementById(id);
      if (b) b.hidden = !visible;
    };
    ver('rc-btn-parar', midiendoAhora);
    // "Volver a medir" siempre está a mano en pausa, incluso sin datos.
    ver('rc-btn-reanudar', !midiendoAhora);
    // "Nueva medición" solo tiene sentido si ya hay algo que borrar.
    ver('rc-btn-nueva', !midiendoAhora && puntos.length > 0);
    ver('rc-btn-cerrar', !midiendoAhora);
    var crono = indicador.querySelector('.rc-crono');
    if (crono) crono.style.opacity = midiendoAhora ? '1' : '.6';
    var punto = indicador.querySelector('.rc-punto-vivo');
    if (punto) punto.style.background = midiendoAhora ? '#e03131' : '#6c757d';
  }

  function actualizarIndicador() {
    if (!indicador) return;
    var texto = indicador.querySelector('.rc-nivel');
    var etiqueta;
    if (midiendo) {
      etiqueta = t('noiseMicActivo', 'Micrófono activo');
      if (nivelActual) {
        etiqueta += ' · ' + t('noise' + nivelActual.charAt(0).toUpperCase() + nivelActual.slice(1), nivelActual);
      }
    } else if (mensajeError) {
      etiqueta = mensajeError;
    } else {
      etiqueta = t('noiseParado', 'Mediciones en pausa');
    }
    if (texto) texto.textContent = etiqueta;
    var btnCsv = document.getElementById('rc-btn-csv');
    if (btnCsv) btnCsv.disabled = !puntos.length;
    pintarEstadoIndicador(midiendo);
    var nota = indicador.querySelector('.rc-nota-pantalla');
    if (wakeLockAvisado && midiendo && !nota) {
      nota = document.createElement('span');
      nota.className = 'rc-tag rc-nota-pantalla';
      nota.textContent = t('noisePantallaAviso', 'Mantén la pantalla encendida mientras mides.');
      indicador.appendChild(nota);
    } else if (nota && !wakeLockAvisado) {
      nota.remove();
    }
  }

  // El cronómetro avanza cada segundo mientras se mide; en pausa queda fijo.
  function refrescarCrono() {
    var crono = document.getElementById('rc-crono');
    if (!crono) return;
    crono.textContent = formatearDuracion((midiendo ? Date.now() : paradoEn) - inicioMedicion);
  }

  // Mueve el cronómetro cada segundo mientras se mide.
  function arrancarCrono() {
    refrescarCrono();
    if (cronoId) global.clearInterval(cronoId);
    cronoId = global.setInterval(refrescarCrono, 1000);
  }

  function pararCrono() {
    if (cronoId) { global.clearInterval(cronoId); cronoId = 0; }
    refrescarCrono();
  }

  function ocultarIndicador() {
    // FIX 14-dic-2026 (orden del jefe): el indicador NUNCA desaparece al
    // parar si ya existía. Antes se borraba cuando no había puntos ni error,
    // y eso dejaba al usuario sin el botón de Volver a medir justo cuando
    // más lo necesitaba. Ahora Parar siempre deja la pieza en pausa con su
    // salida clara (Volver a medir / Nueva medición / Descargar / Cerrar).
    // Solo el botón Cerrar la elimina, como debe ser.
    if (!indicador) return;
    indicador.hidden = false;
    actualizarIndicador();
  }

  // Tras Parar: el indicador cambia de estado y sigue a la vista.
  function mostrarIndicadorParado() {
    if (!indicador && !puntos.length && !mensajeError) return;
    asegurarIndicador();
    indicador.hidden = false;
    actualizarIndicador();
  }

  // Volver a medir sin borrar lo ya medido (por ejemplo, tras Parar o al
  // pasar por un sitio con micrófono bloqueado).
  function reanudar() {
    if (midiendo) return;
    // FIX 14-dic-2026 (orden del jefe): al pulsar Parar la casilla quedaba
    // desmarcada, y estos botones llamaban a iniciar() con ella apagada, así
    // que iniciar() se autocancelaba ("el usuario apagó la capa") y, si no
    // había puntos, borraba hasta el indicador. Reanudar y Nueva medición
    // son una orden expresa de medir, así que vuelven a marcar la casilla.
    // La protección contraria sigue intacta: si el usuario desmarca la
    // casilla a mano mientras se pide el permiso, no se mide.
    if (toggle) toggle.checked = true;
    iniciar(true);
  }

  /* ---------------- CSV (se genera y descarga en el dispositivo) ---------- */
  function descargarCsv() {
    if (!puntos.length) return;
    var lineas = ['hora,latitud,longitud,precision_m,nivel_relativo,nivel'];
    puntos.forEach(function (p) {
      lineas.push([
        new Date(p.t).toISOString(),
        p.lat.toFixed(6),
        p.lon.toFixed(6),
        Math.round(p.acc),
        Math.round(p.leq * 10) / 10,
        p.nivel
      ].join(','));
    });
    var blob = new Blob([lineas.join('\n')], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    var ahora = new Date();
    a.href = url;
    a.download = 'mediciones-ruido-' + ahora.toISOString().slice(0, 16).replace(/[:T]/g, '') + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    global.setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
  }

  /* ---------------- Mapa --------------------------------------------------- */
  function geojsonPuntos() {
    return {
      type: 'FeatureCollection',
      features: puntos.map(function (p, i) {
        return {
          type: 'Feature',
          id: i,
          properties: {
            nivel: p.nivel,
            nivelDb: p.nivelDb != null ? p.nivelDb : p.leq,
            // FIX 14-dic-2026: la etiqueta de texto solo en la medición más
            // reciente. Antes CADA punto llevaba su "12:34 · medio" y al
            // caminar se formaba un muro de texto ilegible sobre el mapa.
            // El resto de puntos se leen por su color y sus ondas.
            etiqueta: (i === puntos.length - 1)
              ? (p.etiqueta || (new Date(p.t).toTimeString().slice(0, 5) + ' · ' + p.nivel))
              : ''
          },
          geometry: { type: 'Point', coordinates: [p.lon, p.lat] }
        };
      })
    };
  }

  function pintarPuntos() {
    try {
      var source = map.getSource(SOURCE_ID);
      if (source) source.setData(geojsonPuntos());
      pintarPulso();
    } catch (e) { /* el estilo aún no está listo */ }
  }

  /* --------- Pulso discreto en la medición más reciente -------------------
     Una fuente con UN solo punto (el último) y una capa de anillo cuyo
     radio crece y se desvanece en un ciclo tranquilo. Solo corre mientras
     se mide y hay puntos; en pausa se queda quieto y al cerrar desaparece. */
  var pulsoTimer = 0;
  var ultimoTickPulso = 0;

  function geojsonUltimoPunto() {
    var features = [];
    if (puntos.length) {
      var p = puntos[puntos.length - 1];
      features.push({
        type: 'Feature',
        properties: { nivel: p.nivel },
        geometry: { type: 'Point', coordinates: [p.lon, p.lat] }
      });
    }
    return { type: 'FeatureCollection', features: features };
  }

  function pintarPulso() {
    try {
      var src = map && map.getSource(PULSO_SOURCE_ID);
      if (src) src.setData(geojsonUltimoPunto());
    } catch (e) { /* estilo a medio cargar */ }
  }

  function tickPulso() {
    try {
      if (!map || !map.getLayer(CAPA_PULSO) || !puntos.length) return;
      // Fase 0..1 del ciclo: el anillo nace en el núcleo y se desvanece al
      // expandirse. Opacidad máxima 0.32: discreto de verdad, no un foco.
      var fase = (Date.now() % PULSO_PERIODO_MS) / PULSO_PERIODO_MS;
      var radio = 8 + fase * 30;
      var opacidad = 0.32 * (1 - fase);
      map.setPaintProperty(CAPA_PULSO, 'circle-radius', radio);
      map.setPaintProperty(CAPA_PULSO, 'circle-stroke-opacity', opacidad);
      ultimoTickPulso = Date.now();
    } catch (e) { /* capa recreada a la vez: el siguiente tick lo pinta */ }
  }

  function arrancarPulso() {
    if (pulsoTimer) return;
    pulsoTimer = global.setInterval(tickPulso, PULSO_PASO_MS);
  }

  function pararPulso() {
    if (pulsoTimer) { global.clearInterval(pulsoTimer); pulsoTimer = 0; }
  }

  function ensureLayer(recrear) {
    try {
      if (!map) return;
      // No esperes a que terminen de cargar todos los teselas del mapa base:
      // algunos fallos de red dejan isStyleLoaded() en false indefinidamente.
      var estilo = map.getStyle();
      if (!estilo || !Array.isArray(estilo.layers)) {
        if (!reintentoCapa) {
          reintentoCapa = global.setTimeout(function () {
            reintentoCapa = 0;
            ensureLayer();
            pintarPuntos();
          }, 500);
        }
        return;
      }
      // En un cambio de estilo, descarta la fuente GeoJSON anterior. MapLibre
      // puede conservar su caché sin teselas válidas tras el cambio.
      if (recrear) {
        if (map.getLayer(LAYER_ID + '-etiqueta')) map.removeLayer(LAYER_ID + '-etiqueta');
        [CAPA_PULSO, CAPA_NUCLEO, CAPA_ANILLO_2, CAPA_ANILLO_1, CAPA_HALO].forEach(function (id) {
          if (map.getLayer(id)) map.removeLayer(id);
        });
        if (map.getSource(PULSO_SOURCE_ID)) map.removeSource(PULSO_SOURCE_ID);
        if (map.getSource(SOURCE_ID)) map.removeSource(SOURCE_ID);
      }
      if (!map.getSource(SOURCE_ID)) {
        map.addSource(SOURCE_ID, {
          type: 'geojson',
          data: geojsonPuntos()
        });
      }
      if (!map.getSource(PULSO_SOURCE_ID)) {
        map.addSource(PULSO_SOURCE_ID, {
          type: 'geojson',
          data: geojsonUltimoPunto()
        });
      }

      /* DIBUJO DE ONDAS (14-dic-2026): cada medición es una onda acústica
         tranquila, no una mancha. Cuatro capas por punto, de abajo arriba:
         halo difuso casi invisible, dos anillos finos de color con la
         opacidad cayendo hacia fuera y un núcleo pequeño y nítido que
         ancla la lectura. El tamaño y el color siguen diciendo el nivel
         (bajo/medio/alto) igual que antes, y la etiqueta no cambia. Al ser
         translúcidas, los árboles y las sombras se ven a través. */
      if (!map.getLayer(CAPA_HALO)) {
        map.addLayer({
          id: CAPA_HALO,
          type: 'circle',
          source: SOURCE_ID,
          paint: {
            'circle-radius': [
              'interpolate', ['linear'], ['get', 'nivelDb'],
              -60, 12,
              -35, 22,
              -10, 34
            ],
            'circle-color': COLOR_POR_NIVEL(),
            'circle-opacity': 0.08,
            'circle-blur': 0.55
          }
        });
      }
      if (!map.getLayer(CAPA_ANILLO_1)) {
        map.addLayer({
          id: CAPA_ANILLO_1,
          type: 'circle',
          source: SOURCE_ID,
          paint: {
            'circle-radius': [
              'interpolate', ['linear'], ['get', 'nivelDb'],
              -60, 8,
              -35, 14,
              -10, 22
            ],
            'circle-color': 'rgba(0,0,0,0)', // hueco: solo vive el borde
            'circle-stroke-color': COLOR_POR_NIVEL(),
            'circle-stroke-width': 2,
            'circle-stroke-opacity': 0.5,
            'circle-blur': 0.12
          }
        });
      }
      if (!map.getLayer(CAPA_ANILLO_2)) {
        map.addLayer({
          id: CAPA_ANILLO_2,
          type: 'circle',
          source: SOURCE_ID,
          paint: {
            'circle-radius': [
              'interpolate', ['linear'], ['get', 'nivelDb'],
              -60, 15,
              -35, 26,
              -10, 38
            ],
            'circle-color': 'rgba(0,0,0,0)',
            'circle-stroke-color': COLOR_POR_NIVEL(),
            'circle-stroke-width': 1.4,
            'circle-stroke-opacity': 0.2,
            'circle-blur': 0.25
          }
        });
      }
      if (!map.getLayer(CAPA_NUCLEO)) {
        map.addLayer({
          id: CAPA_NUCLEO,
          type: 'circle',
          source: SOURCE_ID,
          paint: {
            'circle-radius': [
              'interpolate', ['linear'], ['get', 'nivelDb'],
              -60, 3,
              -35, 4.5,
              -10, 6
            ],
            'circle-color': COLOR_POR_NIVEL(),
            'circle-opacity': 0.9,
            'circle-stroke-width': 1.5,
            'circle-stroke-color': '#ffffff',
            'circle-stroke-opacity': 0.8
          }
        });
      }
      // Pulso: solo el punto más reciente. Su radio y opacidad los maneja
      // tickPulso; aquí nace con los valores del arranque de ciclo.
      if (!map.getLayer(CAPA_PULSO)) {
        map.addLayer({
          id: CAPA_PULSO,
          type: 'circle',
          source: PULSO_SOURCE_ID,
          paint: {
            'circle-radius': 8,
            'circle-radius-transition': { duration: 150, delay: 0 },
            'circle-color': 'rgba(0,0,0,0)',
            'circle-stroke-color': COLOR_POR_NIVEL(),
            'circle-stroke-width': 2.2,
            'circle-stroke-opacity': 0.3,
            'circle-stroke-opacity-transition': { duration: 150, delay: 0 }
          }
        });
      }
      // Etiqueta legible sobre el punto: "12:34 · medio".
      if (!map.getLayer(LAYER_ID + '-etiqueta')) {
        map.addLayer({
          id: LAYER_ID + '-etiqueta',
          type: 'symbol',
          source: SOURCE_ID,
          layout: {
            'text-field': ['get', 'etiqueta'],
            'text-size': 11,
            'text-offset': [0, 1.6],
            'text-anchor': 'top',
            'text-allow-overlap': true
          },
          paint: {
            'text-color': '#0D1F26',
            'text-halo-color': '#ffffff',
            'text-halo-width': 1.6
          }
        });
      }
    } catch (e) { /* el estilo se está cambiando; se reintenta en style.load */ }
  }

  /* ---------------- Medición ---------------------------------------------- */
  function frecuenciasBins() {
    var n = analyser.frequencyBinCount;
    var freqs = new Array(n);
    var paso = audioCtx.sampleRate / analyser.fftSize;
    for (var i = 0; i < n; i++) freqs[i] = i * paso;
    return freqs;
  }

  function muestrear() {
    if (!midiendo || !analyser) return;
    try {
      if (document.hidden) return; // pausa con la página oculta
      var bins = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(bins);
      var ahora = Date.now();
      if (!inicioSegundo) inicioSegundo = ahora;
      // Energía ponderada A de esta lectura, acumulada en el segundo actual.
      var suma = 0;
      var n = bins.length;
      var paso = audioCtx.sampleRate / analyser.fftSize;
      for (var i = 0; i < n; i++) {
        var db = bins[i];
        if (!Number.isFinite(db)) continue;
        var a = ponderacionA(i * paso);
        if (!Number.isFinite(a)) continue;
        suma += Math.pow(10, (db + a) / 10);
      }
      if (n > 0 && suma > 0) {
        // 14-dic-2026: aquí se acumula la SUMA espectral completa (sin
        // dividir entre bins, ese era el fallo del verde eterno). La división
        // de abajo entre energiaSegundo.n es otra cosa y es correcta: es la
        // media temporal entre las lecturas de 250 ms que forman el segundo.
        energiaSegundo.suma += suma;
        energiaSegundo.n++;
      }
      if (ahora - inicioSegundo >= 1000 && energiaSegundo.n > 0) {
        var leq = 10 * Math.log10(energiaSegundo.suma / energiaSegundo.n);
        energiaSegundo = { suma: 0, n: 0 };
        inicioSegundo = ahora;
        cerrarSegundo(leq);
      }
    } catch (e) { /* una lectura mala no detiene la medición */ }
  }

  // Distancia corta en metros entre dos puntos (suficiente a escala de calle).
  function distanciaMetros(lat1, lon1, lat2, lon2) {
    var dx = (lon2 - lon1) * Math.cos(lat1 * Math.PI / 180) * 111320;
    var dy = (lat2 - lat1) * 110540;
    return Math.sqrt(dx * dx + dy * dy);
  }

  function cerrarSegundo(leq) {
    nivelActual = nivelDesdeLeq(leq);
    // Punto solo si hay posición fresca y con precisión aceptable.
    if (ultimaPos && ultimaPos.acc <= PRECISION_MAX_M &&
        Date.now() - ultimaPos.t <= POSICION_MAX_EDAD_MS && nivelActual) {
      var ahora = Date.now();
      var etiqueta = new Date().toTimeString().slice(0, 5) + ' · ' +
        t('noise' + nivelActual.charAt(0).toUpperCase() + nivelActual.slice(1), nivelActual);
      // FIX 14-dic-2026 (orden del jefe): la capa debe SEGUIR LOS PASOS, no
      // apilarse. Antes se añadía un punto cada segundo aunque estuvieras
      // quieto, y se amontonaban decenas en el mismo sitio hasta formar una
      // mancha. Ahora, si no te has movido 3 m del último punto, ese punto
      // se ACTUALIZA con la lectura nueva en vez de duplicarse. Caminando,
      // se va dibujando una huella limpia, un punto cada pocos metros.
      var ultimo = puntos.length ? puntos[puntos.length - 1] : null;
      if (ultimo && distanciaMetros(ultimo.lat, ultimo.lon, ultimaPos.lat, ultimaPos.lon) < 3) {
        ultimo.t = ahora;
        ultimo.lat = ultimaPos.lat;
        ultimo.lon = ultimaPos.lon;
        ultimo.acc = ultimaPos.acc;
        ultimo.leq = leq;
        ultimo.nivel = nivelActual;
        ultimo.nivelDb = Math.round(leq * 10) / 10;
        ultimo.etiqueta = etiqueta;
      } else {
        agregarPunto(puntos, {
          t: ahora,
          lat: ultimaPos.lat,
          lon: ultimaPos.lon,
          acc: ultimaPos.acc,
          leq: leq,
          nivel: nivelActual,
          nivelDb: Math.round(leq * 10) / 10,
          etiqueta: etiqueta
        });
      }
      pintarPuntos();
    }
    actualizarIndicador();
  }

  function pedirWakeLock() {
    wakeLockAvisado = false;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') {
      wakeLockAvisado = true;
      actualizarIndicador();
      return;
    }
    navigator.wakeLock.request('screen').then(function (lock) {
      wakeLock = lock;
    }).catch(function () {
      wakeLockAvisado = true; // denegado o no disponible: aviso al usuario
      actualizarIndicador();
    });
  }

  function iniciarGps() {
    if (!navigator.geolocation || typeof navigator.geolocation.watchPosition !== 'function') {
      throw new Error('Geolocalización no soportada');
    }
    watchId = navigator.geolocation.watchPosition(function (pos) {
      var acc = pos.coords && pos.coords.accuracy;
      // Relajado: se aceptan hasta 100 m (GPS de móvil en ciudad suele dar
      // 5-30 m; con 25 m se descartaba casi todo y no se dibujaba nada).
      if (!Number.isFinite(acc) || acc > PRECISION_MAX_M) return; // se descarta
      ultimaPos = {
        t: Date.now(),
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        acc: acc
      };
    }, function (error) {
      // GPS con problemas (permiso, señal): NO aborta la medición del
      // micrófono, que es lo principal; solo se quedará sin puntos.
      if (midiendo && error && error.code === 1) {
        mostrarToast(t('noisePermisoDenegado', 'Sin permiso de micrófono o ubicación no se puede medir el ruido.'));
      }
    }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 });
  }

  function iniciarAudio() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      throw new Error('Micrófono no soportado');
    }
    var AudioContextCtor = global.AudioContext || global.webkitAudioContext;
    if (!AudioContextCtor) throw new Error('Web Audio no soportado');
    var restricciones = { audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } };
    function analizar(s) {
      stream = s;
      audioCtx = new AudioContextCtor();
      var fuente;
      try {
        fuente = audioCtx.createMediaStreamSource(s);
      } catch (eStream) {
        // Stream sin pista usable (dispositivo ocupado, driver, pruebas):
        // reintento con restricciones básicas, que es lo que funciona en
        // la mayoría de dispositivos problemáticos.
        return navigator.mediaDevices.getUserMedia({ audio: true }).then(analizar);
      }
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = FFT_SIZE;
      analyser.smoothingTimeConstant = 0;
      fuente.connect(analyser); // solo análisis: nada sale por los altavoces
      if (audioCtx.state === 'suspended') {
        return audioCtx.resume().catch(function () { /* seguimos igual */ });
      }
    }
    return navigator.mediaDevices.getUserMedia(restricciones).then(analizar);
  }

  function iniciar(reanudando) {
    if (midiendo) return;
    // NOTA: localhost es origen seguro por definición (Chrome/Firefox/Edge)
    // y SÍ permite micrófono con http. No se bloquea aquí: si algo falla,
    // el catch de abajo da un mensaje claro y recuperable.
    Promise.resolve()
      .then(iniciarAudio)
      .then(function () {
        if (toggle && !toggle.checked) { detener(); return; }
        try {
          iniciarGps();
        } catch (error) {
          falloPermiso(error);
          return;
        }
        var ahora = Date.now();
        mensajeError = null;
        // Volver a medir conserva el cronómetro; una medición nueva lo
        // arranca de cero. Sin esto no habría ni tiempo ni sentido de progreso.
        inicioMedicion = reanudando && inicioMedicion ? inicioMedicion : ahora;
        paradoEn = 0;
        midiendo = true;
        energiaSegundo = { suma: 0, n: 0 };
        inicioSegundo = 0;
        nivelActual = null;
        ultimaPos = null;
        asegurarIndicador();
        arrancarCrono();
        pedirWakeLock();
        ensureLayer();
        arrancarPulso();
        intervalo = global.setInterval(muestrear, INTERVALO_MS);
      })
      .catch(falloPermiso);
  }

  function detener() {
    if (midiendo) paradoEn = Date.now();
    midiendo = false;
    pararPulso();
    if (intervalo) { global.clearInterval(intervalo); intervalo = 0; }
    if (watchId != null && navigator.geolocation) {
      try { navigator.geolocation.clearWatch(watchId); } catch (e) { /* ya parado */ }
      watchId = null;
    }
    if (stream) {
      try {
        stream.getTracks().forEach(function (track) { track.stop(); });
      } catch (e) { /* pista ya detenida */ }
      stream = null;
    }
    if (audioCtx) {
      try { audioCtx.close(); } catch (e) { /* ya cerrado */ }
      audioCtx = null;
    }
    analyser = null;
    ultimaPos = null;
    nivelActual = null;
    if (wakeLock) {
      try { wakeLock.release(); } catch (e) { /* ya liberado */ }
      wakeLock = null;
    }
    ocultarIndicador();
    mostrarIndicadorParado();
    pararCrono();
  }

  function alCambiarToggle() {
    if (toggle.checked) {
      mostrarAviso(iniciar);
    } else {
      detener();
    }
  }

  function alOcultarPagina() {
    // Al ocultar la página se apaga todo; al volver NO se reactiva solo.
    if (document.hidden && midiendo) {
      if (toggle) toggle.checked = false;
      detener();
    }
  }

  function iniciarModulo(mapa, interruptor) {
    map = mapa;
    toggle = interruptor;

    toggle.addEventListener('change', alCambiarToggle);
    if (!oyentesPuestos) {
      oyentesPuestos = true;
      document.addEventListener('visibilitychange', alOcultarPagina);
      global.addEventListener('pagehide', function () {
        if (midiendo) detener();
      });
    }

    // La capa sobrevive al cambio de mapa base: se recrea con los puntos en
    // memoria cada vez que el estilo termina de cargar.
    map.on('style.load', function () {
      ensureLayer(true);
      pintarPuntos();
      if (midiendo) arrancarPulso();
    });

    if (map.isStyleLoaded()) ensureLayer();
  }

  // El mapa y la casilla pueden no existir aún cuando carga este script:
  // se espera (hasta 2 min), igual que fuentes-agua.js.
  (function esperarMapa(intentos) {
    try {
      var mapa = global.manolitAireMap;
      var interruptor = document.getElementById('rsToggleRuido');
      if (mapa && interruptor) {
        iniciarModulo(mapa, interruptor);
        return;
      }
    } catch (error) {
      /* se reintenta en el siguiente intento */
    }
    if (intentos < 240) global.setTimeout(function () { esperarMapa(intentos + 1); }, 500);
  })(0);

  // Solo para pruebas locales (localhost/127.0.0.1): inyectar puntos falsos
  // y leer el estado, sin exponer nada en producción.
  if (global.location && /^(localhost|127\.0\.0\.1)$/.test(global.location.hostname)) {
    global.__ruidoCalleQA = {
      puntos: function () { return puntos.slice(); },
      inyectar: function (n) {
        for (var i = 0; i < (n || 5); i++) {
          agregarPunto(puntos, {
            t: Date.now() - i * 1000,
            lat: 37.3891 + i * 0.0004,
            lon: -5.9845 + i * 0.0004,
            acc: 12,
            leq: -45,
            nivel: 'medio',
            nivelDb: -45,
            etiqueta: new Date().toTimeString().slice(0, 5) + ' · medio'
          });
        }
        ensureLayer();
        pintarPuntos();
        return puntos.length;
      }
    };
  }
})(typeof window !== 'undefined' ? window : this);
