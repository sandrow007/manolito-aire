/* ==========================================================================
   NIEVE DE NAVIDAD GLOBAL (30-nov-2026)
   Un mismo efecto de copos cayendo para TODAS las páginas de Manolit∞ Aire
   (privacidad, aviso legal, cookies, about, metodología…), no solo para la
   página principal: el módulo es autónomo (CSS propio, sin dependencias).

   - Activo del 30 de noviembre al 15 de enero (misma ventana que pone
     js/ambientes.js: 'navidad', incluido el 'anonuevo' de 31 dic–1 ene).
   - Vista previa en cualquier fecha con ?ambiente=navidad (o anonuevo).
   - Apagado puntual con ?ambiente=off o ?nieve=off.
   - Respeta prefers-reduced-motion: sin animaciones para quien las pide.
   - Si la página ya tiene una capa de nieve (js/ambientes.js en index.html,
     .festijo-nieve), no duplica: la existente manda.
   ========================================================================== */
(function () {
  'use strict';

  function ventanaNavidad() {
    try {
      var p = new URLSearchParams(location.search).get('ambiente');
      if (p === 'off') return false;
      if (p === 'navidad' || p === 'anonuevo') return true;
      if (new URLSearchParams(location.search).get('nieve') === 'off') return false;
    } catch (e) { /* sin URL: sigue con la fecha */ }
    var hoy = new Date();
    var mes = hoy.getMonth() + 1, dia = hoy.getDate();
    if (mes === 12) return true;                       // todo diciembre
    if (mes === 11 && dia >= 30) return true;          // del 30-nov
    if (mes === 1 && dia <= 15) return true;           // hasta el 15-ene
    return false;
  }

  function iniciar() {
    try {
      if (!ventanaNavidad()) return;
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
      if (document.querySelector('.festijo-nieve, #manolit-nieve')) return;

      var css =
        '#manolit-nieve{position:fixed;inset:0;pointer-events:none;z-index:2147483000;overflow:hidden}' +
        '.ml-copo{position:absolute;top:-6vh;color:#fff;text-shadow:0 0 6px rgba(255,255,255,.55);' +
          'animation:ml-nieve-cae linear infinite;user-select:none}' +
        '[data-theme="dark"] .ml-copo{color:#fff}' +
        '@keyframes ml-nieve-cae{' +
          '0%{transform:translate3d(0,-6vh,0) rotate(0deg)}' +
          '25%{transform:translate3d(2.5vw,24vh,0) rotate(90deg)}' +
          '50%{transform:translate3d(-1.5vw,52vh,0) rotate(180deg)}' +
          '75%{transform:translate3d(2vw,78vh,0) rotate(260deg)}' +
          '100%{transform:translate3d(-2.5vw,108vh,0) rotate(360deg)}}' +
        '@media (prefers-reduced-motion: reduce){.ml-copo{animation:none;display:none}}';

      var style = document.createElement('style');
      style.id = 'manolit-nieve-css';
      style.textContent = css;
      document.head.appendChild(style);

      var capa = document.createElement('div');
      capa.id = 'manolit-nieve';
      capa.setAttribute('aria-hidden', 'true');

      // 16 copos: posiciones, velocidades y tamaños distintos (misma idea
      // que los 9 de la página principal, pero con más densidad al ir sola).
      var TOTAL = 16;
      for (var i = 0; i < TOTAL; i++) {
        var copo = document.createElement('div');
        copo.className = 'ml-copo';
        copo.textContent = '\u2745'; // ❅
        var left = ((i * 61) % 97) + 1;                 // 1..97, parejo
        var dur = 5 + ((i * 37) % 60) / 10;             // 5.0s..10.9s
        var size = 11 + ((i * 53) % 15);                // 11px..25px
        copo.style.left = left + '%';
        copo.style.animationDuration = dur + 's';
        copo.style.animationDelay = (-((i * 29) % 100) / 10) + 's'; // empezar a mitad
        copo.style.fontSize = size + 'px';
        copo.style.opacity = (0.45 + ((i * 41) % 55) / 100).toFixed(2);
        capa.appendChild(copo);
      }
      document.body.appendChild(capa);
    } catch (e) { /* la nieve jamás rompe una página */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', iniciar);
  } else {
    iniciar();
  }
})();
