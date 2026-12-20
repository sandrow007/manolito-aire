/* ============================================================
   MANOLIT AIRE, Ruta real + Sombras 3D reales + AQI (origen)
   Stack: MapLibre GL JS (edificios 3D + capas) + SunCalc (sol)
   + Turf.js (geometría de sombra) + OSRM (ruta por calles)
   + Dijkstra térmico client-side (red peatonal local)

   v5, FASE 1: motor Dijkstra térmico (Univ. Sevilla, "Mapas y rutas de sombra"):
   - Grafo peatonal cargado desde GeoJSON estático local y filtrado por BBox +500 m.
   - Peso térmico por arista: w(e) = Longitud(m) × (1 + penalización solar).
   - Cola de prioridad binaria manual en Vanilla JS; objetivo < 15 ms.
   - Fallback automático a OSRM si no hay red local disponible.

   v4 (revisión anterior), sincronización con la capa de árboles:
   - Se expone window.manolitAireHoraEfectiva() para que CUALQUIER
     otro script (como arboles-globales.js) use la MISMA hora que
     el slider de tiempo, en vez de tirar de su propio new Date().
   - Se expone window.manolitAireCentroSol() para que los árboles
     calculen el sol respecto al mismo punto de referencia que los
     edificios (puntoReferenciaSol), no un centro de mapa distinto.
   - Cada vez que cambia la hora (slider, "Ahora", solsticios,
     toggle de sombras, paseo virtual, o el refresco automático
     cada 60s) se llama a window.manolitAireRecalcularArboles(),
     si existe, para que las sombras de los árboles se recalculen
     exactamente en el mismo momento que las de los edificios.
   - Corregido un error de sintaxis en calcularRutaConPrioridadSombra
     ("generarPoligonosSombra= await generarPoligonosSombraPara(...)")
     que rompía todo el script en cuanto se ejecutaba esa función.
   - El badge de "% del trayecto en sombra" ya no se congela: se
     recalcula cada vez que se recalculan los tramos en sombra de
     la ruta (slider, paseo virtual, caminata...), y se oculta si
     deja de haber ruta o sombras.

   v6, MODO OTOÑO/INVIERNO (100% aditivo, al final del archivo):
   - Interruptor «Modo invierno: ruta por el sol» junto a «Buscar
     ruta». Al activarlo, la búsqueda usa el DIJKSTRA INVERSO
     (dijkstraSolar): penaliza las aristas EN SOMBRA en vez de las
     soleadas, para pasear por el sol cuando hace frío.
   - Con el modo apagado, el enrutado es exactamente el de siempre
     (se conserva la función original envuelta, sin tocarla).
   
   v7, CORRECCIÓN DE SOMBRAS FANTASMA (calcularVolumenSombra):
   - La envolvente convexa rellenaba patios interiores y formas
     cóncavas: sombra que no se iba NUNCA aunque diera el sol.
     Ahora el contorno es el barrido real de la huella y los patios
     conservan la zona soleada. Verificado: área idéntica a la
     sombra real de referencia.
   ============================================================ */

'use strict';

(function () {
  const CONFIG = {
    // Vista de arranque (sep-2026, por): la
    // PENÍNSULA entera, plana y en claro, no Sevilla a pie de calle.
    // Además es el arranque más frío posible: a este zoom la capa de
    // edificios 3D ni se renderiza (minzoom del estilo ~13), así que la
    // GPU solo pinta unas pocas teselas raster en vez de miles de
    // extrusiones inclinadas. El usuario acerca a su ciudad cuando quiera.
    centroInicial: [-4.2, 39.8], // [lon, lat] centro de la península
    zoomInicial: 4.7,            // península completa en pantalla de móvil
    pitchInicial: 0,             // plano: sin extrusiones inclinadas
    bearingInicial: 0,
    nominatimUrl: '/geo',
    nominatimReverseUrl: '/geo-reverso',
    // Autocompletado mientras se escribe: Photon vía el proxy propio
    // (Nominatim prohíbe autocomplete por política de uso).
    sugerenciasUrl: '/geo-sugerencias',
    osrmUrl: '/ruta',
    velocidadCaminandoKmh: 4.8, 
    airQualityUrl: '/api/air-quality',
    styleUrlClaro: 'https://tiles.openfreemap.org/styles/liberty', 
    edificiosLayerId: 'building-3d',
    fetchTimeoutMs: 9000,
    fetchRetries: 2,
    alturaPorDefectoM: 15,  // ~5 plantas: los edificios siempre superan a los árboles
    alturaPorPlantaM: 3.2,  // si solo sabemos las plantas (levels), estimamos así
    maxEdificiosSombra: 0,  // 0 = SIN TOPE: TODOS los edificios 3D visibles proyectan
                            // sombra, también con el zoom alejado (antes 320 cortaban
                            // todo lo que no fuera el centro: solo se veía un trozo)
    loteSombraSize: 30, 
    duracionVueloInicialMs: 2000,
    priorizarSombra: true,
    maxDetourSombra: 1.5,
    maxAlternativasSombra: 3,
    // ----- Motor Dijkstra térmico (red peatonal local + global bajo demanda) -----
    usarRedLocalTermica: true,
    usarOverpassTermica: true,
    redPeatonalUrl: 'data/red-peatonal.geojson',
    redPeatonalMargenM: 500,
    factorPenalizacionSol: 0.7,
    maxNodosRedPeatonal: 80000,
    overpassRedPeatonalUrls: ['/arboles'],
    overpassTimeoutS: 15,
    // ----- Modo peatón virtual (cámara libre, sin GPS real) -----
    paseoAlturaOjoM: 1.65,
    paseoVelocidadMs: 2.0,
    paseoVelocidadGiro: 1.6,
    paseoLookAheadM: 25,
    paseoZoomCalle: 18, // zoom de la vista de peatón con la API estándar (centro 25 m por delante)
    paseoMaxPitch: 85, // 85° = el máximo físico del motor MapLibre: mirada al cielo
    paseoPitchMin: 10,  // casi picado sobre la calle
    paseoPitchInicial: 55, // al entrar: vista cómoda de paseo
    paseoSincroMs: 600, // Menos frecuente, más ligero
    paseoSuavizado: 0.12, // Inercia en el movimiento
  };

  // Paleta arquitectónica cálida de los edificios 3D (modo normal):
  // tonos tierra por altura en vez del azul de fábrica del estilo base,
  // con degradado vertical (la azotea recibe más luz que la base).
  // La usan tanto el pintado inicial (inicializarMapaListo) como el
  // interruptor «Catastro 3D» al apagarse.
  const COLOR_EDIFICIOS_NORMAL = [
    'interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 10],
    0, '#d4c9c1',
    30, '#bfb3a5',
    70, '#a39685',
    140, '#8c8276'
  ];
  // Gradiente de densidad del Catastro: verde (bajos) → amarillo →
  // naranja → fucsia (torres). Se lee de un vistazo dónde se concentra
  // la altura de la ciudad.
  const COLOR_EDIFICIOS_CATASTRO = [
    'interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 8],
    0, '#2f9e44',
    12, '#8ac926',
    25, '#ffca3a',
    45, '#f3722c',
    80, '#d6006d',
    140, '#9d0060'
  ];

  /* ---------------- Traducción: enganche directo al diccionario de i18n.js ---------------- */
  function t(clave, fallback) {
    try {
      const fn = window.getMessages;
      if (typeof fn === 'function') {
        const msg = fn();
        if (msg && msg[clave] != null) return msg[clave];
      }
    } catch (e) { /* seguimos con el fallback */ }
    return fallback != null ? fallback : clave;
  }

  function leerVar(nombre) {
    return getComputedStyle(document.documentElement).getPropertyValue(nombre).trim();
  }

  function cederAlNavegador() {
    return new Promise((resolve) => {
      if ('requestIdleCallback' in window) requestIdleCallback(() => resolve(), { timeout: 120 });
      else setTimeout(resolve, 0);
    });
  }

  function crearDebounce(fn, esperaMs) {
    let temporizador = null;
    return (...args) => {
      clearTimeout(temporizador);
      temporizador = setTimeout(() => fn(...args), esperaMs);
    };
  }

  /* ============================================================
     MOTOR DIJKSTRA TÉRMICO CLIENT-SIDE, FASE 1
     Basado en el rigor de la Universidad de Sevilla
     ("Mapas y rutas de sombra"). Grafo peatonal local filtrado
     por BBox +500 m; peso térmico w(e) = L(m) × (1 + penalización
     solar). Cola de prioridad binaria manual en Vanilla JS.
     ============================================================ */

  class MinHeap {
    constructor() { this.heap = []; }
    isEmpty() { return this.heap.length === 0; }
    push(item) {
      this.heap.push(item);
      this._bubbleUp(this.heap.length - 1);
    }
    pop() {
      const h = this.heap;
      if (h.length === 0) return null;
      const top = h[0];
      const end = h.pop();
      if (h.length > 0) {
        h[0] = end;
        this._sinkDown(0);
      }
      return top;
    }
    _bubbleUp(idx) {
      const h = this.heap;
      const item = h[idx];
      while (idx > 0) {
        const parentIdx = (idx - 1) >> 1;
        if (h[parentIdx].dist <= item.dist) break;
        h[idx] = h[parentIdx];
        idx = parentIdx;
      }
      h[idx] = item;
    }
    _sinkDown(idx) {
      const h = this.heap;
      const len = h.length;
      const item = h[idx];
      while (true) {
        let swap = idx;
        const left = (idx << 1) + 1;
        const right = left + 1;
        if (left < len && h[left].dist < h[swap].dist) swap = left;
        if (right < len && h[right].dist < h[swap].dist) swap = right;
        if (swap === idx) break;
        h[idx] = h[swap];
        idx = swap;
      }
      h[idx] = item;
    }
  }

  const cacheRedPeatonal = new Map(); // clave bbox -> {bbox, geojson}
  let promesaCargaRedLocal = null;

  function bboxClave(bbox) {
    return bbox.map((v) => v.toFixed(5)).join(',');
  }

  function bboxContiene(bboxGrande, bboxPeque) {
    return (
      bboxPeque[0] >= bboxGrande[0] &&
      bboxPeque[1] >= bboxGrande[1] &&
      bboxPeque[2] <= bboxGrande[2] &&
      bboxPeque[3] <= bboxGrande[3]
    );
  }

  async function cargarRedPeatonalLocal() {
    if (promesaCargaRedLocal) return promesaCargaRedLocal;
    promesaCargaRedLocal = (async () => {
      try {
        const resp = await fetch(CONFIG.redPeatonalUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const geojson = await resp.json();
        if (!geojson || !Array.isArray(geojson.features)) throw new Error('GeoJSON inválido');
        const bbox = turf.bbox(geojson);
        cacheRedPeatonal.set(bboxClave(bbox), { bbox, geojson });
        return { bbox, geojson };
      } catch (e) {
        console.debug('[Dijkstra térmico] No se pudo cargar la red peatonal local:', e.message);
        return null;
      } finally {
        promesaCargaRedLocal = null;
      }
    })();
    return promesaCargaRedLocal;
  }

  function overpassJsonAGeojson(datos) {
    const nodes = {};
    const ways = [];
    for (const el of datos.elements || []) {
      if (el.type === 'node') nodes[el.id] = [el.lon, el.lat];
      else if (el.type === 'way') ways.push(el);
    }

    const features = [];
    for (const way of ways) {
      const coords = [];
      for (const ref of way.nodes || []) {
        if (nodes[ref]) coords.push(nodes[ref]);
      }
      if (coords.length >= 2) {
        features.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: coords },
          properties: way.tags || {},
        });
      }
    }
    return turf.featureCollection(features);
  }

  async function descargarRedPeatonalOverpass(bbox) {
    const query = `[out:json][timeout:${CONFIG.overpassTimeoutS}]; way["highway"~"footway|pedestrian|path|living_street|steps|residential|tertiary|secondary|primary"](${bbox[1]},${bbox[0]},${bbox[3]},${bbox[2]}); out body; >; out skel qt;`;
    let ultimoError = null;
    for (const url of CONFIG.overpassRedPeatonalUrls) {
      const controller = new AbortController();
      const id = setTimeout(() => controller.abort(), CONFIG.overpassTimeoutS * 1000 + 3000);
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body: 'data=' + encodeURIComponent(query),
          signal: controller.signal,
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const datos = await resp.json();
        if (!datos || !Array.isArray(datos.elements)) throw new Error('Respuesta Overpass inválida');
        return overpassJsonAGeojson(datos);
      } catch (e) {
        ultimoError = e;
        continue;
      } finally {
        clearTimeout(id);
      }
    }
    throw ultimoError || new Error('Overpass no disponible');
  }

  function bboxContienePunto(bbox, lon, lat) {
    return lon >= bbox[0] && lat >= bbox[1] && lon <= bbox[2] && lat <= bbox[3];
  }

  async function obtenerRedPeatonal(bbox, puntosClave) {
    // 1. Reutilizar cache si ya tenemos un bbox que cubre el solicitado
    for (const entrada of cacheRedPeatonal.values()) {
      if (bboxContiene(entrada.bbox, bbox)) return entrada.geojson;
    }

    // 2. Intentar archivo local (rápido, sin red). Basta con que cubra los
    //    puntos de la ruta: el bbox lleva un colchón de 500 m que a veces se
    //    sale un poco del área descargada, y eso antes tiraba toda la red.
    if (CONFIG.usarRedLocalTermica) {
      const local = await cargarRedPeatonalLocal();
      if (local && local.geojson.features.length) {
        const cubierto = bboxContiene(local.bbox, bbox)
          || (Array.isArray(puntosClave) && puntosClave.length
            && puntosClave.every((p) => bboxContienePunto(local.bbox, p.lon, p.lat)));
        if (cubierto) return local.geojson;
      }
    }

    // 3. Descargar el BBox concreto desde Overpass (global, bajo demanda)
    if (CONFIG.usarOverpassTermica) {
      const geojson = await descargarRedPeatonalOverpass(bbox);
      if (geojson.features.length) {
        cacheRedPeatonal.set(bboxClave(bbox), { bbox, geojson });
        return geojson;
      }
    }

    return null;
  }

  function coordKey(lon, lat) {
    return `${lon.toFixed(8)},${lat.toFixed(8)}`;
  }

  function construirGrafoDesdeGeojson(geojson) {
    const nodos = []; // [[lon, lat], ...]
    const adj = [];   // [{to, longitudM}, ...]
    const idxPorKey = new Map();

    function getNodoIdx(lon, lat) {
      const key = coordKey(lon, lat);
      let idx = idxPorKey.get(key);
      if (idx == null) {
        idx = nodos.length;
        nodos.push([lon, lat]);
        adj.push([]);
        idxPorKey.set(key, idx);
      }
      return idx;
    }

    turf.featureEach(geojson, (feature) => {
      const geom = feature.geometry;
      if (!geom) return;
      let coordenadas;
      if (geom.type === 'LineString') coordenadas = [geom.coordinates];
      else if (geom.type === 'MultiLineString') coordenadas = geom.coordinates;
      else return;

      for (const anillo of coordenadas) {
        if (!anillo || anillo.length < 2) continue;
        // El nombre de la calle viaja en cada arista: es lo que permite la
        // guía paso a paso accesible ("gira a la izquierda en Calle Feria…").
        const nombreCalle = (feature.properties && feature.properties.name) || '';
        for (let i = 0; i < anillo.length - 1; i++) {
          const a = anillo[i], b = anillo[i + 1];
          const idxA = getNodoIdx(a[0], a[1]);
          const idxB = getNodoIdx(b[0], b[1]);
          const longitudM = turf.distance(a, b, { units: 'meters' });
          if (longitudM <= 0) continue;
          adj[idxA].push({ to: idxB, longitudM, nombre: nombreCalle });
          adj[idxB].push({ to: idxA, longitudM, nombre: nombreCalle });
        }
      }
    });

    return { nodos, adj, idxPorKey };
  }

  function filtrarRedPorBBox(geojson, bbox) {
    try {
      const poly = turf.bboxPolygon(bbox);
      return turf.featureCollection(geojson.features.filter((f) => {
        try { return turf.booleanIntersects(f, poly); } catch (e) { return false; }
      }));
    } catch (e) {
      return turf.featureCollection([]);
    }
  }

  function encontrarNodoCercano(grafo, lon, lat) {
    let mejorIdx = -1;
    let mejorDist = Infinity;
    const latRad = lat * Math.PI / 180;
    const escalaLon = Math.max(0.01, Math.cos(latRad));
    for (let i = 0; i < grafo.nodos.length; i++) {
      const n = grafo.nodos[i];
      const dx = (n[0] - lon) * escalaLon;
      const dy = n[1] - lat;
      const d = dx * dx + dy * dy;
      if (d < mejorDist) {
        mejorDist = d;
        mejorIdx = i;
      }
    }
    return mejorIdx;
  }

  function calcularPenalizacionSolar(puntoMedio, posSol, indiceSombras) {
    if (!posSol || posSol.altitude <= 0) return 0;
    try {
      // Con índice espacial (rutas): consulta directa a la celda del punto.
      // Sin índice (otros llamantes): el recorrido clásico de siempre.
      // Sombra de edificios + sombra de árboles: ambas refrescan el paso.
      if (indiceSombras && indiceSombras.size) {
        if (indiceSombras.consultar(puntoMedio[0], puntoMedio[1])) return 0;
      } else {
        const sombras = typeof obtenerTodasLasSombras === 'function'
          ? obtenerTodasLasSombras()
          : ((typeof ultimaColeccionSombras !== 'undefined' && ultimaColeccionSombras && ultimaColeccionSombras.features) ? ultimaColeccionSombras.features : []);
        for (const poligono of sombras) {
          if (turf.booleanPointInPolygon(turf.point(puntoMedio), poligono)) return 0;
        }
      }
    } catch (e) { /* no hay sombras calculadas todavía */ }
    const intensidad = Math.max(0, Math.sin(posSol.altitude));
    // Nubosidad real (OpenWeatherMap vía /clima): la nube difunde la
    // radiación directa, así que el sol "quema menos" y exponerte a él
    // penaliza menos en el Dijkstra térmico. Máximo -85%: ni con el cielo
    // cubierto del todo la sombra deja de ser el sitio más fresco.
    const factorSolNubes = 1 - (typeof nubosidadActual !== 'undefined' ? nubosidadActual : 0) * 0.85;
    return CONFIG.factorPenalizacionSol * intensidad * factorSolNubes;
  }

  function dijkstraTermico(grafo, inicioIdx, finIdx, posSol, indiceSombras) {
    const n = grafo.nodos.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const visitado = new Uint8Array(n);

    dist[inicioIdx] = 0;
    const heap = new MinHeap();
    heap.push({ nodo: inicioIdx, dist: 0 });
    // La penalización de cada arista es FIJA durante todo el cálculo
    // (mismo punto medio, mismo sol): se memoriza y cada arista se
    // evalúa una sola vez aunque Dijkstra la relaje varias (sep-2026).
    const penalizacionPorArista = new Map();
    // Clima 2050 (ADITIVO): sobrecoste por cruzar zonas de riesgo térmico
    // cuando la casilla está marcada. También fijo por arista: se cachea
    // en paralelo a la penalización solar.
    const penalizacionClimaPorArista = new Map();

    while (!heap.isEmpty()) {
      const actual = heap.pop();
      if (!actual) break;
      const u = actual.nodo;
      if (visitado[u]) continue;
      visitado[u] = 1;
      if (u === finIdx) break;

      const ux = grafo.nodos[u][0], uy = grafo.nodos[u][1];
      for (let i = 0; i < grafo.adj[u].length; i++) {
        const arista = grafo.adj[u][i];
        const v = arista.to;
        if (visitado[v]) continue;

        const vx = grafo.nodos[v][0], vy = grafo.nodos[v][1];
        const claveArista = u * n + v;
        const puntoMedio = [(ux + vx) * 0.5, (uy + vy) * 0.5];
        let penalizacion = penalizacionPorArista.get(claveArista);
        if (penalizacion === undefined) {
          penalizacion = calcularPenalizacionSolar(puntoMedio, posSol, indiceSombras);
          penalizacionPorArista.set(claveArista, penalizacion);
        }
        // UTCI (nov-2026, ADITIVO): si el módulo de confort tiene la meteo
        // lista, el coste de la arista es TIEMPO x nivel de estrés UTCI
        // (sol/sombra con Tmrt estimada). Si el módulo falta o no hay
        // datos, el coste es el de siempre, byte a byte.
        let peso;
        if (typeof window.__manolitUtciPesoArista === 'function') {
          const pesoUtci = window.__manolitUtciPesoArista(arista.longitudM, penalizacion === 0);
          peso = (typeof pesoUtci === 'number' && isFinite(pesoUtci) && pesoUtci > 0)
            ? pesoUtci
            : arista.longitudM * (1 + penalizacion);
        } else {
          peso = arista.longitudM * (1 + penalizacion);
        }

        // Clima 2050 (ADITIVO): con la casilla marcada, las aristas que
        // cruzan una zona de riesgo térmico Alto o Crítico suman coste
        // (avoidHeat: el camino esquiva el calor aunque sea algo más
        // largo). Apagada o sin datos cargados: +0 y la ruta queda
        // exactamente como siempre.
        if (typeof window.__manolitClima2050CosteArista === 'function') {
          let extraClima = penalizacionClimaPorArista.get(claveArista);
          if (extraClima === undefined) {
            try { extraClima = Number(window.__manolitClima2050CosteArista(puntoMedio)) || 0; }
            catch (e) { extraClima = 0; }
            penalizacionClimaPorArista.set(claveArista, extraClima);
          }
          if (extraClima > 0) peso += arista.longitudM * extraClima;
        }

        const nuevaDist = dist[u] + peso;
        if (nuevaDist < dist[v]) {
          dist[v] = nuevaDist;
          prev[v] = u;
          heap.push({ nodo: v, dist: nuevaDist });
        }
      }
    }

    if (dist[finIdx] === Infinity) return { camino: [], caminoIdx: [], costeTermicoM: Infinity };

    const camino = [];
    const caminoIdx = [];
    for (let at = finIdx; at !== -1; at = prev[at]) {
      camino.push(grafo.nodos[at]);
      caminoIdx.push(at);
    }
    camino.reverse();
    caminoIdx.reverse();
    return { camino, caminoIdx, costeTermicoM: dist[finIdx] };
  }

  async function calcularRutaDijkstraTermico(origen, destino) {
    const t0 = performance.now();

    const lineaOD = turf.lineString([[origen.lon, origen.lat], [destino.lon, destino.lat]]);
    const bboxBase = turf.bboxPolygon(turf.bbox(lineaOD));
    const bboxAmpliado = turf.bbox(turf.buffer(bboxBase, CONFIG.redPeatonalMargenM, { units: 'meters' }));
    const redCompleta = await obtenerRedPeatonal(bboxAmpliado, [origen, destino]);
    if (!redCompleta) throw new Error('Red peatonal no disponible (ni local ni Overpass)');

    const redFiltrada = filtrarRedPorBBox(redCompleta, bboxAmpliado);
    if (!redFiltrada.features.length) throw new Error('La red peatonal no cubre el área de la ruta');

    const grafo = construirGrafoDesdeGeojson(redFiltrada);
    if (grafo.nodos.length > CONFIG.maxNodosRedPeatonal) {
      throw new Error('La red peatonal filtrada es demasiado densa para este cálculo');
    }

    const inicioIdx = encontrarNodoCercano(grafo, origen.lon, origen.lat);
    const finIdx = encontrarNodoCercano(grafo, destino.lon, destino.lat);
    if (inicioIdx === -1 || finIdx === -1) throw new Error('No se ha podido enganchar origen/destino a la red peatonal');

    const centro = { lat: (origen.lat + destino.lat) * 0.5, lon: (origen.lon + destino.lon) * 0.5 };
    const posSol = SunCalc.getPosition(obtenerHoraEfectiva(), centro.lat, centro.lon);

    // UTCI (nov-2026, ADITIVO): prepara el confort del momento (meteo
    // cacheada + Tmrt estimada sol/sombra) antes de ponderar las aristas.
    // Tiene timeout propio y jamás rompe: sin módulo o sin datos, el
    // Dijkstra pondera con el coste clásico de sombra, igual que siempre.
    try {
      if (typeof window.__manolitUtciPreparar === 'function') {
        await window.__manolitUtciPreparar(centro.lat, centro.lon, obtenerHoraEfectiva());
      }
    } catch (e) { /* sin UTCI: la ruta sigue igual */ }

    // La colección de sombras y su índice espacial se preparan UNA vez
    // por ruta. Antes se reconstruían en CADA arista del Dijkstra (con
    // el serialize() de la capa de árboles incluido) y la web entera se
    // quedaba pillada al buscar una ruta de sombras (sep-2026).
    const sombrasParaCobertura = typeof obtenerTodasLasSombras === 'function'
      ? obtenerTodasLasSombras()
      : (ultimaColeccionSombras?.features || []);
    const indiceSombrasRuta = crearIndiceSombras(sombrasParaCobertura);

    const resultado = dijkstraTermico(grafo, inicioIdx, finIdx, posSol, indiceSombrasRuta);
    if (resultado.camino.length < 2) throw new Error('Dijkstra térmico no ha encontrado camino');

    // UTCI (nov-2026, ADITIVO): la "ruta rápida" comparativa es el mismo
    // grafo sin penalización (posSol null → penalización 0 en todas las
    // aristas → Dijkstra por distancia pura). Solo se calcula cuando el
    // confort está listo: sin meteo no hay nada que comparar y la ruta
    // queda exactamente como antes.
    let confortRuta = null;
    try {
      if (typeof window.__manolitUtciEstadisticasRuta === 'function'
        && typeof window.__manolitUtciListo === 'function' && window.__manolitUtciListo()) {
        const rapida = dijkstraTermico(grafo, inicioIdx, finIdx, null, indiceSombrasRuta);
        if (rapida.camino.length >= 2) {
          confortRuta = window.__manolitUtciEstadisticasRuta(resultado.camino, rapida.camino, indiceSombrasRuta);
        }
      }
    } catch (e) { /* sin comparativa: la ruta fresca sigue igual */ }

    const distanciaRealKm = turf.length(turf.lineString(resultado.camino), { units: 'kilometers' });
    const duracionMin = (distanciaRealKm / CONFIG.velocidadCaminandoKmh) * 60;

    let coberturaSombraPct = null;
    if (sombrasParaCobertura.length) {
      try {
        const lineaRuta = turf.lineString(resultado.camino);
        coberturaSombraPct = Math.round(calcularCoberturaSombra(lineaRuta, sombrasParaCobertura, indiceSombrasRuta) * 100);
      } catch (e) { /* el badge se actualizará después con los tramos en sombra */ }
    }

    if (window.MANOLIT_DEBUG) console.log(`[Dijkstra térmico] ${resultado.camino.length} nodos · coste ${resultado.costeTermicoM.toFixed(1)} m · ${(performance.now() - t0).toFixed(2)} ms`);

    let pasos = [];
    let pasosGuiados = [];
    try {
      const generados = generarPasosDesdeGrafo(grafo, resultado.caminoIdx, sombrasParaCobertura);
      pasos = generados.pasos;
      pasosGuiados = generados.guiados;
    } catch (e) {
      console.debug('No se han podido generar las indicaciones de la ruta:', e);
    }

    return {
      geojson: { type: 'LineString', coordinates: resultado.camino },
      distanciaKm: distanciaRealKm.toFixed(2),
      duracionMin: Math.round(duracionMin),
      esReal: true,
      duracionEstimada: true,
      coberturaSombraPct,
      esDijkstraTermico: true,
      confort: confortRuta, // UTCI (nov-2026): comparativa fresca/rápida o null
      pasos,
      pasosGuiados,
    };
  }

  // Avisa (si existe) a la capa de árboles de que recalcule sus sombras
  // con la hora actual. Se centraliza aquí para no olvidar ningún sitio.
  function sincronizarArboles() {
    try {
      if (typeof window.manolitAireRecalcularArboles === 'function') {
        window.manolitAireRecalcularArboles();
      }
    } catch (e) {
      console.debug('No se ha podido sincronizar la sombra de los árboles:', e);
    }
  }

  const mapEl = document.getElementById('shadowRouteMap');
  if (!mapEl) return;

  const contenedorMapa = mapEl.parentElement || mapEl;
  if (getComputedStyle(contenedorMapa).position === 'static') {
    contenedorMapa.style.position = 'relative';
  }

  /* ---------------- Mapa MapLibre con edificios 3D reales ---------------- */

  /* ---------------- Ahorro de batería/CPU: detección de gama baja --------
     Si el dispositivo tiene ≤4 núcleos o ≤4 GB de RAM, renderizamos el
     canvas WebGL a densidad 1 (en vez de 2-3 en pantallas retina) y
     omitimos los efectos más caros (halo atmosférico de las sombras). */
  const esGamaBaja = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4)
    || (navigator.deviceMemory && navigator.deviceMemory <= 4);

  // Caché persistente (localStorage) con caducidad, para no repetir llamadas
  // a APIs externas (aire, nubosidad) cuando el dato aún es reciente.
  function cacheLocalObtener(clave, ttlMs) {
    try {
      const crudo = localStorage.getItem(clave);
      if (!crudo) return null;
      const entrada = JSON.parse(crudo);
      if (!entrada || typeof entrada.t !== 'number' || Date.now() - entrada.t > ttlMs) return null;
      return entrada.v;
    } catch (e) { return null; }
  }
  function cacheLocalGuardar(clave, valor) {
    try { localStorage.setItem(clave, JSON.stringify({ t: Date.now(), v: valor })); } catch (e) { /* almacenamiento lleno o privado */ }
  }
  const CACHE_AIRE_TTL_MS = 10 * 60 * 1000;   // el aire no cambia en minutos
  const CACHE_CLIMA_TTL_MS = 10 * 60 * 1000;  // OWM actualiza cada ~10 min

 const map = new maplibregl.Map({
    container: 'shadowRouteMap',
    style: CONFIG.styleUrlClaro,
    center: CONFIG.centroInicial,
    zoom: Math.max(CONFIG.zoomInicial - 2.3, 1),
    pitch: 0,
    bearing: 0,
    // Mirar arriba SIN corte (sep-2026): el tope de
    // inclinación sube de 60° (el de fábrica) a 85°, el máximo físico de
    // MapLibre. De cerca puedes levantar la vista hasta el horizonte y
    // las fachadas ya no se cortan a media altura.
    maxPitch: 85,
    // Rendimiento (sep-2026): tope de resolución del canvas. Un móvil con
    // devicePixelRatio 3 pinta NUEVE veces más píxeles que uno con DPR 1: es
    // la mayor fuente de calor al mover el mapa. Con tope 2 la imagen sigue
    // nítida en pantallas densas y el coste gráfico baja a menos de la mitad.
    pixelRatio: esGamaBaja ? 1 : Math.min(window.devicePixelRatio || 1, 2),
    attributionControl: true
});

  // El estilo Liberty de OpenMapTiles separa los límites marcados como
  // `disputed` en una capa discontinua. Para que no haya cortes en la frontera
  // internacional, esa capa conserva sus datos pero usa exactamente el trazo
  // de la frontera normal.
  function normalizarFronterasDisputed() {
    const fronteraNormal = map.getLayer('boundary_2');
    const fronteraDisputada = map.getLayer('boundary_disputed');
    if (!fronteraNormal || !fronteraDisputada) return;

    try {
      const filtroNormal = map.getFilter('boundary_2');
      if (Array.isArray(filtroNormal) && filtroNormal[0] === 'all') {
        map.setFilter('boundary_2', filtroNormal.filter((condicion, indice) => {
          if (indice === 0 || !Array.isArray(condicion)) return true;
          return !(condicion[0] === '!=' && condicion[1]?.[0] === 'get' &&
            condicion[1][1] === 'disputed' && condicion[2] === 1);
        }));
      }

      ['line-color', 'line-width', 'line-opacity'].forEach((propiedad) => {
        map.setPaintProperty(
          'boundary_disputed',
          propiedad,
          map.getPaintProperty('boundary_2', propiedad)
        );
      });
      ['line-cap', 'line-join'].forEach((propiedad) => {
        map.setLayoutProperty(
          'boundary_disputed',
          propiedad,
          map.getLayoutProperty('boundary_2', propiedad)
        );
      });
      map.setPaintProperty('boundary_disputed', 'line-dasharray', undefined);
    } catch (e) { /* el estilo remoto aún se está terminando de cargar */ }
  }

  map.on('style.load', normalizarFronterasDisputed);

// AHORA SÍ: El mapa está creado, lo pasamos a global para que los árboles lo enganchen
window.manolitAireMap = map;
// Controles nativos de MapLibre retirados (sep-2026):
// el zoom salía dos veces y los mandos estaban esparcidos. Ahora TODO
// el manejo del mapa vive en una única botonera (inyectarControlesCamara):
// zoom, inclinación, norte y pantalla completa, juntos.
// Pantalla completa nativa (botón en la esquina del mapa). Al entrar/salir
// el canvas cambia de tamaño y MapLibre hay que avisarlo con resize(), si
// no el mapa se queda estirado o con bandas negras.
// Pantalla completa propia (botón en la esquina del mapa). El control
// nativo de MapLibre usa la Fullscreen API del navegador, que en iPhone
// NO existe para elementos normales (solo vídeos): el botón no hacía
// nada. Aquí hay dos caminos:
//   1) Si el navegador sí soporta fullscreen real (Android, portátil),
//      se usa el nativo, que además oculta la barra del navegador.
//   2) Si no (iPhone), se aplica una clase CSS que fija el mapa a toda
//      la pantalla (100dvh) por encima de todo. Mismo resultado visual.
// En ambos casos se avisa a MapLibre con resize() para que el canvas no
// se quede estirado ni con bandas, y ESC / volver a pulsar sale.
class ManolitoPantallaCompleta {
  onAdd(m) {
    this._map = m;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'maplibregl-ctrl-icon manolito-fs-btn';
    btn.title = 'Pantalla completa';
    btn.setAttribute('aria-label', 'Pantalla completa');
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', () => this._alternar(btn));
    const grupo = document.createElement('div');
    grupo.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    grupo.appendChild(btn);
    this._grupo = grupo;
    this._btn = btn;
    return grupo;
  }
  onRemove() {
    this._salirFallback();
    if (this._grupo) this._grupo.remove();
    this._map = undefined;
  }
  // La pantalla completa se pide sobre el CONTENEDOR PADRE del mapa
  // (.map-wrap), no sobre el lienzo: así la botonera de cámara, el
  // joystick del paseo y el panel de la hora solar (que viven en el
  // wrap) siguen visibles y usables a pantalla completa, igual que en
  // el plan B CSS de iPhone.
  _objetivoFs() {
    const cont = this._map.getContainer();
    return cont.parentElement || cont;
  }
  _nativoDisponible() {
    const el = this._objetivoFs();
    return !!(document.fullscreenEnabled && el.requestFullscreen);
  }
  _dentroFallback() {
    return document.body.classList.contains('manolito-fs');
  }
  _entrarFallback() {
    document.body.classList.add('manolito-fs');
    this._btn.setAttribute('aria-pressed', 'true');
    this._btn.classList.add('manolito-fs-activo');
    setTimeout(() => { try { this._map.resize(); } catch (e) {} }, 60);
    setTimeout(() => { try { this._map.resize(); } catch (e) {} }, 350);
  }
  _salirFallback() {
    if (!this._dentroFallback()) return;
    document.body.classList.remove('manolito-fs');
    if (this._btn) {
      this._btn.setAttribute('aria-pressed', 'false');
      this._btn.classList.remove('manolito-fs-activo');
    }
    setTimeout(() => { try { this._map.resize(); } catch (e) {} }, 60);
    setTimeout(() => { try { this._map.resize(); } catch (e) {} }, 350);
  }
  _alternar() {
    if (this._dentroFallback()) {
      this._salirFallback();
      // Por si alguna vez coinciden los dos caminos a la vez (el nativo
      // tarda más de 500 ms en responder), salir también del nativo.
      if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch (e) {}
      }
      return;
    }
    if (document.fullscreenElement) {
      try { document.exitFullscreen(); } catch (e) {}
      return;
    }
    if (this._nativoDisponible()) {
      const el = this._objetivoFs();
      // iPhone a veces ACEPTA la llamada y luego no hace nada: ni entra
      // en pantalla completa ni rechaza la promesa. Por eso hay dos
      // guardianes: el catch de la promesa y una comprobación a los
      // 500 ms; si no hay fullscreen real, entra el plan B CSS.
      let fallado = false;
      const alFallar = () => {
        if (fallado) return;
        fallado = true;
        this._entrarFallback();
      };
      try {
        const promesa = el.requestFullscreen({ navigationUI: 'hide' });
        if (promesa && promesa.catch) promesa.catch(alFallar);
        setTimeout(() => { if (!document.fullscreenElement) alFallar(); }, 500);
      } catch (e) {
        alFallar();
      }
    } else {
      this._entrarFallback();
    }
  }
}
const controlPantallaCompleta = new ManolitoPantallaCompleta();

// Buscador unificado a pantalla completa (nov-2026): el formulario de ruta
// vive en el flujo de la pagina, fuera del lienzo. Al entrar en fullscreen
// (nativo o plan B CSS de iPhone) se traslada DENTRO de .map-wrap con la
// clase .rs-form-flotante (cristal translucido en css/style.css), para
// buscar y trazar rutas sin salir del mapa. Al salir vuelve a su sitio.
// El plan B solo conmuta una clase en <body>: la vigila un MutationObserver;
// el fullscreen nativo avisa con fullscreenchange (mas abajo).
let buscadorAnclaFlotante = null;
function sincronizarBuscadorFlotante() {
  const form = document.querySelector('#main-content .rs-form');
  const wrap = document.querySelector('.map-wrap');
  if (!form || !wrap) return;
  const expandido = !!(document.fullscreenElement || document.body.classList.contains('manolito-fs'));
  if (expandido && form.parentElement !== wrap) {
    if (!buscadorAnclaFlotante) buscadorAnclaFlotante = { padre: form.parentElement, siguiente: form.nextSibling };
    wrap.appendChild(form);
    form.classList.add('rs-form-flotante');
    // Si el formulario estaba plegado (resumen de ruta calculada), se
    // despliega: a pantalla completa el buscador debe quedar usable ya.
    const expandir = document.querySelector('#main-content .rs-status-expand');
    if (expandir) expandir.checked = true;
  } else if (!expandido && form.classList.contains('rs-form-flotante')) {
    const ancla = buscadorAnclaFlotante;
    buscadorAnclaFlotante = null;
    if (ancla && ancla.padre) {
      ancla.padre.insertBefore(form, (ancla.siguiente && ancla.siguiente.parentNode === ancla.padre) ? ancla.siguiente : null);
    }
    form.classList.remove('rs-form-flotante');
  }
}
if (window.MutationObserver) {
  new MutationObserver(() => sincronizarBuscadorFlotante())
    .observe(document.body, { attributes: true, attributeFilter: ['class'] });
}
// Ya no se añade como control aparte de MapLibre: su botón vive en la
// botonera única de cámara (inyectarControlesCamara), que le pasa el
// mapa y el botón a mano. La clase y sus dos caminos (nativo y plan B
// CSS para iPhone) son los mismos de siempre.
document.addEventListener('fullscreenchange', () => {
  try { map.resize(); } catch (e) { /* mapa a medio crear */ }
  sincronizarBuscadorFlotante();
  // El icono del botón también cambia cuando el fullscreen es nativo
  // (Android y ordenador), incluido salir con ESC.
  const enNativo = !!document.fullscreenElement;
  const btnFs = document.querySelector('.manolito-fs-btn');
  if (btnFs) {
    btnFs.setAttribute('aria-pressed', enNativo ? 'true' : 'false');
    btnFs.classList.toggle('manolito-fs-activo', enNativo);
  }
});
// En el modo fallback (iPhone), ESC y el gesto de volver también salen.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') controlPantallaCompleta._salirFallback();
});
window.addEventListener('pagehide', () => controlPantallaCompleta._salirFallback());

  // El estilo base pide iconos (office, gate, swimming_pool...) que su sprite
  // no incluye: MapLibre llenaba la consola de avisos "Image could not be
  // loaded". Servimos un píxel transparente bajo demanda y silencio total.
  map.on('styleimagemissing', (e) => {
    try {
      if (!map.hasImage(e.id)) {
        map.addImage(e.id, { width: 1, height: 1, data: new Uint8Array(4) });
      }
    } catch (err) { /* estilo a medio cargar */ }
  });
  let capaEdificiosDisponible = false;
  let edificiosCacheados = [];
  // Centroide de cada edificio cacheado (mismo orden), para no repetir
  // turf.centroid por edificio en cada pasada del slider.
  let centroidesEdificiosCacheados = [];
  let cieloSolActivo = false;

  /* ----- Estado: modo peatón virtual (cámara libre) ----- */
  let paseoActivo = false;
  let paseoRafId = null;
  let paseoUltimoFrame = 0;
  let paseoOrigenMercator = null;
  let paseoMetrosAU = 0; // metros a unidades mercator
  let paseoJugador = { x: 0, y: 0, bearing: 0 };
  let paseoVelocidadSuavizada = 0; // inercia lineal
  let paseoGiroSuavizado = 0;     // inercia angular
  let paseoToques = new Map(); // pointerId -> {x,y}
  let paseoJoystick = { active:false, startX:0, startY:0, dx:0, dy:0, pointerId:null };
  let paseoEstadoPrevio = null; // snapshot del mapa antes de entrar, para restaurarlo al salir
  let paseoUltimaSincroMs = 0;

  // Registro global de teclas para el paseo 3D
  const keysDown = new Set();
  addEventListener('keydown', e => keysDown.add(e.code));
  addEventListener('keyup', e => keysDown.delete(e.code));

  let inicializacionPrincipalMapaHecha = false;
  function inicializarMapaListo() {
    if (inicializacionPrincipalMapaHecha) return;
    inicializacionPrincipalMapaHecha = true;
    const capas = map.getStyle().layers || [];
    const capaEdificios = capas.find(
      (l) => l.type === 'fill-extrusion' && /building/i.test(l.id)
    );
    if (capaEdificios) {
      CONFIG.edificiosLayerId = capaEdificios.id;
      capaEdificiosDisponible = true;
      try {
        map.setPaintProperty(CONFIG.edificiosLayerId, 'fill-extrusion-color', COLOR_EDIFICIOS_NORMAL);
        map.setPaintProperty(CONFIG.edificiosLayerId, 'fill-extrusion-opacity', 0.95);
        map.setPaintProperty(CONFIG.edificiosLayerId, 'fill-extrusion-vertical-gradient', true);
      } catch (e) {
        console.debug('No se ha podido aplicar el color vivo a los edificios:', e);
      }
    }

    map.addSource('sombras-halo', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer(
      {
        id: 'capa-sombras-halo',
        type: 'fill',
        source: 'sombras-halo',
        paint: { 'fill-color': '#0b1220', 'fill-opacity': 0.10 },
      },
      capaEdificiosDisponible ? CONFIG.edificiosLayerId : undefined
    );

    map.addSource('sombras', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer(
      {
        id: 'capa-sombras',
        type: 'fill',
        source: 'sombras',
        paint: { 'fill-color': '#0b1220', 'fill-opacity': 0.34 },
      },
      capaEdificiosDisponible ? CONFIG.edificiosLayerId : undefined
    );

    // Blindaje de orden: si el estilo se recarga (cambio de tema, estilo
    // oscuro/claro, etc.) las capas planas de sombra deben quedar SIEMPRE
    // por debajo de la extrusión 3D de los edificios, para que el edificio
    // tape físicamente cualquier fragmento de sombra en su base.
    map.on('styledata', () => {
      if (!capaEdificiosDisponible || !map.getLayer(CONFIG.edificiosLayerId)) return;
      try {
        if (map.getLayer('capa-sombras-halo')) map.moveLayer('capa-sombras-halo', CONFIG.edificiosLayerId);
        if (map.getLayer('capa-sombras')) map.moveLayer('capa-sombras', CONFIG.edificiosLayerId);
      } catch (e) { /* el estilo está a medio cargar; se reintentará */ }
    });

    // Sombra recibida EN los edificios: las fachadas que caen dentro de la
    // sombra de otro edificio se oscurecen también en 3D, no solo el suelo.
    // Es una extrusión oscura semitransparente con la MISMA huella y altura
    // del edificio, dibujada por encima de la extrusión normal.
    map.addSource('edificios-en-sombra', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-edificios-en-sombra',
      type: 'fill-extrusion',
      source: 'edificios-en-sombra',
      paint: {
        'fill-extrusion-color': '#0b1220',
        'fill-extrusion-opacity': 0.5,
        'fill-extrusion-height': ['coalesce', ['get', 'alturaSombra'], 0],
        'fill-extrusion-base': 0,
        'fill-extrusion-vertical-gradient': false,
      },
    });

    map.addSource('ruta', { type: 'geojson', data: turf.featureCollection([]) });
    // Outline para que la ruta no se confunda con calles del mapa
    map.addLayer({
      id: 'capa-ruta-outline',
      type: 'line',
      source: 'ruta',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#1a0d00', 'line-width': 9, 'line-opacity': 0.85 },
    });
    map.addLayer({
      id: 'capa-ruta-glow',
      type: 'line',
      source: 'ruta',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ff9500', 'line-width': 11, 'line-opacity': 0.35, 'line-blur': 8 },
    });
    map.addLayer({
      id: 'capa-ruta',
      type: 'line',
      source: 'ruta',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ff7b00', 'line-width': 5, 'line-opacity': 1 },
    });

    map.addSource('ruta-sombra', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-ruta-sombra-outline',
      type: 'line',
      source: 'ruta-sombra',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#00151a', 'line-width': 9, 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'capa-ruta-sombra',
      type: 'line',
      source: 'ruta-sombra',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#00d4ff', 'line-width': 5, 'line-opacity': 0.95 },
    });

    // Alerta de radiación UV sobre la ruta (nov-2026): nace vacía y la
    // rellena evaluarAlertasUvRuta() con los segmentos de riesgo. Naranja
    // para UV 6-7, rojo para UV >= 8. Sin toggle: forma parte de cualquier
    // ruta calculada.
    map.addSource('ruta-uv', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-ruta-uv',
      type: 'line',
      source: 'ruta-uv',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['==', ['get', 'nivel'], 'alto'], '#ff2d00', '#ff9500'],
        'line-width': 5.5,
        'line-opacity': 0.95,
      },
    });

    // Tramo ya recorrido (sep-2026, a lo Google Maps): la parte de la ruta
    // que ya has andado se pinta en gris POR ENCIMA de la naranja y del
    // cian de sombra, así de un vistazo ves lo que te queda. La fuente
    // nace vacía y la rellena pintarTramoRecorrido() con el GPS.
    map.addSource('ruta-recorrida', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-ruta-recorrida',
      type: 'line',
      source: 'ruta-recorrida',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#9aa0a6', 'line-width': 6, 'line-opacity': 0.95 },
    });

    map.addSource('puntos-manuales', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-puntos-manuales',
      type: 'circle',
      source: 'puntos-manuales',
      paint: {
        'circle-radius': 7,
        'circle-color': leerVar('--accent') || '#0eedc0',
        'circle-stroke-width': 2,
        'circle-stroke-color': '#FBFAF7',
      },
    });

    map.addSource('precision-ubicacion', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer(
      {
        id: 'capa-precision-ubicacion',
        type: 'fill',
        source: 'precision-ubicacion',
        paint: { 'fill-color': leerVar('--accent') || '#00f2ff', 'fill-opacity': 0.12 },
      },
      'capa-puntos-manuales'
    );
    map.addLayer(
      {
        id: 'capa-precision-ubicacion-borde',
        type: 'line',
        source: 'precision-ubicacion',
        paint: { 'line-color': leerVar('--accent') || '#00f2ff', 'line-width': 1, 'line-opacity': 0.4 },
      },
      'capa-puntos-manuales'
    );

    /* -------- Resalte del lugar buscado (nov-2026, ADITIVO) --------
       Al buscar ciudad/provincia/barrio/calle y pulsar «Buscar», Nominatim
       entrega el polígono del área (polygon_geojson=1) y aquí se dibuja
       destacado como hace Google: relleno azul suave + borde sólido. Si
       el resultado es un punto (una dirección con número), no hay polígono
       y simplemente no se dibuja nada. Su ausencia jamás rompe nada. */
    map.addSource('lugar-buscado', { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: 'capa-lugar-buscado',
      type: 'fill',
      source: 'lugar-buscado',
      paint: {
        'fill-color': '#3b82f6',
        'fill-opacity': 0.10,
      },
    });
    map.addLayer({
      id: 'capa-lugar-buscado-borde',
      type: 'line',
      source: 'lugar-buscado',
      paint: {
        'line-color': '#3b82f6',
        'line-width': 3,
        'line-opacity': 0.9,
      },
    });

    function marcarLugarBuscado(geometria) {
      try {
        const vacio = !geometria;
        map.getSource('lugar-buscado')?.setData(vacio ? turf.featureCollection([]) : { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: geometria }] });
      } catch (e) { /* el resalte es decorativo: nunca rompe */ }
    }

    function encuadrarGeometria(geometria) {
      try {
        if (!geometria) return false;
        const caja = turf.bbox({ type: 'Feature', geometry: geometria, properties: {} });
        // Un lugar puntual (calle muy corta) puede dar caja degenerada.
        if (!caja || !isFinite(caja[0])) return false;
        map.fitBounds(caja, { padding: 60, duration: 1200, maxZoom: 16 });
        return true;
      } catch (e) { return false; }
    }

    // Puente seguro para el buscador (otro ámbito): si este módulo aún no
    // arrancó, las llamadas simplemente no pintan nada.
    window.manolitAireMarcarLugarBuscado = marcarLugarBuscado;
    window.manolitAireEncuadrarGeometria = encuadrarGeometria;

    inyectarControlesTiempo();
    inyectarControlesMapa();
    cargarPuntoCompartido();
    inyectarSolVisual();
    inyectarBadgeSombra();
    conectarTogglesDeCapas();
    // Capa de calidad del aire SOLO España (01-oct-2026)
    instalarCapaAireEspana();
    // Velo de sombra macro de las nubes + primera consulta de nubosidad real
    inyectarSombraNubes();
    refrescarNubosidad(true);
    // Capa raster con las nubes reales (tiles OWM vía proxy del Worker)
    instalarCapaNubes();

    // MOTOR SOLAR BAJO DEMANDA (sep-2026): antes se auto-activaba nada más
    // cargar el mapa y el móvil empezaba a calcular sombras (Turf.js sobre
    // todos los edificios) aunque el usuario solo quisiera VER el mapa:
    // de ahí el calentamiento a los 2 minutos sin tocar nada. Ahora el
    // motor duerme hasta que alguien encienda la casilla «Sombras», pida
    // una ruta, entre al paseo o toque el slider de hora. El mapa se ve
    // exactamente igual (edificios 3D, nubes, árboles), simplemente sin
    // sombras proyectadas hasta que las pidas.
    map.once('idle', () => {
      // Solo despierta si el usuario ya había pedido sombras explícitamente.
      if (document.getElementById('rsToggleSombras')?.checked && !ultimaColeccionSombras.features.length) {
        asegurarActivacionSolar();
        recalcularSombrasVisibles();
      }
    });

    setTimeout(() => {
      // Si llega un punto compartido por URL (?manolit-punto=lat,lon), el
      // vuelo de bienvenida NO debe disputarle la cámara: se respeta el
      // zoom al punto (antes este easeTo cancelaba el flyTo y el punto
      // compartido se quedaba sin autozoom).
      if (window.__manolitPuntoCompartidoPendiente) {
        delete window.__manolitPuntoCompartidoPendiente;
        return;
      }
      map.easeTo({
        pitch: CONFIG.pitchInicial,
        bearing: CONFIG.bearingInicial,
        zoom: CONFIG.zoomInicial,
        duration: CONFIG.duracionVueloInicialMs,
        essential: true,
      });
    }, 150);
  }
  map.on('load', inicializarMapaListo);
  map.on('style.load', inicializarMapaListo);
  if (map.isStyleLoaded()) queueMicrotask(inicializarMapaListo);

  // Sombras automáticas al acercarse (nov-2026). Solo se enciende la casilla
  // existente «Sombras», así que el cálculo, la caché y el debounce son los
  // de siempre. Se evalúa dentro del moveend ya debounced: cero listeners o
  // cálculos nuevos durante el gesto de zoom. Con histéresis (se apaga más
  // lejos de donde se enciende) y solo si fue el zoom quien las encendió; lo
  // que el usuario decida a mano con la casilla siempre manda.
  const ZOOM_SOMBRAS_AUTO = esGamaBaja ? 16.5 : 16;
  const ZOOM_SOMBRAS_AUTO_SALIDA = ZOOM_SOMBRAS_AUTO - 0.75;
  // Si el usuario las apaga a mano, no se vuelven a auto-encender (se
  // recuerda también entre visitas). Volver a encenderlas a mano lo revierte.
  const CLAVE_SOMBRAS_APAGADAS_A_MANO = 'manolito-sombras-apagadas-a-mano';
  let sombrasEncendidasPorZoom = false;
  let sombrasApagadasAMano = false;
  try { sombrasApagadasAMano = localStorage.getItem(CLAVE_SOMBRAS_APAGADAS_A_MANO) === '1'; } catch (e) { /* sin almacenamiento: solo dura la sesión */ }
  document.addEventListener('change', (evento) => {
    if (!evento.isTrusted || !evento.target || evento.target.id !== 'rsToggleSombras') return;
    sombrasEncendidasPorZoom = false;
    sombrasApagadasAMano = !evento.target.checked;
    try {
      if (sombrasApagadasAMano) localStorage.setItem(CLAVE_SOMBRAS_APAGADAS_A_MANO, '1');
      else localStorage.removeItem(CLAVE_SOMBRAS_APAGADAS_A_MANO);
    } catch (e) { /* sin almacenamiento: solo dura la sesión */ }
  });

  function refrescarHoraSombras() {
    if (modoManual || !sliderTiempo) return;
    const minutos = String(minutosDesdeFecha(new Date()));
    if (sliderTiempo.value === minutos) return;
    sliderTiempo.value = minutos;
    actualizarEtiquetaTiempo(false);
  }

  // Devuelve true si ha cambiado el estado de la casilla (el manejador de
  // «change» ya recalcula sombras, árboles y ruta, no hay que repetirlo).
  function ajustarSombrasPorZoom() {
    const casilla = document.getElementById('rsToggleSombras');
    if (!casilla) return false;
    const zoom = map.getZoom();
    if (zoom < ZOOM_SOMBRAS_AUTO_SALIDA) {
      if (sombrasEncendidasPorZoom && casilla.checked) {
        sombrasEncendidasPorZoom = false;
        casilla.checked = false;
        casilla.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      sombrasEncendidasPorZoom = false;
      return false;
    }
    if (zoom < ZOOM_SOMBRAS_AUTO || casilla.checked || sombrasApagadasAMano || document.hidden) return false;
    try {
      const centro = centroSolarEfectivo();
      const sol = SunCalc.getPosition(obtenerHoraEfectiva(), centro.lat, centro.lon ?? centro.lng);
      if (sol.altitude <= 0) return false; // de noche no hay sombras que enseñar
    } catch (e) { return false; }
    refrescarHoraSombras();
    sombrasEncendidasPorZoom = true;
    casilla.checked = true;
    actualizarCacheEdificios();
    casilla.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  const alTerminarMovimiento = crearDebounce(() => {
    if (!solarActivado || paseoActivo) return;
    if (ajustarSombrasPorZoom()) return;
    actualizarCacheEdificios();
    if (document.getElementById('rsToggleSombras')?.checked) {
      if (sombrasEncendidasPorZoom) refrescarHoraSombras();
      recalcularSombrasVisibles();
    }
    sincronizarArboles();
  }, 220);
  map.on('moveend', alTerminarMovimiento);

  // Rendimiento (sep-2026, ADITIVO): el marcador del sol se mueve como mucho
  // 1 vez por frame (requestAnimationFrame). Antes se recalculaba en CADA
  // evento 'move', decenas por segundo al arrastrar el mapa, y eso
  // calentaba el móvil sin cambiar nada visible.
  let solRafPendiente = false;
  map.on('move', () => {
    if (solRafPendiente) return;
    solRafPendiente = true;
    requestAnimationFrame(() => { solRafPendiente = false; actualizarSolVisualEnMapa(); });
  });

  let solarActivado = false;
  function asegurarActivacionSolar() {
    if (solarActivado) return;
    solarActivado = true;
    actualizarCacheEdificios();
  }

  // Altura del edificio con la mejor fuente disponible. Muchos edificios
  // reales no tienen 'height' en los datos abiertos (sobre todo bloques
  // modernos fuera del centro): antes caían a 9 m y su sombra salía tres
  // veces más corta que la real. Ahora se prueba altura exacta, altura de
  // renderizado, número de plantas × 3.2 m y, por último, 13 m (unas 4
  // plantas, lo típico urbano), la sombra se acerca mucho más a la calle.
  function alturaDeEdificio(props) {
    if (!props) return CONFIG.alturaPorDefectoM;
    const directa = Number(props.height ?? props.render_height);
    if (isFinite(directa) && directa > 0) return directa;
    const plantas = Number(props.levels ?? props['building:levels'] ?? props.render_levels);
    if (isFinite(plantas) && plantas > 0) return plantas * CONFIG.alturaPorPlantaM;
    return CONFIG.alturaPorDefectoM;
  }

  function actualizarCacheEdificios() {
    if (!capaEdificiosDisponible || !map.getLayer(CONFIG.edificiosLayerId)) return;
    const crudos = map.queryRenderedFeatures({ layers: [CONFIG.edificiosLayerId] });
    // Las teselas de zoom bajo traen los edificios FUSIONADOS en
    // MultiPolygons de miles de partes (un solo feature puede ser media
    // ciudad). Si se usan tal cual, se generan miles de sombras
    // superpuestas: el móvil se ahoga y el mapa pinta sombra donde hay sol.
    // Aquí se descomponen en edificios individuales, se deduplican los que
    // se repiten al cruzar bordes de tesela y se descartan restos diminutos.
    // Margen del 20% alrededor de la vista: las sombras de edificios que
    // están JUSTO fuera de pantalla entran en ella (sobre todo al atardecer,
    // con sombras largas). Sin ese colchón aparecían huecos de sol falsos
    // en los bordes del mapa.
    const vista = map.getBounds();
    const margenLon = Math.max(0.0015, (vista.getEast() - vista.getWest()) * 0.2);
    const margenLat = Math.max(0.0015, (vista.getNorth() - vista.getSouth()) * 0.2);
    const cajaVista = [
      vista.getWest() - margenLon,
      vista.getSouth() - margenLat,
      vista.getEast() + margenLon,
      vista.getNorth() + margenLat,
    ];
    const vistos = new Set();
    const candidatos = [];
    const centroVista = map.getCenter();
    for (const f of crudos) {
      const geom = f && f.geometry;
      if (!geom || (geom.type !== 'Polygon' && geom.type !== 'MultiPolygon')) continue;
      let partes;
      try {
        partes = turf.flatten(turf.feature(geom)).features;
      } catch (e) { continue; }
      for (const parte of partes) {
        const anillo = parte.geometry && parte.geometry.coordinates && parte.geometry.coordinates[0];
        if (!anillo || anillo.length < 4) continue;
        const clave = anillo[0][0].toFixed(5) + ',' + anillo[0][1].toFixed(5) + ':' + anillo.length;
        if (vistos.has(clave)) continue;
        vistos.add(clave);
        let cajaParte;
        try { cajaParte = turf.bbox(parte); } catch (e) { continue; }
        if (cajaParte[0] > cajaVista[2] || cajaParte[2] < cajaVista[0]
          || cajaParte[1] > cajaVista[3] || cajaParte[3] < cajaVista[1]) continue;
        let distanciaCentro = 0;
        let centroideParte = null;
        try {
          // El centroide se guarda también para la capa "edificios en
          // sombra": así no se recalcula con turf.centroid por edificio en
          // cada pasada del slider (era lo más caro de esa capa).
          centroideParte = turf.centroid(parte).geometry.coordinates;
          distanciaCentro = turf.distance(
            centroideParte, [centroVista.lng, centroVista.lat],
            { units: 'kilometers' }
          );
        } catch (e) { /* distancia 0: va al principio igualmente */ }
        candidatos.push({
          edificio: { type: 'Feature', properties: f.properties || {}, geometry: parte.geometry },
          distanciaCentro,
          centroide: centroideParte,
        });
      }
    }
    // Orden por cercanía al centro (informativo; ya no hay tope que recorte).
    candidatos.sort((a, b) => a.distanciaCentro - b.distanciaCentro);
    const elegidos = CONFIG.maxEdificiosSombra > 0
      ? candidatos.slice(0, CONFIG.maxEdificiosSombra)
      : candidatos;
    edificiosCacheados = elegidos.map((candidato) => candidato.edificio);
    centroidesEdificiosCacheados = elegidos.map((candidato) => candidato.centroide);
    // Confianza de los datos (nov-2026, ADITIVO): cuántos edificios de la
    // vista tienen altura REAL (altura o plantas en los datos) frente a
    // los que caen en el fallback fijo. Lo lee js/confort-ruta.js para el
    // índice de confianza; si ese módulo falta, este contador no cuesta
    // nada (un recorrido de la lista ya cargada).
    try {
      let conAlturaReal = 0;
      for (const ed of edificiosCacheados) {
        const p = (ed && ed.properties) || {};
        const directa = Number(p.height ?? p.render_height);
        const plantas = Number(p.levels ?? p['building:levels'] ?? p.render_levels);
        if ((isFinite(directa) && directa > 0) || (isFinite(plantas) && plantas > 0)) conAlturaReal++;
      }
      window.__manolitConfianzaEdificios = {
        total: edificiosCacheados.length,
        conAlturaReal,
      };
    } catch (e) { /* sin confianza: las sombras siguen igual */ }
  }

  /* ---------------- Sombras reales: sol + altura de edificios ---------------- */

  function unirDosPoligonos(a, b) {
    try {
      const r = turf.union(turf.featureCollection([a, b]));
      if (r) return r;
    } catch (e) { /* probamos la otra firma */ }
    try {
      const r = turf.union(a, b);
      if (r) return r;
    } catch (e) { /* nos quedamos con lo que había */ }
    return a;
  }

  function calcularVolumenSombra(poligonoSimple, distanciaKm, bearingSombra) {
    // v7, SOMBRA POR BARRIDO REAL (antes: envolvente convexa).
    // La envolvente convexa RELLENABA los huecos de los edificios no
    // convexos: en bloques con patio interior, eses o uves pintaba
    // sombra eterna donde en realidad da el sol («la sombra no se va
    // nunca», el fallo ). Ahora:
    //   1) El contorno es el BARRIDO real de la huella en la dirección
    //      de la sombra: cadena de silueta quieta + cadena desplazada.
    //      O(n), sin booleanos caros, exacto para convexos y fiel en
    //      patios/eses (verificado contra el barrido denso real:
    //      área idéntica al m²).
    //   2) Los PATIOS interiores conservan su sol: se descuenta la zona
    //      del patio a la que llega el sol (patio ∩ patio retrocorrido
    //      una sombra, exacto para patios convexos).
    //   Respaldo ante geometrías raras: envolvente convexa (el método
    //   viejo) y, si ni eso, la huella sin desplazar.
    try {
      const anillos = poligonoSimple.geometry && poligonoSimple.geometry.coordinates;
      const anillo = anillos && anillos[0];
      if (!anillo || anillo.length < 4) return poligonoSimple;

      // Vector de barrido en grados (aproximación local: sombras < 1 km)
      const rad = (bearingSombra * Math.PI) / 180;
      const cosLat = Math.max(0.087, Math.cos((anillo[0][1] * Math.PI) / 180));
      const dLon = (distanciaKm * Math.sin(rad)) / (111.32 * cosLat);
      const dLat = (distanciaKm * Math.cos(rad)) / 110.574;

      // Sol casi a pico: la sombra es prácticamente la huella del edificio.
      if (Math.abs(dLon) + Math.abs(dLat) < 1e-9) return poligonoSimple;

      const n = anillo.length - 1; // el último vértice repite al primero
      if (n < 3) return poligonoSimple;

      // Vértices tangentes: extremos laterales respecto a la sombra
      const perpX = -dLat, perpY = dLon;
      let iMin = 0, iMax = 0, wMin = Infinity, wMax = -Infinity;
      for (let i = 0; i < n; i++) {
        const w = anillo[i][0] * perpX + anillo[i][1] * perpY;
        if (w < wMin) { wMin = w; iMin = i; }
        if (w > wMax) { wMax = w; iMax = i; }
      }

      // Las dos cadenas entre los tangentes: una queda quieta (lado
      // contrario a la sombra) y la otra se desplaza con la sombra.
      const cadenaA = [];
      for (let i = iMin; ; i = (i + 1) % n) { cadenaA.push(anillo[i]); if (i === iMax) break; }
      const cadenaB = [];
      for (let i = iMax; ; i = (i + 1) % n) { cadenaB.push(anillo[i]); if (i === iMin) break; }
      const proy = (p) => p[0] * dLon + p[1] * dLat;
      const mediaA = cadenaA.reduce((s, p) => s + proy(p), 0) / cadenaA.length;
      const mediaB = cadenaB.reduce((s, p) => s + proy(p), 0) / cadenaB.length;
      const quieta = mediaA <= mediaB ? cadenaA : cadenaB;
      const movida = mediaA <= mediaB ? cadenaB : cadenaA;

      const contorno = quieta.concat(movida.map((p) => [p[0] + dLon, p[1] + dLat]));
      contorno.push(contorno[0]); // cerrar el anillo
      const anillosSombra = [contorno];

      // PATIOS: el sol entra en el trozo de patio que «ve» el cielo en
      // la dirección del sol (patio ∩ patio retrocorrido una sombra).
      for (let h = 1; h < anillos.length; h++) {
        const patio = anillos[h];
        if (!patio || patio.length < 4) continue;
        const patioRetraido = patio.map((p) => [p[0] - dLon, p[1] - dLat]);
        try {
          const soleado = turf.intersect(turf.polygon([patio]), turf.polygon([patioRetraido]));
          if (soleado && soleado.geometry) {
            const huecos = soleado.geometry.type === 'Polygon'
              ? [soleado.geometry.coordinates[0]]
              : soleado.geometry.coordinates.map((g) => g[0]);
            for (const hueco of huecos) anillosSombra.push(hueco);
          }
        } catch (e2) { /* patio raro: se queda sombreado entero */ }
      }

      return turf.polygon(anillosSombra, poligonoSimple.properties || {});
    } catch (e) {
      // Geometría rara: envolvente convexa (el método viejo) y, si ni
      // eso funciona, la huella sin desplazar.
      try {
        const anillo = poligonoSimple.geometry.coordinates[0];
        const puntos = [];
        for (let i = 0; i < anillo.length; i++) {
          puntos.push(turf.point(anillo[i]));
          puntos.push(turf.transformTranslate(turf.point(anillo[i]), distanciaKm, bearingSombra, { units: 'kilometers' }));
        }
        const envolvente = turf.convex(turf.featureCollection(puntos));
        if (envolvente) return envolvente;
      } catch (e2) { /* seguimos al respaldo final */ }
      return poligonoSimple;
    }
  }

  function obtenerHoraEfectiva() {
    return modoManual ? obtenerFechaDelSlider() : new Date();
  }

  // Expuesto para que cualquier otro script (árboles, etc.) use SIEMPRE
  // la misma hora "efectiva" que el slider de tiempo, en vez de tirar de
  // su propio new Date(). Esto es lo que faltaba para que las sombras de
  // los árboles se movieran igual que las de los edificios.
  window.manolitAireHoraEfectiva = () => obtenerHoraEfectiva();

  // Barra de estado para módulos aditivos que viven fuera de este archivo
  // (js/lluvia.js la usa para avisar de que solo hay lluvia actual). Si
  // nadie la llama, no cambia nada; mostrarEstado es la función de siempre.
  window.manolitAireEstado = (texto, tipo) => mostrarEstado(texto, tipo);

  // Mismo punto de referencia solar que usan los edificios (el origen de
  // la ruta, tu posición al caminar, etc.), en vez de un centro de mapa
  // potencialmente distinto.
  window.manolitAireCentroSol = () => {
    const c = centroSolarEfectivo();
    return { lat: c.lat, lon: c.lon ?? c.lng };
  };

  // 09-oct-2026 («Al sol ahora a las 20:13»): cualquier
  // frase de «ahora» (el popup del parking, por ejemplo) necesita saber si
  // las sombras pintadas son una SIMULACIÓN del slider, porque entonces no
  // valen para «ahora». modoManual se declara con let más abajo; esta
  // flecha solo lo lee cuando alguien la llama, siempre después.
  window.manolitAireSimulando = () => modoManual;

  // Punto de entrada público y barato para que módulos externos (p. ej.
  // las sombras del Catastro 3D) pidan un repintado cuando sus datos
  // llegan del Web Worker, sin exponer el motor entero.
  window.manolitAireRecalcularSombras = () => {
    try { recalcularSombrasVisibles(); } catch (e) { /* nunca rompe nada */ }
  };

  let versionCalculoSombras = 0;
  // Marca si el último barrido de sombras ya repintó los tramos de la ruta,
  // para que aplicarCambioDeHora no lo haga DOS veces seguidas (antes cada
  // pasada del slider lanzaba el recálculo de tramos duplicado entero).
  let tramosSincronizadosConSombras = false;
  let ultimaColeccionSombras = turf.featureCollection([]);
  let reintentoIdlePendiente = false;

  function limpiarCapaEdificiosEnSombra() {
    try { map.getSource('edificios-en-sombra')?.setData(turf.featureCollection([])); } catch (e) { /* sin fuente */ }
  }

  // Oscurece en 3D los edificios cuya huella cae dentro de la sombra de OTRO
  // edificio (cada sombra lleva properties.d = índice del edificio que la
  // proyecta, para no oscurecer a un edificio con su propia sombra).
  function actualizarEdificiosEnSombra(coleccionSombras) {
    const fuente = map.getSource('edificios-en-sombra');
    if (!fuente) return;
    try {
      const poligonos = (coleccionSombras && coleccionSombras.features) || [];
      if (!poligonos.length || !edificiosCacheados.length) {
        limpiarCapaEdificiosEnSombra();
        return;
      }
      // Índice espacial de las sombras + centroides cacheados de los
      // edificios. Antes: ~1200 turf.centroid y ~1,5 millones de pruebas
      // de caja por cada pasada del slider. Mismo resultado exacto: una
      // sombra tapa al edificio si su caja contiene el centroide y el
      // punto cae dentro del polígono (la rejilla hace la misma prueba de
      // caja, solo que una vez por sombra en vez de por pareja).
      const indiceSombrasEd = crearIndiceSombras(poligonos);
      const enSombra = [];
      for (let idx = 0; idx < edificiosCacheados.length; idx++) {
        const edificio = edificiosCacheados[idx];
        try {
          const centroide = centroidesEdificiosCacheados[idx] || turf.centroid(edificio).geometry.coordinates;
          const lng = centroide[0], lat = centroide[1];
          let tapado = false;
          const candidatosSombra = indiceSombrasEd.consultarCandidatos(lng, lat);
          for (let k = 0; k < candidatosSombra.length; k++) {
            const poligonoSombra = candidatosSombra[k];
            if (poligonoSombra.properties && poligonoSombra.properties.d === idx) continue; // su propia sombra no cuenta
            if (turf.booleanPointInPolygon(centroide, poligonoSombra)) { tapado = true; break; }
          }
          if (tapado) {
            enSombra.push({
              type: 'Feature',
              properties: { alturaSombra: alturaDeEdificio(edificio.properties) + 0.4 },
              geometry: edificio.geometry,
            });
          }
        } catch (e) { continue; }
      }
      fuente.setData(turf.featureCollection(enSombra));
    } catch (e) {
      limpiarCapaEdificiosEnSombra();
    }
  }

  async function recalcularSombrasVisibles(horaOverride) {
    if (!map.getSource('sombras')) return;
    const miVersion = ++versionCalculoSombras;
    tramosSincronizadosConSombras = false;

    const ahora = horaOverride || obtenerHoraEfectiva();
    const centro = centroSolarEfectivo();
    const lat = centro.lat, lon = centro.lon ?? centro.lng;
    const posSol = SunCalc.getPosition(ahora, lat, lon);
    actualizarBadgeHoraDorada(ahora, lat, lon);

    if (!document.getElementById('rsToggleSombras')?.checked) {
      map.getSource('sombras').setData(turf.featureCollection([]));
      map.getSource('sombras-halo')?.setData(turf.featureCollection([]));
      limpiarCapaEdificiosEnSombra();
      ultimaColeccionSombras = turf.featureCollection([]);
      return;
    }

    if (posSol.altitude <= 0) {
      map.getSource('sombras').setData(turf.featureCollection([]));
      map.getSource('sombras-halo')?.setData(turf.featureCollection([]));
      limpiarCapaEdificiosEnSombra();
      ultimaColeccionSombras = turf.featureCollection([]);
      mostrarAvisoSol(t('sunBelow', 'El sol está bajo el horizonte a esa hora, no hay sombras que proyectar.'));
      return;
    }
    mostrarAvisoSol('');

    if (!capaEdificiosDisponible) {
      map.getSource('sombras').setData(turf.featureCollection([]));
      map.getSource('sombras-halo')?.setData(turf.featureCollection([]));
      limpiarCapaEdificiosEnSombra();
      ultimaColeccionSombras = turf.featureCollection([]);
      return;
    }

    // Antes: si la caché estaba vacía (teselas cargadas DESPUÉS del último
    // moveend, o el usuario solo tocó el slider sin mover el mapa) se
    // vaciaban las sombras en silencio y el mapa se quedaba "al revés":
    // calles al sol que en la realidad tienen sombra. Ahora la caché se
    // rellena aquí mismo, y si las teselas aún no han llegado se reintenta
    // solo cuando el mapa termine de cargarlas (evento idle).
    if (!edificiosCacheados.length) {
      actualizarCacheEdificios();
      if (!edificiosCacheados.length) {
        if (!reintentoIdlePendiente) {
          reintentoIdlePendiente = true;
          let reintentoHecho = false;
          const reintentar = () => {
            if (reintentoHecho) return;
            reintentoHecho = true;
            reintentoIdlePendiente = false;
            if (document.getElementById('rsToggleSombras')?.checked) {
              actualizarCacheEdificios();
              recalcularSombrasVisibles(horaOverride);
            }
          };
          map.once('idle', reintentar);
          // Red lenta o teselas que no acaban de llegar: el evento idle podría
          // no dispararse nunca, así que hay un reintento por temporizador.
          setTimeout(reintentar, 2500);
        }
        return;
      }
    }

    const azimutGrados = (posSol.azimuth * 180) / Math.PI + 180;
    const bearingSombra = (azimutGrados + 180) % 360;

    // CÁLCULO SÍNCRONO Y DE GOLPE (como la versión rápida de antes):
    // proyectar la sombra de un edificio es solo una envolvente convexa
    // (calcularVolumenSombra), así que 320 edificios se calculan en
    // milisegundos. Ni lotes con pausa ni abortos a mitad: si el cálculo
    // se pudiera interrumpir (versión anterior), cualquier movimiento del
    // mapa lo cancelaba a mitad y las sombras nunca llegaban a formarse
    // completas, por eso se veían solo unas pocas y tardaban minutos.
    const poligonosSombra = [];
    for (let i = 0; i < edificiosCacheados.length; i++) {
      const edificio = edificiosCacheados[i];
      const indiceDueno = i; // para no oscurecer un edificio con su propia sombra
      try {
        const altura = alturaDeEdificio(edificio.properties);
        const longitudSombraM = altura / Math.tan(posSol.altitude);
        if (!isFinite(longitudSombraM) || longitudSombraM <= 0) continue;

        const geom = edificio.geometry;
        if (!geom || (geom.type !== 'Polygon' && geom.type !== 'MultiPolygon')) continue;

        const distanciaKm = longitudSombraM / 1000;
        const partes = turf.flatten(turf.feature(geom)).features;
        for (const parte of partes) {
          const volumen = calcularVolumenSombra(parte, distanciaKm, bearingSombra);
          if (volumen) {
            volumen.properties = Object.assign({}, volumen.properties, { d: indiceDueno });
            poligonosSombra.push(volumen);
          }
        }
      } catch (e) {
        continue;
      }
    }

    if (miVersion !== versionCalculoSombras) return;
    // Catastro 3D (nov-2026): sombras de los edificios del Catastro que OSM
    // no tiene. Las calcula js/catastro-edificios-3d.js en un Web Worker y
    // las sirve desde su caché (bloque + franja solar); si el worker aún no
    // ha respondido devuelve la última versión conocida, así que el slider
    // de hora nunca se bloquea. Con el modo apagado la función no existe y
    // este bloque no cuesta nada (un typeof).
    try {
      const extra = (typeof window.__manolitoSombrasCatastro === 'function')
        ? window.__manolitoSombrasCatastro(posSol) : null;
      if (extra && extra.length) {
        for (let e2 = 0; e2 < extra.length; e2++) poligonosSombra.push(extra[e2]);
      }
    } catch (e) { /* sin Catastro: exactamente como antes */ }
    const coleccionSombras = turf.featureCollection(poligonosSombra);
    map.getSource('sombras')?.setData(coleccionSombras);
    ultimaColeccionSombras = coleccionSombras;

    // Y ahora el paso que faltaba: la sombra también se REFLEJA EN LOS
    // EDIFICIOS, las fachadas tapadas por la sombra de otro edificio se
    // oscurecen en 3D, no solo el suelo.
    actualizarEdificiosEnSombra(coleccionSombras);

    // El halo atmosférico es el efecto más caro (buffer de toda la escena):
    // en gama baja se omite, las sombras planas ya comunican lo mismo.
    if (!esGamaBaja && poligonosSombra.length <= 160) {
      try {
        const halo = turf.buffer(coleccionSombras, 3.5, { units: 'meters', steps: 4 });
        if (miVersion === versionCalculoSombras) map.getSource('sombras-halo')?.setData(halo || turf.featureCollection([]));
      } catch (e) {
        map.getSource('sombras-halo')?.setData(turf.featureCollection([]));
      }
    } else {
      map.getSource('sombras-halo')?.setData(turf.featureCollection([]));
    }

    // Si hay una ruta calculada, sus tramos se actualizan con las sombras
    // recién horneadas. Imprescindible desde el arranque en península
    // (sep-2026): si las teselas de edificios de la zona de la ruta aún
    // estaban cargando, el cálculo de arriba llega por el reintento de
    // 'idle' y antes NADIE avisaba a la ruta, se quedaba sin tramos aun
    // con «Sombras» encendida.
    if (rutaActual) {
      try { await actualizarTramosSombraRuta(); tramosSincronizadosConSombras = true; } catch (e) { /* extra: nunca rompe el barrido */ }
    }
  }

  function mostrarAvisoSol(texto) {
    const el = document.getElementById('rsSunNote');
    if (el) el.textContent = texto;
  }

  // Id guardado (sep-2026, checklist de optimización: ningún setInterval
  // suelto, todos quedan localizables y limpiables en window.manolitIntervalos).
  window.manolitIntervalos = window.manolitIntervalos || [];
  window.manolitIntervalos.push(setInterval(() => {
    if (document.hidden) return; // pestaña oculta: cero gasto de CPU/batería
    const widgetHora = document.querySelector('svg#rsSolarMap #w');
    if (widgetHora && !widgetHora.classList.contains('o')) return;
    if (!solarActivado || modoManual || paseoActivo) return;
    // Rendimiento (sep-2026): con las sombras apagadas en el panel no hay
    // nada que mantener, ni siquiera despertamos el cálculo (ahorro real
    // de CPU/batería, el intervalo queda como un mero chequeo de booleanos).
    if (!document.getElementById('rsToggleSombras')?.checked) return;
    if (map.loaded()) recalcularSombrasVisibles();
    actualizarIluminacionSolar();
    sincronizarArboles();
  }, 60 * 1000));

  /* ============================================================
     ÓPTICA ATMOSFÉRICA EN TIEMPO REAL, nubes de OpenWeatherMap
     ------------------------------------------------------------
     Física aplicada:
     1) LUZ DIFUSA: bajo la nube la radiación directa se dispersa y las
        sombras NO desaparecen, pierden contraste:
            opacidad_efectiva = opacidad_base × (1 − nubosidad × 0.6)
        (nubosidad ∈ [0,1], de clouds.all de OpenWeatherMap vía /clima).
     2) SOMBRA MACRO DE NUBE: un velo suave (gradientes translúcidos) envuelve
        la escena y unifica la iluminación de edificios y árboles.
     3) MOTOR DE ZOOM: la densidad atmosférica crece al alejarse
        (0.3 cerca → 0.8 lejos) y la luz difusa en el suelo es la
        protagonista a nivel de calle (zoom ≥ 12).
     4) La clave de OpenWeatherMap NUNCA toca el navegador: vive como
        secret del Worker (ruta same-origin /clima). Si no hay clave o
        la red falla, la escena asume cielo despejado (nubosidad 0).
     ============================================================ */

  let nubosidadActual = 0; // 0 (despejado) .. 1 (cubierto)
  const NUBES = {
    refrescoMs: 10 * 60 * 1000,      // OpenWeatherMap actualiza cada ~10 min
    celdaGrados: 0.4,                // ~40 km: la nubosidad no cambia por calle
    atenuacionMaxSombra: 0.6,        // la sombra nunca desaparece: -60% máx.
    cache: new Map(),                // celda -> { t, valor }
  };
  let ultimaConsultaNubesMs = 0;

  function celdaNubes(lat, lon) {
    return `${Math.floor(lat / NUBES.celdaGrados)},${Math.floor(lon / NUBES.celdaGrados)}`;
  }

  async function consultarNubosidad(lat, lon) {
    const clave = celdaNubes(lat, lon);
    const cacheada = NUBES.cache.get(clave);
    if (cacheada && Date.now() - cacheada.t < NUBES.refrescoMs) return cacheada.valor;
    // Segunda capa: localStorage, para no repetir la llamada aunque el
    // usuario recargue la página o vuelva unos minutos después.
    const persistente = cacheLocalObtener(`manolito_cache_clima_${clave}`, CACHE_CLIMA_TTL_MS);
    if (persistente != null) {
      NUBES.cache.set(clave, { t: Date.now(), valor: persistente });
      return persistente;
    }
    try {
      const resp = await fetch(`/clima?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const datos = await resp.json();
      const valor = Math.max(0, Math.min(1, Number(datos.nubes ?? 0) / 100));
      NUBES.cache.set(clave, { t: Date.now(), valor });
      cacheLocalGuardar(`manolito_cache_clima_${clave}`, valor);
      return valor;
    } catch (e) {
      // Sin Worker/clave/red: cielo despejado por defecto, sin romper nada.
      return cacheada ? cacheada.valor : 0;
    }
  }

  // Densidad atmosférica según zoom: 0.3 a nivel de calle, 0.8 de lejos.
  function densidadAtmosfericaZoom() {
    const z = map.getZoom();
    const p = Math.max(0, Math.min(1, (13.5 - z) / (13.5 - 9)));
    return 0.3 + (0.8 - 0.3) * p;
  }

  // A nivel de calle (zoom ≥ 12) la luz difusa en el suelo es protagonista;
  // al alejarte el efecto local se diluye y manda la sombra macro de la nube.
  function factorCalleDifusa() {
    const z = map.getZoom();
    return z >= 12 ? 1 : Math.max(0.3, (z - 8) / 4);
  }

  function mezclarHex(hexA, hexB, p) {
    const a = parseInt(hexA.slice(1), 16), b = parseInt(hexB.slice(1), 16);
    const r = Math.round(((a >> 16) & 255) * (1 - p) + ((b >> 16) & 255) * p);
    const g = Math.round(((a >> 8) & 255) * (1 - p) + ((b >> 8) & 255) * p);
    const bl = Math.round((a & 255) * (1 - p) + (b & 255) * p);
    return `#${((r << 16) | (g << 8) | bl).toString(16).padStart(6, '0')}`;
  }

  function aplicarOpticaNubes() {
    // 1) Micro-sombras (edificios + árboles): más tenues bajo la nube.
    //    La densidad atmosférica modula suavemente el efecto en torno a un
    //    núcleo: en calle (0.3) atenúa un poco menos (la luz difusa local
    //    rebota entre fachadas) y lejos (0.8) la escena se unifica más.
    const densidad = densidadAtmosfericaZoom();
    const f = 1 - nubosidadActual * NUBES.atenuacionMaxSombra * (0.55 + 0.45 * densidad) * factorCalleDifusa();
    const colorSombra = mezclarHex('#0b1220', '#46586c', nubosidadActual * 0.8);
    try {
      if (map.getLayer('capa-sombras')) {
        map.setPaintProperty('capa-sombras', 'fill-opacity', 0.34 * f);
        // La nube solo tiñe el color BASE: donde sqi-calidad-sombra.js ya
        // pintó una sombra con su sqi_color (calidad calle a calle) ese
        // color manda y no se pisa con un lavado uniforme.
        map.setPaintProperty('capa-sombras', 'fill-color', ['coalesce', ['get', 'sqi_color'], colorSombra]);
      }
      if (map.getLayer('capa-sombras-halo')) {
        map.setPaintProperty('capa-sombras-halo', 'fill-opacity', 0.10 * f);
        map.setPaintProperty('capa-sombras-halo', 'fill-color', colorSombra);
      }
      // La capa de sombra de los árboles la crea arboles-globales.js; si ya
      // existe, se atenúa con el mismo factor (comunicación sin romper nada).
      // Igual que en 'capa-sombras': donde sqi-calidad-sombra.js ya pintó
      // sqi_color (calidad de sombra del árbol) ese color manda.
      if (map.getLayer('capa-sombra-arboles-globales')) {
        const densidadFollaje = ['coalesce', ['get', 'densidadSombra'], 0.82];
        const tinteFollaje = ['coalesce', ['get', 'sqi_color'], colorSombra];
        map.setPaintProperty('capa-sombra-arboles-globales', 'fill-opacity', ['*', densidadFollaje, 0.17 * f]);
        map.setPaintProperty('capa-sombra-arboles-globales', 'fill-color', tinteFollaje);
        if (map.getLayer('capa-sombra-arboles-globales-borde')) {
          map.setPaintProperty('capa-sombra-arboles-globales-borde', 'line-opacity', ['*', densidadFollaje, 0.10 * f]);
          map.setPaintProperty('capa-sombra-arboles-globales-borde', 'line-color', tinteFollaje);
        }
        if (map.getLayer('capa-sombra-arboles-globales-nucleo')) {
          map.setPaintProperty('capa-sombra-arboles-globales-nucleo', 'fill-opacity', ['*', densidadFollaje, 0.14 * f]);
          map.setPaintProperty('capa-sombra-arboles-globales-nucleo', 'fill-color', tinteFollaje);
        }
      }
    } catch (e) { /* alguna capa aún no existe: se aplicará en la próxima pasada */ }

    // 2) Sombra macro de la masa de nubes sobre el suelo.
    const velo = document.getElementById('rsNubesSombra');
    if (velo) {
      const opVelo = nubesEncendidas()
        ? Math.min(0.85, nubosidadActual * densidadAtmosfericaZoom() * 0.9)
        : 0;
      velo.style.opacity = String(opVelo);
      // AHORRO REAL (sep-2026): el velo lleva una animación CSS infinita
      // (deriva de 90 s). Antes corría LAS 24 H aunque el velo estuviera
      // invisible (opacity 0): el compositor del iPhone mezclaba la
      // pantalla entera cada frame con el cielo despejado incluido, el
      // móvil se calentaba sin tocar nada. Con display:none la animación
      // y la mezcla se DETIENEN por completo; solo vive cuando hay nube
      // suficiente para verse.
      velo.style.display = opVelo > 0.03 ? 'block' : 'none';
    }
  }

  // Velo CSS: manchas suaves y enormes con blend multiply que se desplazan
  // muy despacio, como haría la sombra real de una nube arrastrada por el viento.
  function inyectarSombraNubes() {
    if (document.getElementById('rsNubesSombra')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsNubesSombraEstilos';
    estilo.textContent = `
      #rsNubesSombra{
        position:absolute; inset:-15%; z-index:2; pointer-events:none;
        opacity:0; transition:opacity 1.2s ease;
        /* Nace oculto: aplicarOpticaNubes() lo muestra solo si hay nube
           suficiente. Mientras tanto, display:none = animación y mezcla
           completamente detenidas (cero GPU). */
        display:none;
        /* Sin mix-blend-mode (sep-2026): en iPhone la mezcla multiply
           sobre el canvas WebGL obligaba a Safari a re-mezclar la
           pantalla ENTERA en cada frame, el mayor consumo continuo de
           la app. Las manchas ya son gradientes oscuros translúcidos;
           se sube su alfa ~15% y el efecto visual es el mismo sin que
           el compositor trabaje. */
        background:
          radial-gradient(38% 30% at 22% 30%, rgba(30,42,60,0.62) 0%, rgba(30,42,60,0) 70%),
          radial-gradient(46% 36% at 68% 22%, rgba(30,42,60,0.52) 0%, rgba(30,42,60,0) 72%),
          radial-gradient(42% 34% at 45% 70%, rgba(30,42,60,0.57) 0%, rgba(30,42,60,0) 70%),
          radial-gradient(30% 26% at 84% 62%, rgba(30,42,60,0.47) 0%, rgba(30,42,60,0) 70%);
        animation:rsDerivaNubes 90s linear infinite alternate;
      }
      @keyframes rsDerivaNubes{
        0%{ transform:translate3d(0,0,0) scale(1); }
        100%{ transform:translate3d(6%,3%,0) scale(1.06); }
      }
      @media (prefers-reduced-motion: reduce){
        #rsNubesSombra{ animation:none; }
      }
    `;
    document.head.appendChild(estilo);
    const velo = document.createElement('div');
    velo.id = 'rsNubesSombra';
    contenedorMapa.appendChild(velo);
  }

  async function refrescarNubosidad(forzar) {
    const centro = centroSolarEfectivo();
    const lat = centro.lat, lon = centro.lon ?? centro.lng;
    if (!forzar && Date.now() - ultimaConsultaNubesMs < NUBES.refrescoMs) return;
    ultimaConsultaNubesMs = Date.now();
    const valor = await consultarNubosidad(lat, lon);
    if (valor !== nubosidadActual) {
      const salto = Math.abs(valor - nubosidadActual);
      nubosidadActual = valor;
      aplicarOpticaNubes();
      actualizarIluminacionSolar();
      // Si la nubosidad cambia MUCHO (frente nuboso entrando o saliendo) y
      // hay una ruta activa, se recalcula sola: el Dijkstra térmico pondera
      // la penalización solar con la nubosidad real, así que el camino más
      // fresco con sol puede dejar de serlo con el cielo cubierto.
      if (salto >= 0.25) recalcularRutaPorTiempo();
    }
  }

  let recalculandoRutaPorNubes = false;
  async function recalcularRutaPorTiempo() {
    if (recalculandoRutaPorNubes || !rutaActual) return;
    const o = seleccionPorInput.get(inputOrigen);
    const d = seleccionPorInput.get(inputDestino);
    if (!o || !d || o.lat == null || d.lat == null) return;
    recalculandoRutaPorNubes = true;
    try {
      mostrarEstado(t('routeRecalcWeather', 'Ha cambiado la nubosidad, recalculando la ruta más fresca…'));
      await ejecutarBusquedaConPuntos(o, d);
    } catch (e) { /* si falla, se queda la ruta que había */ }
    finally { recalculandoRutaPorNubes = false; }
  }

  // Hooks de depuración/integración: otros scripts pueden leer la nubosidad
  // y las pruebas pueden simular una nube sin tocar OpenWeatherMap.
  window.manolitAireNubosidad = () => nubosidadActual;
  // Diagnóstico: cuántos edificios alimentan las sombras y cuántas hay.
  window.manolitAireDebugSombras = () => {
    let enFuente = -1;
    try {
      const src = map.getSource('sombras');
      const datos = src && (src._data || (src.serialize && src.serialize().data));
      enFuente = datos && datos.features ? datos.features.length : -1;
    } catch (e) { /* sin acceso a la fuente */ }
    let altSol = null;
    try {
      const c = centroSolarEfectivo();
      altSol = +(SunCalc.getPosition(obtenerHoraEfectiva(), c.lat, c.lon ?? c.lng).altitude * 180 / Math.PI).toFixed(1);
    } catch (e) { /* sin sol */ }
    return {
      edificios: edificiosCacheados.length,
      sombras: (ultimaColeccionSombras && ultimaColeccionSombras.features.length) || 0,
      enFuente,
      capaEdificios: capaEdificiosDisponible,
      altitudSol: altSol,
    };
  };
  window.manolitAireSimularNubes = (v) => {
    nubosidadActual = Math.max(0, Math.min(1, Number(v) || 0));
    aplicarOpticaNubes();
    actualizarIluminacionSolar();
  };

  // Coexistencia con el motor de zoom: cada zoomend re-equilibra la
  // densidad atmosférica y el peso de la luz difusa a nivel de calle.
  map.on('zoomend', () => aplicarOpticaNubes());
  // Y al mover el mapa, la nubosidad se reconsulta solo si toca (celda/tiempo).
  map.on('moveend', () => { refrescarNubosidad(false); });
  setInterval(() => { if (!document.hidden) refrescarNubosidad(false); }, NUBES.refrescoMs);

  /* --------- Capa raster de nubes REALES sobre el mapa (OpenWeatherMap) ---------
     Las teselas llegan proxiedas por el Worker (/tiles/nubes/...): la API key
     vive en el servidor y el edge de Cloudflare cachea cada tesela 10 min.
     La capa va por ENCIMA de todo (edificios, copas, sombras): las nubes
     están en el cielo, es lo físicamente correcto, y con opacidad suave
     iluminan la escena sin taparla. Además convive con el módulo de óptica:
     los datos de /clima atenúan las sombras mientras estas teselas las
     muestran visualmente. */
  const CAPA_NUBES_ID = 'capa-nubes-owm';
  let selloTilesNubes = Date.now();

  function urlTilesNubes() {
    return [`/tiles/nubes/{z}/{x}/{y}.png?v=${selloTilesNubes}`];
  }

  function aplicarVisibilidadNubes() {
    const visible = document.getElementById('rsToggleNubes')?.checked !== false;
    if (map.getLayer(CAPA_NUBES_ID)) {
      map.setLayoutProperty(CAPA_NUBES_ID, 'visibility', visible ? 'visible' : 'none');
    }
    // El velo de sombra macro (la «mancha» sobre el suelo) es parte de la
    // capa Nubes: al apagar la casilla desaparece también, no solo las teselas.
    aplicarOpticaNubes();
  }

  // Nubes activas = casilla marcada (por defecto lo está). El velo de sombra
  // y las teselas comparten esta misma fuente de verdad.
  function nubesEncendidas() {
    return document.getElementById('rsToggleNubes')?.checked !== false;
  }

  // Visibilidad de las nubes según ZOOM y modo claro/oscuro:
  // - De cerca (calle): sutiles, para no tapar edificios ni sombras.
  // - De lejos (país): bien visibles, se leen como nubes de verdad.
  // - Mapa oscuro: el canvas lleva un filtro CSS invert(), así que las nubes
  //   blancas se vuelven negras y desaparecen. Bajando el brillo del raster
  //   las nubes "naceen oscuras" y el filtro las devuelve claras: visibles.
  //   Es solo pintura: el algoritmo de sombras ni se entera.
  function mapaEfectivamenteOscuro() {
    // El mapa solo está oscuro si el usuario lo pidió con su botón;
    // el tema oscuro de la web ya no lo oscurece automáticamente.
    return mapaOscuro;
  }

  function aplicarEstiloNubes() {
    if (!map.getLayer(CAPA_NUBES_ID)) return;
    const oscuro = mapaEfectivamenteOscuro();
    try {
      map.setPaintProperty(CAPA_NUBES_ID, 'raster-opacity', oscuro
        ? ['interpolate', ['linear'], ['zoom'], 3, 0.92, 8, 0.78, 11, 0.55, 13, 0.42]
        : ['interpolate', ['linear'], ['zoom'], 3, 0.85, 8, 0.62, 11, 0.42, 13, 0.32]);
      // En oscuro: nubes oscuras antes del filtro = claras después del invert()
      map.setPaintProperty(CAPA_NUBES_ID, 'raster-brightness-max', oscuro ? 0.16 : 1);
      map.setPaintProperty(CAPA_NUBES_ID, 'raster-brightness-min', 0);
      // Un poco más de contraste de lejos: las masas de nubes se distinguen mejor
      map.setPaintProperty(CAPA_NUBES_ID, 'raster-contrast', ['interpolate', ['linear'], ['zoom'], 3, 0.28, 10, 0.12, 13, 0.05]);
      map.setPaintProperty(CAPA_NUBES_ID, 'raster-saturation', -0.35);
    } catch (e) { /* capa a medio crear */ }
  }

  function instalarCapaNubes() {
    if (!map.getSource('nubes-owm')) {
      map.addSource('nubes-owm', {
        type: 'raster',
        tiles: urlTilesNubes(),
        tileSize: 256,
        maxzoom: 12, // OWM no sirve más allá; MapLibre hace overzoom suave
        attribution: 'Nubes © OpenWeatherMap',
      });
    }
    if (!map.getLayer(CAPA_NUBES_ID)) {
      map.addLayer({
        id: CAPA_NUBES_ID,
        type: 'raster',
        source: 'nubes-owm',
        paint: { 'raster-opacity': 0.55, 'raster-fade-duration': 400 },
      });
    }
    aplicarEstiloNubes();
    aplicarVisibilidadNubes();
  }

  // OWM renueva sus tiles cada ~10 min: cambiamos el sello para que el mapa
  // pida la versión nueva (las teselas viejas las sirve la caché edge).
  window.manolitIntervalos = window.manolitIntervalos || [];
  window.manolitIntervalos.push(setInterval(() => {
    if (document.hidden) return; // pestaña oculta: no pedir tiles nuevas
    if (!map.getSource('nubes-owm')) return;
    selloTilesNubes = Date.now();
    try { map.getSource('nubes-owm').setTiles(urlTilesNubes()); } catch (e) { /* fuente a medio cargar */ }
  }, NUBES.refrescoMs));

  // Si el estilo se recargara por cualquier motivo, la capa se reinstala sola.
  map.on('styledata', () => {
    if (map.isStyleLoaded() && !map.getSource('nubes-owm')) {
      try { instalarCapaNubes(); } catch (e) { /* estilo a medio cargar */ }
    }
  });

  /* ---------------- Widget de posición del sol ---------------- */

  let puntoReferenciaSol = null;
  let rutaActual = null;
  // Destino al que pertenece la ruta a pie dibujada (misma referencia que
  // ultimoDestinoMarcador): permite saber si un punto marcado aún no tiene ruta.
  let destinoDeRutaActual = null;

  /* ---- Tramo ya recorrido en gris (a lo Google Maps, sep-2026) ----
     Mientras caminas, el trozo de ruta ya andado se pinta en gris. Se
     actualiza DENTRO del tick de GPS que ya existía (máximo 1 lectura
     por segundo) y en el paseo virtual (que lleva su propio freno), así
     que no se crea ningún watcher ni temporizador nuevo: dos llamadas
     a turf sobre la ruta ya cargada, microsegundos de trabajo y cero
     calor extra para el móvil. */
  let ultimoTramoRecorrido = null;
  function pintarTramoRecorrido(lat, lon) {
    const fuente = map.getSource('ruta-recorrida');
    if (!rutaActual || !fuente) return;
    try {
      const inicio = rutaActual.geometry.coordinates[0];
      const snap = turf.nearestPointOnLine(rutaActual, turf.point([lon, lat]));
      const tramo = turf.lineSlice(turf.point(inicio), snap, rutaActual);
      ultimoTramoRecorrido = tramo;
      fuente.setData(tramo);
    } catch (e) { /* ruta rara o punto fuera: el gris se queda como estaba */ }
  }
  function limpiarTramoRecorrido() {
    ultimoTramoRecorrido = null;
    try { map.getSource('ruta-recorrida')?.setData(turf.featureCollection([])); } catch (e) { /* la fuente aún no existe */ }
  }
  // Gancho para las pruebas del laboratorio, mismo patrón que __a11yPro:
  // no se usa en la web, solo deja comprobar el gris sin salir a andar.
  window.__rutaPro = {
    fijarRutaPrueba(coords) {
      rutaActual = turf.lineString(coords);
      try { map.getSource('ruta')?.setData(rutaActual); } catch (e) { /* sin mapa todavía */ }
      limpiarTramoRecorrido();
    },
    pintarTramoRecorrido,
    limpiarTramoRecorrido,
    ultimoTramo: () => ultimoTramoRecorrido,
  };

  // Las sombras deben corresponderse con lo que el usuario ESTÁ VIENDO,
  // esté donde esté (Sevilla, Madrid, México DF…). Si el punto de
  // referencia guardado (tu GPS, el origen de la última ruta) está lejos
  // del centro actual del mapa, se usa el centro de la pantalla: el sol de
  // otra ciudad no sirve para la calle que tienes delante.
  function centroSolarEfectivo() {
    const c = map.getCenter();
    if (puntoReferenciaSol) {
      const lonRef = puntoReferenciaSol.lon ?? puntoReferenciaSol.lng;
      if (Math.abs(puntoReferenciaSol.lat - c.lat) < 0.6 && Math.abs(lonRef - c.lng) < 0.6) {
        return puntoReferenciaSol;
      }
    }
    return c;
  }

  // TODAS las sombras que hay en escena ahora mismo: las de los edificios
  // (ultimaColeccionSombras, calculadas en este archivo) MÁS las de los
  // árboles (fuente 'arboles-globales-sombra', que rellena
  // arboles-globales.js). Sin esto, pasar bajo la sombra de un árbol no
  // contaba como sombra ni en el % ni en el pintado cian de la ruta.
  function obtenerSombrasDeArboles() {
    try {
      const fuente = map.getSource('arboles-globales-sombra');
      if (!fuente) return [];
      const datos = fuente._data || (fuente.serialize && fuente.serialize().data);
      if (!datos || !datos.features) return [];
      return datos.features.filter(
        (f) => f && f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon')
      );
    } catch (e) { /* la capa de árboles no está cargada o activada */ }
    return [];
  }

  function obtenerTodasLasSombras() {
    const edificios = (ultimaColeccionSombras && ultimaColeccionSombras.features) || [];
    const arboles = obtenerSombrasDeArboles();
    return arboles.length ? edificios.concat(arboles) : edificios;
  }

  /* ---------------- Índice espacial de sombras (sep-2026, anti-cuelgues) ----------------
     Antes, cada pregunta «¿este punto está en sombra?» recorría TODAS las
     sombras con el ray-casting completo de Turf, y dentro del Dijkstra de
     rutas eso ocurría decenas de miles de veces seguidas; peor aún, la
     colección se RECONSTRUÍA en cada arista (serialize() + filter + concat
     de la capa de árboles incluidos). Resultado: la web entera se quedaba
     pillada al buscar una ruta. Esto es una rejilla uniforme: cada sombra
     se apunta en las celdas que toca su caja y cada consulta solo prueba
     las sombras de su celda. El resultado es EXACTAMENTE el mismo (sigue
     mandando Turf por dentro), solo se descartan a lo barato las sombras
     lejanas. */
  function crearIndiceSombras(poligonos) {
    const entradas = [];
    for (const p of poligonos || []) {
      if (!p || !p.geometry) continue;
      let caja;
      try { caja = turf.bbox(p); } catch (e) { continue; }
      entradas.push({ caja, poligono: p });
    }
    const total = entradas.length;
    if (!total) return { size: 0, consultar: function () { return false; }, consultarCandidatos: function () { return []; } };

    // Tamaño de celda: ~1.5× el ancho medio de las sombras, acotado entre
    // ~70 m y ~450 m. Así cada celda suele contener poquísimas sombras.
    let anchoMedio = 0;
    for (const e of entradas) anchoMedio += Math.max(0.0002, e.caja[2] - e.caja[0]);
    anchoMedio /= total;
    const celda = Math.min(0.004, Math.max(0.0006, anchoMedio * 1.5));

    const rejilla = new Map();
    const globales = [];
    entradas.forEach((e) => {
      const x0 = Math.floor(e.caja[0] / celda), x1 = Math.floor(e.caja[2] / celda);
      const y0 = Math.floor(e.caja[1] / celda), y1 = Math.floor(e.caja[3] / celda);
      // Sombra gigante (toca más de 64 celdas): se consulta aparte siempre.
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > 64) { globales.push(e); return; }
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const clave = x * 1e7 + y;
          let lista = rejilla.get(clave);
          if (!lista) { lista = []; rejilla.set(clave, lista); }
          lista.push(e);
        }
      }
    });

    const probar = (e, lon, lat) => {
      const c = e.caja;
      if (lon < c[0] || lon > c[2] || lat < c[1] || lat > c[3]) return false;
      // Turf acepta la coordenada cruda [lon, lat]: sin crear objetos
      // Point en el bucle caliente (turf >= 4 lo admite vía getCoord).
      try { return turf.booleanPointInPolygon([lon, lat], e.poligono); } catch (err) { return false; }
    };

    const consultar = (lon, lat) => {
      const lista = rejilla.get(Math.floor(lon / celda) * 1e7 + Math.floor(lat / celda));
      if (lista) {
        for (let i = 0; i < lista.length; i++) {
          if (probar(lista[i], lon, lat)) return true;
        }
      }
      for (let i = 0; i < globales.length; i++) {
        if (probar(globales[i], lon, lat)) return true;
      }
      return false;
    };

    // Solo el filtro por caja, sin point-in-polygon: devuelve las sombras
    // cuya caja contiene el punto. Para llamadores que necesitan iterar los
    // candidatos con sus propiedades (p. ej. excluir la sombra del propio
    // edificio) antes de hacer la prueba exacta cara.
    const consultarCandidatos = (lon, lat) => {
      const salida = [];
      const meter = (e) => {
        const c = e.caja;
        if (lon < c[0] || lon > c[2] || lat < c[1] || lat > c[3]) return;
        salida.push(e.poligono);
      };
      const lista = rejilla.get(Math.floor(lon / celda) * 1e7 + Math.floor(lat / celda));
      if (lista) for (let i = 0; i < lista.length; i++) meter(lista[i]);
      for (let i = 0; i < globales.length; i++) meter(globales[i]);
      return salida;
    };
    return { size: total, consultar, consultarCandidatos };
  }

  function puntoEnSombra(punto) {
    const sombras = obtenerTodasLasSombras();
    for (const poligono of sombras) {
      try {
        if (turf.booleanPointInPolygon(punto, poligono)) return true;
      } catch (e) { /* geometría rara: la ignoramos */ }
    }
    return false;
  }

  // ¿Un tramo de ruta TOCA la sombra de algún árbol? La sombra de un tronco
  // de palmera mide ~1 m de ancha y los tramos son de 10 m: mirar solo el
  // punto medio la perdía casi siempre. Aquí se comprueba la INTERSECCIÓN
  // real línea-polígono, así cualquier cruce cuenta, por fina que sea.
  function tramoTocaSombraDeArbol(tramo, sombrasArboles) {
    // Admite la lista cruda de polígonos o las entradas con caja ya
    // calculada ({caja, poligono}) que prepara el filtrado de tramos.
    // Con caja, si las cajas no se tocan las geometrías tampoco pueden
    // tocarse: la intersección exacta solo se paga cuando toca (sep-2026).
    let cajaTramo = null;
    for (const entrada of sombrasArboles) {
      const conCaja = entrada && entrada.poligono;
      const poligono = conCaja ? entrada.poligono : entrada;
      if (conCaja) {
        if (!cajaTramo) { try { cajaTramo = turf.bbox(tramo); } catch (e0) { cajaTramo = null; break; } }
        const c = entrada.caja;
        if (cajaTramo[0] > c[2] || cajaTramo[2] < c[0] || cajaTramo[1] > c[3] || cajaTramo[3] < c[1]) continue;
      }
      try {
        if (turf.booleanIntersects(tramo, poligono)) return true;
      } catch (e) { /* geometría rara: probamos por puntos */
        try {
          for (const c of tramo.geometry.coordinates) {
            if (turf.booleanPointInPolygon(turf.point(c), poligono)) return true;
          }
        } catch (e2) { /* la ignoramos */ }
      }
    }
    return false;
  }

  // Contador de generación del filtrado de tramos (sep-2026, aditivo):
  // permite abortar cálculos viejos cuando el slider de hora se mueve
  // rápido y se solapan varias llamadas, solo la última escribe en el mapa.
  let generacionTramosSombra = 0;

  async function actualizarTramosSombraRuta() {
    const fuente = map.getSource('ruta-sombra');
    if (!fuente) return;
    const haySombras = (ultimaColeccionSombras?.features?.length || 0) + obtenerSombrasDeArboles().length;
    // Ruta congelada (sep-2026, corrección de lógica, PRIMERO de todo): si
    // el usuario APAGA la casilla «Sombras» para pasearse por el mapa
    // limpio, la ruta YA calculada NO se desmarca: sus tramos de sombra
    // (cian) y de sol quedan congelados exactamente como se calcularon, y
    // el badge de % también. Solo se borran si el usuario borra la ruta
    // (botón reiniciar, que limpia las fuentes directamente) o calcula
    // otra nueva. Antes, apagar las sombras vaciaba las colecciones y los
    // tramos desaparecían del mapa.
    if (!document.getElementById('rsToggleSombras')?.checked) return;
    if (!rutaActual || !haySombras) {
      fuente.setData(turf.featureCollection([]));
      // El badge de % de sombra ya no se queda con el valor viejo cuando
      // deja de haber ruta o sombras que mostrar.
      mostrarBadgeSombra(null);
      return;
    }
    try {
      const tramos = turf.lineChunk(rutaActual, 0.01, { units: 'kilometers' });
      const sombrasEdificios = (ultimaColeccionSombras && ultimaColeccionSombras.features) || [];
      const sombrasArboles = obtenerSombrasDeArboles();
      // Rendimiento (sep-2026, brief "Mapa Eficiente y Elegante"):
      // una ruta de 2 km son ~200 tramos × booleanPointInPolygon contra
      // TODAS las sombras de edificios + intersección con cada árbol, y
      // esto se dispara en CADA movimiento del slider de hora, en el hilo
      // principal atrancaba el arrastre. Ahora el filtrado cede al
      // navegador cada 25 tramos con requestIdleCallback (o setTimeout(0)
      // si no existe): el resultado es EXACTAMENTE el mismo (la lógica de
      // filtrado no ha cambiado ni una línea), solo se reparte en tiempos
      // muertos en vez de atragantarse de una vez.
      // Guardia de generación: si el slider se mueve muy rápido, llamadas
      // solapadas podrían terminar desordenadas; solo la ÚLTIMA escribe.
      generacionTramosSombra++;
      const miGeneracionTramos = generacionTramosSombra;
      // Índice espacial de las sombras de edificios: cada tramo consulta
      // solo las de su celda, mismo resultado que recorrerlas todas.
      const indiceEdificios = crearIndiceSombras(sombrasEdificios);
      // Cajas de los árboles precalculadas una vez: la intersección
      // línea-polígono solo se paga cuando las cajas se tocan.
      const cajasArboles = [];
      for (const poligonoArbol of sombrasArboles) {
        try { cajasArboles.push({ caja: turf.bbox(poligonoArbol), poligono: poligonoArbol }); } catch (e) { /* sin caja: fuera */ }
      }
      const esTramoEnSombra = (tramo) => {
        const coords = tramo.geometry.coordinates;
        const medio = coords[Math.floor(coords.length / 2)] || coords[0];
        // Edificios: sombra grande, basta el punto medio (rápido).
        if (indiceEdificios.consultar(medio[0], medio[1])) return true;
        // Árboles: sombra fina, hace falta intersección real con el tramo.
        return tramoTocaSombraDeArbol(tramo, cajasArboles);
      };
      const tramosEnSombra = [];
      for (let i = 0; i < tramos.features.length; i++) {
        if (esTramoEnSombra(tramos.features[i])) tramosEnSombra.push(tramos.features[i]);
        if (i % 25 === 24 && i < tramos.features.length - 1) {
          await new Promise((resolver) => {
            if ('requestIdleCallback' in window) requestIdleCallback(() => resolver(), { timeout: 250 });
            else setTimeout(resolver, 0);
          });
          if (miGeneracionTramos !== generacionTramosSombra) return; // hay un cálculo más nuevo: este se aborta en silencio
        }
      }
      fuente.setData(turf.featureCollection(tramosEnSombra));
      // Antes el badge de "% del trayecto en sombra" solo se calculaba una
      // vez, al buscar la ruta, y se quedaba congelado aunque cambiaras la
      // hora con el slider. Ahora se recalcula cada vez que se recalculan
      // los tramos en sombra (que ya se llama desde el slider, el paseo
      // virtual, la caminata, etc.), así que el badge siempre va en vivo.
      if (tramos.features.length) {
        mostrarBadgeSombra(Math.round((tramosEnSombra.length / tramos.features.length) * 100));
      } else {
        mostrarBadgeSombra(null);
      }
    } catch (e) {
      console.debug('No se ha podido calcular qué tramos de la ruta están en sombra:', e);
      fuente.setData(turf.featureCollection([]));
    }
  }

  // El módulo de árboles (integrado al final de este archivo) avisa por aquí
  // cada vez que recalcula sus sombras: la ruta se repinta y el badge se
  // actualiza SOLO, sin esperar a que toques el slider. Si no, los tramos
  // cian de los árboles llegaban tarde o no llegaban.
  window.manolitAireActualizarSombraRuta = () => {
    try { actualizarTramosSombraRuta(); } catch (e) { /* la ruta aún no existe */ }
    // Las sombras de los árboles se han recalculado (o han llegado tarde
    // tras la descarga): la alerta UV se reevalúa con la rejilla de árboles
    // nueva. La serie UV sigue en caché: cero peticiones nuevas.
    if (rutaActual) {
      try { construirRejillaArbolesUv(); evaluarAlertasUvRuta(); } catch (e) { /* nunca rompe la ruta */ }
    }
  };

  /* ============================================================
     ALERTA DE RADIACIÓN UV EN LA RUTA (nov-2026)
     Cada ruta calculada se evalúa UNA VEZ en segundo plano, sin
     toggle ni intervención del usuario. Un segmento es de riesgo si
     cumple las TRES condiciones a la vez:
       1) UV index >= 6 (Open-Meteo) a la hora efectiva seleccionada.
       2) El punto medio del segmento NO está en sombra 3D de edificio
          (mismo índice espacial que los tramos cian).
       3) No hay árboles mapeados a menos de 15 m del punto medio
          (rejilla espacial sobre los árboles ya descargados).
     El resultado se pinta naranja (UV 6-7) o rojo (UV >= 8) sobre la
     polilínea. Al mover el slider de hora se REEVALÚA con los datos
     ya descargados (la serie UV horaria se pide una vez por zona y
     se cachea 30 min): colores y banner se actualizan en vivo, igual
     que las sombras 3D. Nunca hay cálculo por frame.
     ============================================================ */
  const UV_RUTA_SOURCE = 'ruta-uv';
  const UV_RUTA_LAYER = 'capa-ruta-uv';
  let uvSerieCache = null;          // { clave, horas, uvs, ts } de Open-Meteo
  let uvRutaGeneracion = 0;         // guardia: solo la última evaluación escribe
  let uvRutaArbolesRejilla = null;  // rejilla espacial de árboles (por ruta)
  let uvRutaDescartado = false;     // el usuario cerró el banner de esta ruta
  let uvUltimaFranja = null;        // franja de mayor exposición (para el tooltip)

  function asegurarCapaUv() {
    if (!map) return false;
    if (map.getSource(UV_RUTA_SOURCE)) return true;
    try {
      map.addSource(UV_RUTA_SOURCE, { type: 'geojson', data: turf.featureCollection([]) });
      map.addLayer({
        id: UV_RUTA_LAYER,
        type: 'line',
        source: UV_RUTA_SOURCE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['case', ['==', ['get', 'nivel'], 'alto'], '#ff2d00', '#ff9500'],
          'line-width': 5.5,
          'line-opacity': 0.95,
        },
      }, map.getLayer('capa-ruta-recorrida') ? 'capa-ruta-recorrida' : undefined);
      registrarTooltipUv();
      return true;
    } catch (e) { return false; }
  }

  // Serie horaria de UV de Open-Meteo. UNA petición por zona (lat/lon con
  // 2 decimales ~ ciudad) cacheada 30 min; los movimientos del slider la
  // reusan, nunca repiten la petición.
  async function obtenerSerieUv(lat, lon) {
    const clave = Number(lat).toFixed(2) + ',' + Number(lon).toFixed(2);
    if (uvSerieCache && uvSerieCache.clave === clave && Date.now() - uvSerieCache.ts < 30 * 60 * 1000) {
      return uvSerieCache;
    }
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + Number(lat).toFixed(4) +
      '&longitude=' + Number(lon).toFixed(4) +
      '&hourly=uv_index&timezone=auto&forecast_days=3&past_days=1';
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('Open-Meteo UV respondió ' + resp.status);
    const j = await resp.json();
    const horas = (j.hourly && j.hourly.time) || [];
    const uvs = (j.hourly && j.hourly.uv_index) || [];
    if (!horas.length) return null;
    uvSerieCache = { clave, horas, uvs, ts: Date.now() };
    return uvSerieCache;
  }

  function uvParaFechaHora(serie, fecha) {
    if (!serie) return null;
    const dos = (n) => String(n).padStart(2, '0');
    const exacta = fecha.getFullYear() + '-' + dos(fecha.getMonth() + 1) + '-' + dos(fecha.getDate()) + 'T' + dos(fecha.getHours()) + ':00';
    const idx = serie.horas.indexOf(exacta);
    if (idx !== -1) {
      const vExacto = Number(serie.uvs[idx]);
      return Number.isFinite(vExacto) ? vExacto : null;
    }
    // Fecha simulada fuera de la ventana del pronóstico (solsticios): se
    // aproxima con el MÁXIMO entre los días disponibles a la misma hora
    // local. Conservador para una alerta de riesgo y fiel al pico del año
    // cuando se simula el solsticio de verano.
    const sufijo = 'T' + dos(fecha.getHours()) + ':00';
    let max = null;
    for (let i = 0; i < serie.horas.length; i++) {
      if (!serie.horas[i].endsWith(sufijo)) continue;
      const v = Number(serie.uvs[i]);
      if (Number.isFinite(v) && (max === null || v > max)) max = v;
    }
    return max;
  }

  // Franja horaria del día con UV >= 6: la de mayor exposición.
  function franjaMayorExposicion(serie, fecha) {
    if (!serie) return null;
    const dos = (n) => String(n).padStart(2, '0');
    const dia = '-' + dos(fecha.getMonth() + 1) + '-' + dos(fecha.getDate());
    let primero = -1, ultimo = -1;
    for (let i = 0; i < serie.horas.length; i++) {
      if (!serie.horas[i].includes(dia)) continue;
      if (Number(serie.uvs[i]) >= 6) {
        if (primero === -1) primero = i;
        ultimo = i;
      }
    }
    if (primero === -1) return null;
    return { inicio: serie.horas[primero].slice(11, 16), fin: serie.horas[ultimo].slice(11, 16) };
  }

  // Rejilla espacial de los árboles YA DESCARGADOS alrededor de la ruta.
  // Se construye una vez por ruta (o cuando llegan árboles nuevos) y las
  // reevaluaciones del slider la reusan.
  function construirRejillaArbolesUv() {
    uvRutaArbolesRejilla = null;
    try {
      if (typeof window.manolitAireArbolesTodos !== 'function' || !rutaActual || !rutaActual.geometry) return;
      const coords = rutaActual.geometry.coordinates;
      let oeste = Infinity, este = -Infinity, sur = Infinity, norte = -Infinity;
      for (const c of coords) {
        if (c[0] < oeste) oeste = c[0];
        if (c[0] > este) este = c[0];
        if (c[1] < sur) sur = c[1];
        if (c[1] > norte) norte = c[1];
      }
      const MARGEN = 0.002; // ~200 m de colchón alrededor de la ruta
      const arboles = window.manolitAireArbolesTodos().filter(
        (a) => a.lon >= oeste - MARGEN && a.lon <= este + MARGEN && a.lat >= sur - MARGEN && a.lat <= norte + MARGEN
      );
      if (!arboles.length) return;
      const TAM_CELDA = 0.0005; // ~55 m
      const celdas = new Map();
      for (const a of arboles) {
        const k = Math.floor(a.lon / TAM_CELDA) + ':' + Math.floor(a.lat / TAM_CELDA);
        if (!celdas.has(k)) celdas.set(k, []);
        celdas.get(k).push(a);
      }
      uvRutaArbolesRejilla = {
        hayCerca(lon, lat) {
          const cx = Math.floor(lon / TAM_CELDA), cy = Math.floor(lat / TAM_CELDA);
          const cosLat = Math.cos(lat * Math.PI / 180);
          for (let ix = cx - 1; ix <= cx + 1; ix++) {
            for (let iy = cy - 1; iy <= cy + 1; iy++) {
              const lista = celdas.get(ix + ':' + iy);
              if (!lista) continue;
              for (const a of lista) {
                const dx = (a.lon - lon) * cosLat * 111320;
                const dy = (a.lat - lat) * 110540;
                if (dx * dx + dy * dy <= 22500) return true; // 15 m
              }
            }
          }
          return false;
        },
      };
    } catch (e) { uvRutaArbolesRejilla = null; }
  }

  // Evaluación completa de la ruta. Se llama una vez al calcular la ruta y
  // en cada cambio de hora; la serie UV y la rejilla de árboles se cachean,
  // así que el recálculo por slider no toca la red.
  async function evaluarAlertasUvRuta() {
    if (!asegurarCapaUv()) return;
    const fuente = map.getSource(UV_RUTA_SOURCE);
    if (!fuente) return;
    if (!rutaActual || !rutaActual.geometry || !rutaActual.geometry.coordinates || rutaActual.geometry.coordinates.length < 2) {
      fuente.setData(turf.featureCollection([]));
      actualizarBannerUv(0, null);
      return;
    }
    const miGeneracion = ++uvRutaGeneracion;
    try {
      const centro = centroSolarEfectivo();
      const serie = await obtenerSerieUv(centro.lat, centro.lon ?? centro.lng);
      if (miGeneracion !== uvRutaGeneracion) return;
      if (!serie) {
        fuente.setData(turf.featureCollection([]));
        actualizarBannerUv(0, null);
        return;
      }
      const hora = obtenerHoraEfectiva();
      const uv = uvParaFechaHora(serie, hora);
      if (uv == null || uv < 6) {
        // UV bajo (o de noche): no hay riesgo a esta hora.
        fuente.setData(turf.featureCollection([]));
        uvUltimaFranja = franjaMayorExposicion(serie, hora);
        actualizarBannerUv(0, null);
        return;
      }
      uvUltimaFranja = franjaMayorExposicion(serie, hora);
      const sombrasEdificios = (ultimaColeccionSombras && ultimaColeccionSombras.features) || [];
      const indiceEdificios = crearIndiceSombras(sombrasEdificios);
      if (!uvRutaArbolesRejilla) construirRejillaArbolesUv();
      const tramos = turf.lineChunk(rutaActual, 0.01, { units: 'kilometers' });
      const riesgosos = [];
      for (let i = 0; i < tramos.features.length; i++) {
        const tramo = tramos.features[i];
        const coordsTramo = tramo.geometry.coordinates;
        const medio = coordsTramo[Math.floor(coordsTramo.length / 2)] || coordsTramo[0];
        const enSombra = indiceEdificios.consultar(medio[0], medio[1]);
        const cercaArbol = uvRutaArbolesRejilla ? uvRutaArbolesRejilla.hayCerca(medio[0], medio[1]) : false;
        if (!enSombra && !cercaArbol) {
          tramo.properties = { nivel: uv >= 8 ? 'alto' : 'moderado', uv: Math.round(uv) };
          riesgosos.push(tramo);
        }
        if (i % 25 === 24 && i < tramos.features.length - 1) {
          await cederAlNavegador();
          if (miGeneracion !== uvRutaGeneracion) return;
        }
      }
      fuente.setData(turf.featureCollection(riesgosos));
      actualizarBannerUv(riesgosos.length, { uv, franja: uvUltimaFranja });
    } catch (e) {
      console.debug('[UV ruta] No se pudo evaluar la radiación de la ruta:', e);
      try { fuente.setData(turf.featureCollection([])); } catch (e2) { /* fuente no lista */ }
      actualizarBannerUv(0, null);
    }
  }

  function limpiarAlertasUvRuta() {
    uvRutaGeneracion++;
    uvRutaArbolesRejilla = null;
    uvRutaDescartado = false;
    uvUltimaFranja = null;
    try { map.getSource(UV_RUTA_SOURCE)?.setData(turf.featureCollection([])); } catch (e) { /* sin mapa aún */ }
    const banner = document.getElementById('rsUvBanner');
    if (banner) banner.hidden = true;
  }

  /* ---- Banner glass no modal (estilo de la barra superior) ---- */
  function asegurarBannerUv() {
    let banner = document.getElementById('rsUvBanner');
    if (banner) return banner;
    if (!document.getElementById('rsUvBannerEstilos')) {
      const estilo = document.createElement('style');
      estilo.id = 'rsUvBannerEstilos';
      estilo.textContent = [
        '#rsUvBanner{',
        '  position:absolute; top:66px; left:50%; transform:translateX(-50%);',
        '  z-index:25; box-sizing:border-box; max-width:min(560px, calc(100% - 24px));',
        '  display:flex; align-items:center; gap:10px; padding:8px 12px;',
        '  border-radius:14px; background:rgba(22,26,32,0.78);',
        '  border:1px solid rgba(255,107,26,0.55); color:#F5F7FA;',
        '  backdrop-filter:blur(10px); -webkit-backdrop-filter:blur(10px);',
        '  box-shadow:0 6px 20px rgba(10,25,35,0.30);',
        '  font:500 12.5px/1.35 var(--font-body, system-ui, sans-serif);',
        '}',
        '#rsUvBanner[hidden]{ display:none; }',
        '#rsUvBanner .rs-uv-ico{ flex:0 0 auto; width:18px; height:18px; color:#FF9500; }',
        '#rsUvBanner .rs-uv-ico svg{ display:block; width:18px; height:18px; }',
        '#rsUvBanner .rs-uv-txt{ flex:1 1 auto; min-width:0; }',
        '#rsUvBanner button{',
        '  flex:0 0 auto; width:32px; height:32px; display:flex; align-items:center; justify-content:center;',
        '  border:none; border-radius:8px; background:transparent; color:#B9C2CC;',
        '  cursor:pointer; touch-action:manipulation; padding:0;',
        '}',
        '#rsUvBanner button:hover{ background:rgba(255,255,255,0.08); color:#F5F7FA; }',
        '#rsUvBanner button:focus-visible{ outline:2px solid #FF9500; outline-offset:2px; }',
      ].join('\n');
      document.head.appendChild(estilo);
    }
    banner = document.createElement('div');
    banner.id = 'rsUvBanner';
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
    banner.hidden = true;
    const icono = document.createElement('span');
    icono.className = 'rs-uv-ico';
    icono.setAttribute('aria-hidden', 'true');
    icono.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 2.5 20h19L12 3.5z"/><path d="M12 10v4"/><circle cx="12" cy="17" r="0.4" fill="currentColor"/></svg>';
    const texto = document.createElement('span');
    texto.className = 'rs-uv-txt';
    const cerrar = document.createElement('button');
    cerrar.type = 'button';
    cerrar.setAttribute('aria-label', t('uvRiesgoCerrar', 'Cerrar aviso de radiación'));
    cerrar.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M1.5 1.5l11 11M12.5 1.5l-11 11" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>';
    cerrar.addEventListener('click', () => {
      uvRutaDescartado = true;
      banner.hidden = true;
    });
    banner.append(icono, texto, cerrar);
    contenedorMapa.appendChild(banner);
    return banner;
  }

  function actualizarBannerUv(numTramos, info) {
    const banner = asegurarBannerUv();
    if (!banner) return;
    if (!numTramos || uvRutaDescartado) {
      banner.hidden = true;
      return;
    }
    const uv = info && info.uv != null ? Math.round(info.uv) : '';
    let msg = t('uvRiesgoBannerTpl', '¡Ojo! {n} tramos de tu ruta dan sol directo con UV {uv} a esta hora.')
      .replace('{n}', String(numTramos))
      .replace('{uv}', String(uv));
    if (info && info.franja) {
      msg += ' ' + t('uvRiesgoFranjaTpl', 'Franja de mayor exposición: {i}–{f}')
        .replace('{i}', info.franja.inicio)
        .replace('{f}', info.franja.fin);
    }
    banner.querySelector('.rs-uv-txt').textContent = msg;
    banner.hidden = false;
  }

  /* ---- Tooltip de segmentos de riesgo (UV + franja horaria) ---- */
  let uvTooltipRegistrado = false;
  function registrarTooltipUv() {
    if (uvTooltipRegistrado || !map) return;
    uvTooltipRegistrado = true;
    map.on('click', UV_RUTA_LAYER, (e) => {
      const f = e.features && e.features[0];
      if (!f) return;
      const cont = document.createElement('div');
      cont.style.cssText = 'font:500 12.5px/1.45 system-ui,sans-serif;max-width:230px;';
      const strong = document.createElement('strong');
      strong.textContent = 'UV ' + (f.properties.uv != null ? f.properties.uv : '');
      const detalle = document.createElement('div');
      detalle.textContent = t('uvRiesgoTooltipDetalle', 'Sol directo: sin sombra de edificio ni árboles a menos de 15 m.');
      cont.append(strong, detalle);
      if (uvUltimaFranja) {
        const franja = document.createElement('div');
        franja.style.cssText = 'margin-top:3px;opacity:0.85;';
        franja.textContent = t('uvRiesgoFranjaTpl', 'Franja de mayor exposición: {i}–{f}')
          .replace('{i}', uvUltimaFranja.inicio)
          .replace('{f}', uvUltimaFranja.fin);
        cont.appendChild(franja);
      }
      new maplibregl.Popup({ closeButton: false, maxWidth: '250px', offset: 8 })
        .setLngLat(e.lngLat)
        .setDOMContent(cont)
        .addTo(map);
    });
    map.on('mousemove', UV_RUTA_LAYER, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', UV_RUTA_LAYER, () => { map.getCanvas().style.cursor = ''; });
  }
  function calcularAnguloSol(horaOverride) {
    const centro = centroSolarEfectivo();
    const lat = centro.lat;
    const lon = centro.lon ?? centro.lng;
    const pos = SunCalc.getPosition(horaOverride || obtenerHoraEfectiva(), lat, lon);
    const azimutDeg = ((pos.azimuth * 180) / Math.PI + 180) % 360;
    const alturaDeg = (pos.altitude * 180) / Math.PI;
    return { azimutDeg, alturaDeg };
  }

  function actualizarIluminacionSolar(horaOverride) {
    const tSol = document.getElementById('rsToggleSol');
    if (!tSol) return;

    if (!tSol.checked) {
      map.setSky(undefined);
      cieloSolActivo = false;
      map.setLight({ anchor: 'viewport', color: '#ffffff', intensity: 0.35, position: [1.5, 0, 40] });
      actualizarSolVisualEnMapa();
      return;
    }

    const { azimutDeg, alturaDeg } = calcularAnguloSol(horaOverride);
    const bajoHorizonte = alturaDeg <= 0;
    const polar = Math.max(0, 90 - Math.max(alturaDeg, 0));

    // Luz difusa por nubosidad real: la nube dispersa la luz directa del
    // sol, así que la iluminación direccional baja y el cielo se apaga
    // hacia gris sin llegar a apagarse del todo (luz ambiental difusa).
    const factorNubLuz = 1 - nubosidadActual * 0.5;
    const grisNube = mezclarHex('#199EF3', '#8fa0b3', nubosidadActual * 0.85);

    // Hora dorada: con el sol bajo (menos de 20°) la luz se calienta del
    // blanco cálido del mediodía hacia el naranja del atardecer.
    const calorSolar = Math.min(1, Math.max(0, (20 - alturaDeg) / 20));

    // anchor 'map' (no 'viewport'): la luz queda fija respecto al norte
    // del mapa, como las sombras proyectadas en el suelo que calcula el
    // motor con el azimut real. Con 'viewport' las fachadas cambiarían de
    // iluminación al rotar la cámara y dejarían de coincidir con ellas.
    map.setLight({
      anchor: 'map',
      color: bajoHorizonte ? '#3a4a63' : mezclarHex('#fff6e6', '#ff9955', calorSolar),
      intensity: bajoHorizonte ? 0.15 : Math.min(1, (0.6 + (alturaDeg / 90) * 0.4) * factorNubLuz),
      position: [1.15, azimutDeg, polar],
    });

    map.setSky({
      'sky-color': bajoHorizonte ? '#0a1220' : grisNube,
      'sky-horizon-blend': 0.5,
      'horizon-color': bajoHorizonte ? '#2a3a55' : '#ffffff',
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 10, 1, 12, 0.3]
    });
    cieloSolActivo = true;

    actualizarSolVisualEnMapa();
  }

  function inyectarSolVisual() {
    if (document.getElementById('rsSolVisual')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsSolVisualEstilos';
    estilo.textContent = `
      #rsSolVisual{
        position:absolute; width:34px; height:34px; border-radius:50%;
        background:radial-gradient(circle, #fff6d8 0%, #ffcf7a 45%, rgba(255,207,122,0) 75%);
        box-shadow:0 0 22px 10px rgba(255,207,122,0.55);
        transform:translate(-50%,-50%);
        pointer-events:none; z-index:4; display:none;
        transition:left .25s linear, top .25s linear, opacity .25s ease;
      }
    `;
    document.head.appendChild(estilo);
    const sol = document.createElement('div');
    sol.id = 'rsSolVisual';
    contenedorMapa.appendChild(sol);
  }

  // Rendimiento (sep-2026, ADITIVO): getBoundingClientRect fuerza un layout
  // (reflow) en cada llamada. Se cachea y solo se recalcula cuando el mapa
  // cambia de tamaño ('resize'), que es cuando el rect puede variar.
  let rectContenedorCache = null;
  map.on('resize', () => { rectContenedorCache = null; });

  function actualizarSolVisualEnMapa() {
    const el = document.getElementById('rsSolVisual');
    const tSol = document.getElementById('rsToggleSol');
    if (!el) return;
    if (!tSol || !tSol.checked) { el.style.display = 'none'; return; }

    const { azimutDeg, alturaDeg } = calcularAnguloSol();
    if (alturaDeg <= 0) { el.style.display = 'none'; return; }

    if (!rectContenedorCache) rectContenedorCache = contenedorMapa.getBoundingClientRect();
    const rect = rectContenedorCache;
    if (!rect.width || !rect.height) return;

    const anguloRelativo = ((azimutDeg - map.getBearing()) * Math.PI) / 180;
    const cx = rect.width / 2;
    const cy = rect.height * 0.55;
    const radioOrbita = Math.min(rect.width, rect.height) * 0.44;
    const factorAltura = Math.min(alturaDeg, 90) / 90;

    const x = cx + radioOrbita * Math.sin(anguloRelativo);
    const y = cy - radioOrbita * factorAltura * 0.9 - rect.height * 0.04;

    el.style.left = `${Math.max(16, Math.min(rect.width - 16, x))}px`;
    el.style.top = `${Math.max(16, Math.min(rect.height - 16, y))}px`;
    el.style.opacity = String(0.55 + factorAltura * 0.45);
    el.style.display = 'block';
  }

  function actualizarBadgeHoraDorada(fechaEfectiva, lat, lon) {
    const badge = document.getElementById('rsGoldenBadge');
    const posSol = SunCalc.getPosition(fechaEfectiva, lat, lon);
    const altitudeDeg = (posSol.altitude * 180) / Math.PI;

    let solarNoonMs = null;
    let estado = null;

    try {
      const tiempos = SunCalc.getTimes(fechaEfectiva, lat, lon);
      solarNoonMs = tiempos.solarNoon.getTime();
      const t2 = fechaEfectiva.getTime();
      const enDorada =
        (t2 >= tiempos.sunrise.getTime() && t2 <= tiempos.goldenHourEnd.getTime()) ||
        (t2 >= tiempos.goldenHour.getTime() && t2 <= tiempos.sunset.getTime());
      const enAzul =
        (t2 >= tiempos.dawn.getTime() && t2 <= tiempos.sunrise.getTime()) ||
        (t2 >= tiempos.sunset.getTime() && t2 <= tiempos.dusk.getTime());
      estado = enDorada ? 'dorada' : enAzul ? 'azul' : null;
    } catch (e) { /* sin datos de horario fiables, seguimos sin badge */ }

    if (badge) {
      if (estado === 'dorada') {
        badge.textContent = t('goldenHour', 'Hora dorada');
        badge.style.visibility = 'visible';
        badge.style.color = '#e7b06a';
        badge.style.background = '#e7b06a22';
        badge.style.borderColor = '#e7b06a55';
      } else if (estado === 'azul') {
        badge.textContent = t('blueHour', 'Hora azul');
        badge.style.visibility = 'visible';
        badge.style.color = '#7fb3c9';
        badge.style.background = '#7fb3c922';
        badge.style.borderColor = '#7fb3c955';
      } else {
        badge.style.visibility = 'hidden';
      }
    }

    actualizarIndicadorSolar(altitudeDeg, solarNoonMs != null ? fechaEfectiva.getTime() <= solarNoonMs : true);
  }

  function actualizarIndicadorSolar(altitudeDeg, esManana) {
    const punto = document.getElementById('rsSolPunto');
    const grupo = document.getElementById('rsSolGrupo');
    if (!punto || !grupo) return;

    if (altitudeDeg == null || altitudeDeg <= 0) {
      grupo.style.opacity = '0.25';
      return;
    }
    grupo.style.opacity = '1';

    const cx = 30, cy = 30, r = 26;
    const altura = Math.max(0, Math.min(90, altitudeDeg));
    const theta = esManana ? 180 - altura : altura;
    const rad = (theta * Math.PI) / 180;
    const x = cx + r * Math.cos(rad);
    const y = cy - r * Math.sin(rad);
    punto.setAttribute('cx', x.toFixed(1));
    punto.setAttribute('cy', y.toFixed(1));
  }

  /* ---------------- Badge discreto de % de sombra (desplegable, no ocupa toda la pantalla) ---------------- */

  function inyectarBadgeSombra() {
    if (document.getElementById('rsShadowBadge')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsShadowBadgeEstilos';
    estilo.textContent = `
      #rsShadowBadge{
        position:absolute; left:50%; transform:translateX(-50%); bottom:12px;
        z-index:6; display:none; align-items:center; gap:8px;
        background:var(--surface, rgba(251,250,247,0.94)); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);
        border:1px solid var(--line, rgba(14,59,71,0.14)); border-radius:999px;
        padding:5px 10px 5px 13px; font-size:10.5px; color:var(--sky-deep, #0E3B47);
        box-shadow:0 6px 16px rgba(22,35,46,0.16); max-width:calc(100% - 24px);
        white-space:nowrap;
      }
      #rsShadowBadge.rs-visible{ display:inline-flex; }
      #rsShadowBadgeCerrar{
        background:transparent; border:none; color:var(--sky-mid, #17788A); font-size:14px;
        cursor:pointer; line-height:1; padding:0 2px;
      }
      #rsShadowBadgeCerrar:hover{ color:var(--ink, #0D1F26); }
      @media (max-width:480px){ #rsShadowBadge{ font-size:10.5px; bottom:8px; padding:5px 8px 5px 12px; } }
    `;
    document.head.appendChild(estilo);

    const badge = document.createElement('div');
    badge.id = 'rsShadowBadge';
    // El badge vive SIEMPRE en el DOM (solo se muestra/oculta con la clase)
    // y anuncia el % de sombra al cambiar: aria-live polite + atomic.
    badge.setAttribute('role', 'status');
    badge.setAttribute('aria-live', 'polite');
    badge.setAttribute('aria-atomic', 'true');
    const texto = document.createElement('span');
    texto.id = 'rsShadowBadgeTexto';
    const cerrar = document.createElement('button');
    cerrar.id = 'rsShadowBadgeCerrar';
    cerrar.type = 'button';
    cerrar.textContent = '×';
    cerrar.setAttribute('aria-label', t('closeLbl', 'Cerrar'));
    cerrar.addEventListener('click', () => badge.classList.remove('rs-visible'));
    badge.append(texto, cerrar);
    contenedorMapa.appendChild(badge);
  }

  function mostrarBadgeSombra(pct) {
    const badge = document.getElementById('rsShadowBadge');
    const texto = document.getElementById('rsShadowBadgeTexto');
    if (!badge || !texto || pct == null) { badge?.classList.remove('rs-visible'); return; }
    texto.textContent = `${pct}% ${t('shadeCoverage', 'del trayecto en sombra')}`;
    badge.classList.add('rs-visible');
  }

  /* ---------------- Slider de tiempo ---------------- */

  let modoManual = false;
  let fechaBaseManual = new Date();
  // AÑADIDO (función «cambiar fecha»): fecha elegida en el <input type="date">
  // del widget. null = hoy (comportamiento actual, idéntico a antes).
  let fechaManualFija = null;
  // AÑADIDO: declarado a nivel de módulo (antes vivía dentro de
  // inyectarControlesTiempo) para que el setter público de fecha pueda
  // salir del modo solsticio. Mismo valor inicial y mismos usos.
  let esFechaSolsticioActiva = false;
  const isoDeFecha = (d) => d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');

  // AÑADIDO: punto de entrada público para el <input type="date"> del widget
  // solar VISIBLE (SVG de index.html): misma lógica que el date-input interno.
  window.manolitAireFijarFecha = function (iso) {
    const partes = String(iso || '').split('-').map(Number);
    if (partes.length !== 3 || partes.some((n) => !isFinite(n))) return;
    // Mediodía local para evitar sustos de zona horaria al mezclar con la hora.
    fechaManualFija = new Date(partes[0], partes[1] - 1, partes[2], 12, 0, 0);
    modoManual = true;
    esFechaSolsticioActiva = false;
    fechaBaseManual = new Date(fechaManualFija);
    aplicarCambioDeHora(false);
    actualizarEtiquetaTiempo(false);
  };
  let sliderTiempo = null;
  let etiquetaTiempo = null;
  let temporizadorSlider = null;
  let anunciadorHora = null;
  let temporizadorAnuncio = null;
  let resumenRutaAccesible = '';

  function fechaSolsticio(tipo) {
    const anio = new Date().getFullYear();
    return tipo === 'verano' ? new Date(anio, 5, 21, 12, 0, 0) : new Date(anio, 11, 21, 12, 0, 0);
  }

  function minutosDesdeFecha(fecha) {
    return fecha.getHours() * 60 + fecha.getMinutes();
  }

  function obtenerFechaDelSlider() {
    const d = new Date(fechaBaseManual);
    const minutos = Number(sliderTiempo?.value ?? minutosDesdeFecha(new Date()));
    d.setHours(Math.floor(minutos / 60), minutos % 60, 0, 0);
    return d;
  }

  function formatoHora(fecha) {
    const localesRs = { es: 'es-ES', ca: 'ca-ES', eu: 'eu-ES', gl: 'gl-ES', en: 'en-GB', ka: 'ka-GE', ar: 'ar-SA' };
    const langRs = (typeof currentLang !== 'undefined' && localesRs[currentLang]) ? currentLang : 'es';
    return fecha.toLocaleTimeString(localesRs[langRs], { hour: '2-digit', minute: '2-digit' });
  }

  function actualizarEtiquetaTiempo(contexto) {
    if (!etiquetaTiempo) return;
    const fecha = obtenerFechaDelSlider();
    const prefijo =
      contexto === 'verano' ? t('summerSolstice', 'Solsticio de verano') + ': ' :
      contexto === 'invierno' ? t('winterSolstice', 'Solsticio de invierno') + ': ' :
      modoManual ? t('simulating', 'Simulando') + ': ' :
      t('now', 'Ahora') + ': ';
    etiquetaTiempo.textContent = prefijo + formatoHora(fecha);
    const marcadorSolar = document.querySelector('#rsSolarMarker');
    if (marcadorSolar && sliderTiempo) {
      const x = 20 + (Number(sliderTiempo.value) / 1439) * 300;
      marcadorSolar.setAttribute('transform', `translate(${x - 20} 0)`);
      const etiquetaMarcador = marcadorSolar.querySelector('text');
      if (etiquetaMarcador) etiquetaMarcador.textContent = formatoHora(fecha);
    }
    // El slider anuncia la hora en formato legible, no los minutos crudos.
    if (sliderTiempo) sliderTiempo.setAttribute('aria-valuetext', formatoHora(fecha));
    // Anuncio por lector de pantalla con debounce (~400 ms): mientras se
    // arrastra no se machaca al usuario; al soltar, escucha la hora final.
    clearTimeout(temporizadorAnuncio);
    temporizadorAnuncio = setTimeout(() => {
      if (anunciadorHora) {
        const badge = document.getElementById('rsShadowBadgeTexto');
        const sombraTxt = badge && badge.textContent ? ` · ${badge.textContent}` : '';
        anunciadorHora.textContent = etiquetaTiempo.textContent + sombraTxt;
      }
      actualizarResumenAccesible();
    }, 400);
  }

  // El mapa es un canvas: invisible para lectores de pantalla. Esta región
  // role="status" (oculta visualmente, en index.html) repite en texto lo
  // que el mapa enseña: resumen de la ruta (distancia, duración, % sombra)
  // y la posición del sol, con los mismos datos del cálculo.
  function actualizarResumenAccesible() {
    const el = document.getElementById('rsLiveSummary');
    if (!el) return;
    let texto = resumenRutaAccesible ? resumenRutaAccesible + ' ' : '';
    try {
      const { azimutDeg, alturaDeg } = calcularAnguloSol();
      texto += alturaDeg > 0
        ? `${t('sunSummaryAbove', 'Sol a')} ${Math.round(alturaDeg)} ${t('sunSummaryDeg', 'grados de altura')}, ${t('sunSummaryAzimuth', 'azimut')} ${Math.round(azimutDeg)}°.`
        : t('sunSummaryBelow', 'De noche: el sol está bajo el horizonte.');
    } catch (e) { /* sin mapa o sin SunCalc todavía: queda solo el resumen */ }
    el.textContent = texto;
  }

  async function aplicarCambioDeHora(contexto) {
    actualizarEtiquetaTiempo(contexto);
    // Avisar al planetario: el sol y la luna siguen la hora elegida a mano.
    try {
      const centroPlan = centroSolarEfectivo();
      window.planetarioNotificarHora?.(
        obtenerFechaDelSlider(),
        centroPlan.lat,
        centroPlan.lon ?? centroPlan.lng
      );
    } catch (e) { /* el planetario es opcional */ }
    await recalcularSombrasVisibles();
    actualizarIluminacionSolar();
    // Solo si el barrido de sombras no lo ha hecho ya en esta misma pasada
    // (antes se ejecutaba dos veces seguidas por cada toque del slider).
    if (!tramosSincronizadosConSombras) await actualizarTramosSombraRuta();
    // Punto clave: cada cambio de hora (slider, "Ahora", solsticios) debe
    // avisar también a los árboles, o si no se quedan con la hora vieja.
    sincronizarArboles();
    // La alerta UV se reevalúa sobre los segmentos ya descargados (la serie
    // UV va en caché): colores y banner en vivo, sin nueva petición.
    if (rutaActual) {
      try { evaluarAlertasUvRuta(); } catch (e) { /* nunca rompe el slider */ }
    }
  }

  function inyectarEstilosPanel() {
    if (document.getElementById('rsPanelEstilos')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsPanelEstilos';
    estilo.textContent = `
      #rsTimeControls{
        position:absolute; left:12px; bottom:12px; z-index:5;
        width:max-content; min-width:190px; max-width:calc(100% - 24px);
        background:linear-gradient(160deg, rgba(251,250,247,0.96) 0%, rgba(255,107,26,0.16) 100%);
        backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px);
        border:1px solid rgba(255,107,26,0.4); border-radius:14px;
        box-shadow:0 8px 22px rgba(22,35,46,0.16);
        padding:10px 13px; font-family:inherit; color:var(--ink, #0D1F26);
        transition:opacity .18s ease, transform .18s ease;
      }
      #rsTimeControls .rs-cuerpo{ overflow:visible; }
      #rsTimeControls.rs-cerrado .rs-cuerpo{ display:none; }
      #rsTimeControls .rs-fila{ display:flex; align-items:center; gap:8px; }
      #rsTimeControls .rs-cabecera{ display:flex; align-items:center; justify-content:space-between; gap:8px; }
      #rsTimeControls.rs-cerrado .rs-cabecera{ margin-bottom:0; }
      #rsTimeControls:not(.rs-cerrado) .rs-cabecera{ margin-bottom:7px; }
      #rsTimeControls .rs-eyebrow{
        font-size:8.5px; letter-spacing:.12em; text-transform:uppercase; color:var(--sky-mid, #17788A);
        font-weight:700;
      }
      #rsPlegarBtn{
        appearance:none; border:none; background:transparent; color:var(--sky-mid, #17788A);
        cursor:pointer; padding:2px 4px; opacity:.75; line-height:0;
      }
      #rsPlegarBtn:hover{ opacity:1; }
      #rsPlegarBtn svg{ display:block; transition:transform .2s ease; }
      #rsTimeControls.rs-cerrado #rsPlegarBtn svg{ transform:rotate(180deg); }
      #rsTimeLabel{
        font-family:var(--font-mono,ui-monospace,monospace);
        font-size:12px; letter-spacing:.02em; color:#C24500; font-weight:700;
      }
      #rsGoldenBadge{
        font-size:8.5px; font-weight:700; letter-spacing:.04em; padding:2px 7px 2px 5px;
        border-radius:999px; border:1px solid rgba(255,107,26,0.5); white-space:nowrap;
        background:rgba(255,107,26,0.14);
        display:inline-flex; align-items:center; gap:4px; color:#C24500;
      }
      #rsGoldenBadge::before{ content:''; width:5px; height:5px; border-radius:50%; background:currentColor; }
      #rsTimeControls .rs-divisor{
        height:1px; margin:8px 0; background:var(--line, rgba(14,59,71,0.14));
      }
      #rsTimeSlider{
        -webkit-appearance:none; appearance:none; width:100%; height:16px; background:transparent; cursor:pointer; margin:4px 0 1px;
      }
      #rsTimeSlider::-webkit-slider-runnable-track{
        height:3px; background:var(--line, rgba(14,59,71,0.18)); border-radius:2px;
      }
      #rsTimeSlider::-webkit-slider-thumb{
        -webkit-appearance:none; margin-top:-6px; width:14px; height:14px; border-radius:50%;
        background:var(--accent, #FF6B1A); border:2px solid var(--paper, #FBFAF7); box-shadow:0 1px 4px rgba(22,35,46,0.25);
      }
      #rsTimeSlider::-moz-range-track{ height:3px; background:var(--line, rgba(14,59,71,0.18)); border-radius:2px; }
      #rsTimeSlider::-moz-range-thumb{
        width:12px; height:12px; border-radius:50%; background:var(--accent, #FF6B1A); border:2px solid var(--paper, #FBFAF7);
      }
      #rsTimeControls .rs-botones{ display:flex; gap:5px; flex-wrap:wrap; margin-top:8px; }
      #rsTimeControls button{
        flex:1; min-width:0; font-size:9px; letter-spacing:.04em; text-transform:uppercase;
        padding:6px 6px; border-radius:9px; border:1px solid var(--line, rgba(14,59,71,0.14));
        background:var(--mist, #EDF1F0); color:var(--sky-deep, #0E3B47);
        cursor:pointer; font-weight:700; transition:background .15s,border-color .15s;
      }
      #rsTimeControls button:hover{ background:var(--accent-soft, rgba(255,107,26,0.16)); border-color:var(--accent, #FF6B1A); }
      #rsTimeControls button:active{ background:var(--accent-soft, rgba(255,107,26,0.3)); }
      #rsTimeControls button.rs-btn-capturar{ flex-basis:100%; color:var(--sky-mid, #17788A); }
      @media (max-width:480px){ #rsTimeControls{ min-width:170px; } } }
    `;
    document.head.appendChild(estilo);
  }

  /* ---------------- Elegir puntos directamente en el mapa + geolocalización ---------------- */

  let puntoOrigenPendiente = null;
  let mascotaEnPuntoMarcado = false;
  let puntoFijadoPorPulsacionLarga = false;
  // Estado del clic en el mapa elevado al ámbito del módulo: el
  // autocompletado (obtenerCentroPreferido) también lo consulta para sesgar
  // las sugerencias al origen ya elegido, y antes vivía dentro de
  // inyectarControlesMapa() donde no era visible (ReferenceError al teclear).
  let esperandoSoloDestino = false;
  let origenParaAutoRuta = null;

  function inyectarEstilosMapaControles() {
    if (document.getElementById('rsMapaEstilos')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsMapaEstilos';
    estilo.textContent = `
      /* Botonera fina y elegante (2026-09-12): una línea, máx dos.
         right:auto + max-width para que el contenedor no cruce toda la
         pantalla (además deja de interceptar toques del mapa arriba). */
      #rsMapControls{
        position:absolute; left:10px; top:10px; right:auto; z-index:5; display:flex; gap:4px; flex-wrap:wrap;
        max-width:calc(100vw - 20px);
      }
      #rsMapControls button{
        font-family:inherit; font-size:9px; letter-spacing:.02em; text-transform:uppercase;
        font-weight:600; padding:3px 8px; border-radius:999px; line-height:1.5;
        border:1px solid var(--line, rgba(14,59,71,0.14));
        background:var(--surface, rgba(251,250,247,0.78)); color:var(--sky-deep, #0E3B47);
        backdrop-filter:blur(5px); -webkit-backdrop-filter:blur(5px);
        cursor:pointer; box-shadow:0 1px 4px rgba(22,35,46,0.10); transition:background .15s,border-color .15s,color .15s;
      }
      #rsMapControls button:hover{ background:var(--accent-soft, rgba(255,107,26,0.16)); border-color:var(--accent, #FF6B1A); }
      #rsMapControls button.rs-activo{ background:var(--accent-soft, rgba(255,107,26,0.16)); border-color:var(--accent, #FF6B1A); color:var(--sky-deep, #0E3B47); }
      #rsBtnCompartirPunto{
        position:absolute !important; right:10px; bottom:130px; z-index:100;
        display:none; align-items:center; justify-content:center;
        width:42px; height:42px; min-width:42px; padding:0;
        border:1px solid var(--mui-line, rgba(255,255,255,.14)); border-radius:12px;
        background:rgba(22,26,32,0.94); color:var(--mui-text, #fff); box-shadow:0 2px 6px rgba(0,0,0,.35);
      }
      #rsBtnCompartirPunto.rs-visible{ display:inline-flex; }
      #rsBtnCompartirPunto[hidden]{ display:none !important; }
      #rsBtnCompartirPunto .rs-share-icon{ display:block; width:20px; height:20px; }
      #rsSharePanel{
        position:absolute; right:10px; bottom:228px; left:auto; z-index:101; display:none;
        align-items:center; gap:6px; flex-wrap:wrap; width:max-content; max-width:calc(100% - 20px);
        padding:8px; border:1px solid rgba(60,64,67,.18);
        border-radius:12px; background:#fff !important;
        box-shadow:0 2px 6px rgba(60,64,67,.20); color:#202124 !important;
        box-sizing:border-box;
      }
      #rsSharePanel.rs-visible{ display:flex; }
      #rsSharePanel[hidden]{ display:none !important; }
      #rsSharePanel button{
        min-height:32px; padding:6px 10px !important;
        border:1px solid rgba(60,64,67,.18) !important; border-radius:8px !important;
        background:#fff !important; color:#202124 !important;
        box-shadow:none !important; font-family:inherit !important;
        font-size:12px !important; font-weight:600 !important; line-height:1.2 !important;
        text-transform:none !important; letter-spacing:normal !important;
      }
      #rsSharePanel button:hover{ background:#f5f5f5 !important; border-color:rgba(60,64,67,.32) !important; }
      #rsShareCoordinates{ display:block; flex:1 1 100%; color:#202124 !important; background:#fff !important; }
      #rsBtnCopiarCoordenadas{
        display:inline-flex; align-items:center; justify-content:center;
        width:32px; min-width:32px; height:32px; padding:0 !important; flex:0 0 32px;
        border:1px solid rgba(60,64,67,.18) !important; border-radius:8px !important;
        background:#fff !important; color:#202124 !important;
      }
      #rsBtnCopiarCoordenadas svg{ display:block; width:16px; height:16px; pointer-events:none; }
      #rsBtnIrAlPunto{
        position:absolute !important; right:10px; bottom:180px; z-index:100;
        display:inline-flex; align-items:center; justify-content:center;
        gap:7px; width:auto; min-width:42px; height:42px; padding:0 12px 0 4px !important;
        border:1px solid var(--mui-line, rgba(255,255,255,.14)) !important; border-radius:12px !important;
        background:rgba(22,26,32,0.94) !important; color:var(--mui-text, #fff) !important;
        box-shadow:0 2px 6px rgba(0,0,0,.35) !important;
        font-family:inherit; font-size:12px; font-weight:600; line-height:1.1;
        white-space:nowrap; cursor:pointer;
      }
      #rsBtnIrAlPunto[hidden]{ display:none !important; }
      #rsBtnIrAlPunto:hover{ background:#232A34 !important; filter:none !important; }
      #rsBtnIrAlPunto > svg{ display:block; width:34px; height:34px; flex:0 0 auto; pointer-events:none; border-radius:9px; }
      #rsBtnIrAlPunto .rs-ir-txt{ pointer-events:none; }
      #rsBtnIrAlPunto:disabled{ opacity:.55; }
      /* Quitar el punto marcado sin Reiniciar (28-nov-2026): ✕ cuadrada,
         mismo idioma visual que «Compartir punto». La posición fina la da
         acomodarAccionesPunto(); right/bottom son solo el arranque. */
      #rsBtnQuitarPunto{
        position:absolute !important; right:10px; bottom:236px; z-index:100;
        display:inline-flex; align-items:center; justify-content:center;
        width:42px; min-width:42px; height:42px; padding:0;
        border:1px solid var(--mui-line, rgba(255,255,255,.14)); border-radius:12px;
        background:rgba(22,26,32,0.94); color:var(--mui-text, #fff); box-shadow:0 2px 6px rgba(0,0,0,.35);
        cursor:pointer;
      }
      #rsBtnQuitarPunto[hidden]{ display:none !important; }
      #rsBtnQuitarPunto:hover{ background:#232A34; filter:none !important; }
      #rsBtnQuitarPunto > svg{ display:block; width:18px; height:18px; pointer-events:none; }
      @media (max-width:480px){
        #rsMapControls{ gap:3px; top:8px; left:8px; }
        #rsMapControls button{ padding:2px 7px; font-size:8px; }
        #rsBtnCompartirPunto{ right:8px; bottom:118px; }
        #rsBtnIrAlPunto{ right:8px; bottom:166px; }
        #rsSharePanel{ left:8px; right:auto; bottom:214px; width:max-content; max-width:calc(100% - 16px); }
        #rsSharePanel button{ flex:0 0 auto; min-width:0; }
      }

      /* Botonera plegable: plegada solo queda el botón ≡ flotando */
      #rsBtnPlegarControles{
        font-family:inherit; font-size:10px; font-weight:600; line-height:1.5;
        padding:3px 8px; border-radius:999px;
        border:1px solid var(--line, rgba(14,59,71,0.14));
        background:var(--surface, rgba(251,250,247,0.95)); color:var(--sky-deep, #0E3B47);
        backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
        cursor:pointer; box-shadow:0 3px 10px rgba(22,35,46,0.12);
      }
      #rsMapControls.rs-plegado{ right:auto; }
      #rsMapControls.rs-plegado > button:not(#rsBtnPlegarControles):not(#rsBtnCompartirPunto){ display:none; }

      /* Joystick virtual para paseo 3D */
      #rsJoystick{
        position:absolute; right:24px; bottom:24px; width:96px; height:96px;
        border-radius:50%; background:var(--surface, rgba(251,250,247,0.5));
        border:1px solid var(--line, rgba(14,59,71,0.2)); touch-action:none;
        backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
        z-index:6; display:none; pointer-events:auto;
      }
      #rsJoystickKnob{
        position:absolute; left:50%; top:50%; width:38px; height:38px;
        transform:translate(-50%,-50%); border-radius:50%;
        background:var(--accent, #FF6B1A); border:2px solid var(--paper, #FBFAF7);
        box-shadow:0 3px 10px rgba(22,35,46,0.3); touch-action:none;
      }
      #rsJoystick.rs-visible{ display:block; }
      @media (max-width:480px){
        #rsJoystick{ width:78px; height:78px; right:16px; bottom:16px; }
        #rsJoystickKnob{ width:32px; height:32px; }
      }
    `;
    document.head.appendChild(estilo);
  }

  function inyectarControlesMapa() {
    if (document.getElementById('rsMapControls')) {
      // Si la botonera ya se creó, repón también las dos capas que viven en
      // anclajes distintos. Así una carga parcial no deja huecos en «Capas».
      const monteArboles = document.getElementById('rsMonteArboles');
      const monteIrradiacion = document.getElementById('rsMonteIrradiacion');
      if (monteIrradiacion && !document.getElementById('rsBtnIrradiacion')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'rsBtnIrradiacion';
        btn.textContent = t('irrLayerBtn', 'Irradiación solar');
        btn.addEventListener('click', () => {
          if (btn.dataset.listo === '1' || btn.dataset.cargando === '1') return;
          btn.dataset.cargando = '1';
          btn.dataset.autoActivar = '1';
          const script = document.createElement('script');
          script.src = 'js/irradiacion-solar.js';
          script.onload = () => delete btn.dataset.cargando;
          script.onerror = () => {
            delete btn.dataset.cargando;
            delete btn.dataset.autoActivar;
            mostrarEstado(t('layerLoadError', 'No se ha podido cargar la capa. Inténtalo de nuevo.'), 'error');
          };
          document.body.appendChild(script);
        });
        monteIrradiacion.appendChild(btn);
      }
      if (monteArboles && !document.getElementById('rsBtnArboles')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'rsBtnArboles';
        monteArboles.appendChild(btn);
      }
      return;
    }
    inyectarEstilosMapaControles();

    const panelMapa = document.createElement('div');
    panelMapa.id = 'rsMapControls';

    // La selección manual se realiza manteniendo pulsado el mapa.
    document.getElementById('rsBtnPickMap')?.remove();

    const btnCompartirPunto = document.createElement('button');
    btnCompartirPunto.type = 'button';
    btnCompartirPunto.id = 'rsBtnCompartirPunto';
    btnCompartirPunto.hidden = true;
    btnCompartirPunto.title = t('sharePoint', 'Compartir punto');
    btnCompartirPunto.setAttribute('aria-label', btnCompartirPunto.title);
    btnCompartirPunto.innerHTML =
      '<svg class="rs-share-icon" viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
      '<defs><filter id="rsGlow" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="3" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter>' +
      '<g id="rsManolitLogo">' +
      '<path d="M100 30C30 110 30 210 100 290c70-80 70-180 0-260Z" fill="rgba(255,42,75,0.05)" stroke="#ff2a4b" stroke-width="5" stroke-linejoin="round"/>' +
      '<circle cx="100" cy="150" r="45" fill="none" stroke="#ffcc00" stroke-width="4"/>' +
      '<path d="M100 146c-25-25-25 25 0 0 25-25 25 25 0 0Z" fill="none" stroke="#ff2a4b" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<path d="M60 165q20-10 40 0t40 0M65 175q17.5-8 35 0t35 0" fill="none" stroke="#00e5ff" stroke-width="5" stroke-linecap="round"/>' +
      '</g></defs>' +
      '<rect width="256" height="256" rx="44" ry="44" fill="none"/>' +
      '<g stroke="#2a3340" stroke-width="10" stroke-linecap="round" fill="none">' +
      '<line x1="68" y1="130" x2="192" y2="60"/><line x1="68" y1="130" x2="192" y2="200"/></g>' +
      '<g transform="translate(68 130) scale(.26)" filter="url(#rsGlow)"><use href="#rsManolitLogo" transform="translate(-100 -150)"/></g>' +
      '<g transform="translate(192 60) scale(.19)" filter="url(#rsGlow)"><use href="#rsManolitLogo" transform="translate(-100 -150)"/></g>' +
      '<g transform="translate(192 200) scale(.19)" filter="url(#rsGlow)"><use href="#rsManolitLogo" transform="translate(-100 -150)"/></g>' +
      '</svg>';
    const panelCompartir = document.createElement('div');
    panelCompartir.id = 'rsSharePanel';
    panelCompartir.hidden = true;
    panelCompartir.setAttribute('role', 'group');
    panelCompartir.setAttribute('aria-label', t('sharePoint', 'Compartir punto'));
    ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach((tipo) => {
      panelCompartir.addEventListener(tipo, (event) => {
        event.stopPropagation();
      });
    });
    const cerrarCompartir = document.createElement('button');
    cerrarCompartir.type = 'button';
    cerrarCompartir.id = 'rsBtnCerrarCompartir';
    cerrarCompartir.textContent = '×';
    cerrarCompartir.title = t('closeLbl', 'Cerrar');
    cerrarCompartir.setAttribute('aria-label', t('closeLbl', 'Cerrar'));
    cerrarCompartir.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      panelCompartir.classList.remove('rs-visible');
      panelCompartir.hidden = true;
      cancelarPuntoMarcado();
    });
    panelCompartir.appendChild(cerrarCompartir);
    const coordenadasCompartidas = document.createElement('output');
    coordenadasCompartidas.id = 'rsShareCoordinates';
    coordenadasCompartidas.style.cssText = 'display:inline-block;width:auto;flex:1 1 auto;min-width:0;font-size:11px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
    panelCompartir.appendChild(coordenadasCompartidas);
    // Botón de copiar SOLO las coordenadas (nov-2026): icono de portapapeles
    // SVG inline, junto al output. Sin texto para no romper la línea del panel.
    const btnCopiarCoordenadas = document.createElement('button');
    btnCopiarCoordenadas.type = 'button';
    btnCopiarCoordenadas.id = 'rsBtnCopiarCoordenadas';
    btnCopiarCoordenadas.title = t('copyCoords', 'Copiar coordenadas');
    btnCopiarCoordenadas.setAttribute('aria-label', t('copyCoords', 'Copiar coordenadas'));
    btnCopiarCoordenadas.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    btnCopiarCoordenadas.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!coordenadasCompartidas.textContent) return;
      copiarTexto(coordenadasCompartidas.textContent)
        .then(() => mostrarEstado(t('coordsCopied', 'Coordenadas copiadas.'), 'ok'))
        .catch(() => mostrarEstado(t('shareCopyError', 'No se ha podido copiar.'), 'error'));
    });
    panelCompartir.appendChild(btnCopiarCoordenadas);
    const ponerBotonCompartir = (texto, accion) => {
      const boton = document.createElement('button');
      boton.type = 'button';
      boton.textContent = texto;
      boton.addEventListener('click', accion);
      panelCompartir.appendChild(boton);
    };
    const urlPuntoCompartido = () => {
      if (!ultimoDestinoMarcador) return '';
      const url = new URL(window.location.href);
      url.search = '';
      url.hash = '';
      url.searchParams.set('manolit-punto',
        `${ultimoDestinoMarcador.lat.toFixed(6)},${ultimoDestinoMarcador.lon.toFixed(6)}`);
      // En desarrollo (127.0.0.1, localhost) el enlace apuntaría a una máquina
      // que nadie más puede abrir y WhatsApp/X no lo reconocen como web.
      // El enlace compartido SIEMPRE lleva el dominio público de producción.
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
        try {
          const produccion = new URL('https://manolitoaire.com/');
          produccion.search = url.search;
          return produccion.toString();
        } catch (e) { /* nunca debería fallar; se devuelve el local */ }
      }
      return url.toString();
    };
    const copiarTexto = (texto) => {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(texto);
      }
      const area = document.createElement('textarea');
      area.value = texto;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try { document.execCommand('copy'); } finally { area.remove(); }
      return Promise.resolve();
    };
    const compartirUrl = () => {
      const url = urlPuntoCompartido();
      if (!url) return;
      const texto = t('sharePointText', 'Mira este punto en Manolit∞ Aire');
      if (typeof navigator.share === 'function') {
        navigator.share({ title: t('sharePoint', 'Compartir punto'), text: texto, url }).catch(() => {});
      } else {
        copiarTexto(url)
          .then(() => mostrarEstado(t('shareCopied', 'Enlace copiado.'), 'ok'))
          .catch(() => mostrarEstado(t('shareCopyError', 'No se ha podido copiar el enlace.'), 'error'));
      }
    };
    ponerBotonCompartir(t('shareNative', 'Compartir…'), compartirUrl);
    ponerBotonCompartir('X', () => {
      const url = urlPuntoCompartido();
      if (url) window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(t('sharePointText', 'Mira este punto en Manolit∞ Aire'))}&url=${encodeURIComponent(url)}`, '_blank', 'noopener,noreferrer');
    });
    ponerBotonCompartir('WhatsApp', () => {
      const url = urlPuntoCompartido();
      if (url) window.open(`https://wa.me/?text=${encodeURIComponent(`${t('sharePointText', 'Mira este punto en Manolit∞ Aire')} ${url}`)}`, '_blank', 'noopener,noreferrer');
    });
    ponerBotonCompartir('Telegram', () => {
      const url = urlPuntoCompartido();
      if (url) window.open(`https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(t('sharePointText', 'Mira este punto en Manolit∞ Aire'))}`, '_blank', 'noopener,noreferrer');
    });
    ponerBotonCompartir('Instagram', () => {
      const url = urlPuntoCompartido();
      if (url) copiarTexto(url)
        .then(() => mostrarEstado(t('shareInstagram', 'Enlace copiado para Instagram.'), 'ok'))
        .catch(() => mostrarEstado(t('shareCopyError', 'No se ha podido copiar el enlace.'), 'error'));
    });
    // SVG de dirección exacto solicitado: Manolit inclinado apuntando al punto.
    // Se omite el bloque C2PA <metadata> del pegado porque no se representa.
    const ICONO_RUTA_PUNTO = '<svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false"><defs><filter id="glowDir" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="3" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs><rect width="100%" height="100%" fill="none"/><ellipse cx="91" cy="202" rx="22" ry="6" fill="#000" opacity="0.6"/><g transform="translate(118,110) rotate(18) scale(0.62) translate(-100,-150)" filter="url(#glowDir)"><path d="M 100,30 C 30,110 30,210 100,290" fill="none" stroke="#ff2a4b" stroke-width="5" stroke-linecap="round"/><path d="M 100,30 C 170,110 170,210 100,290 Z" fill="#ff2a4b" opacity="0.14" stroke="#ff2a4b" stroke-width="5" stroke-linejoin="round"/><circle cx="100" cy="150" r="45" fill="none" stroke="#ffcc00" stroke-width="4"/><path d="M 100,146 C 75,121 75,171 100,146 C 125,121 125,171 100,146 Z" fill="none" stroke="#ff2a4b" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/><path d="M 60,165 Q 80,155 100,165 T 140,165" fill="none" stroke="#00e5ff" stroke-width="5" stroke-linecap="round"/><path d="M 65,175 Q 82.5,167 100,175 T 135,175" fill="none" stroke="#00e5ff" stroke-width="4" stroke-linecap="round"/></g><circle cx="91" cy="196" r="4" fill="#ffffff"/></svg>';
    const btnIrAlPunto = document.createElement('button');
    btnIrAlPunto.type = 'button';
    btnIrAlPunto.id = 'rsBtnIrAlPunto';
    btnIrAlPunto.hidden = true;
    btnIrAlPunto.title = t('routeToPoint', 'Ir hasta este punto');
    btnIrAlPunto.setAttribute('aria-label', btnIrAlPunto.title);
    // (28-nov-2026) El botón deja de ser un icono críptico: lleva texto
    // («Calcular ruta» con dos puntos, «Calcular desde tu ubicación» con
    // uno + GPS). Lo pinta pintarBotonCalcularPuntos(); el icono se queda.
    btnIrAlPunto.innerHTML = ICONO_RUTA_PUNTO + '<span class="rs-ir-txt"></span>';
    btnIrAlPunto.addEventListener('click', async () => {
      if (!ultimoDestinoMarcador) return;
      btnIrAlPunto.disabled = true;
      try {
        if (typeof window.manolitAireCalcularRutaPuntoCompartido !== 'function') {
          mostrarEstado(t('chatRouteMapLoading', 'El mapa todavía se está cargando.'), 'error');
          return;
        }
        const modoActual = window.__manolitoModoRuta || 'caminar';
        const resultado = await window.manolitAireCalcularRutaPuntoCompartido(ultimoDestinoMarcador, modoActual);
        if (!resultado) mostrarEstado(t('errorSearch', 'No se ha podido calcular la ruta.'), 'error');
        else {
          // El chat es un servicio que se pide, nunca algo que se abre
          // solo: aquí se avisa SOLO si el usuario ya lo tenía abierto, sin
          // forzar su apertura al calcular la ruta.
          const chatPanel = document.getElementById('chatOverlay');
          const chatYaAbierto = chatPanel && !chatPanel.hidden && getComputedStyle(chatPanel).display !== 'none';
          const chatBody = document.getElementById('chatBody');
          if (chatYaAbierto && chatBody) {
            const mensaje = document.createElement('div');
            mensaje.className = 'chat-msg mano';
            const modoNombre = modoActual === 'bici' ? 'en bici' : (modoActual === 'coche' ? 'en coche' : 'a pie');
            mensaje.textContent = `He calculado y dibujado en el mapa la ruta ${modoNombre} hasta el punto marcado. Puedes ver las indicaciones en el panel de ruta.`;
            chatBody.appendChild(mensaje);
            const listaPasos = document.getElementById('rsListaPasos');
            const textosPasos = listaPasos ? Array.from(listaPasos.querySelectorAll('li')).map(paso => paso.textContent.trim()).filter(Boolean) : [];
            if (textosPasos.length) {
              const detalle = document.createElement('div');
              detalle.className = 'chat-msg mano';
              detalle.textContent = `Indicaciones del recorrido:\n${textosPasos.join('\n')}`;
              chatBody.appendChild(detalle);
            }
            chatBody.scrollTop = chatBody.scrollHeight;
          }
        }
      } finally {
        btnIrAlPunto.disabled = false;
      }
    });
    contenedorMapa.appendChild(btnIrAlPunto);

    // Quitar el punto marcado SIN Reiniciar (28-nov-2026): una ✕ discreta
    // bajo «Calcular ruta»/«Compartir». Desmarca el punto (o los dos) y
    // limpia los campos que vinieran del mapa; la ruta dibujada, el mapa y
    // tu ubicación GPS no se tocan. Reutiliza cancelarPuntoMarcado(), que
    // ya existía para la ✕ del panel de compartir.
    const btnQuitarPunto = document.createElement('button');
    btnQuitarPunto.type = 'button';
    btnQuitarPunto.id = 'rsBtnQuitarPunto';
    btnQuitarPunto.hidden = true;
    btnQuitarPunto.title = t('removeMarkedPoint', 'Quitar punto');
    btnQuitarPunto.setAttribute('aria-label', btnQuitarPunto.title);
    btnQuitarPunto.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    btnQuitarPunto.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      cancelarPuntoMarcado();
      mostrarEstado(t('pointRemoved', 'Punto quitado.'), 'ok');
    });
    contenedorMapa.appendChild(btnQuitarPunto);
    btnCompartirPunto.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const punto = ultimoDestinoMarcador;
      if (!punto) { mostrarEstado(t('markPointFirst', 'Primero marca un punto en el mapa (pulsación larga).'), 'info'); return; }
      coordenadasCompartidas.textContent = `${Number(punto.lat).toFixed(6)}, ${Number(punto.lon).toFixed(6)}`;
      const visible = !panelCompartir.classList.contains('rs-visible');
      panelCompartir.classList.toggle('rs-visible', visible);
      panelCompartir.hidden = !visible;
    });

    const btnUbicacion = document.createElement('button');
    btnUbicacion.type = 'button';
    btnUbicacion.id = 'rsBtnMyLocation';
    btnUbicacion.textContent = t('myLocation', 'Mi ubicación');
    btnUbicacion.title = t('myLocationHint', 'Usa tu GPS: Manolit∞ será tu punto de ubicación en el mapa; otros lugares pueden aparecer como puntos.');
    btnUbicacion.setAttribute('aria-label', btnUbicacion.title);

    const btnCaminar = document.createElement('button');
    btnCaminar.type = 'button';
    btnCaminar.id = 'rsBtnWalk';
    btnCaminar.textContent = t('walkModeStart', 'Iniciar caminata');

    // Guía por voz: nace CON el panel (2026-09-12, CLS). Antes la inyectaba
    // el módulo de voz segundos después junto a "Iniciar caminata" y toda
    // la botonera se movía. El módulo de voz la adopta y le da la lógica.
    const btnGuiaVoz = document.createElement('button');
    btnGuiaVoz.type = 'button';
    btnGuiaVoz.id = 'rsBtnGuiaVoz';
    let vozInicialOn = false;
    try { vozInicialOn = localStorage.getItem('manolito_guia_voz') === '1'; } catch (e) { }
    btnGuiaVoz.setAttribute('aria-pressed', vozInicialOn ? 'true' : 'false');
    if (vozInicialOn) btnGuiaVoz.classList.add('rs-activo');
    // 01-oct-2026: sin emoji de altavoz. El icono lo pone el CSS y el
    // estado se lee en el color de acento (aria-pressed), no en un dibujo.
    btnGuiaVoz.textContent = t('voiceGuide', 'Guía por voz');

    const btnPaseo = document.createElement('button');
    btnPaseo.type = 'button';
    btnPaseo.id = 'rsBtnPaseo';
    btnPaseo.textContent = t('virtualWalkStart', 'Paseo virtual 3D');

    const btnReiniciar = document.createElement('button');
    btnReiniciar.type = 'button';
    btnReiniciar.id = 'rsBtnReset';
    btnReiniciar.textContent = t('resetBtn', 'Reiniciar');

        // Atajo «Iniciar caminata» junto al resumen (nov-2026). Es una puerta
    // ADITIVA: no tiene lógica propia, solo pulsa el botón de siempre
    // (#rsBtnWalk) para no duplicar el modo caminata.
    // (mostrarAtajoCaminar vive ahora a nivel de módulo, junto a
    // puntoMarcadoSinRutaAPie: también la llama el cálculo de la ruta.)
    (function enlazarAtajoCaminar() {
      const atajo = document.getElementById('rsBtnCaminarResumen');
      if (!atajo) return;
      atajo.addEventListener('click', () => {
        document.getElementById('rsBtnWalk')?.click();
        // Refleja el estado real del botón original para que el atajo no
        // mienta: si la caminata está en marcha, se lee «Detener». Solo se
        // toca el span de texto: el logo SVG del botón es fijo.
        const txtAtajo = atajo.querySelector('.rs-atajo-caminar-txt');
        if (txtAtajo) txtAtajo.textContent = t(
          document.getElementById('rsBtnWalk')?.classList.contains('rs-activo') ? 'walkModeStopShort' : 'walkModeStartShort',
          document.getElementById('rsBtnWalk')?.classList.contains('rs-activo') ? 'Detener' : 'Iniciar'
        );
      });
    })();

    function reiniciarTodo() {
      detenerPaseoVirtual();
      try { window.__manolitOrigenPuntoMarcado = null; } catch (e) { /* limpiar origen marcado */ }
      try { window.manolitoViaje?.limpiar(); } catch (e) { /* reinicio también limpia el coche */ }
      detenerCaminata();
      document.getElementById('rsPanelBici')?.setAttribute('hidden', '');
      document.getElementById('rsPanelViaje')?.setAttribute('hidden', '');
      try { window.manolitAireLimpiarRutaBici?.(); } catch (e) { /* reinicio también limpia la bici */ } 
      
      try { dormirGPS(); } catch (e) { /* nunca debe cortar el resto del reinicio */ }
      try { fijarEstadoUbicacion(0, { silencioso: true }); } catch (e) { /* el seguimiento/brújula tampoco corta el reinicio */ }
      try {
        if (window.manolitAireLimpiarRutaBici) window.manolitAireLimpiarRutaBici();
      } catch (e) { /* la ruta bici es un módulo independiente */ }
      mostrarAtajoCaminar(false);
      inputOrigen.value = '';
      inputDestino.value = '';
      seleccionPorInput.delete(inputOrigen);
      seleccionPorInput.delete(inputDestino);
      map.getSource('ruta')?.setData(turf.featureCollection([]));
      map.getSource('ruta-sombra')?.setData(turf.featureCollection([]));
      // (nov-2026) El resalte del lugar buscado (área azul de ciudad, barrio
      // o calle) es estado del buscador: Reiniciar debe borrarlo también,
      // como todo lo demás. Si la fuente o el puente aún no existen, no
      // pasa nada: es decorativo y nunca debe romper el reinicio.
      try { window.manolitAireMarcarLugarBuscado?.(null); } catch (e) { /* sin resalte activo */ }
      try { limpiarAlertasUvRuta(); } catch (e) { /* la capa UV aún no existe */ }
      map.getSource('puntos-manuales')?.setData(turf.featureCollection([]));
      map.getSource('precision-ubicacion')?.setData(turf.featureCollection([]));
      if (marcadorOrigen) { marcadorOrigen.remove(); marcadorOrigen = null; }
      if (marcadorDestino) { marcadorDestino.remove(); marcadorDestino = null; }
      puntoOrigenPendiente = null;
      esperandoSoloDestino = false;
      actualizarMascotaDestino(null);
      ultimoDestinoMarcador = null;
      actualizarBotonCompartirPunto();
      mascotaEnPuntoMarcado = false;
            rutaActual = null;
      origenParaAutoRuta = null;
      limpiarTramoRecorrido(); // si la ruta se borra, el gris también
      // (nov-2026) El selector de modo (a pie/bici/coche), los resúmenes de
      // min y km bajo cada pestaña y la etiqueta flotante sobre el destino
      // en el mapa son estado nuevo que «Reiniciar» no tocaba: quedaban
      // los números de la última búsqueda a la vista aunque la ruta ya se
      // hubiera borrado del mapa. Reiniciar vuelve también al modo a pie.
      try { limpiarResumenesModos(); } catch (e) { /* los resúmenes aún no existen */ }
      window.__manolitoModoRuta = 'caminar';
      try { sincronizarBotonesModo(); } catch (e) { /* los botones de modo aún no existen */ }
      // El aviso de CO2 evitado y las indicaciones paso a paso pertenecen a
      // la ruta que se acaba de borrar; sin esto se quedaban enseñando los
      // datos de la búsqueda anterior con el mapa ya vacío.
      if (window.ManolitCO2) window.ManolitCO2.ocultar();
      if (window.ManolitA11y) window.ManolitA11y.ocultarPasos();
      resumenRutaAccesible = '';
      actualizarResumenAccesible();
      // (nov-2026) Reinicio de verdad del GPS: si no se vuelve a poner a
      // false, la siguiente lectura se cree «la primera» ya pasada y no
      // repinta tu punto ni rellena el origen. Por eso, tras Reiniciar,
      // «Mi ubicación» parecía no funcionar.
      gpsYaColocado = false;
      gpsUltimoDespertarMs = 0;
      gpsRachaMovimiento = 0;
      // Fuera también la memoria de la última posición: el chat y el
      // buscador no deben arrastrar el punto viejo tras un reinicio.
      try { window.__manolitUltimaPos = null; } catch (e) { /* nada que olvidar */ }
      mostrarEstado('');
      mostrarBadgeSombra(null);
      // (nov-2026) Tras el borrado total el GPS está dormido y el despertador
      // por movimiento exige gpsYaColocado=true, así que NADIE volvía a
      // pintar tu punto: tras «Reiniciar» la ubicación desaparecía para
      // siempre. Si el permiso YA estaba concedido, se despierta una vez en
      // silencio (plazo de 25 s, sin avisos) y el punto reaparece solo.
      // Sin permiso concedido no se fuerza ninguna petición al usuario.
      try {
        if (navigator.permissions && typeof navigator.permissions.query === 'function') {
          navigator.permissions.query({ name: 'geolocation' }).then((permiso) => {
            if (permiso && permiso.state === 'granted') despertarGPS(false);
          }).catch(() => { });
        }
      } catch (e) { /* sin Permissions API: no se fuerza nada */ }
    }

    btnReiniciar.addEventListener('click', reiniciarTodo);

    // Limpieza parcial (nov-2026) para el buscador unificado: al cambiar de
    // modo se desconecta la ruta peatonal del mapa SIN borrar lo que el
    // usuario escribió en los campos ni el destino marcado/compartido.
    window.manolitAireLimpiarRutaPeatonal = function (opciones) {
      try {
        const destinoConservado = ultimoDestinoMarcador ? { ...ultimoDestinoMarcador } : null;
        const puntoDePartida = destinoConservado
          ? (destinoConservado.puntoPartida || window.__manolitOrigenPuntoMarcado || null)
          : null;
        if (destinoConservado && puntoDePartida) destinoConservado.puntoPartida = { ...puntoDePartida };
        // No vaciar geometría ni marcadores: solo «Reiniciar» los quita.
        if (destinoConservado) {
          ultimoDestinoMarcador = destinoConservado;
          mascotaEnPuntoMarcado = true;
          inputDestino.value = textoCoordenadasPunto(destinoConservado.lat, destinoConservado.lon);
          seleccionPorInput.set(inputDestino, {
            lat: Number(destinoConservado.lat),
            lon: Number(destinoConservado.lon),
            nombre: destinoConservado.nombre || t('sharedPoint', 'Punto marcado'),
            texto: inputDestino.value
          });
          const puntosDestino = [turf.point([Number(destinoConservado.lon), Number(destinoConservado.lat)], { tipo: 'destino-compartido' })];
          const origenConservado = destinoConservado.puntoPartida || window.__manolitOrigenPuntoMarcado;
          if (origenConservado && Number.isFinite(Number(origenConservado.lat)) && Number.isFinite(Number(origenConservado.lon))) {
            puntosDestino.unshift(turf.point([Number(origenConservado.lon), Number(origenConservado.lat)], { tipo: 'origen-marcado' }));
            pintarMarcadores(origenConservado, destinoConservado);
          } else {
            actualizarMascotaDestino(destinoConservado, true);
          }
          map.getSource('puntos-manuales')?.setData(turf.featureCollection(puntosDestino));
          mascotaEnPuntoMarcado = true;
        }
        actualizarBotonCompartirPunto();
        limpiarTramoRecorrido();
        mostrarBadgeSombra(null);
        mostrarAtajoCaminar(false);
        if (window.ManolitA11y) window.ManolitA11y.ocultarPasos();
        if (window.ManolitCO2) window.ManolitCO2.ocultar();
        try { limpiarAlertasUvRuta(); } catch (e) { /* aditivo: nunca rompe */ }
      } catch (e) {}
    };

    /* ============ GPS FINO CON SIESTA (sep-2026, pliego) ============
       1) PRIVACIDAD TOTAL: las coordenadas se procesan aquí, en el
          navegador del usuario. Ninguna posición sale del móvil por
          pedirla, ni se guarda historial en ningún sitio.
       2) ALTA PRECISIÓN POR HARDWARE: enableHighAccuracy:true despierta el
          chip GPS de verdad, timeout de 15 s y maximumAge:0 (prohibidas
          las lecturas viejas de caché).
       3) FILTRO DE CALIBRACIÓN: se descarta toda lectura con margen de
          error mayor de 20 m (coords.accuracy). El marcador solo se planta
          cuando el GPS devuelve alta fidelidad.
       4) ENCENDIDO/APAGADO INTELIGENTE: pedida desde el botón, en cuanto
          llega una lectura fina (20 m o menos) se guarda la posición y el
          GPS se APAGA al momento con clearWatch. Después duerme, y si el
          acelerómetro del móvil (DeviceMotionEvent, sensor de bajo
          consumo) nota que te mueves de verdad, despierta en MODO
          SEGUIMIENTO: la mascota avanza contigo en vivo (estilo Google
          Maps, nov-2026) y el GPS se vuelve a dormir solo tras 90 s
          quieto, con la pestaña oculta o al arrancar la caminata/paseo,
          que tienen su propio watch. */
    let gpsWatchId = null;
    let gpsDeadlineTimer = null;
    let gpsAvisoPendiente = false;
    let gpsYaColocado = false;
    let gpsUltimoDespertarMs = 0;
    let gpsRachaMovimiento = 0;
    let gpsMuestraSaltador = 0;
    let gpsDetectorArmado = false;
    let gpsPermisoMovimientoPedido = false;
    // Estado del modo seguimiento (ver 4): referencias para distinguir el
    // desplazamiento real del tembleque del GPS.
    let segAnclaMov = null;      // [lon,lat] desde la que se mide si hay marcha real
    let segUltimaPlanta = null;  // [lon,lat] donde se plantó la mascota por última vez

    const dormirGPS = () => {
      if (gpsWatchId != null) { try { navigator.geolocation.clearWatch(gpsWatchId); } catch (e) { } gpsWatchId = null; }
      if (gpsDeadlineTimer) { clearTimeout(gpsDeadlineTimer); gpsDeadlineTimer = null; }
    };

    // Pestaña oculta: la radio se apaga del todo, seguimiento incluido.
    // Al volver, el acelerómetro lo despertará de nuevo si te mueves.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) dormirGPS();
    });

    // Planta o actualiza tu punto con una lectura YA calibrada (≤20 m).
    // volar: mueve la cámara (solo cuando lo pides tú con el botón).
    // silenciosa: aviso corto, para las actualizaciones por movimiento.
    const aplicarPosicionGPS = (pos, opciones) => {
      const volar = !!(opciones && opciones.volar);
      const silenciosa = !!(opciones && opciones.silenciosa);
      // sinAviso (nov-2026): en seguimiento continuo la mascota se replanta
      // cada pocos metros; escribir el estado cada vez sería un ruido
      // constante en pantalla. El punto se mueve, el texto no dice nada.
      const sinAviso = !!(opciones && opciones.sinAviso);
      // La lectura tosca planta el punto YA para que veas respuesta. También
      // puede resolver el puente del chat: una posición reciente y de hasta
      // 150 m es preferible a bloquear la ruta esperando una precisión ideal.
      const soloPintar = !!(opciones && opciones.soloPintar);
      const lat = pos.coords.latitude, lon = pos.coords.longitude;
      const precisionM = Math.round(pos.coords.accuracy || 0);
      // Oculta las capas del punto azul antes de mostrar el marcador Manolit.
      // Este flujo se declara antes que la ayuda visual del mapa, por lo que
      // no debe depender de una función anidada en otra inicialización.
      ['capa-puntos-manuales', 'capa-precision-ubicacion', 'capa-precision-ubicacion-borde'].forEach((id) => {
        try {
          if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
        } catch (e) { /* el estilo puede estar cambiando */ }
      });
      // Memoria viva de tu posición (26-sep): cada
      // lectura plantada actualiza el punto global que el chat hereda
      // al instante, sin volver a encender el GPS por su cuenta.
      try { window.__manolitUltimaPos = { lat, lon, precisionM, ts: Date.now() }; } catch (e) { }
      // Aviso suelto (01-oct-2026): la capa de aire de España lo escucha
      // para enseñar u ocultar su casilla sin encender el GPS por su cuenta.
      try {
        document.dispatchEvent(new CustomEvent('manolitUbicacionNueva', {
          detail: { lat, lon, precisionM }
        }));
      } catch (e) { }
      const textoMiUbicacion = t('myLocation', 'Mi ubicación');
      const primeraVez = !gpsYaColocado;
      gpsYaColocado = true;

            // Solo se actualiza el origen si sigue siendo «Mi ubicación»: jamás
      // se pisa un origen elegido a mano en el mapa o escrito por ti.
      // (nov-2026) ADITIVO: si el campo está VACÍO también se rellena. Antes,
      // tras pulsar «Reiniciar», el campo quedaba vacío pero gpsYaColocado
      // seguía en true, así que una lectura nueva del GPS no volvía a poner
      // tu punto ni el origen, y parecía que «Mi ubicación» no hacía nada.
      const origenVacio = !inputOrigen.value || !inputOrigen.value.trim();
      const origenSigueSiendoGPS = primeraVez || origenVacio || inputOrigen.value === textoMiUbicacion;
      if (origenSigueSiendoGPS) {
        seleccionPorInput.set(inputOrigen, { lat, lon, nombre: textoMiUbicacion, texto: textoMiUbicacion });
        inputOrigen.value = textoMiUbicacion;
        origenParaAutoRuta = { lat, lon, nombre: textoMiUbicacion };
        puntoOrigenPendiente = null;
        // Tu punto se sustituye SIN borrar el destino si ya lo había.
        const src = map.getSource('puntos-manuales');
        if (src) {
          let resto = [];
          try {
            const datos = src._data || (src.serialize && src.serialize().data);
            const feats = datos && datos.features ? datos.features : [];
            resto = feats.filter((f, i) => !(i === 0 && f && f.geometry && f.geometry.type === 'Point'));
          } catch (e) { resto = []; }
          src.setData(turf.featureCollection([turf.point([lon, lat]), ...resto]));
        }
      }
      // Manolit debe compartir exactamente la posición GPS, no depender de
      // leer después el marcador blanco desde el DOM.
      try {
        const puntoManolit = [lon, lat];
        manolitPuente.asegurar(puntoManolit).update(puntoManolit, 0);
      } catch (e) { /* el punto GPS sigue siendo válido aunque el mapa tarde */ }

      if (precisionM > 0) {
        const circuloPrecision = turf.circle([lon, lat], precisionM / 1000, { units: 'kilometers', steps: 48 });
        map.getSource('precision-ubicacion')?.setData(turf.featureCollection([circuloPrecision]));
      } else {
        map.getSource('precision-ubicacion')?.setData(turf.featureCollection([]));
      }

      if (!sinAviso) {
        if (silenciosa) {
          mostrarEstado(`${t('locationUpdated', 'Ubicación actualizada')} (±${precisionM} m).`, 'ok');
        } else {
          const notaPrecision = precisionM > 0
            ? ` (${t('locationPrecision', 'precisión reportada por el navegador')}: ±${precisionM} m. ${t('locationNote', 'Sin GPS real puede ser orientativa')})`
            : '';
          mostrarEstado(`${t('locationMarked', 'Ubicación marcada como origen')}${notaPrecision}. ${t('chooseDestination', 'Toca un punto del mapa para poner el destino.')}`, 'ok');
        }
      }
      if (volar) map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 15), duration: 900 });
      // Puente con el chat: si el chip «¿Calculo tu ruta desde aquí?» está
      // esperando una posición calibrada, se la entregamos aquí.
      if (window.__manolitUbicacionCb && (!soloPintar || (opciones && opciones.resolverRuta))) {
        try { window.__manolitUbicacionCb.resolve({ lat, lon }); } catch (e) { }
        window.__manolitUbicacionCb = null;
      }
    };

    const despertarGPS = (desdeBoton) => {
      if (gpsWatchId != null) return; // ya está despierto
      if (!('geolocation' in navigator)) return;
      dormirGPS(); // limpia cualquier plazo anterior
      gpsUltimoDespertarMs = Date.now();
      gpsAvisoPendiente = !!desdeBoton;
      // Seguimiento continuo (nov-2026): solo cuando el despertar viene del
      // acelerómetro y YA tienes tu punto plantado. Botón y «Reiniciar»
      // siguen siendo de un disparo: calibran y duermen como siempre.
      const seguimiento = !desdeBoton && gpsYaColocado;
      segAnclaMov = null;
      segUltimaPlanta = null;
      let huboLecturaBuena = false;
      let huboLecturaTosca = false;  // la primera lectura burda ya plantó el punto
      let yaVolo = false;            // la cámara vuela una sola vez por despertar
      // Al cumplirse el plazo con el GPS encendido, se apaga sí o sí.
      // El aviso y el puente del chat solo existen en despertares de un
      // disparo; en modo seguimiento son inertes y esto simplemente duerme.
      const plazoCumplido = () => {
        const avisar = gpsAvisoPendiente && !huboLecturaBuena && !huboLecturaTosca;
        dormirGPS();
        if (avisar) {
          mostrarEstado(t('locationNotCalibrated', 'El GPS no ha llegado a buena precisión (20 m o menos). Acércate a una ventana o sal a cielo abierto, o mantén pulsado el mapa para marcar el punto a mano.'), 'error');
        }
        if (!huboLecturaBuena && !huboLecturaTosca && window.__manolitUbicacionCb) {
          try { window.__manolitUbicacionCb.reject(new Error('sin-precision')); } catch (e) { }
          window.__manolitUbicacionCb = null;
        }
      };
      const rearmarPlazo = (ms) => {
        if (gpsDeadlineTimer) clearTimeout(gpsDeadlineTimer);
        gpsDeadlineTimer = setTimeout(plazoCumplido, ms);
      };
      try {
        gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          // La primera coordenada válida se muestra inmediatamente. Algunos
          // móviles entregan al principio una precisión superior a 150 m o no
          // informan accuracy; esperar ese filtro hacía parecer que el botón
          // no respondía. Las lecturas posteriores siguen refinando el punto.
          const coords = pos && pos.coords;
          const latValida = coords && isFinite(coords.latitude) && isFinite(coords.longitude);
          if (!latValida) return;
          const acc = isFinite(coords.accuracy) ? coords.accuracy : Infinity;
          if (acc > 20) {
            // En seguimiento ya tienes tu punto plantado de antes: las
            // lecturas burdas no mueven la mascota, se espera a la lectura
            // fina (≤20 m) para que no dé saltos falsos.
            if (!huboLecturaTosca && !seguimiento) {
              huboLecturaTosca = true;
              try {
                aplicarPosicionGPS(pos, {
                  volar: !!desdeBoton && !yaVolo,
                  silenciosa: !desdeBoton,
                  soloPintar: true,
                  resolverRuta: true
                });
              } catch (e) {
                if (desdeBoton) {
                  try { mostrarEstado(t('locationDenied', 'No se ha podido actualizar tu ubicación. Inténtalo de nuevo.'), 'error'); } catch (e2) { }
                }
              }
              yaVolo = yaVolo || !!desdeBoton;
            }
            return;
          }
          huboLecturaBuena = true;
          if (seguimiento) {
            // Seguimiento vivo (nov-2026): la mascota avanza contigo sin
            // tocar nada más. Se replanta solo si te moviste >10 m (el
            // tembleque del GPS queda filtrado) y la siesta se pospone
            // únicamente con marcha real: >25 m desde el ancla. Quieto 90 s
            // o pestaña oculta → el GPS duerme solo.
            try {
              const puntoNuevo = [pos.coords.longitude, pos.coords.latitude];
              const distPlanta = segUltimaPlanta
                ? turf.distance(turf.point(segUltimaPlanta), turf.point(puntoNuevo), { units: 'meters' })
                : Infinity;
              if (distPlanta > 10) {
                aplicarPosicionGPS(pos, { silenciosa: true, sinAviso: true });
                segUltimaPlanta = puntoNuevo;
              }
              if (!segAnclaMov) segAnclaMov = puntoNuevo;
              if (turf.distance(turf.point(segAnclaMov), turf.point(puntoNuevo), { units: 'meters' }) > 25) {
                segAnclaMov = puntoNuevo;
                rearmarPlazo(90000);
              }
            } catch (e) { /* el seguimiento jamás rompe el mapa */ }
            return;
          }
          try {
            aplicarPosicionGPS(pos, { volar: !!desdeBoton && !yaVolo, silenciosa: !desdeBoton });
          } catch (e) {
            if (desdeBoton) {
              try { mostrarEstado(t('locationDenied', 'No se ha podido actualizar tu ubicación. Inténtalo de nuevo.'), 'error'); } catch (e2) { }
            }
          }
          yaVolo = yaVolo || !!desdeBoton;
          // La lectura buena del flujo es ≤20 m (igual que el filtro de arriba).
          // Apaga el watch en cuanto se alcanza: mantener GPS de alta precisión
          // activo hasta ≤15 m causaba actualizaciones repetidas en móviles que
          // ya habían alcanzado precisión suficiente, bloqueando el mapa.
          if (acc <= 20) dormirGPS();
        },
        (err) => {
          // Permiso denegado: se avisa (si lo pediste tú) y se apaga.
          if (err && err.code === 1) {
            const avisar = gpsAvisoPendiente;
            dormirGPS();
            if (avisar) mostrarEstado(t('locationDenied', 'No se ha podido obtener tu ubicación (¿has denegado el permiso?).'), 'error');
            if (window.__manolitUbicacionCb) {
              try { window.__manolitUbicacionCb.reject(new Error('denegado')); } catch (e) { }
              window.__manolitUbicacionCb = null;
            }
          }
          // Lectura no disponible o tardía: se sigue esperando dentro del
          // plazo; el temporizador de abajo es quien decide el final.
        },
        // maximumAge 2 s (sep-2026,  del tirón): si el
        // navegador tiene una lectura de hace un suspiro la entrega al
        // instante y el filtro de 20 m sigue mandando. Antes, el 0 forzaba
        // un arranque en frío de la radio cada vez.
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 2000 }
        );
      } catch (e) {
        gpsWatchId = null;
        if (desdeBoton) {
          mostrarEstado(t('locationDenied', 'No se ha podido obtener tu ubicación. Comprueba el permiso de ubicación y que la página está abierta con HTTPS.'), 'error');
        }
      }
      // Plazo máximo con el GPS encendido: 45 s si lo pediste tú, 25 s si
      // despertó por movimiento suelto, 90 s sin marcha real en modo
      // seguimiento (cada desplazamiento real lo rearma en la lectura).
      // Cumplido el plazo, se apaga sí o sí.
      rearmarPlazo(desdeBoton ? 45000 : (seguimiento ? 90000 : 25000));
    };

    // Despertar por movimiento físico real: el acelerómetro consume
    // poquísimo y está siempre disponible; en cambio la brújula gira
    // también al mover el móvil en la mano sin desplazarte, por eso no
    // se usa como señal de arranque.
    const alMoverElMovil = (ev) => {
      try {
        if (gpsWatchId != null) return; // ya despierto
        if (!gpsYaColocado) return;     // sin posición previa no hay nada que refrescar
        if (document.hidden) return;
        // La caminata GPS real y el paseo virtual tienen su propio mundo:
        // con cualquiera de los dos activo el seguimiento no despierta.
        // (watchId se declara más abajo con let; esto solo corre con un
        // evento devicemotion, siempre tras evaluar el script entero.)
        if (watchId != null) return;
        if (paseoActivo) return;
        gpsMuestraSaltador = (gpsMuestraSaltador + 1) % 3;
        if (gpsMuestraSaltador !== 0) return; // con 1 de cada 3 eventos basta
        const a = ev.accelerationIncludingGravity || ev.acceleration;
        if (!a) return;
        const mag = Math.sqrt((a.x || 0) * (a.x || 0) + (a.y || 0) * (a.y || 0) + (a.z || 0) * (a.z || 0));
        // Quieto o en reposo la magnitud ronda la gravedad (9.81); andar o
        // ir en bici la aleja de forma clara y repetida. Umbral 1.0 (antes
        // 1.4): caminar con el móvil en el bolsillo apenas pasaba de 1.4 y
        // el despertar no llegaba nunca.
        if (Math.abs(mag - 9.81) > 1.0) gpsRachaMovimiento++; else gpsRachaMovimiento = 0;
        const ahora = Date.now();
        // 3 sacudidas seguidas y al menos 15 s desde el último despertar
        // (antes 90 s: si parabas y reanudabas la marcha, el seguimiento
        // tardaba minuto y medio en volver). Como el GPS se duerme solo a
        // los 90 s quieto, un despertar falso por coger el móvil caduca
        // enseguida y no gasta más que unos segundos de radio.
        if (gpsRachaMovimiento >= 3 && ahora - gpsUltimoDespertarMs > 15000) {
          gpsRachaMovimiento = 0;
          despertarGPS(false);
        }
      } catch (e) { }
    };
    const armarDetectorMovimiento = () => {
      if (gpsDetectorArmado) return;
      gpsDetectorArmado = true;
      window.addEventListener('devicemotion', alMoverElMovil, { passive: true });
    };

    /* ============ MODO BRÚJULA / SEGUIMIENTO (dic-2026, 100% ADITIVO) ============
       Tres estados en el botón de ubicación, como en Google Maps:
         0 = vista libre (el botón solo calibra el GPS y centra una vez);
         1 = centrado: la cámara te sigue (watchPosition) con el norte arriba;
         2 = brújula: además el mapa GIRA en vivo hacia donde apunta el móvil
             (deviceorientationabsolute en Android/Chrome, webkitCompassHeading
             en iOS Safari; en iOS 13+ el permiso se pide dentro del toque).
       Se sale a 0 arrastrando el mapa con el dedo; de 2 a 1 girándolo a mano
       o tocando el botón otra vez. La caminata GPS, el paseo 3D y el HUD de
       coche mandan en su cámara: aquí solo se les cede el paso.
       Batería: el watch del seguimiento usa localización de red (la misma
       receta que la caminata) y duerme con la pestaña oculta; la brújula pasa
       por un filtro paso bajo y solo repinta mientras el rumbo cambia de
       verdad (nada de bucle infinito con el móvil quieto). */
    let estadoUbicacion = 0;             // 0 libre · 1 centrado · 2 brújula
    let ubiSegWatchId = null;            // watchPosition propio del modo centrado
    let ubiSegUltimoCentro = null;       // [lon,lat] de la última cámara enviada
    let ubiSegUltimoEnvioMs = 0;
    let brujulaEscuchando = false;
    let brujulaEvento = null;            // 'deviceorientationabsolute' | 'deviceorientation'
    let brujulaObjetivo = null;          // rumbo filtrado, 0-360 desde el norte
    let brujulaRafId = 0;
    let brujulaRecibioDatos = false;
    let brujulaTimerSinDatos = 0;
    let iconoUbiLogoHtml = null;         // logo Manolit original del botón (se captura una vez)
    let hudCocheCacheMs = 0;
    let hudCocheCacheActivo = false;

    // Icono del modo brújula: flecha de navegación «hacia adelante» en la
    // paleta de siempre (sol dorado + granate), distinta del logo Manolit.
    const ICONO_UBI_BRUJULA = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.4 18.9 21.2 12 17.1 5.1 21.2 Z" fill="#E6A100" stroke="#7A0016" stroke-width="1.3" stroke-linejoin="round"/></svg>';

    function navegacionCocheConCamaraActiva() {
      // El HUD de coche gira el mapa con el rumbo de la marcha cuando vas a
      // más de 25 km/h: la brújula le cede el rumbo. Cache de 500 ms porque
      // esto se consulta en el tick de la brújula y no debe medir el DOM
      // a cada frame.
      const ahora = Date.now();
      if (ahora - hudCocheCacheMs < 500) return hudCocheCacheActivo;
      hudCocheCacheMs = ahora;
      hudCocheCacheActivo = false;
      try {
        if ((window.__manolitoModoRuta || 'caminar') === 'coche') {
          hudCocheCacheActivo = !!document.querySelector('.map-wrap.rs-modo-navegacion-activo');
        }
      } catch (e) { }
      return hudCocheCacheActivo;
    }

    function extraerRumboEvento(ev) {
      try {
        if (!ev) return null;
        // iOS Safari: rumbo de brújula directo, en grados desde el norte.
        if (typeof ev.webkitCompassHeading === 'number' && isFinite(ev.webkitCompassHeading)) {
          return ((ev.webkitCompassHeading % 360) + 360) % 360;
        }
        // Android/Chrome (deviceorientationabsolute): alpha gira en sentido
        // ANTIhorario desde el norte; el rumbo es su espejo, más el giro de
        // la pantalla cuando el móvil está en apaisado.
        if (ev.absolute === true && typeof ev.alpha === 'number' && isFinite(ev.alpha)) {
          let angPantalla = 0;
          try {
            angPantalla = (window.screen && window.screen.orientation && typeof window.screen.orientation.angle === 'number')
              ? window.screen.orientation.angle
              : (typeof window.orientation === 'number' ? window.orientation : 0);
          } catch (e) { }
          return (((360 - ev.alpha + (angPantalla || 0)) % 360) + 360) % 360;
        }
        return null; // lectura relativa sin ancla al norte: no sirve para rotar
      } catch (e) { return null; }
    }

    function tickBrujula() {
      brujulaRafId = 0;
      try {
        if (estadoUbicacion !== 2 || brujulaObjetivo == null) return;
        if (paseoActivo || navegacionCocheConCamaraActiva()) return; // otro modo manda en el rumbo
        const actual = map.getBearing();
        const dif = ((brujulaObjetivo - actual + 540) % 360) - 180; // arco corto
        if (Math.abs(dif) < 0.12) return; // asentada: duerme hasta la próxima lectura del sensor
        map.setBearing(actual + dif * 0.22);
        brujulaRafId = requestAnimationFrame(tickBrujula);
      } catch (e) { /* la brújula jamás rompe el mapa */ }
    }

    function alOrientacionDispositivo(ev) {
      if (estadoUbicacion !== 2) return;
      const rumbo = extraerRumboEvento(ev);
      if (rumbo == null) return;
      brujulaRecibioDatos = true;
      if (brujulaObjetivo == null) {
        brujulaObjetivo = rumbo;
      } else {
        // Filtro paso bajo sobre el arco corto: cada salto del magnetómetro
        // se suaviza un 75 % y el cruce 359°→1° no da la vuelta entera.
        const dif = ((rumbo - brujulaObjetivo + 540) % 360) - 180;
        if (Math.abs(dif) < 1.2) return; // banda muerta anti-tembleque
        brujulaObjetivo = (brujulaObjetivo + dif * 0.25 + 360) % 360;
      }
      if (!brujulaRafId) brujulaRafId = requestAnimationFrame(tickBrujula);
    }

    function arrancarBrujula() {
      if (brujulaEscuchando) return;
      brujulaEscuchando = true;
      brujulaRecibioDatos = false;
      brujulaObjetivo = null;
      brujulaEvento = ('ondeviceorientationabsolute' in window) ? 'deviceorientationabsolute' : 'deviceorientation';
      try { window.addEventListener(brujulaEvento, alOrientacionDispositivo, true); } catch (e) { }
      // Sin datos de brújula en 1,6 s (ordenador de sobremesa, Android sin
      // evento absoluto) se vuelve sola al modo centrado, con aviso.
      if (brujulaTimerSinDatos) { clearTimeout(brujulaTimerSinDatos); brujulaTimerSinDatos = 0; }
      brujulaTimerSinDatos = setTimeout(() => {
        brujulaTimerSinDatos = 0;
        if (estadoUbicacion === 2 && !brujulaRecibioDatos) {
          fijarEstadoUbicacion(1, { silencioso: true });
          mostrarEstado(t('compassUnavailable', 'Este dispositivo no tiene brújula disponible; el mapa sigue centrado en ti.'), 'info');
        }
      }, 1600);
    }

    function pararBrujula() {
      if (brujulaEscuchando) {
        brujulaEscuchando = false;
        try { window.removeEventListener(brujulaEvento, alOrientacionDispositivo, true); } catch (e) { }
        brujulaEvento = null;
      }
      if (brujulaRafId) { cancelAnimationFrame(brujulaRafId); brujulaRafId = 0; }
      if (brujulaTimerSinDatos) { clearTimeout(brujulaTimerSinDatos); brujulaTimerSinDatos = 0; }
      brujulaObjetivo = null;
    }

    function pedirPermisoBrujula() {
      // iOS 13+: SOLO vale llamarlo dentro de un gesto del usuario (este
      // toque lo es) y su prompt puede tardar segundos: se espera lo que
      // haga falta. En el resto de plataformas no hace falta permiso… pero
      // ojo: Chrome de escritorio EXPONE requestPermission y su promesa
      // puede no resolverse nunca; ahí se sigue adelante a los 900 ms y, si
      // de verdad no hay sensor, el failsafe de arrancarBrujula devuelve al
      // modo centrado con aviso.
      try {
        if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
          const peticion = DeviceOrientationEvent.requestPermission().then((estado) => estado === 'granted').catch(() => false);
          const esIOS = /iP(hone|ad|od)/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
          if (esIOS) return peticion;
          return Promise.race([peticion, new Promise((resolve) => setTimeout(() => resolve(true), 900))]);
        }
      } catch (e) { }
      return Promise.resolve(true);
    }

    function alRecibirPosicionSeguimiento(pos) {
      try {
        if (estadoUbicacion === 0 || document.hidden) return;
        if (watchId != null || paseoActivo) return; // la caminata y el paseo ya llevan la cámara
        const coords = pos && pos.coords;
        if (!coords || !isFinite(coords.latitude) || !isFinite(coords.longitude)) return;
        const ahora = Date.now();
        if (ahora - ubiSegUltimoEnvioMs < 1400) return; // como mucho una cámara cada 1,4 s
        const punto = [coords.longitude, coords.latitude];
        // Menos de 8 m es tembleque del GPS: la cámara no se mueve.
        if (ubiSegUltimoCentro && turf.distance(turf.point(ubiSegUltimoCentro), turf.point(punto), { units: 'meters' }) < 8) return;
        ubiSegUltimoEnvioMs = ahora;
        ubiSegUltimoCentro = punto;
        map.easeTo({ center: punto, duration: 600, essential: true });
      } catch (e) { /* el seguimiento jamás rompe el mapa */ }
    }

    function arrancarSeguimientoCamara() {
      if (ubiSegWatchId != null || !('geolocation' in navigator)) return;
      ubiSegUltimoCentro = null;
      try {
        // Misma receta de batería que la caminata: localización de red
        // (±20-40 m bastan para centrar la vista), nada de chip GPS a
        // máxima potencia durante todo el paseo.
        ubiSegWatchId = navigator.geolocation.watchPosition(
          alRecibirPosicionSeguimiento,
          (err) => {
            // Permiso denegado: sin seguimiento. Los avisos los pone el
            // flujo de calibración de siempre; aquí solo se desiste.
            if (err && err.code === 1) fijarEstadoUbicacion(0, { silencioso: true });
          },
          { enableHighAccuracy: false, maximumAge: 3000, timeout: 15000 }
        );
      } catch (e) { ubiSegWatchId = null; }
    }

    function pararSeguimientoCamara() {
      if (ubiSegWatchId != null) { try { navigator.geolocation.clearWatch(ubiSegWatchId); } catch (e) { } ubiSegWatchId = null; }
      ubiSegUltimoCentro = null;
    }

    function pintarEstadoUbicacion() {
      const btn = document.getElementById('rsCamUbicacion');
      if (!btn) return;
      if (iconoUbiLogoHtml == null) { try { iconoUbiLogoHtml = btn.innerHTML; } catch (e) { iconoUbiLogoHtml = ''; } }
      btn.classList.toggle('rs-seguimiento-activo', estadoUbicacion === 1);
      btn.classList.toggle('rs-brujula-activa', estadoUbicacion === 2);
      btn.setAttribute('aria-pressed', estadoUbicacion > 0 ? 'true' : 'false');
      if (estadoUbicacion === 2) {
        if (btn.dataset.iconoUbi !== 'brujula') { btn.innerHTML = ICONO_UBI_BRUJULA; btn.dataset.iconoUbi = 'brujula'; }
      } else if (btn.dataset.iconoUbi === 'brujula') {
        btn.innerHTML = iconoUbiLogoHtml;
        btn.dataset.iconoUbi = 'logo';
      }
      const titulo = estadoUbicacion === 2
        ? t('compassModeHint', 'Brújula activa: el mapa gira contigo. Toca para volver al norte fijo.')
        : estadoUbicacion === 1
          ? t('followModeHint', 'Centrado en tu ubicación. Toca otra vez para que el mapa gire hacia donde apuntas.')
          : t('myLocationHint', 'Usa tu GPS: Manolit∞ será tu punto de ubicación en el mapa; otros lugares pueden aparecer como puntos.');
      btn.title = titulo;
      btn.setAttribute('aria-label', titulo);
    }

    function fijarEstadoUbicacion(nuevo, opciones) {
      const silencioso = !!(opciones && opciones.silencioso);
      const mantenerRumbo = !!(opciones && opciones.mantenerRumbo);
      nuevo = Math.max(0, Math.min(2, nuevo | 0));
      const anterior = estadoUbicacion;
      if (nuevo === anterior) { pintarEstadoUbicacion(); return; }
      estadoUbicacion = nuevo;
      if (nuevo === 0) {
        pararSeguimientoCamara();
        pararBrujula();
      } else if (nuevo === 1) {
        pararBrujula();
        arrancarSeguimientoCamara();
        // Norte arriba… salvo que vengas de girar el mapa con los dedos:
        // entonces tu rumbo manual manda y no se fuerza el 0.
        if (!mantenerRumbo) {
          try { if (Math.abs(map.getBearing()) > 0.5) map.easeTo({ bearing: 0, duration: 450, essential: true }); } catch (e) { }
        }
      } else {
        arrancarSeguimientoCamara();
        arrancarBrujula();
      }
      pintarEstadoUbicacion();
      if (!silencioso) {
        if (nuevo === 2) mostrarEstado(t('compassModeOn', 'Modo brújula: el mapa gira hacia donde apuntas.'), 'ok');
        else if (nuevo === 1 && anterior === 2) mostrarEstado(t('compassModeOff', 'Brújula desactivada: norte arriba fijo.'), 'ok');
      }
    }

    // Puente para los controles que viven en otro ámbito (la botonera de
    // cámara y la re-traducción de idiomas), el patrón window.* de la casa.
    window.manolitModoBrujula = {
      estado: () => estadoUbicacion,
      fijar: (n, ops) => fijarEstadoUbicacion(n, ops),
      repintar: () => pintarEstadoUbicacion()
    };

    // Salidas por gesto, estilo Google Maps: arrastrar el mapa suelta el
    // seguimiento por completo (→0); girarlo con los dedos apaga solo la
    // brújula (2→1) y, si no había brújula, suelta también el seguimiento
    // (1→0). originalEvent = viene de tus dedos: los easeTo programados del
    // GPS, de la brújula y del HUD no lo llevan y no cuentan.
    // OJO con el pellizco de zoom: el gesto de DOS dedos desplaza un poco
    // el centro y MapLibre lo emite como dragstart/rotatestart igual que un
    // arrastre. Eso no es «suelta el seguimiento», es zoom: solo se sale
    // con el gesto de UN dedo (o con el ratón).
    const esGestoDeDosDedos = (ev) => !!(ev && ev.originalEvent && ev.originalEvent.touches && ev.originalEvent.touches.length >= 2);
    map.on('dragstart', (ev) => {
      if (!ev || !ev.originalEvent) return;
      if (esGestoDeDosDedos(ev)) return;
      if (estadoUbicacion !== 0) fijarEstadoUbicacion(0, { silencioso: true });
    });
    map.on('rotatestart', (ev) => {
      if (!ev || !ev.originalEvent) return;
      if (estadoUbicacion === 2) fijarEstadoUbicacion(1, { silencioso: true, mantenerRumbo: true });
      else if (estadoUbicacion === 1 && !esGestoDeDosDedos(ev)) fijarEstadoUbicacion(0, { silencioso: true, mantenerRumbo: true });
    });

    // Pestaña oculta: el watch del seguimiento duerme (la brújula no gasta:
    // sin pantalla no llegan eventos). Al volver, retoma si seguía activo.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) pararSeguimientoCamara();
      else if (estadoUbicacion !== 0) arrancarSeguimientoCamara();
    });

    btnUbicacion.addEventListener('click', () => {
      if (!('geolocation' in navigator)) {
        mostrarEstado(t('errorGeolocation', 'Este navegador no permite compartir tu ubicación.'), 'error');
        return;
      }
      // iOS pide permiso para leer el acelerómetro dentro de un gesto del
      // usuario: este clic lo es. Si lo niega, el GPS simplemente no se
      // despierta solo por movimiento y todo lo demás sigue igual.
      try {
        if (!gpsPermisoMovimientoPedido && typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
          gpsPermisoMovimientoPedido = true;
          DeviceMotionEvent.requestPermission().catch(() => { });
        }
      } catch (e) { }
      armarDetectorMovimiento();
      // Ciclo de estados estilo Google Maps (dic-2026, ADITIVO): el primer
      // toque centra y te sigue con el norte arriba, el segundo enciende la
      // brújula (el mapa gira hacia donde apuntas) y el tercero vuelve al
      // norte fijo. Debajo corre intacto el flujo de siempre: calibrar el
      // GPS, plantar tu punto como origen y volar la cámara una vez.
      const estadoUbiPrevio = estadoUbicacion;
      if (estadoUbiPrevio === 0) {
        fijarEstadoUbicacion(1);
      } else if (estadoUbiPrevio === 1) {
        // iOS 13+ exige el permiso de orientación dentro del propio gesto.
        pedirPermisoBrujula().then((concedido) => {
          if (estadoUbicacion !== 1) return; // saliste del modo mientras tanto
          if (concedido) fijarEstadoUbicacion(2);
          else mostrarEstado(t('compassDenied', 'Sin permiso para la brújula el mapa no puede girar; sigue centrado en ti.'), 'error');
        });
      } else {
        fijarEstadoUbicacion(1);
      }
      // El «calibrando» solo tiene sentido en el primer toque; en los
      // siguientes el GPS ya está colocado y el aviso mentiría.
      if (estadoUbiPrevio === 0) mostrarEstado(t('locationCalibrating', 'Calibrando el GPS, unos segundos…'));
      // Por (sep-2026): NADA de armar solo el
      // modo «elegir en el mapa». El GPS se enciende, se calibra, planta
      // tu punto como origen y se apaga. Tú decides el siguiente paso.
      // OJO: si el GPS ya estaba despierto (p. ej. el despertar silencioso
      // que «Reiniciar» lanza con el permiso ya concedido), despertarGPS
      // sale por la puerta rápida y la cámara no vuela. En ese caso el
      // autozoom se hace aquí mismo con la última posición conocida.
      const yaDespierto = gpsWatchId != null;
      despertarGPS(true);
      if (yaDespierto) {
        const ultimaConocida = window.__manolitUltimaPos;
        if (ultimaConocida && isFinite(ultimaConocida.lat) && isFinite(ultimaConocida.lon)) {
          map.flyTo({ center: [ultimaConocida.lon, ultimaConocida.lat], zoom: Math.max(map.getZoom(), 15), duration: 900 });
        }
      }
    });

    // Puente para el chat (sep-2026): el chip «¿Calculo tu ruta con sombra
    // desde aquí?» reutiliza EXACTAMENTE este flujo de GPS con siesta (alta
    // precisión, filtro de 20 m, apagado inmediato), sin duplicar nada.
    // Devuelve una promesa con el punto calibrado o rechaza con el motivo
    // ('sin-geolocalizacion', 'denegado', 'sin-precision').
    window.manolitUbicacionParaRuta = () => new Promise((resolve, reject) => {
      if (!('geolocation' in navigator)) { reject(new Error('sin-geolocalizacion')); return; }
      // Herencia directa (26-sep): si la web YA sabe
      // dónde estás, el chat usa esa misma posición al instante y no
      // vuelve a buscar desde cero. Fuentes, en este orden:
      // 1) la última lectura GPS plantada por el mapa;
      // 2) tu punto ya pintado en el mapa (origen GPS o marcado a mano).
      // Solo si no hay ninguna posición conocida se enciende el GPS.
      try {
        const mem = window.__manolitUltimaPos;
        if (mem && isFinite(mem.lat) && isFinite(mem.lon)) {
          resolve({ lat: mem.lat, lon: mem.lon });
          return;
        }
        const srcConocido = map.getSource('puntos-manuales');
        const datosConocidos = srcConocido && (srcConocido._data || (srcConocido.serialize && srcConocido.serialize().data));
        const puntoConocido = datosConocidos && datosConocidos.features && datosConocidos.features.find((f) => f && f.geometry && f.geometry.type === 'Point');
        if (puntoConocido) {
          resolve({ lat: puntoConocido.geometry.coordinates[1], lon: puntoConocido.geometry.coordinates[0] });
          return;
        }
      } catch (e) { }
      if (window.__manolitUbicacionCb) { // ya hay una petición en marcha
        reject(new Error('ocupado'));
        return;
      }
      const plazo = setTimeout(() => {
        if (window.__manolitUbicacionCb) {
          window.__manolitUbicacionCb = null;
          reject(new Error('sin-precision'));
        }
      }, 52000);
      window.__manolitUbicacionCb = {
        resolve: (v) => { clearTimeout(plazo); resolve(v); },
        reject: (e) => { clearTimeout(plazo); reject(e); },
      };
      btnUbicacion.click();
    });

    // Calentador del GPS (sep-2026,  del tirón): si el
    // permiso YA estaba concedido de antes, una lectura silenciosa y de
    // bajo consumo al cargar el mapa deja la radio y la caché listas y el
    // botón responde al instante. Si el permiso no está concedido no se
    // hace NADA: jamás un aviso de permiso sin que lo pidas tú.
    try {
      if (navigator.permissions && navigator.permissions.query) {
        navigator.permissions.query({ name: 'geolocation' }).then((estado) => {
          if (estado && estado.state === 'granted') {
            try { navigator.geolocation.getCurrentPosition(() => { }, () => { }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }); } catch (e) { }
          }
        }).catch(() => { });
      }
    } catch (e) { }

    /* ---- Modo caminar: sigue tu posición en vivo mientras te mueves ---- */
    let watchId = null;
    let marcadorCaminando = null;

    function detenerCaminata() {
      if (window.ManolitA11y) window.ManolitA11y.detenerGuia();
      if (watchId != null) navigator.geolocation.clearWatch(watchId);
      watchId = null;
      if (marcadorCaminando) { marcadorCaminando.remove(); marcadorCaminando = null; }
      manolitPuente.ultimoLonCaminata = null;
            btnCaminar.classList.remove('rs-activo');
      btnCaminar.textContent = t('walkModeStart', 'Iniciar caminata');
      sincronizarAtajoCaminar();
    }

    // El atajo del resumen copia el estado del boton real, sin logica propia.
    function sincronizarAtajoCaminar() {
      const atajo = document.getElementById('rsBtnCaminarResumen');
      if (!atajo) return;
      const andando = btnCaminar.classList.contains('rs-activo');
      const txtCaminar = atajo.querySelector('.rs-atajo-caminar-txt');
      if (txtCaminar) txtCaminar.textContent = andando ? t('walkModeStopShort', 'Detener') : t('walkModeStartShort', 'Iniciar');
      atajo.classList.toggle('rs-activo', andando);
      atajo.setAttribute('aria-pressed', andando ? 'true' : 'false');
    }

    let preparandoCaminata = false;
    btnCaminar.addEventListener('click', async () => {
      if (watchId != null) { detenerCaminata(); mostrarEstado(''); return; }
      if (preparandoCaminata) return;
      if (paseoActivo) detenerPaseoVirtual(); // los dos modos de caminar no pueden convivir
      dormirGPS(); // la caminata abre su propio watch: el seguimiento cede la radio
      if (!('geolocation' in navigator)) {
        mostrarEstado(t('errorGeolocation', 'Este navegador no permite compartir tu ubicación.'), 'error');
        return;
      }
      // Con un punto marcado y sin ruta hasta él, el camino sale de tu
      // ubicación (o de un origen que hayas elegido a mano). Si ya hay ruta
      // a ese punto, o el modo no es «a pie», se arranca como siempre.
      if ((window.__manolitoModoRuta || 'caminar') === 'caminar' && puntoMarcadoSinRutaAPie() &&
          typeof window.manolitAireCalcularRutaPuntoCompartido === 'function') {
        preparandoCaminata = true;
        try {
          const destinoCaminata = window.manolitAirePuntoCompartidoActual();
          if (destinoCaminata) await window.manolitAireCalcularRutaPuntoCompartido(destinoCaminata, 'caminar');
        } catch (e) { /* si falla, la caminata arranca igualmente sin ruta */ }
        finally { preparandoCaminata = false; }
        if (watchId != null) return;
      }
            btnCaminar.classList.add('rs-activo');
      btnCaminar.textContent = t('walkModeStop', 'Detener caminata');
      sincronizarAtajoCaminar();
      mostrarEstado(t('walkModeTracking', 'Siguiendo tu ubicación…'));
      // Si hay una ruta calculada con indicaciones, arranca la guía por voz:
      // anuncia el primer paso ya y los siguientes al acercarte a cada punto.
      if (window.ManolitA11y) window.ManolitA11y.iniciarGuiaCaminata();

      marcadorCaminando = null;

      // Ahorro de batería andando (sep-2026): el GPS dispara ~1 lectura
      // cada 2 s y antes CADA lectura animaba la cámara y recalculaba las
      // sombras de TODOS los árboles, eso calentaba el móvil en minutos.
      // Ahora: la cámara solo te sigue si te has movido >12 m, y las
      // sombras/ruta se recalculan como mucho 1 vez cada 8 s (a pie, el
      // sol no cambia de verdad en menos tiempo).
      let ultimaCamaraCaminata = null;
      let ultimaSincroCaminataMs = 0;
      let ultimaLecturaGpsMs = 0;
      // Arranque inmediato (sep-2026,  del tirón): si ya
      // conocemos tu punto (el GPS con siesta lo plantó antes), el
      // marcador sale YA y la primera lectura en vivo lo afina. Antes el
      // marcador no aparecía hasta la primera lectura y parecía colgado.
      try {
        const srcIni = map.getSource('puntos-manuales');
        const datosIni = srcIni && (srcIni._data || (srcIni.serialize && srcIni.serialize().data));
        const featIni = datosIni && datosIni.features && datosIni.features.find((f) => f && f.geometry && f.geometry.type === 'Point');
        if (featIni) {
          const lonIni = featIni.geometry.coordinates[0], latIni = featIni.geometry.coordinates[1];
          ultimaCamaraCaminata = [lonIni, latIni];
        }
      } catch (e) { }
      // Zoom automático estilo Google Maps (nov-2026): al arrancar la caminata
      // pedimos YA una lectura GPS y volamos la cámara hasta tu punto con un
      // zoom peatonal (17.5 ≈ calle a escala de persona). Antes la cámara se
      // quedaba donde estaba y parecía que «no hacía nada» hasta caminar 12 m.
      let primeraLecturaCaminata = true;
      try {
        navigator.geolocation.getCurrentPosition(
          (pos0) => {
            if (watchId == null) return; // la caminata se detuvo mientras esperábamos
            map.flyTo({ center: [pos0.coords.longitude, pos0.coords.latitude], zoom: 17.5, duration: 900, essential: true });
            ultimaCamaraCaminata = [pos0.coords.longitude, pos0.coords.latitude];
          },
          () => { /* sin posición inicial: la primera lectura del watchPosition llevará la cámara */ },
          { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
        );
      } catch (e) { }
      watchId = navigator.geolocation.watchPosition(
        (pos) => {
          // Debounce GPS (sep-2026, ADITIVO): máximo 1 lectura procesada
          // por segundo. Algunos móviles disparan watchPosition en ráfagas
          // de varias lecturas seguidas; las extra no aportaban nada (la
          // cámara y las sombras ya van con su propio throttle) y cada una
          // despertaba el hilo principal.
          const ahoraGpsMs = Date.now();
          if (ahoraGpsMs - ultimaLecturaGpsMs < 1000) return;
          ultimaLecturaGpsMs = ahoraGpsMs;
          const lat = pos.coords.latitude, lon = pos.coords.longitude;
          const dxManolit = typeof manolitPuente.ultimoLonCaminata === 'number'
            ? (lon - manolitPuente.ultimoLonCaminata) * 100000
            : 0;
          manolitPuente.ultimoLonCaminata = lon;
          manolitPuente.asegurar([lon, lat]).update([lon, lat], dxManolit);
          const ahoraCaminata = Date.now();
          const movidoSuficiente = !ultimaCamaraCaminata
            || turf.distance(turf.point([ultimaCamaraCaminata[0], ultimaCamaraCaminata[1]]), turf.point([lon, lat]), { units: 'meters' }) > 12;
          if (movidoSuficiente) {
            ultimaCamaraCaminata = [lon, lat];
            // Primera lectura en vivo: zoom peatonal garantizado (nov-2026),
            // como Google Maps al empezar a navegar. Después solo centrado.
            if (primeraLecturaCaminata) {
              primeraLecturaCaminata = false;
              map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 17), duration: 800, essential: true });
            } else {
              map.easeTo({ center: [lon, lat], duration: 600 });
            }
          }
          puntoReferenciaSol = { lat, lon };
          if (window.ManolitA11y) window.ManolitA11y.avanzar(lat, lon); // anuncia el siguiente paso si ya toca
          pintarTramoRecorrido(lat, lon); // el trozo ya andado pasa a gris, a lo Google Maps
          if (ahoraCaminata - ultimaSincroCaminataMs > 8000) {
            ultimaSincroCaminataMs = ahoraCaminata;
            if (rutaActual) actualizarTramosSombraRuta();
            sincronizarArboles();
          }
        },
        () => mostrarEstado(t('locationDenied', 'No se ha podido obtener tu ubicación (¿has denegado el permiso?).'), 'error'),
        // Batería vs. fiabilidad (dic-2026, CORREGIDO): con
        // enableHighAccuracy:false (solo red/wifi) la posición en muchos
        // móviles no se refresca mientras andas: la flecha se quedaba
        // clavada en el punto de salida y parecía que el GPS «se atascaba».
        // La caminata es la única parte donde la ubicación en vivo es
        // imprescindible, así que aquí manda el GPS real. El filtro de
        // >12 m para mover la cámara y el debounce de 1 lectura/s siguen
        // absorbiendo el tembleque sin calentar el móvil.
        { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
      );
    });

    /* ---- Paseo virtual 3D: cámara libre, sin GPS real ----
       Arreglado: se guarda el estado del mapa antes de entrar y se
       restaura tal cual al salir; la cámara libre y la caminata GPS
       se excluyen mutuamente; y las sombras/edificios se refrescan
       según la posición del jugador mientras camina. */
    function entrarPaseoVirtual() {
      if (paseoActivo) return;
      if (watchId != null) detenerCaminata(); // no convivir con la caminata GPS real
      try { dormirGPS(); } catch (e) { } // el paseo es cámara libre: el seguimiento también cede
      try { fijarEstadoUbicacion(0, { silencioso: true }); } catch (e) { } // el paseo manda en la cámara: suelta seguimiento y brújula

      // Guardamos el estado real del mapa para poder volver a él tal cual al salir
      paseoEstadoPrevio = {
        center: map.getCenter(),
        zoom: map.getZoom(),
        pitch: map.getPitch(),
        bearing: map.getBearing(),
        maxPitch: map.getMaxPitch(),
      };

      const centro = map.getCenter();
      paseoOrigenMercator = maplibregl.MercatorCoordinate.fromLngLat(centro);
      paseoMetrosAU = paseoOrigenMercator.meterInMercatorCoordinateUnits();

      paseoJugador.x = 0;
      paseoJugador.y = 0;
      paseoJugador.bearing = map.getBearing() || 0;
      // Mirada vertical LIBRE (sep-2026): el pitch ya no
      // está clavado, arrastra el dedo arriba/abajo para mirar al cielo
      // o a tus pies. 85° es el máximo físico de MapLibre; sin ese tope
      // la proyección se rompe. Los edificios ya no se cortan a media
      // fachada al acercarte.
      paseoJugador.pitch = CONFIG.paseoPitchInicial;
      paseoVelocidadSuavizada = 0;
      paseoGiroSuavizado = 0;

      map.dragPan.disable();
      map.scrollZoom.disable();
      map.dragRotate.disable();
      map.touchZoomRotate.disable();
      map.doubleClickZoom.disable();
      map.keyboard.disable();

      map.setMaxPitch(CONFIG.paseoMaxPitch);
      paseoActivo = true;
      paseoUltimoFrame = performance.now();
      paseoUltimaSincroMs = 0; // fuerza una sincronización de sombras nada más entrar

      asegurarActivacionSolar();
      map.getSource('sombras-halo')?.setData(turf.featureCollection([])); // el halo es caro; se omite durante el paseo

      if (btnPaseo) {
        btnPaseo.classList.add('rs-activo');
        btnPaseo.textContent = t('virtualWalkStop', 'Salir del paseo');
      }
      mostrarEstado(t('virtualWalkHint', 'Arrastra para mirar • Joystick para moverte • Esc para salir'));

      const joy = document.getElementById('rsJoystick');
      // Joystick visible SIEMPRE en el paseo (sep-2026):
      // antes solo salía en pantallas táctiles y en un ordenador no había
      // forma de caminar sin adivinar las teclas. Con ratón también se
      // arrastra el joystick, así el movimiento es libre para todos.
      if (joy) joy.classList.add('rs-visible');

      paseoRafId = requestAnimationFrame(loopPaseo);
    }

    function detenerPaseoVirtual() {
      if (!paseoActivo) return;
      paseoActivo = false;
      if (paseoRafId) cancelAnimationFrame(paseoRafId);
      paseoRafId = null;

      map.dragPan.enable();
      map.scrollZoom.enable();
      map.dragRotate.enable();
      map.touchZoomRotate.enable();
      map.doubleClickZoom.enable();
      map.keyboard.enable();

      // Devolvemos el mapa exactamente a como estaba antes de entrar
      // (si no, se queda "roto": cámara libre pegada al suelo, sin salir de FreeCameraOptions)
      if (paseoEstadoPrevio) {
        map.setMaxPitch(paseoEstadoPrevio.maxPitch);
        map.jumpTo({
          center: paseoEstadoPrevio.center,
          zoom: paseoEstadoPrevio.zoom,
          pitch: paseoEstadoPrevio.pitch,
          bearing: paseoEstadoPrevio.bearing,
        });
        puntoReferenciaSol = { lat: paseoEstadoPrevio.center.lat, lon: paseoEstadoPrevio.center.lng };
        paseoEstadoPrevio = null;
      } else {
        map.setMaxPitch(85); // el tope de la casa desde sep-2026 (mirar arriba sin corte)
      }

      btnPaseo.classList.remove('rs-activo');
      btnPaseo.textContent = t('virtualWalkStart', 'Paseo virtual 3D');
      mostrarEstado('');

      const joy = document.getElementById('rsJoystick');
      if (joy) { joy.style.display = 'none'; joy.classList.remove('rs-visible'); }
      paseoJoystick.active = false;

      actualizarCacheEdificios();
      if (document.getElementById('rsToggleSombras')?.checked) recalcularSombrasVisibles();
      sincronizarArboles();
    }

    function paseoToLngLat(x, y) {
      return new maplibregl.MercatorCoordinate(
        paseoOrigenMercator.x + x * paseoMetrosAU,
        paseoOrigenMercator.y + y * paseoMetrosAU,
        0
      ).toLngLat();
    }

    function actualizarCamaraPaseo(eye) {
      // Cámara de peatón con la API ESTÁNDAR de MapLibre (sep-2026, arreglo
      // gordo): getFreeCameraOptions/setFreeCameraOptions ya no existen en
      // MapLibre GL JS 4.x (se retiraron de la librería) y el paseo entraba
      // y salía al instante con un aviso. Ahora la vista de primera persona
      // se consigue con centro unos metros por delante del jugador, zoom de
      // calle, el pitch vivo y su bearing. Mismo resultado visual y funciona
      // en cualquier versión de MapLibre.
      const pitchVivo = typeof paseoJugador.pitch === 'number' ? paseoJugador.pitch : CONFIG.paseoPitchInicial;
      const rad = paseoJugador.bearing * Math.PI / 180;
      const adelante = paseoToLngLat(
        paseoJugador.x + Math.sin(rad) * CONFIG.paseoLookAheadM,
        paseoJugador.y - Math.cos(rad) * CONFIG.paseoLookAheadM
      );
      map.jumpTo({
        center: adelante,
        zoom: CONFIG.paseoZoomCalle,
        pitch: pitchVivo,
        bearing: paseoJugador.bearing,
      });
    }

    // Mientras caminas: refresca periódicamente qué edificios hay alrededor
    // y recalcula sus sombras con la posición virtual real del jugador
    // (antes esto solo pasaba con el evento 'moveend', que no salta en
    // modo cámara libre, así que las sombras se quedaban congeladas).
    function sincronizarSombrasPaseo(eye, now) {
      if (now - paseoUltimaSincroMs < CONFIG.paseoSincroMs) return;
      paseoUltimaSincroMs = now;
      puntoReferenciaSol = { lat: eye.lat, lon: eye.lng };
      actualizarCacheEdificios();
      if (document.getElementById('rsToggleSombras')?.checked) recalcularSombrasVisibles();
      if (rutaActual) actualizarTramosSombraRuta();
      pintarTramoRecorrido(eye.lat, eye.lng); // el gris también avanza en el paseo virtual
      sincronizarArboles();
    }

    function loopPaseo(now) {
      if (!paseoActivo) return;
      // Rendimiento (sep-2026, ADITIVO): tope de 30 fps en el paseo virtual.
      // Antes el bucle corría a 60 fps (cada frame del navegador) y cada frame
      // movía la cámara libre => MapLibre re-renderizaba TODO el mapa 60 veces
      // por segundo. Era la mayor fuente de calor del móvil. A 30 fps el paseo
      // se ve igual de fluido (el movimiento usa dt real, no frames) y la GPU
      // trabaja la mitad. Los frames "salteados" solo reprograman el rAF.
      if (now - paseoUltimoFrame < 33) {
        paseoRafId = requestAnimationFrame(loopPaseo);
        return;
      }
      const dt = Math.min(0.05, (now - paseoUltimoFrame) / 1000);
      paseoUltimoFrame = now;

      let avanceObjetivo = 0;
      let giroObjetivo = 0;

      if (keysDown.has('KeyW') || keysDown.has('ArrowUp')) avanceObjetivo += 1;
      if (keysDown.has('KeyS') || keysDown.has('ArrowDown')) avanceObjetivo -= 1;
      if (keysDown.has('KeyA') || keysDown.has('ArrowLeft')) giroObjetivo -= 1;
      if (keysDown.has('KeyD') || keysDown.has('ArrowRight')) giroObjetivo += 1;

      if (paseoJoystick.active) {
        avanceObjetivo = -paseoJoystick.dy;
        giroObjetivo = paseoJoystick.dx * 0.6;
      }

      // Suavizado tipo inercia para que el movimiento sea más "virtual" y menos brusco
      const suavizado = Math.min(1, CONFIG.paseoSuavizado + dt * 2);
      paseoGiroSuavizado += (giroObjetivo - paseoGiroSuavizado) * suavizado;
      paseoVelocidadSuavizada += (avanceObjetivo - paseoVelocidadSuavizada) * suavizado;

      if (Math.abs(paseoGiroSuavizado) > 0.01) {
        paseoJugador.bearing += paseoGiroSuavizado * 90 * dt;
      }

      if (Math.abs(paseoVelocidadSuavizada) > 0.01) {
        const step = paseoVelocidadSuavizada * CONFIG.paseoVelocidadMs * dt;
        const rad = paseoJugador.bearing * Math.PI / 180;
        // En proyecciones Mercator, -Y es el Norte absoluto
        paseoJugador.x += Math.sin(rad) * step;
        paseoJugador.y -= Math.cos(rad) * step;
      }

      const eye = paseoToLngLat(paseoJugador.x, paseoJugador.y);
      actualizarCamaraPaseo(eye);
      sincronizarSombrasPaseo(eye, now);

      paseoRafId = requestAnimationFrame(loopPaseo);
    }

    // Eventos globales de teclado para salir rápido
    addEventListener('keydown', (e) => {
      if (e.code === 'Escape' && paseoActivo) detenerPaseoVirtual();
    });

    btnPaseo.addEventListener('click', () => {
      if (paseoActivo) detenerPaseoVirtual();
      else entrarPaseoVirtual();
    });

    // Se exponen para poder usarlas desde fuera de esta función (reiniciarTodo, etc.)
    window.__rsDetenerPaseoVirtual = detenerPaseoVirtual;

    /* ---- Botones FIJOS de Árboles e Irradiación Solar ----
       Antes los creaban sus módulos (arboles-globales.js / irradiacion-solar.js)
       cuando conseguían cargar y encontrar este panel; si no, el botón no
       aparecía NUNCA (de ahí lo de "unas veces sale y otras no").
       Ahora los crea el propio mapa y son fijos: si el módulo aún no está,
       el primer clic lo carga y lo activa; si ya está, manda el módulo. */
    function cargarScriptLocal(src) {
      if (document.querySelector(`script[src="${src}"]`)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = reject;
        document.body.appendChild(s);
      });
    }
    function botonCapaFijo(id, texto, src) {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.textContent = texto;
      b.addEventListener('click', () => {
        if (b.dataset.listo === '1') return; // el módulo ya gestiona este botón
        if (b.dataset.cargando === '1') return;
        b.dataset.cargando = '1';
        b.dataset.autoActivar = '1';
        const textoPrev = b.textContent;
        b.textContent = '…';
        cargarScriptLocal(src).catch(() => {
          delete b.dataset.cargando;
          delete b.dataset.autoActivar;
          b.textContent = textoPrev;
          mostrarEstado(t('layerLoadError', 'No se ha podido cargar la capa. Inténtalo de nuevo.'), 'error');
        });
      });
      return b;
    }
    // Árboles: el módulo ya vive INTEGRADO al final de este mismo archivo,
    // así que el botón es un botón normal (lo "adopta" el módulo en cuanto
    // arranca). Nada de carga perezosa: cero puntos de fallo.
    let btnArboles = document.getElementById('rsBtnArboles');
    if (!btnArboles) {
      btnArboles = document.createElement('button');
      btnArboles.type = 'button';
      btnArboles.id = 'rsBtnArboles';
      btnArboles.textContent = t('treesBtn', 'Árboles');
    }
    // Irradiación Solar: sigue siendo un módulo aparte con carga perezosa.
    const btnIrradiacion = botonCapaFijo('rsBtnIrradiacion', t('irrLayerBtn', 'Irradiación Solar'), 'js/irradiacion-solar.js');

    // Botoncito "↻ Actualizar mapa" (sep-2026): fuerza la
    // descarga FRESCA de OpenStreetMap para la vista actual, lo que
    // acabáis de dibujar en OSM aparece al momento, sin esperar al
    // refresco automático de 12 h. El aviso de estado confirma el resultado.
    /* Botón mini "Act. mapa" (2026-09-12): FUERA del
       panel de botones, arriba a la derecha, muy pequeño. Y que actualice
       DE VERDAD, antes solo renovaba los árboles, pero las TESELAS del
       mapa base las sirve el Service Worker con cache-first y los cambios
       dibujados en OpenStreetMap nunca llegaban a verse. Ahora hace las
       tres cosas: (1) árboles frescos de Overpass (cabecera X-Arboles-
       Fresca, que además renueva la caché KV del Worker), (2) purga las
       cachés "manolito-*" (teselas incluidas) desde la propia página y
       (3) fuerza a MapLibre a recargar las fuentes de teselas visibles.
       Uso puntual, sin intervalos ni bucles nuevos: no calienta el móvil. */
    // CLS (2026-09-12): el botón NACE en el HTML (index.html, barra
    // superior) para que la página ya salga pintada con él, inyectarlo
    // tarde hacía crecer la barra y empujaba toda la página (CLS 0,53).
    // Aquí solo lo ADOPTAMOS; si una página no lo trae, se crea como antes.
    let btnActualizarOSM = document.getElementById('rsBtnActualizarOSM');
    const btnActYaExistia = !!btnActualizarOSM;
    if (!btnActualizarOSM) {
      btnActualizarOSM = document.createElement('button');
      btnActualizarOSM.type = 'button';
      btnActualizarOSM.id = 'rsBtnActualizarOSM';
      btnActualizarOSM.textContent = t('osmRefreshBtn', '↻ Act. mapa');
      btnActualizarOSM.setAttribute('data-i18n', 'osmRefreshBtn');
      btnActualizarOSM.setAttribute('data-i18n-aria-label', 'osmRefreshTitle');
    }
    btnActualizarOSM.title = t('osmRefreshTitle', 'Baja los datos nuevos de OpenStreetMap (árboles y puntos) para esta zona');
    if (!btnActualizarOSM.getAttribute('aria-label')) btnActualizarOSM.setAttribute('aria-label', btnActualizarOSM.title);
    btnActualizarOSM.addEventListener('click', async () => {
      if (btnActualizarOSM.disabled) return;
      btnActualizarOSM.disabled = true;
      const textoPrevio = btnActualizarOSM.textContent;
      btnActualizarOSM.textContent = t('osmRefreshing', 'Cargando…');
      btnActualizarOSM.classList.add('rs-cargando');
      try {
        // (1) Árboles frescos (bypass + renovación de la caché del Worker).
        // Si el módulo de árboles aún no ha terminado de iniciarse (clic
        // muy temprano), lo esperamos: antes se resolvía al instante y el
        // "✓ Actualizado" mentía, no se había consultado nada (QA, ronda CLS).
        let trabajoArboles = null;
        if (typeof window.manolitAireActualizarOSM === 'function') {
          trabajoArboles = window.manolitAireActualizarOSM();
        } else {
          const esperaModuloDesde = Date.now();
          while (typeof window.manolitAireActualizarOSM !== 'function' && Date.now() - esperaModuloDesde < 8000) {
            await new Promise((r) => setTimeout(r, 150));
          }
          trabajoArboles = (typeof window.manolitAireActualizarOSM === 'function')
            ? window.manolitAireActualizarOSM()
            : Promise.resolve();
        }
        // (2) Purga de cachés propias: sin esto las teselas viejas ganan
        try {
          if ('caches' in window) {
            const nombresCaches = await caches.keys();
            for (const nombreCache of nombresCaches) {
              if (nombreCache.indexOf('manolito-') === 0) {
                try { await caches.delete(nombreCache); } catch (e) { }
              }
            }
          }
        } catch (e) { /* sin Cache API: las teselas nuevas llegan al mover el mapa */ }
        // (3) Recarga de las fuentes de teselas ya cargadas en el estilo
        try {
          const estiloVivo = map.getStyle();
          if (estiloVivo && estiloVivo.sources) {
            for (const idFuente of Object.keys(estiloVivo.sources)) {
              const fuente = map.getSource(idFuente);
              if (!fuente) continue;
              try {
                if (fuente.tiles && typeof fuente.setTiles === 'function') fuente.setTiles(fuente.tiles);
                else if (fuente.url && typeof fuente.setUrl === 'function') fuente.setUrl(fuente.url);
              } catch (e) { }
            }
          }
        } catch (e) { }
        await trabajoArboles;
        btnActualizarOSM.textContent = t('osmRefreshed', '✓ Actualizado');
        mostrarEstado(t('osmRefreshed', 'Mapa y datos de OpenStreetMap actualizados en esta zona.'), 'ok');
      } catch (e) {
        btnActualizarOSM.textContent = t('osmBtnError', '✕ Error');
        mostrarEstado(t('osmRefreshError', 'No se ha podido actualizar ahora mismo. Inténtalo en un minuto.'), 'error');
      } finally {
        setTimeout(() => {
          btnActualizarOSM.textContent = textoPrevio;
          btnActualizarOSM.classList.remove('rs-cargando');
          btnActualizarOSM.disabled = false;
        }, 2600);
      }
    });
    // Si el botón venía en el HTML ya está en la barra superior; si lo
    // hemos creado nosotros, lo llevamos allí (o a flotante fijo sin topbar).
    if (!btnActYaExistia) {
      const destinoBtnAct = document.querySelector('.topbar-right') || document.querySelector('.topbar');
      if (destinoBtnAct) destinoBtnAct.appendChild(btnActualizarOSM);
      else document.body.appendChild(btnActualizarOSM);
    }

    // Botón ≡ para plegar/desplegar TODA la botonera: cuando el usuario
    // quiere el mapa completamente limpio (capturas, enseñar la sombra a
    // alguien, pantallas pequeñas) no hay nada tapando la vista.
    const btnPlegarControles = document.createElement('button');
    btnPlegarControles.type = 'button';
    btnPlegarControles.id = 'rsBtnPlegarControles';
    btnPlegarControles.textContent = '≡';
    btnPlegarControles.setAttribute('aria-label', t('mapButtonsToggle', 'Mostrar u ocultar los botones del mapa'));
    btnPlegarControles.setAttribute('aria-expanded', 'true');
    btnPlegarControles.addEventListener('click', () => {
      const plegado = panelMapa.classList.toggle('rs-plegado');
      btnPlegarControles.textContent = plegado ? '☰' : '≡';
      btnPlegarControles.setAttribute('aria-expanded', plegado ? 'false' : 'true');
    });

    // El botón de actualizar OSM ya NO va en el panel: vive fijo arriba a
    // la derecha, muy pequeño, para que la botonera quepa en una línea.
    // 01-oct-2026 (rediseño del mapa): Árboles e
    // Irradiación ya NO son acciones de la barra, son capas y viven en el
    // panel unificado (anclajes #rsMonteArboles / #rsMonteIrradiacion del
    // index). Mismo botón, mismo id, mismo handler: solo cambia el sitio.
    // Si una página no trae los anclajes, caen a la barra como antes.
    // La fila superior conserva solo los controles de mapa; compartir vive
    // en el cuadrado inferior derecho señalado junto a los controles.
    // (28-nov-2026) La barra de arriba DESAPARECE: sus acciones se integran
    // dentro del buscador blanco como una fila más, sin cápsula ni marcos.
    // «Iniciar caminata» NO se duplica: el buscador ya tiene su atajo junto
    // a Buscar (#rsBtnCaminarResumen); #rsBtnWalk se queda en el DOM oculto
    // porque ese atajo (y el GPS) lo pulsan por delegación. El ≡ de plegar
    // muere con la barra: ya no hay botonera flotante que plegar.
    panelMapa.append(
      btnUbicacion,
      btnCaminar,
      btnGuiaVoz,
      btnPaseo,
      btnReiniciar
    );
    actualizarBotonCompartirPunto();
    const monteArboles = document.getElementById('rsMonteArboles');
    const monteIrradiacion = document.getElementById('rsMonteIrradiacion');
    if (monteArboles) monteArboles.appendChild(btnArboles); else panelMapa.appendChild(btnArboles);
    if (monteIrradiacion) monteIrradiacion.appendChild(btnIrradiacion); else panelMapa.appendChild(btnIrradiacion);
    // (sep-2026) «Mi ubicación» sale de la barra de arriba:
    // el botón SIGUE en el DOM porque el mini-Manolit de la pila de cámara
    // (rsCamUbicacion) le delega su click, pero ya no ocupa hueco en el banner.
    btnUbicacion.style.display = 'none';
    btnCaminar.style.display = 'none';
    // La botonera se cuelga del buscador (una fila más de su rejilla). Si la
    // página no tuviera .rs-form, cae al mapa como antes: nada se rompe.
    const buscadorForm = document.querySelector('#main-content .rs-form');
    (buscadorForm || contenedorMapa).appendChild(panelMapa);
    contenedorMapa.appendChild(btnCompartirPunto);
    contenedorMapa.appendChild(panelCompartir);

    let pulsacionLargaTimer = null;
    let pulsacionLargaSuprimeClick = false;
    let pulsacionLargaInicio = null;
    let pulsacionLargaDisparada = false;

    function cancelarPulsacionLarga() {
      if (pulsacionLargaTimer) {
        clearTimeout(pulsacionLargaTimer);
        pulsacionLargaTimer = null;
      }
      pulsacionLargaInicio = null;
      pulsacionLargaDisparada = false;
    }

    map.on('click', (e) => {
      if (!(e && e.__pulsacionLarga)) return;
      pulsacionLargaSuprimeClick = true;
      const { lat, lng } = e.lngLat;
      if (marcadorOrigen) { marcadorOrigen.remove(); marcadorOrigen = null; }
      if (marcadorDestino) { marcadorDestino.remove(); marcadorDestino = null; }
      mascotaEnPuntoMarcado = true;
      ultimoDestinoMarcador = {
        lat,
        lon: lng,
        nombre: t('pointMap', 'Punto marcado en el mapa')
      };
      if (!esperandoSoloDestino && puntoOrigenPendiente) {
        ultimoDestinoMarcador.puntoPartida = {
          lat: Number(puntoOrigenPendiente.lat),
          lon: Number(puntoOrigenPendiente.lon),
          nombre: puntoOrigenPendiente.nombre || t('pointMap', 'Punto marcado en el mapa')
        };
        window.__manolitOrigenPuntoMarcado = { ...ultimoDestinoMarcador.puntoPartida };
      }
      actualizarBotonCompartirPunto();
      actualizarMascotaDestino(ultimoDestinoMarcador, true);
      manolitPuente.ocultarIndicadores();
      map.flyTo({
        center: [lng, lat],
        zoom: Math.min(17, Math.max(map.getZoom(), 16)),
        duration: 800
      });

      if (esperandoSoloDestino && origenParaAutoRuta) {
        const origenFijado = origenParaAutoRuta;
        const destinoFijado = { lat, lon: lng };
        destinoFijado.puntoPartida = { lat: origenFijado.lat, lon: origenFijado.lon, nombre: origenFijado.nombre || t('pointMap', 'Punto marcado en el mapa') };
        window.__manolitOrigenPuntoMarcado = { ...destinoFijado.puntoPartida };
        map.getSource('puntos-manuales')?.setData(turf.featureCollection([
          turf.point([origenFijado.lon, origenFijado.lat]),
          turf.point([lng, lat]),
        ]));
        inputDestino.value = textoCoordenadasPunto(lat, lng);
        // (28-nov-2026) Rama hoy inalcanzable (nadie pone esperandoSoloDestino
        // a true), pero si vuelve, tampoco calcula sola: manda el botón.
        mostrarEstado(t('pointsReadyCalc', 'Origen y destino marcados. Pulsa «Calcular ruta» cuando quieras trazar el camino.'), 'info');
        geocodificarInverso(lat, lng).then(() => { inputDestino.value = textoCoordenadasPunto(lat, lng); });
        return;
      }

      if (!puntoOrigenPendiente) {
        // Un solo punto marcado es el DESTINO: el camino sale de tu ubicación
        // (o del origen que ya tengas elegido en el campo). Solo se recuerda
        // como posible salida por si marcas un segundo punto distinto: en ese
        // caso, y solo en ese, se traza del primero al segundo.
        puntoOrigenPendiente = { lat, lon: lng };
        ultimoDestinoMarcador = { lat, lon: lng, nombre: t('pointMap', 'Punto marcado en el mapa') };
        window.__manolitOrigenPuntoMarcado = null;
        mascotaEnPuntoMarcado = true;
        actualizarBotonCompartirPunto();
        const puntosMarcados = [];
        if (origenParaAutoRuta && Number.isFinite(Number(origenParaAutoRuta.lat)) && Number.isFinite(Number(origenParaAutoRuta.lon))) {
          puntosMarcados.push(turf.point([Number(origenParaAutoRuta.lon), Number(origenParaAutoRuta.lat)]));
        }
        puntosMarcados.push(turf.point([lng, lat]));
        map.getSource('puntos-manuales')?.setData(turf.featureCollection(puntosMarcados));
        inputDestino.value = textoCoordenadasPunto(lat, lng);
        mostrarEstado('');
        return;
      }

      const origenFijado = puntoOrigenPendiente;
      const destinoFijado = { lat, lon: lng };
      destinoFijado.puntoPartida = { lat: origenFijado.lat, lon: origenFijado.lon, nombre: origenFijado.nombre || t('pointMap', 'Punto marcado en el mapa') };
      window.__manolitOrigenPuntoMarcado = { ...destinoFijado.puntoPartida };
      map.getSource('puntos-manuales')?.setData(turf.featureCollection([
        turf.point([origenFijado.lon, origenFijado.lat]),
        turf.point([lng, lat]),
      ]));
      // Dos puntos elegidos a mano: el primero pasa a ser el origen visible.
      inputOrigen.value = textoCoordenadasPunto(origenFijado.lat, origenFijado.lon);
      seleccionPorInput.set(inputOrigen, {
        lat: Number(origenFijado.lat),
        lon: Number(origenFijado.lon),
        nombre: origenFijado.nombre || t('pointMap', 'Punto marcado en el mapa'),
        texto: inputOrigen.value
      });
      inputDestino.value = textoCoordenadasPunto(lat, lng);
      // (28-nov-2026) YA NO se calcula solo: la persona decide cuándo trazar
      // el camino. El botón «Calcular ruta» (rsBtnIrAlPunto, ya visible por
      // actualizarBotonCompartirPunto) hace el cálculo bajo demanda; así, si
      // te equivocas de punto, lo quitas o lo mueves sin que nada choque.
      mostrarEstado(t('pointsReadyCalc', 'Origen y destino marcados. Pulsa «Calcular ruta» cuando quieras trazar el camino.'), 'info');
      geocodificarInverso(origenFijado.lat, origenFijado.lon).then(() => {
        inputOrigen.value = textoCoordenadasPunto(origenFijado.lat, origenFijado.lon);
      });
      geocodificarInverso(lat, lng).then(() => {
        inputDestino.value = textoCoordenadasPunto(lat, lng);
      });
    });

    // Atajo tipo Google Maps: mantener pulsado sobre el mapa marca el punto.
    // El clic corto no cambia.
    const lienzoMapa = map.getCanvas();
    if (lienzoMapa && !lienzoMapa.dataset.pulsacionLargaMapa) {
      lienzoMapa.dataset.pulsacionLargaMapa = '1';
      lienzoMapa.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0) return;
        const rect = lienzoMapa.getBoundingClientRect();
        const x = event.clientX;
        const y = event.clientY;
        const punteroId = event.pointerId;
        pulsacionLargaInicio = { x, y, punteroId };
        pulsacionLargaDisparada = false;
        pulsacionLargaTimer = window.setTimeout(() => {
          if (!pulsacionLargaInicio || pulsacionLargaInicio.punteroId !== punteroId) return;
          pulsacionLargaDisparada = true;
          pulsacionLargaSuprimeClick = true;
          puntoFijadoPorPulsacionLarga = true;
          const punto = map.unproject([
            x - rect.left,
            y - rect.top,
          ]);
              mascotaEnPuntoMarcado = true;
          ultimoDestinoMarcador = {
            lat: punto.lat,
            lon: punto.lng,
            nombre: t('pointMap', 'Punto marcado en el mapa')
          };
          actualizarBotonCompartirPunto();
          actualizarMascotaDestino(ultimoDestinoMarcador, true);
          map.flyTo({
            center: [punto.lng, punto.lat],
            zoom: Math.min(17, Math.max(map.getZoom(), 16)),
            duration: 800
          });
          // originalEvent mínimo: MapLibre lo lee en su manejador interno de
          // clic de marcadores (marker.ts _onMapClick) y sin él lanza
          // «Cannot read properties of undefined (reading 'target')».
          map.fire('click', { lngLat: punto, originalEvent: { target: lienzoMapa }, __pulsacionLarga: true });
        }, 1000);
      }, { passive: true });
      lienzoMapa.addEventListener('pointermove', (event) => {
        if (!pulsacionLargaInicio || (event.pointerId !== undefined && event.pointerId !== pulsacionLargaInicio.punteroId)) return;
        // El tacto puede desplazarse unos píxeles sin intención de arrastrar;
        // toleramos más movimiento en pantallas táctiles que con ratón.
        const tolerancia = event.pointerType === 'touch' ? 24 : 12;
        const dx = event.clientX - pulsacionLargaInicio.x;
        const dy = event.clientY - pulsacionLargaInicio.y;
        if (Math.hypot(dx, dy) > tolerancia) cancelarPulsacionLarga();
      }, { passive: true });
      lienzoMapa.addEventListener('pointerup', () => {
        if (!pulsacionLargaDisparada) cancelarPulsacionLarga();
        else {
          pulsacionLargaInicio = null;
          pulsacionLargaDisparada = false;
        }
      }, { passive: true });
      lienzoMapa.addEventListener('pointercancel', cancelarPulsacionLarga, { passive: true });
      lienzoMapa.addEventListener('pointerleave', (event) => {
        if (event.buttons) return;
        cancelarPulsacionLarga();
      }, { passive: true });
    }
  }

  /* =================== AÑADIDO: panel de edificio (altura/ocultar) ===================
     100% aditivo: no toca nada existente. Solo actúa si el edificio clicado
     tiene dato OSM de altura (properties.height o properties.levels). El
     cambio es visual y temporal (feature-state, se pierde al recargar). */
  (function panelEdificioOSM() {
    let panelEd = null;          // div flotante
    let objetivoEd = null;       // { id, source, sourceLayer } del feature
    let lngLatEd = null;         // para reubicar el panel al mover el mapa
    let alturaOriginalEd = 0;
    let edificiosModificados = 0; // para re-aplicar el paint tras recargar estilo

    // Extiende el paint de la capa de edificios EN COLA del feature-state:
    // si no hay feature-state puesto, el coalesce/case devuelve exactamente
    // lo de antes (mismo color, misma altura, misma opacidad).
    function extenderPaintEdificios() {
      const idCapa = CONFIG.edificiosLayerId;
      if (!idCapa || !map.getLayer(idCapa)) return;
      try {
        const alturaActual = map.getPaintProperty(idCapa, 'fill-extrusion-height');
        if (!alturaActual || JSON.stringify(alturaActual).indexOf('feature-state') !== -1) return;
        map.setPaintProperty(idCapa, 'fill-extrusion-height',
          ['coalesce', ['feature-state', 'alturaOverride'], alturaActual]);
        const opacidadActual = map.getPaintProperty(idCapa, 'fill-extrusion-opacity');
        if (opacidadActual != null && JSON.stringify(opacidadActual).indexOf('feature-state') === -1) {
          map.setPaintProperty(idCapa, 'fill-extrusion-opacity',
            ['case', ['boolean', ['feature-state', 'oculto'], false], 0, opacidadActual]);
        }
      } catch (e) { /* el estilo puede estar a medio cargar; se reintenta luego */ }
    }

    // Tras un cambio de tema/estilo el paint vuelve al del estilo base:
    // si había edificios modificados, se vuelve a extender el paint.
    map.on('styledata', () => {
      if (edificiosModificados > 0) extenderPaintEdificios();
    });

    function cerrarPanelEd() {
      if (panelEd) { panelEd.remove(); panelEd = null; }
      objetivoEd = null;
      lngLatEd = null;
    }

    function reubicarPanelEd() {
      if (!panelEd || !lngLatEd) return;
      try {
        const p = map.project(lngLatEd);
        const caja = contenedorMapa.getBoundingClientRect();
        panelEd.style.left = Math.min(Math.max(8, p.x - 90), caja.width - 200) + 'px';
        panelEd.style.top = Math.max(8, p.y - 130) + 'px';
      } catch (e) { /* el mapa aún no proyecta: se queda donde estaba */ }
    }
    map.on('move', reubicarPanelEd);

    function abrirPanelEd(feature, puntoClick) {
      const p = feature.properties || {};
      // REGLA: solo si hay dato OSM de altura (height o levels).
      const tieneHeight = p.height != null && isFinite(Number(p.height));
      const tieneLevels = p.levels != null && isFinite(Number(p.levels));
      if (!tieneHeight && !tieneLevels) return;
      if (feature.id == null || !feature.source) return; // feature-state necesita id
      alturaOriginalEd = Math.round(
        Number(p.height ?? (tieneLevels ? Number(p.levels) * 3 : p.render_height)) || 0);

      objetivoEd = { id: feature.id, source: feature.source, sourceLayer: feature.sourceLayer };
      lngLatEd = puntoClick;
      extenderPaintEdificios();
      cerrarPanelEdPrevioYRecrear();
    }

    function cerrarPanelEdPrevioYRecrear() {
      if (panelEd) panelEd.remove();
      panelEd = document.createElement('div');
      panelEd.id = 'rsPanelEdificio';
      panelEd.setAttribute('role', 'dialog');
      panelEd.setAttribute('aria-label', t('buildingPanel', 'Edificio'));
      panelEd.style.cssText = 'position:absolute;z-index:30;width:180px;' +
        'background:rgba(15,23,42,.96);border:1px solid rgba(255,107,26,.5);' +
        'border-radius:12px;padding:10px;display:flex;flex-direction:column;gap:8px;' +
        'box-shadow:0 6px 18px rgba(0,0,0,.4);color:#e8eef4;' +
        'font:500 12px/1.4 system-ui,sans-serif;';

      const filaAltura = document.createElement('label');
      filaAltura.style.cssText = 'display:flex;align-items:center;gap:6px;';
      const txtAltura = document.createElement('span');
      txtAltura.textContent = t('buildingHeight', 'Altura (m)');
      const inputAltura = document.createElement('input');
      inputAltura.type = 'number';
      inputAltura.min = '1';
      inputAltura.step = '1';
      inputAltura.value = String(alturaOriginalEd || '');
      inputAltura.setAttribute('aria-label', t('buildingHeight', 'Altura (m)'));
      inputAltura.style.cssText = 'width:64px;background:#0b1220;color:#e8eef4;' +
        'border:1px solid rgba(255,107,26,.5);border-radius:8px;padding:4px 6px;' +
        'font:inherit;';
      filaAltura.append(txtAltura, inputAltura);

      const filaBotonesEd = document.createElement('div');
      filaBotonesEd.style.cssText = 'display:flex;gap:6px;';
      const mkBoton = (texto, alPulsar) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = texto;
        b.style.cssText = 'flex:1;background:rgba(255,107,26,.14);color:#ffb27a;' +
          'border:1px solid rgba(255,107,26,.5);border-radius:8px;padding:5px 4px;' +
          'font:inherit;cursor:pointer;';
        b.addEventListener('click', alPulsar);
        return b;
      };
      const btnOcultar = mkBoton(t('buildingHide', '👁 Ocultar'), () => {
        if (!objetivoEd) return;
        try { map.setFeatureState(objetivoEd, { oculto: true }); edificiosModificados++; } catch (e) { }
      });
      const btnRestaurar = mkBoton(t('buildingRestore', '↩ Restaurar'), () => {
        if (!objetivoEd) return;
        try { map.removeFeatureState(objetivoEd); edificiosModificados = Math.max(0, edificiosModificados - 1); } catch (e) { }
        inputAltura.value = String(alturaOriginalEd || '');
      });
      const btnCerrar = mkBoton('✕', cerrarPanelEd);
      btnCerrar.style.flex = '0 0 32px';
      filaBotonesEd.append(btnOcultar, btnRestaurar, btnCerrar);

      inputAltura.addEventListener('change', () => {
        if (!objetivoEd) return;
        const v = Number(inputAltura.value);
        if (!isFinite(v) || v <= 0) { inputAltura.value = String(alturaOriginalEd || ''); return; }
        try { map.setFeatureState(objetivoEd, { alturaOverride: v }); edificiosModificados++; } catch (e) { }
      });

      panelEd.append(filaAltura, filaBotonesEd);
      contenedorMapa.appendChild(panelEd);
      reubicarPanelEd();
    }

    // Clic en un edificio con dato OSM de altura → panel. Sin dato → nada.
    // Los clics sintéticos de pulsación larga (sin e.point real) se ignoran.
    map.on('click', (e) => {
      if (!e || e.__pulsacionLarga || !e.point) return;
      const idCapa = CONFIG.edificiosLayerId;
      if (!idCapa || !map.getLayer(idCapa)) return;
      let feats = [];
      try {
        feats = map.queryRenderedFeatures(e.point, { layers: [idCapa] });
      } catch (err) { return; }
      const conAltura = (feats || []).find((f) => {
        const p = f.properties || {};
        return (p.height != null && isFinite(Number(p.height))) ||
               (p.levels != null && isFinite(Number(p.levels)));
      });
      if (!conAltura) { cerrarPanelEd(); return; }
      abrirPanelEd(conAltura, e.lngLat);
    });
  })();

  function inyectarControlesTiempo() {
    if (document.getElementById('rsTimeControls')) return;
    inyectarEstilosPanel();

    const panel = document.createElement('div');
    panel.id = 'rsTimeControls';

    const cabecera = document.createElement('div');
    cabecera.className = 'rs-cabecera';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'rs-eyebrow';
    eyebrow.id = 'rsEyebrowSol';
    eyebrow.textContent = t('sunPosition', 'Posición solar');

    const tabs = document.createElement('div');
    tabs.className = 'rs-solar-tabs';
    tabs.setAttribute('role', 'group');
    tabs.setAttribute('aria-label', t('timePresets', 'Preajustes de hora'));

    const btnPlegar = document.createElement('button');
    btnPlegar.id = 'rsPlegarBtn';
    btnPlegar.type = 'button';
    btnPlegar.setAttribute('aria-label', t('sunPanelToggle', 'Mostrar u ocultar el panel de posición solar'));
    btnPlegar.setAttribute('aria-expanded', 'true');
    btnPlegar.innerHTML = '<svg width="11" height="7" viewBox="0 0 11 7"><path d="M1 1l4.5 4.5L10 1" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    btnPlegar.addEventListener('click', async () => {
      const estabaCerrado = panel.classList.contains('rs-cerrado');
      panel.classList.toggle('rs-cerrado');
      btnPlegar.setAttribute('aria-expanded', estabaCerrado ? 'true' : 'false');
      if (estabaCerrado) {
        asegurarActivacionSolar();
        await recalcularSombrasVisibles();
        actualizarIluminacionSolar();
        await actualizarTramosSombraRuta();
        sincronizarArboles();
      }
    });

    cabecera.append(tabs, btnPlegar);

    const cuerpo = document.createElement('div');
    cuerpo.className = 'rs-cuerpo';

    const filaEtiqueta = document.createElement('div');
    filaEtiqueta.className = 'rs-fila';
    filaEtiqueta.style.justifyContent = 'space-between';
    etiquetaTiempo = document.createElement('span');
    etiquetaTiempo.id = 'rsTimeLabel';
    const badgeDorada = document.createElement('span');
    badgeDorada.id = 'rsGoldenBadge';
    badgeDorada.style.visibility = 'hidden';
    badgeDorada.textContent = t('goldenHour', 'Hora dorada');
    filaEtiqueta.append(etiquetaTiempo, badgeDorada);

    sliderTiempo = document.createElement('input');
    sliderTiempo.type = 'range';
    // Timeline visual compacta del adjunto; el input mantiene la logica actual.
    const timeline = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    timeline.id = 'rsSolarTimeline';
    timeline.setAttribute('viewBox', '0 0 340 116');
    timeline.setAttribute('role', 'slider');
    timeline.setAttribute('tabindex', '0');
    timeline.innerHTML = '<defs><linearGradient id="rsSolarGradient" x1="20" y1="0" x2="320" y2="0"><stop offset="0" stop-color="#00f3ff"/><stop offset=".333" stop-color="#3b82f6"/><stop offset=".667" stop-color="#a78bfa"/><stop offset="1" stop-color="#f472b6"/></linearGradient></defs><path d="M20 88H320" class="rs-solar-track"/><path d="M20 88H320" class="rs-solar-gradient"/><g class="rs-solar-ticks"><path d="M20 88v7M57.5 88v3.5M95 88v3.5M132.5 88v7M170 88v3.5M207.5 88v3.5M245 88v7M282.5 88v3.5M320 88v7"/><text x="20" y="108">0</text><text x="132.5" y="108">9</text><text x="170" y="108">12</text><text x="245" y="108">18</text><text x="320" y="108">24</text></g><g id="rsSolarMarker"><text x="20" y="7">--:--</text><g transform="translate(-6 0) scale(.26)"><path d="M 100,30 C 30,110 30,210 100,290 C 170,210 170,110 100,30 Z" fill="rgba(8,12,20,0.92)" stroke="#ff2a4b" stroke-width="6" stroke-linejoin="round"/><circle cx="100" cy="150" r="45" fill="none" stroke="#ffcc00" stroke-width="5"/><path d="M 100,146 C 75,121 75,171 100,146 C 125,121 125,171 100,146 Z" fill="none" stroke="#ff2a4b" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/><path d="M 60,165 Q 80,155 100,165 T 140,165" fill="none" stroke="#00e5ff" stroke-width="5" stroke-linecap="round"/><path d="M 65,175 Q 82.5,167 100,175 T 135,175" fill="none" stroke="#00e5ff" stroke-width="4" stroke-linecap="round"/></g></g>';
    function fijarHoraDesdeTimeline(evento) {
      const rect = timeline.getBoundingClientRect();
      const proporcion = Math.max(0, Math.min(1, (evento.clientX - rect.left) / rect.width));
      sliderTiempo.value = String(Math.round((proporcion * 1439) / 5) * 5);
      sliderTiempo.dispatchEvent(new Event('input', { bubbles: true }));
    }
    timeline.addEventListener('pointerdown', evento => { timeline.setPointerCapture?.(evento.pointerId); fijarHoraDesdeTimeline(evento); });
    timeline.addEventListener('pointermove', evento => { if (evento.buttons) fijarHoraDesdeTimeline(evento); });
    timeline.addEventListener('keydown', evento => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(evento.key)) return;
      evento.preventDefault();
      const actual = Number(sliderTiempo.value) || 0;
      const siguiente = evento.key === 'Home' ? 0 : evento.key === 'End' ? 1435 : actual + (evento.key === 'ArrowRight' ? 5 : -5);
      sliderTiempo.value = String(Math.max(0, Math.min(1435, siguiente)));
      sliderTiempo.dispatchEvent(new Event('input', { bubbles: true }));
    });
    sliderTiempo.id = 'rsTimeSlider';
    sliderTiempo.min = '0';
    sliderTiempo.max = '1439';
    sliderTiempo.step = '5';
    sliderTiempo.value = String(minutosDesdeFecha(new Date()));
    sliderTiempo.setAttribute('aria-label', t('timeSlider', 'Hora del día'));

    // Región aria-live separada para anunciar la hora mientras se arrastra
    // el slider, con debounce de ~400 ms para no saturar al lector de
    // pantalla (solo anuncia cuando el usuario se detiene un momento).
    anunciadorHora = document.createElement('div');
    anunciadorHora.id = 'rsTimeAnnouncer';
    anunciadorHora.className = 'visually-hidden';
    anunciadorHora.setAttribute('aria-live', 'polite');
    anunciadorHora.setAttribute('aria-atomic', 'true');

    sliderTiempo.addEventListener('input', () => {
      modoManual = true;
      // AÑADIDO: si el usuario eligió fecha en el date-input, esa fecha manda
      // en vez de «hoy». Con fechaManualFija === null es EXACTAMENTE lo de antes.
      fechaBaseManual = esFechaSolsticioActiva ? fechaBaseManual
        : (fechaManualFija ? new Date(fechaManualFija) : new Date());
      // Debounce de 250 ms: arrastrar el slider NO recalcula la geometría 3D
      // en cada evento; solo al detenerse un momento (ahorro enorme de CPU).
      clearTimeout(temporizadorSlider);
      temporizadorSlider = setTimeout(() => aplicarCambioDeHora(esFechaSolsticioActiva), 250);
      actualizarEtiquetaTiempo(esFechaSolsticioActiva);
    });

    // (esFechaSolsticioActiva vive a nivel de módulo, junto a fechaBaseManual;
    // los handlers de aquí abajo la usan igual que antes.)

    // AÑADIDO (función «cambiar fecha»): <input type="date"> conectado a la
    // MISMA lógica que el slider (mismo fechaBaseManual + aplicarCambioDeHora).
    const filaFecha = document.createElement('div');
    filaFecha.className = 'rs-fila';
    filaFecha.style.justifyContent = 'space-between';
    const etiquetaFecha = document.createElement('span');
    etiquetaFecha.textContent = t('dateLabel', 'Fecha');
    etiquetaFecha.style.cssText = 'font-size:inherit;color:inherit;';
    const inputFecha = document.createElement('input');
    inputFecha.type = 'date';
    inputFecha.id = 'rsFechaInput';
    inputFecha.value = isoDeFecha(new Date());
    inputFecha.setAttribute('aria-label', t('dateLabel', 'Fecha'));
    inputFecha.style.cssText = 'background:rgba(251,250,247,.9);color:#1b2a33;' +
      'border:1px solid rgba(255,107,26,.4);border-radius:8px;padding:3px 6px;' +
      'font:inherit;font-size:inherit;';
    inputFecha.addEventListener('change', () => {
      const partes = String(inputFecha.value || '').split('-').map(Number);
      if (partes.length !== 3 || partes.some((n) => !isFinite(n))) return;
      // Mediodía local para evitar sustos de zona horaria al mezclar con la hora.
      fechaManualFija = new Date(partes[0], partes[1] - 1, partes[2], 12, 0, 0);
      modoManual = true;
      esFechaSolsticioActiva = false;
      fechaBaseManual = new Date(fechaManualFija);
      aplicarCambioDeHora(false);
      actualizarEtiquetaTiempo(false);
    });
    filaFecha.append(etiquetaFecha, inputFecha);

    const divisor = document.createElement('div');
    divisor.className = 'rs-divisor';

    const filaBotones = document.createElement('div');
    filaBotones.className = 'rs-botones';

    function crearBoton(texto, id) {
      const b = document.createElement('button');
      b.type = 'button';
      if (id) b.id = id;
      b.textContent = texto;
      return b;
    }

    const btnAhora = crearBoton(t('now', 'Ahora'), 'rsBtnAhora');
    const btnMediodia = crearBoton('12:00', 'rsBtnMediodia');
    const btnTarde = crearBoton('17:00', 'rsBtnTarde');
    const btnVerano = crearBoton(t('btnSummer', 'Verano'), 'rsBtnVerano');
    const btnInvierno = crearBoton(t('btnWinter', 'Invierno'), 'rsBtnInvierno');
    const btnCapturar = crearBoton(t('captureView', 'Capturar vista'), 'rsBtnCapturar');
    const btnInformeClima = crearBoton('Informe Clima 2050', 'rsBtnInformeClima2050');
    btnMediodia.setAttribute('aria-label', '12:00');
    btnTarde.setAttribute('aria-label', '17:00');
    btnCapturar.className = 'rs-btn-capturar';
    btnInformeClima.className = 'rs-btn-informe-clima2050';
    btnInformeClima.hidden = true;
    btnInformeClima.setAttribute('aria-label', 'Descargar informe PDF de Clima 2050');
    btnInformeClima.addEventListener('click', () => {
      if (typeof window.manolitAireClima2050DescargarInforme === 'function') {
        window.manolitAireClima2050DescargarInforme();
      } else {
        mostrarEstado('El informe de Clima 2050 todavía se está cargando. Inténtalo de nuevo en un momento.', 'error');
      }
    });
    const toggleClima2050 = document.getElementById('toggle-climate-layer');
    if (toggleClima2050) {
      btnInformeClima.hidden = !toggleClima2050.checked;
      toggleClima2050.addEventListener('change', () => {
        btnInformeClima.hidden = !toggleClima2050.checked;
      });
    } else {
      btnInformeClima.hidden = true;
    }

    btnAhora.addEventListener('click', () => {
      modoManual = false;
      esFechaSolsticioActiva = false;
      fechaBaseManual = new Date();
      // AÑADIDO: «Ahora» también suelta la fecha elegida a mano.
      fechaManualFija = null;
      if (inputFecha) inputFecha.value = isoDeFecha(new Date());
      sliderTiempo.value = String(minutosDesdeFecha(new Date()));
      aplicarCambioDeHora(false);
    });

    // Los accesos rápidos reutilizan el evento normal del slider; el cálculo
    // horario y el debounce existentes siguen siendo la única ruta de cambio.
    const fijarHoraRapida = minutos => {
      sliderTiempo.value = String(minutos);
      sliderTiempo.dispatchEvent(new Event('input', { bubbles: true }));
    };
    btnMediodia.addEventListener('click', () => fijarHoraRapida(720));
    btnTarde.addEventListener('click', () => fijarHoraRapida(1020));

    btnVerano.addEventListener('click', () => {
      modoManual = true;
      esFechaSolsticioActiva = 'verano';
      fechaBaseManual = fechaSolsticio('verano');
      // AÑADIDO: el preajuste de solsticio pisa la fecha manual.
      fechaManualFija = null;
      if (inputFecha) inputFecha.value = isoDeFecha(fechaBaseManual);
      sliderTiempo.value = '780';
      aplicarCambioDeHora('verano');
    });

    btnInvierno.addEventListener('click', () => {
      modoManual = true;
      esFechaSolsticioActiva = 'invierno';
      fechaBaseManual = fechaSolsticio('invierno');
      // AÑADIDO: el preajuste de solsticio pisa la fecha manual.
      fechaManualFija = null;
      if (inputFecha) inputFecha.value = isoDeFecha(fechaBaseManual);
      sliderTiempo.value = '780';
      aplicarCambioDeHora('invierno');
    });

    btnCapturar.addEventListener('click', capturarVista);

    btnAhora.className = 'rs-solar-tab';
    btnVerano.className = 'rs-solar-tab';
    btnInvierno.className = 'rs-solar-tab';
    tabs.append(btnInvierno, btnAhora, btnVerano);
    btnMediodia.hidden = true;
    btnTarde.hidden = true;
    filaBotones.append(btnMediodia, btnTarde, btnCapturar, btnInformeClima);
    // "Ahora / Verano / Invierno" forman un grupo lógico de preajustes;
    // display:contents mantiene el layout exacto sin cambiar el HTML visual.
    cuerpo.append(filaEtiqueta, filaFecha, sliderTiempo, timeline, divisor, filaBotones, anunciadorHora);
    panel.append(cabecera, cuerpo);
    contenedorMapa.appendChild(panel);

    asegurarActivacionSolar();
    actualizarEtiquetaTiempo(false);
  }

  /* ---------------- Capa de mapa oscura ---------------- */

  let mapaOscuro = false;
  function inyectarControlToggleMapaOscuro() {
    if (document.getElementById('rsMapStyleToggle')) return;
    const estilo = document.createElement('style');
    estilo.id = 'rsMapStyleToggleEstilos';
    estilo.textContent = `
      #rsMapStyleToggle{
        /* subido 60px para no tapar el botón de atribución de MapLibre
           (WCAG 2.5.8: los objetivos táctiles no pueden quedar parcialmente ocultos) */
        position:absolute; right:12px; bottom:72px; z-index:5;
      }
      #rsMapStyleToggle button{
        font-family:inherit; font-size:9.5px; letter-spacing:.04em; text-transform:uppercase;
        font-weight:700; padding:6px 11px; border-radius:999px;
        border:1px solid var(--line, rgba(14,59,71,0.14));
        background:var(--surface, rgba(251,250,247,0.92)); color:var(--sky-deep, #0E3B47);
        backdrop-filter:blur(6px); -webkit-backdrop-filter:blur(6px);
        cursor:pointer; box-shadow:0 3px 10px rgba(22,35,46,0.12); transition:background .15s,border-color .15s;
      }
      #rsMapStyleToggle button:hover{ background:var(--accent-soft, rgba(255,107,26,0.16)); border-color:var(--accent, #FF6B1A); }
      /* Modo oscuro independiente: el mapa y sus controles cambian solo
         cuando el usuario lo solicita desde el control integrado. */
      .rs-mapa-oscuro-activo #shadowRouteMap .maplibregl-canvas{
        filter: invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.92) saturate(0.85);
      }
    `;
    document.head.appendChild(estilo);

    const wrap = document.createElement('div');
    wrap.id = 'rsMapStyleToggle';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'rsBtnMapaOscuro';
    // 07-oct-2026 (): los mapas base dejan de ser
    // tarjetas dentro de una caja con acordeón y pasan a un CONTROL
    // SEGMENTADO plano de dos botones: [Mapa claro] [Mapa IGN]. Uno
    // activo en naranja, el otro en gris, y el cambio es inmediato.
    // Este botón conserva su id histórico (rsBtnMapaOscuro) pero ahora es
    // el segmento CLARO: la base vectorial de siempre, sin filtro oscuro
    // ni WMS del IGN. El filtro oscuro (mapaOscuro) sigue existiendo en
    // código por compatibilidad, pero ya no tiene botón propio: elegir
    // cualquiera de los dos segmentos lo apaga.
    btn.textContent = t('darkMapOff', 'Mapa claro');
    // El estado del IGN se declara aquí arriba para que el pintado inicial
    // de los segmentos no caiga en la zona muerta del let (TDZ).
    let ignActivo = false;
    const sincronizarSegmentos = () => {
      btn.textContent = t('darkMapOff', 'Mapa claro');
      btn.setAttribute('aria-pressed', (!ignActivo && !mapaOscuro) ? 'true' : 'false');
      const widgetSolar = document.getElementById('rsPlanetario');
      if (widgetSolar) widgetSolar.setAttribute('data-theme-mapa', mapaOscuro ? 'dark' : 'light');
      const bI = document.getElementById('rsBtnMapaIGN');
      if (bI) bI.setAttribute('aria-pressed', ignActivo ? 'true' : 'false');
      const bO = document.getElementById('rsBtnMapaOsc');
      if (bO) bO.setAttribute('aria-pressed', mapaOscuro ? 'true' : 'false');
    };
    const apagarMapaOscuroSiHaceFalta = () => {
      if (!mapaOscuro) return;
      mapaOscuro = false;
      contenedorMapa.classList.remove('rs-mapa-oscuro-activo');
      aplicarEstiloNubes(); // las nubes vuelven a su brillo de mapa claro
    };
    btn.addEventListener('click', () => {
      // Segmento CLARO: base vectorial limpia. Apaga el WMS del IGN si
      // estaba encendido y también el filtro oscuro (claro es claro).
      apagarMapaOscuroSiHaceFalta();
      if (ignActivo) {
        ignActivo = false;
        try { if (map.getLayer(IGN_CAPA)) map.setLayoutProperty(IGN_CAPA, 'visibility', 'none'); } catch (e) {}
      }
      sincronizarSegmentos();
    });
    wrap.appendChild(btn);

    /* --- Capa base IGN (WMS público del Instituto Geográfico Nacional) ---
       Teselas WMS gratuitas y reutilizables (CC BY 4.0 scne.es). Se pintan
       ENCIMA del mapa vectorial pero DEBAJO de los edificios 3D y las
       sombras, como cartografía de fondo alternativa. */
    const IGN_SRC = 'ign-wms-base';
    const IGN_CAPA = 'ign-wms-base-capa';
    // (ignActivo se declara junto al segmento claro, unas líneas más arriba,
    // para que el pintado inicial no caiga en la zona muerta del let)
    const asegurarCapaIGN = () => {
      try {
        if (!map.getSource(IGN_SRC)) {
          map.addSource(IGN_SRC, {
            type: 'raster',
            tiles: ['/ign-wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&FORMAT=image/png&TRANSPARENT=true&LAYERS=IGNBaseTodo&WIDTH=256&HEIGHT=256&SRS=EPSG:3857&BBOX={bbox-epsg-3857}'],
            tileSize: 256,
            attribution: 'Mapa base © <a href="https://www.scne.es/" target="_blank" rel="noopener">IGN / SCNE</a> CC BY 4.0',
          });
        }
        if (!map.getLayer(IGN_CAPA)) {
          // Debajo de los edificios 3D si la capa existe; si no, encima de todo el fondo
          const antes = map.getLayer(CONFIG.edificiosLayerId) ? CONFIG.edificiosLayerId : undefined;
          map.addLayer({ id: IGN_CAPA, type: 'raster', source: IGN_SRC,
            paint: { 'raster-opacity': 0.9, 'raster-fade-duration': 300 },
            layout: { visibility: 'none' } }, antes);
        }
      } catch (e) {
        // Estilo aún cargando: reintentar cuando termine
        map.once('idle', () => { if (ignActivo) asegurarCapaIGN(), map.setLayoutProperty(IGN_CAPA, 'visibility', 'visible'); });
      }
    };
    const btnIGN = document.createElement('button');
    btnIGN.type = 'button';
    btnIGN.id = 'rsBtnMapaIGN';
    btnIGN.textContent = 'Mapa IGN';
    btnIGN.setAttribute('aria-pressed', 'false');
    btnIGN.title = t('ignMapTitle', 'Cartografía del Instituto Geográfico Nacional (CC BY 4.0 scne.es)');
    btnIGN.addEventListener('click', () => {
      // Segmento IGN (07-oct): enciende la cartografía del IGN y apaga el
      // filtro oscuro (invertir el WMS dejaría los colores imposibles).
      // Si ya está activo no hace nada: comportamiento radio, como pide
      // el control segmentado. El estilo sale del aria-pressed por CSS.
      if (!ignActivo) {
        ignActivo = true;
        asegurarCapaIGN();
        try { if (map.getLayer(IGN_CAPA)) map.setLayoutProperty(IGN_CAPA, 'visibility', 'visible'); } catch (e) {}
        apagarMapaOscuroSiHaceFalta();
      }
      sincronizarSegmentos();
    });
    wrap.appendChild(btnIGN);

    /* Segmento OSCURO (07-oct): la capa oscura
       del mapa vuelve a tener botón propio. Es el tercer segmento del
       control: [Mapa claro] [Mapa IGN] [Mapa oscuro]. Enciende el filtro
       oscuro sobre la base vectorial y apaga el WMS del IGN (invertir el
       WMS dejaría los colores imposibles). Nada se quita: se añade. */
    const btnOsc = document.createElement('button');
    btnOsc.type = 'button';
    btnOsc.id = 'rsBtnMapaOsc';
    btnOsc.textContent = t('darkMapOn', 'Mapa oscuro');
    btnOsc.setAttribute('aria-pressed', 'false');
    btnOsc.addEventListener('click', () => {
      if (ignActivo) {
        ignActivo = false;
        try { if (map.getLayer(IGN_CAPA)) map.setLayoutProperty(IGN_CAPA, 'visibility', 'none'); } catch (e) {}
      }
      if (!mapaOscuro) {
        mapaOscuro = true;
        contenedorMapa.classList.add('rs-mapa-oscuro-activo');
        aplicarEstiloNubes(); // las nubes cambian de brillo para seguir viéndose
      }
      sincronizarSegmentos();
    });
    wrap.appendChild(btnOsc);
    // Pintado inicial del segmentado: claro activo, IGN apagado (el mapa
    // nace claro siempre, sep-2026).
    sincronizarSegmentos();

    /* --- Catastro de España: densidad de alturas (fucsia/verde) ---
       100% gratis y sin API key: raster WMS oficial INSPIRE de la Sede
       Electrónica del Catastro (edificios BU.Building) proxiedado por el
       Worker (/catastro-wms, igual que /ign-wms) MÁS las extrusiones 3D
       recoloreadas por altura (verde = bajo → fucsia = alto), el estilo de
       densidad de edificación del Catastro. Las sombras NO se tocan: el
       motor lee geometría y alturas, no colores, así que siguen calculando
       igual sobre los mismos volúmenes. */
    const CAT_SRC = 'catastro-wms-base';
    const CAT_CAPA = 'catastro-wms-capa';
    let catastroActivo = false;
    // Las paletas de los edificios (COLOR_EDIFICIOS_NORMAL cálida y
    // COLOR_EDIFICIOS_CATASTRO de densidad) viven a nivel de módulo,
    // junto a CONFIG: las comparte el pintado inicial del estilo.
    const asegurarCapaCatastro = () => {
      try {
        if (!map.getSource(CAT_SRC)) {
          map.addSource(CAT_SRC, {
            type: 'raster',
            tiles: ['/catastro-wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&FORMAT=image%2Fpng&TRANSPARENT=TRUE&LAYERS=PARCELA&STYLES=Default&WIDTH=256&HEIGHT=256&SRS=EPSG:3857&BBOX={bbox-epsg-3857}'],
            tileSize: 256,
            attribution: '© <a href="https://www.sedecatastro.gob.es/" target="_blank" rel="noopener">Dirección General del Catastro</a>',
          });
        }
        if (!map.getLayer(CAT_CAPA)) {
          const antes = map.getLayer(CONFIG.edificiosLayerId) ? CONFIG.edificiosLayerId : undefined;
          map.addLayer({ id: CAT_CAPA, type: 'raster', source: CAT_SRC,
            paint: { 'raster-opacity': 0.75, 'raster-fade-duration': 300 },
            layout: { visibility: 'none' } }, antes);
        }
      } catch (e) {
        map.once('idle', () => { if (catastroActivo) { asegurarCapaCatastro(); try { map.setLayoutProperty(CAT_CAPA, 'visibility', 'visible'); } catch (e2) {} } });
      }
    };
    const btnCatastro = document.createElement('button');
    btnCatastro.type = 'button';
    btnCatastro.id = 'rsBtnCatastro';
    btnCatastro.textContent = 'Catastro 3D';
    btnCatastro.setAttribute('aria-pressed', 'false');
    btnCatastro.title = t('catastroTitle', 'Densidad de alturas oficial del Catastro de España (gratis, sin registro)');
    btnCatastro.addEventListener('click', () => {
      catastroActivo = !catastroActivo;
      if (catastroActivo) {
        asegurarCapaCatastro();
        try { if (map.getLayer(CAT_CAPA)) map.setLayoutProperty(CAT_CAPA, 'visibility', 'visible'); } catch (e) {}
        if (capaEdificiosDisponible && map.getLayer(CONFIG.edificiosLayerId)) {
          try { map.setPaintProperty(CONFIG.edificiosLayerId, 'fill-extrusion-color', COLOR_EDIFICIOS_CATASTRO); } catch (e) {}
        }
      } else {
        try { if (map.getLayer(CAT_CAPA)) map.setLayoutProperty(CAT_CAPA, 'visibility', 'none'); } catch (e) {}
        if (capaEdificiosDisponible && map.getLayer(CONFIG.edificiosLayerId)) {
          try { map.setPaintProperty(CONFIG.edificiosLayerId, 'fill-extrusion-color', COLOR_EDIFICIOS_NORMAL); } catch (e) {}
        }
      }
      btnCatastro.setAttribute('aria-pressed', catastroActivo ? 'true' : 'false');
      // Aviso al módulo de volúmenes de relleno (catastro-edificios-3d.js):
      // levanta en 3D los edificios del Catastro que OSM no tiene. Si el
      // módulo aún no cargó, el mapa se comporta exactamente como antes.
      try { if (typeof window.manolitoCatastro3D === 'function') window.manolitoCatastro3D(catastroActivo); } catch (e) {}
    });
    // Catastro 3D ya NO va con los mapas base (07-oct-2026):
    // es una capa combinable y vive en su propia fila-toggle
    // del grupo «Base e infraestructura», igual que Árboles e Intensidad
    // solar. El interruptor de la fila se pinta solo leyendo aria-pressed.
    (document.getElementById('rsMonteCatastro') || wrap).appendChild(btnCatastro);
    // El control segmentado [Mapa claro | Mapa IGN | Mapa oscuro] DENTRO del widget de
    // posición solar (sep-2026): ya no flota encima del mapa; vive en el
    // planetario, junto a las casillas de capas. Si el widget no estuviera
    // en el HTML, usa el contenedor del mapa como respaldo.
    (document.getElementById('rsCapasMapas') || contenedorMapa).appendChild(wrap);
  }

  function capturarVista() {
    try {
      map.once('render', () => {
        try {
          const canvas = map.getCanvas();
          const url = canvas.toDataURL('image/png');
          const enlace = document.createElement('a');
          enlace.href = url;
          enlace.download = `manolito-aire-${Date.now()}.png`;
          document.body.appendChild(enlace);
          enlace.click();
          enlace.remove();
        } catch (errInterno) {
          console.debug('No se ha podido exportar la vista como imagen:', errInterno);
          mostrarEstado(t('captureError', 'No se ha podido generar la imagen (limitación del servidor de mapas). Prueba a hacer una captura de pantalla normal.'), 'error');
        }
      });
      map.triggerRepaint();
    } catch (e) {
      console.debug('No se ha podido exportar la vista como imagen:', e);
      mostrarEstado(t('captureError', 'No se ha podido generar la imagen (limitación del servidor de mapas). Prueba a hacer una captura de pantalla normal.'), 'error');
    }
  }

  /* ---------------- Toggles de capas ---------------- */

  function conectarTogglesDeCapas() {
    inyectarControlToggleMapaOscuro();

    const tEdificios = document.getElementById('rsToggleEdificios');
    const tSombras = document.getElementById('rsToggleSombras');
    const tRuta = document.getElementById('rsToggleRuta');
    const tSol = document.getElementById('rsToggleSol');

    tEdificios?.addEventListener('change', () => {
      const vis = tEdificios.checked ? 'visible' : 'none';
      if (capaEdificiosDisponible) {
        map.setLayoutProperty(CONFIG.edificiosLayerId, 'visibility', vis);
      }
      // Las fachadas en sombra son una extrusión aparte: si se ocultan los
      // edificios, sus sombras recibidas también deben desaparecer.
      if (map.getLayer('capa-edificios-en-sombra')) {
        map.setLayoutProperty('capa-edificios-en-sombra', 'visibility', vis);
      }
    });
    tSombras?.addEventListener('change', async () => {
      asegurarActivacionSolar();
      // Carrera corregida (sep-2026): el barrido de sombras de edificios
      // es async y antes NO se esperaba, los árboles avisaban a la ruta
      // antes de que las sombras de edificios existieran, y los tramos
      // de la ruta salían vacíos o a medias. Ahora se espera al barrido
      // y DESPUÉS se actualizan los tramos explícitamente (además esto
      // cubre el caso de tener la capa de árboles oculta, donde el aviso
      // de los árboles nunca llega y la ruta se quedaba sin tramos).
      await recalcularSombrasVisibles();
      sincronizarArboles();
      try { await actualizarTramosSombraRuta(); } catch (e) { /* la ruta aún no existe */ }
    });
    tRuta?.addEventListener('change', () => {
      const vis = tRuta.checked ? 'visible' : 'none';
      map.setLayoutProperty('capa-ruta', 'visibility', vis);
      map.setLayoutProperty('capa-ruta-outline', 'visibility', vis);
      map.setLayoutProperty('capa-ruta-glow', 'visibility', vis);
      map.setLayoutProperty('capa-ruta-sombra', 'visibility', vis);
      map.setLayoutProperty('capa-ruta-sombra-outline', 'visibility', vis);
      if (map.getLayer('capa-ruta-uv')) map.setLayoutProperty('capa-ruta-uv', 'visibility', vis);
      if (map.getLayer('capa-ruta-recorrida')) map.setLayoutProperty('capa-ruta-recorrida', 'visibility', vis);
    });
    tSol?.addEventListener('change', () => { asegurarActivacionSolar(); actualizarIluminacionSolar(); });
    const tNubes = document.getElementById('rsToggleNubes');
    tNubes?.addEventListener('change', aplicarVisibilidadNubes);

    // Fila de capas plegable (botón "▾ Capas" en index.html): limpia la
    // vista sin perder el estado de los checkboxes.
    const btnPlegarCapas = document.getElementById('rsBtnPlegarCapas');
    btnPlegarCapas?.addEventListener('click', () => {
      // 06-oct: con el panel en modo popover, el botón de la cabecera
      // actúa como cierre (delega en la X, que es la única vía de cierre
      // con foco bien devuelto). El plegado viejo solo sigue aplicando
      // si el modo popover no llegara a activarse.
      if (document.body.classList.contains('rs-capas-pop')) {
        document.getElementById('rsBtnCerrarCapas')?.click();
        return;
      }
      const cont = btnPlegarCapas.closest('.rs-layer-toggles');
      if (!cont) return;
      const plegado = cont.classList.toggle('rs-plegado');
      // El cheurón lo dibuja el CSS; aquí solo va el texto limpio (y
      // traducido: antes se escribía "▾ Capas" fijo y se perdía el idioma).
      btnPlegarCapas.textContent = t('capasBtn', 'Capas');
      btnPlegarCapas.setAttribute('aria-expanded', plegado ? 'false' : 'true');
    });

    /* ------------ Botón flotante de capas con panel desplegable ------------
       (06-oct-2026)

       Solo presentación: la lógica de capas, los ids y el estado global
       no se tocan. El panel se traslada dentro del mapa y se gobierna
       con un botón flotante; sin JavaScript se queda visible en la
       cuadrícula de siempre. Se cierra con la X, con Escape, volviendo
       a pulsar el botón o con pointerdown fuera (los clics dentro del
       panel y del botón no cierran). Al abrir, el foco va al primer
       control; Tab y Shift+Tab no salen del panel hasta cerrarlo; al
       cerrar, el foco vuelve al botón flotante. */
    const contCapas = document.getElementById('rsPlanetarioCapas');
    const wrapMapaCapas = mapEl.parentElement;
    if (contCapas && wrapMapaCapas) {
      const btnCapasFlot = document.createElement('button');
      btnCapasFlot.type = 'button';
      btnCapasFlot.id = 'rsBtnCapasFlotante';
      btnCapasFlot.setAttribute('aria-label', t('capasTriggerAria', 'Capas del mapa'));
      btnCapasFlot.setAttribute('aria-expanded', 'false');
      btnCapasFlot.setAttribute('aria-controls', 'rsPlanetarioCapas');
      wrapMapaCapas.appendChild(btnCapasFlot);
      wrapMapaCapas.appendChild(contCapas);
      document.body.classList.add('rs-capas-pop');
      contCapas.classList.add('rs-capas-cerrada');
      btnPlegarCapas?.setAttribute('aria-expanded', 'false');

      const btnCerrarCapas = document.getElementById('rsBtnCerrarCapas');
      const panelCapasAbierto = () => !contCapas.classList.contains('rs-capas-cerrada');
      const capasEnfocables = () => Array.from(
        contCapas.querySelectorAll('button, input, a[href], select, textarea, [tabindex]:not([tabindex="-1"])')
      ).filter((el) => !el.disabled && el.getClientRects().length > 0);

      function abrirPanelCapas() {
        contCapas.classList.remove('rs-capas-cerrada');
        btnCapasFlot.setAttribute('aria-expanded', 'true');
        btnPlegarCapas?.setAttribute('aria-expanded', 'true');
        const primero = capasEnfocables()[0];
        if (primero) primero.focus({ preventScroll: true });
      }
      function cerrarPanelCapas(devolverFoco) {
        contCapas.classList.add('rs-capas-cerrada');
        btnCapasFlot.setAttribute('aria-expanded', 'false');
        btnPlegarCapas?.setAttribute('aria-expanded', 'false');
        if (devolverFoco) btnCapasFlot.focus({ preventScroll: true });
      }

      btnCapasFlot.addEventListener('click', () => {
        if (panelCapasAbierto()) cerrarPanelCapas(true); else abrirPanelCapas();
      });
      btnCerrarCapas?.addEventListener('click', () => cerrarPanelCapas(true));

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && panelCapasAbierto()) cerrarPanelCapas(true);
      });
      document.addEventListener('pointerdown', (e) => {
        if (!panelCapasAbierto()) return;
        if (contCapas.contains(e.target) || btnCapasFlot.contains(e.target)) return;
        // La tarjeta del tutorial guiado no es «fuera»: tocar Siguiente no debe cerrar el panel.
        if (e.target && e.target.closest && e.target.closest('.driver-popover')) return;
        cerrarPanelCapas(false);
      }, true);

      contCapas.addEventListener('keydown', (e) => {
        if (e.key !== 'Tab') return;
        const items = capasEnfocables();
        if (!items.length) return;
        const primero = items[0];
        const ultimo = items[items.length - 1];
        if (e.shiftKey && document.activeElement === primero) {
          e.preventDefault();
          ultimo.focus();
        } else if (!e.shiftKey && document.activeElement === ultimo) {
          e.preventDefault();
          primero.focus();
        }
      });
    }

    /* El alto del mapa ya no es fijo (100dvh, 06-oct): el canvas se
       reajusta cuando cambia el contenedor (rotación de pantalla, barra
       del navegador móvil, pliegues de la cabecera), no solo con
       window.resize. Va con rAF para no machacar el hilo en móvil. */
    if (typeof ResizeObserver !== 'undefined' && mapEl) {
      let rsResizeRaf = 0;
      new ResizeObserver(() => {
        cancelAnimationFrame(rsResizeRaf);
        rsResizeRaf = requestAnimationFrame(() => { try { map.resize(); } catch (e) { /* mapa a medio crear */ } });
      }).observe(mapEl);
    }
  }

  /* ---------------- Capa de calidad del aire, SOLO España ----------------
     (01-oct-2026)

     La casilla «Calidad del aire» vive en index.html (#rsCapaAireFila) y
     nace con hidden. Aquí solo decidimos CUÁNDO se enseña y qué pinta:

     - Se enseña únicamente si tu ubicación GPS (window.__manolitUltimaPos),
       el punto que hayas tocado en el mapa (fuente puntos-manuales) o el
       centro del mapa caen dentro de territorio español. España se mide con
       un polígono que sigue la frontera peninsular (el rectángulo de antes
       se tragaba Portugal entero) más las cajas de Baleares, Canarias,
       Ceuta y Melilla.
     - Fuera de España la casilla se oculta. Si estaba encendida, se apaga
       sola, se vacía la capa y se avisa con una frase en el estado.
     - Los datos salen de /api/air-quality (Open-Meteo vía nuestro worker),
       pedidos por CELDAS de 0,5° en una sola petición por tanda, con caché
       de 10 minutos: mover el mapa no vuelve a pedir lo que ya tienes.
       Máximo 40 celdas nuevas por refresco, para que el móvil no se entere.
     - Misma paleta que el mapa grande de la portada (stateColor de app.js):
       verde si PM2.5 ≤ 12, ámbar hasta 35, rojo por encima.
     ============================================================ */

  const AIRE_ES = {
    fuenteId: 'aire-es',
    capaId: 'capa-aire-es',
    celdaGrados: 0.5,
    maxCeldasPorRefresco: 40,
    cacheMs: 10 * 60 * 1000,
    colores: { good: '#00B98A', mid: '#FFB800', bad: '#E63E5F', unknown: '#9AA5AC' },
  };

  // Polígono de la península siguiendo la frontera (mismo criterio que usa
  // el chat para el informe de aire) + cajas insulares y plazas.
  const ESPANA_POLI_CAPA = [
    [-1.79, 43.37], [-0.5, 42.85], [0.9, 42.65], [2.0, 42.5], [3.17, 42.43],
    [3.05, 41.85], [2.15, 41.35], [0.9, 40.75], [0.0, 40.0], [-0.35, 39.3],
    [-0.55, 38.5], [-1.3, 37.6], [-2.15, 36.7], [-3.8, 36.72], [-4.8, 36.5],
    [-5.4, 36.0], [-6.3, 36.45], [-7.35, 37.18],
    [-7.4, 37.75], [-7.2, 38.2], [-7.05, 38.75], [-7.2, 39.05], [-7.0, 39.4],
    [-7.3, 39.7], [-6.9, 40.0], [-7.0, 40.5], [-6.8, 41.0], [-6.5, 41.5],
    [-6.2, 41.6], [-6.9, 41.95], [-7.6, 41.9], [-8.1, 41.85], [-8.35, 41.75],
    [-8.87, 41.9], [-8.8, 42.5], [-9.29, 43.05], [-8.4, 43.4], [-7.4, 43.75],
    [-6.2, 43.5], [-4.5, 43.4], [-2.9, 43.35]
  ];
  function puntoEnPoligonoCapa(lon, lat, poli) {
    let dentro = false;
    for (let i = 0, j = poli.length - 1; i < poli.length; j = i++) {
      const xi = poli[i][0], yi = poli[i][1], xj = poli[j][0], yj = poli[j][1];
      if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) dentro = !dentro;
    }
    return dentro;
  }
  function estaEnEspanaCapa(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return false;
    if (lat >= 27.5 && lat <= 29.5 && lon >= -18.3 && lon <= -13.3) return true; // Canarias
    if (lat >= 38.55 && lat <= 40.15 && lon >= 2.3 && lon <= 4.35) return true;  // Baleares
    if (lat >= 35.75 && lat <= 36.0 && lon >= -5.45 && lon <= -5.25) return true; // Ceuta
    if (lat >= 35.1 && lat <= 35.4 && lon >= -3.05 && lon <= -2.85) return true;  // Melilla
    return puntoEnPoligonoCapa(lon, lat, ESPANA_POLI_CAPA);
  }

  // ¿Hay algo español a la vista? Tu GPS, tu punto elegido o el centro.
  function hayEspaEnVista() {
    try {
      const pos = window.__manolitUltimaPos;
      if (pos && isFinite(pos.lat) && isFinite(pos.lon) && (Date.now() - pos.ts) < 10 * 60 * 1000) {
        if (estaEnEspanaCapa(pos.lat, pos.lon)) return true;
      }
    } catch (e) { }
    try {
      const src = map.getSource('puntos-manuales');
      const datos = src && (src._data || (src.serialize && src.serialize().data));
      const feats = (datos && datos.features) || [];
      for (const f of feats) {
        if (f && f.geometry && f.geometry.type === 'Point') {
          const c = f.geometry.coordinates;
          if (estaEnEspanaCapa(c[1], c[0])) return true;
        }
      }
    } catch (e) { }
    try {
      const c = map.getCenter();
      if (estaEnEspanaCapa(c.lat, c.lng)) return true;
    } catch (e) { }
    return false;
  }

  const aireCache = new Map(); // "lat,lon" (celda 0,5°) -> { ts, feature }

  function asegurarFuenteAire() {
    if (map.getSource(AIRE_ES.fuenteId)) return;
    map.addSource(AIRE_ES.fuenteId, { type: 'geojson', data: turf.featureCollection([]) });
    map.addLayer({
      id: AIRE_ES.capaId,
      type: 'circle',
      source: AIRE_ES.fuenteId,
      layout: { visibility: 'none' },
      paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 5, 4, 10, 8, 15, 12],
        'circle-color': ['match', ['get', 'estado'], 'good', AIRE_ES.colores.good, 'mid', AIRE_ES.colores.mid, 'bad', AIRE_ES.colores.bad, AIRE_ES.colores.unknown],
        // A zoom de calle manda la superficie interpolada (aire-superficie.js);
        // los puntos se atenúan pero siguen visibles y clicables (popup intacto).
        // Hasta zoom 10 la opacidad es la de siempre (0,85): nada cambia.
        'circle-opacity': ['interpolate', ['linear'], ['zoom'], 10, 0.85, 14, 0.35],
        'circle-stroke-width': 1.5,
        'circle-stroke-color': '#FBFAF7',
      },
    });
    // Superficie continua interpolada (js/aire-superficie.js): se engancha a
    // esta misma fuente, debajo de los círculos. Aditiva: si el módulo no
    // cargó o falla, la capa de puntos sigue exactamente igual.
    try { window.manolitAireSuperficie && window.manolitAireSuperficie.instalar(map, AIRE_ES); } catch (e) { }
    // Popup con el detalle al tocar un punto: mismo estilo que los marcadores.
    map.on('click', AIRE_ES.capaId, (ev) => {
      try {
        const f = ev.features && ev.features[0];
        if (!f) return;
        const p = f.properties || {};
        const fmt = (v) => (typeof v === 'number' && isFinite(v)) ? v.toFixed(1) : '·';
        new maplibregl.Popup({ closeButton: true, maxWidth: '260px' })
          .setLngLat(f.geometry.coordinates)
          .setHTML(
            `<div class="popup-human">${t('layerAirQuality', 'Calidad del aire')}</div>` +
            `<div class="popup-tech">PM2.5 ${fmt(p.pm25)} µg/m³ · NO2 ${fmt(p.no2)} µg/m³</div>` +
            `<span class="popup-tag">${t('airLayerLive', 'Estimación en vivo · Open-Meteo')}</span>`
          )
          .addTo(map);
      } catch (e) { /* el popup nunca rompe el mapa */ }
    });
    map.on('mouseenter', AIRE_ES.capaId, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', AIRE_ES.capaId, () => { map.getCanvas().style.cursor = ''; });
  }

  function estadoDesdePM25(v) {
    if (typeof v !== 'number' || !isFinite(v)) return 'unknown';
    if (v <= 12) return 'good';
    if (v <= 35) return 'mid';
    return 'bad';
  }

  function repintarAireDesdeCache() {
    const src = map.getSource(AIRE_ES.fuenteId);
    if (!src) return;
    const feats = [];
    aireCache.forEach((entrada, clave) => {
      if (Date.now() - entrada.ts < AIRE_ES.cacheMs * 6) feats.push(entrada.feature);
      else aireCache.delete(clave); // purga de lo muy viejo, la memoria manda
    });
    src.setData(turf.featureCollection(feats));
  }

  async function refrescarAireEnVista() {
    const toggle = document.getElementById('rsToggleAire');
    if (!toggle || !toggle.checked) return;
    if (!hayEspaEnVista()) return;
    asegurarFuenteAire();
    // Celdas de 0,5° que tocan la vista actual Y son España. Se piden solo
    // las que faltan en caché o están caducadas, más cerca del centro primero.
    const b = map.getBounds();
    const centro = map.getCenter();
    const candidatas = [];
    const paso = AIRE_ES.celdaGrados;
    for (let lat = Math.floor(b.getSouth() / paso) * paso; lat <= b.getNorth(); lat += paso) {
      for (let lon = Math.floor(b.getWest() / paso) * paso; lon <= b.getEast(); lon += paso) {
        const clat = lat + paso / 2, clon = lon + paso / 2;
        if (!estaEnEspanaCapa(clat, clon)) continue;
        const clave = clat.toFixed(2) + ',' + clon.toFixed(2);
        const entrada = aireCache.get(clave);
        if (entrada && Date.now() - entrada.ts < AIRE_ES.cacheMs) continue;
        const d2 = (clat - centro.lat) * (clat - centro.lat) + (clon - centro.lng) * (clon - centro.lng);
        candidatas.push({ clave, lat: clat, lon: clon, d2 });
      }
    }
    candidatas.sort((a, z) => a.d2 - z.d2);
    const lote = candidatas.slice(0, AIRE_ES.maxCeldasPorRefresco);
    if (!lote.length) { repintarAireDesdeCache(); return; }
    const consulta = 'latitude=' + lote.map(c => c.lat.toFixed(3)).join(',') +
      '&longitude=' + lote.map(c => c.lon.toFixed(3)).join(',') +
      '&current=pm2_5,nitrogen_dioxide&timezone=auto';
    try {
      let r = await fetch('/api/air-quality?' + consulta);
      // Respaldo directo (mismo criterio que app.js): si el worker responde
      // neutro, Open-Meteo admite CORS y contesta sin pasar por el proxy.
      if (r.headers.get('X-Proxy-Aviso') === 'sin-datos') {
        r = await fetch('https://air-quality-api.open-meteo.com/v1/air-quality?' + consulta);
      }
      if (!r.ok) return;
      const data = await r.json();
      const lista = Array.isArray(data) ? data : (data && data.current ? [data] : []);
      lista.forEach((item, j) => {
        const celda = lote[j];
        if (!celda) return;
        const pm25 = item && item.current && typeof item.current.pm2_5 === 'number' ? item.current.pm2_5 : null;
        const no2 = item && item.current && typeof item.current.nitrogen_dioxide === 'number' ? item.current.nitrogen_dioxide : null;
        aireCache.set(celda.clave, {
          ts: Date.now(),
          feature: turf.point([celda.lon, celda.lat], { pm25, no2, estado: estadoDesdePM25(pm25) }),
        });
      });
      repintarAireDesdeCache();
    } catch (e) { /* sin red o API ocupada: se queda lo que haya en caché */ }
  }

  function instalarCapaAireEspana() {
    if (window.__capaAireEsLista) return;
    window.__capaAireEsLista = true;
    const fila = document.getElementById('rsCapaAireFila');
    const toggle = document.getElementById('rsToggleAire');
    if (!fila || !toggle) return;

    const aplicarVisibilidad = () => {
      const enEspaña = hayEspaEnVista();
      fila.hidden = !enEspaña;
      if (!enEspaña && toggle.checked) {
        // Regla de  fuera de España la capa se apaga y se avisa.
        toggle.checked = false;
        if (map.getLayer(AIRE_ES.capaId)) {
          map.setLayoutProperty(AIRE_ES.capaId, 'visibility', 'none');
        }
        try { window.manolitAireSuperficie && window.manolitAireSuperficie.vis('none'); } catch (e) { }
        map.getSource(AIRE_ES.fuenteId)?.setData(turf.featureCollection([]));
        mostrarEstado(t('airLayerOffSpain', 'Capa de aire apagada, fuera de España no tenemos fuente fiable.'));
      }
    };

    toggle.addEventListener('change', () => {
      if (toggle.checked) {
        asegurarFuenteAire();
        map.setLayoutProperty(AIRE_ES.capaId, 'visibility', 'visible');
        try { window.manolitAireSuperficie && window.manolitAireSuperficie.vis('visible'); } catch (e) { }
        refrescarAireEnVista();
      } else if (map.getLayer(AIRE_ES.capaId)) {
        map.setLayoutProperty(AIRE_ES.capaId, 'visibility', 'none');
        try { window.manolitAireSuperficie && window.manolitAireSuperficie.vis('none'); } catch (e) { }
      }
    });

    // Re-evaluar al mover el mapa (con pausa de 400 ms), al tocar un punto
    // y cuando llega una posición GPS nueva (evento manolitUbicacionNueva).
    let debounceAire = null;
    const reevaluar = () => {
      if (debounceAire) clearTimeout(debounceAire);
      debounceAire = setTimeout(() => {
        aplicarVisibilidad();
        refrescarAireEnVista();
      }, 400);
    };
    map.on('moveend', reevaluar);
    map.on('click', reevaluar);
    document.addEventListener('manolitUbicacionNueva', reevaluar);
    aplicarVisibilidad();
  }

  /* ---------------- Red: fetch con timeout + reintentos ---------------- */

  async function fetchConReintentos(url, options = {}, intentos = CONFIG.fetchRetries) {
    for (let intento = 0; intento <= intentos; intento++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CONFIG.fetchTimeoutMs);
      try {
        const respuesta = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(timeoutId);
        if (!respuesta.ok) throw new Error(`HTTP ${respuesta.status}`);
        return await respuesta.json();
      } catch (err) {
        clearTimeout(timeoutId);
        if (intento === intentos) throw err;
        await new Promise((r) => setTimeout(r, 600 * (intento + 1)));
      }
    }
  }

  /* ---------------- Geocodificación (Nominatim) ---------------- */

  async function consultarNominatim(consulta, centroCercano) {
    const url = new URL(CONFIG.nominatimUrl, window.location.origin);
    url.searchParams.set('q', consulta);
    url.searchParams.set('format', 'json');
    url.searchParams.set('limit', '8');
    if (centroCercano) aplicarPreferenciaCercania(url, centroCercano);
    return fetchConReintentos(url.toString(), { headers: { 'Accept-Language': 'es' } });
  }

  async function geocodificar(direccionTexto, input) {
    const centroCercano = await obtenerCentroPreferido(input);
    const sinNumero = direccionTexto.replace(/\s*\d+\s*$/, '').trim();
    const variantes = [
      direccionTexto,
      sinNumero,
    ].filter((v, i, arr) => v && arr.indexOf(v) === i);

    for (const intento of variantes) {
      try {
        const datos = await consultarNominatim(intento, centroCercano);
        if (datos && datos.length > 0) {
          return { lat: parseFloat(datos[0].lat), lon: parseFloat(datos[0].lon), nombre: datos[0].display_name };
        }
      } catch (e) {
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    throw new Error(`${t('notFound', 'No se ha encontrado')}: "${direccionTexto}". ${t('tryFormat', 'Prueba a escribirla como calle, número, ciudad')}.`);
  }

  /* -------- Geocodificación con polígono del área (nov-2026, ADITIVO) ---
     Igual que geocodificar() pero pidiendo polygon_geojson=1: Nominatim
     devuelve la geometría del área (límite administrativo de ciudad,
     provincia, barrio… o la calle entera como línea). Si no hay polígono
     (dirección puntual) o falla, devuelve null y el resalte no se dibuja.
     Nunca sustituye a geocodificar(): solo la complementa. */
  async function geocodificarConPoligono(direccionTexto, input) {
    try {
      const centroCercano = await obtenerCentroPreferido(input);
      const url = new URL(CONFIG.nominatimUrl, window.location.origin);
      url.searchParams.set('q', direccionTexto);
      url.searchParams.set('format', 'json');
      url.searchParams.set('limit', '1');
      url.searchParams.set('polygon_geojson', '1');
      url.searchParams.set('addressdetails', '1');
      if (centroCercano) aplicarPreferenciaCercania(url, centroCercano);
      const datos = await fetchConReintentos(url.toString(), { headers: { 'Accept-Language': 'es' } });
      if (!Array.isArray(datos) || !datos.length) return null;
      const r = datos[0];
      const geo = r && r.geojson;
      if (!geo || !geo.type) return null;
      // Solo aceptamos las formas que delimitan un área o una línea (calle).
      if (geo.type !== 'Polygon' && geo.type !== 'MultiPolygon' && geo.type !== 'LineString' && geo.type !== 'MultiLineString') return null;
      return { lat: parseFloat(r.lat), lon: parseFloat(r.lon), nombre: r.display_name, geometria: geo };
    } catch (e) {
      console.debug('[resalte-lugar] Sin polígono para:', direccionTexto);
      return null;
    }
  }

  async function geocodificarInverso(lat, lon) {
    try {
      const url = new URL(CONFIG.nominatimReverseUrl, window.location.origin);
      url.searchParams.set('lat', lat);
      url.searchParams.set('lon', lon);
      url.searchParams.set('format', 'json');
      const datos = await fetchConReintentos(url.toString(), { headers: { 'Accept-Language': 'es' } }, 1);
      return datos?.display_name || `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    } catch (e) {
      return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    }
  }

  /* ---------------- Ruta real por calles (OSRM) ---------------- */

  async function calcularRutaReal(origen, destino) {
    const coords = `${origen.lon},${origen.lat};${destino.lon},${destino.lat}`;
    const url = `${CONFIG.osrmUrl}/foot/${coords}?overview=full&geometries=geojson&steps=true`;
    const urlAlternativa = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coords}?overview=full&geometries=geojson&steps=true`;

    try {
      let datos;
      try {
        datos = await fetchConReintentos(url);
      } catch (proxyError) {
        // En desarrollo local (file://) o si el proxy está temporalmente
        // caído, intenta el mismo router directamente antes de dibujar
        // una línea de emergencia entre origen y destino.
        console.debug('Proxy de rutas no disponible; intentando router peatonal directo:', proxyError.message);
        datos = await fetchConReintentos(urlAlternativa, {}, 1);
      }
      if (datos?.code === 'Ok' && datos.routes?.[0]) {
        let pasos = [];
        let pasosGuiados = [];
        try {
          const sombras = typeof obtenerTodasLasSombras === 'function' ? obtenerTodasLasSombras() : [];
          const generados = generarPasosDesdeOSRM(datos.routes[0], sombras);
          pasos = generados.pasos;
          pasosGuiados = generados.guiados;
        } catch (ePasos) { /* las indicaciones son un extra: nunca rompen la ruta */ }
        const distanciaKmNum = datos.routes[0].distance / 1000;
        let duracionMinNum = datos.routes[0].duration / 60;

        const velocidadKmh = duracionMinNum > 0 ? distanciaKmNum / (duracionMinNum / 60) : 0;
        let duracionEstimada = false;
        if (velocidadKmh > 9 || duracionMinNum <= 0) {
          duracionMinNum = (distanciaKmNum / CONFIG.velocidadCaminandoKmh) * 60;
          duracionEstimada = true;
        }

        return {
          geojson: datos.routes[0].geometry,
          distanciaKm: distanciaKmNum.toFixed(2),
          duracionMin: Math.round(duracionMinNum),
          esReal: true,
          duracionEstimada,
          pasos,
          pasosGuiados,
        };
      }
      throw new Error('El router no ha devuelto una ruta válida.');
    } catch (err) {
      console.error('Routing real no disponible; se muestra la línea directa de emergencia:', err);
      return {
        geojson: { type: 'LineString', coordinates: [[origen.lon, origen.lat], [destino.lon, destino.lat]] },
        distanciaKm: null,
        duracionMin: null,
        esReal: false,
      };
    }
  }

  /* ---------------- Ruta con prioridad de sombra (entre alternativas reales) ---------------- */

  function calcularCoberturaSombra(geojsonLinea, poligonosSombra, indiceSombras) {
    if (!poligonosSombra.length) return 0;
    try {
      const linea = geojsonLinea.type === 'Feature' ? geojsonLinea : turf.feature(geojsonLinea);
      const tramos = turf.lineChunk(linea, 0.015, { units: 'kilometers' }).features;
      if (!tramos.length) return 0;
      // Índice espacial una vez por medición: cada punto medio consulta
      // solo las sombras de su celda (mismo resultado, sin barrido total).
      const indice = indiceSombras || crearIndiceSombras(poligonosSombra);
      let enSombra = 0;
      for (const tramo of tramos) {
        const coords = tramo.geometry.coordinates;
        const medio = coords[Math.floor(coords.length / 2)] || coords[0];
        if (indice.consultar(medio[0], medio[1])) enSombra++;
      }
      return enSombra / tramos.length;
    } catch (e) {
      return 0;
    }
  }

  /* ---------------- Guía paso a paso accesible (calle a calle, sombra a sombra) ----------------
     Para personas ciegas o con baja visión: la ruta calculada se convierte en
     una lista de indicaciones en texto plano ("Gira a la izquierda en Calle
     Feria y sigue 120 m, tramo en sombra"), que un lector de pantalla lee
     directamente o el botón "Escuchar indicaciones" lee en voz alta con la
     voz del propio navegador (speechSynthesis, 100% local). */

  // Interpola {tokens} en las plantillas de i18n: t() + reemplazo simple.
  function tp(clave, fallback, vars) {
    let texto = t(clave, fallback);
    for (const k in vars) texto = texto.split('{' + k + '}').join(vars[k]);
    return texto;
  }

  function direccionCardinalTexto(bearing) {
    // 8 rumbos; el bearing 0 es norte y crece en sentido horario.
    const claves = ['dirN', 'dirNE', 'dirE', 'dirSE', 'dirS', 'dirSW', 'dirW', 'dirNW'];
    const idx = ((Math.round(bearing / 45) % 8) + 8) % 8;
    return t(claves[idx], ['norte', 'noreste', 'este', 'sureste', 'sur', 'suroeste', 'oeste', 'noroeste'][idx]);
  }

  function normalizarGiro(bearingPrevio, bearingNuevo) {
    // Diferencia de rumbo en [-180, 180]: negativo = izquierda, positivo = derecha.
    let d = ((bearingNuevo - bearingPrevio + 540) % 360) - 180;
    return d;
  }

  function analisisSombraTramo(coords, sombras, indiceSombras) {
    // null = no hay sombras calculadas (de noche, capa apagada…): no se dice nada.
    if (!sombras || !sombras.length || !coords || coords.length < 2) return null;
    try {
      const linea = turf.lineString(coords);
      const tramos = turf.lineChunk(linea, 0.02, { units: 'kilometers' }).features;
      if (!tramos.length) return null;
      // Índice espacial (una vez por guía completa, lo crea el llamante):
      // cada punto medio consulta solo su celda, mismo resultado.
      const indice = indiceSombras || crearIndiceSombras(sombras);
      let enSombra = 0, izqSombra = 0, derSombra = 0;
      for (const tramo of tramos) {
        const c = tramo.geometry.coordinates;
        const medio = c[Math.floor(c.length / 2)] || c[0];
        if (indice.consultar(medio[0], medio[1])) enSombra++;
        // (nov-2026) LADO DE LA SOMBRA: además del centro de la calle se
        // mira cada acera (~7 m perpendicular al rumbo de marcha). Si en
        // una hay sombra y en la otra no, la indicación puede decir por
        // qué lado ir protegido, que es lo que importa al caminar.
        const rumbo = turf.bearing(c[0], c[c.length - 1]);
        const pIzq = turf.destination(medio, 0.007, rumbo - 90, { units: 'kilometers' }).geometry.coordinates;
        const pDer = turf.destination(medio, 0.007, rumbo + 90, { units: 'kilometers' }).geometry.coordinates;
        if (indice.consultar(pIzq[0], pIzq[1])) izqSombra++;
        if (indice.consultar(pDer[0], pDer[1])) derSombra++;
      }
      const total = tramos.length;
      const fIzq = izqSombra / total, fDer = derSombra / total;
      // Solo se afirma un lado cuando la diferencia es clara: con sombras
      // repartidas o intermitentes no se manda al peatón a ninguna acera.
      let lado = null;
      if (fIzq >= 0.55 && fDer >= 0.55) lado = 'ambos';
      else if (fIzq >= 0.5 && fIzq - fDer >= 0.3) lado = 'izquierda';
      else if (fDer >= 0.5 && fDer - fIzq >= 0.3) lado = 'derecha';
      else if (fIzq < 0.2 && fDer < 0.2) lado = 'ninguno';
      return { fraccion: enSombra / total, lado };
    } catch (e) { return null; }
  }

  function direccionSolEn(punto) {
    // Rumbo del sol (0=N, horario) para cruzarlo con el de la calle: en
    // tramos soleados se avisa si lo llevas de cara o de espaldas.
    // null de noche o sin datos: no se dice nada.
    try {
      if (!punto) return null;
      const pos = SunCalc.getPosition(obtenerHoraEfectiva(), punto[1], punto[0]);
      if (!pos || pos.altitude <= 0) return null;
      return ((pos.azimuth * 180) / Math.PI + 180) % 360;
    } catch (e) { return null; }
  }

  function textoSombra(analisis, metros, rumboTramo, dirSol) {
    if (!analisis || analisis.fraccion == null) return { frase: '', consejo: '' };
    const fraccion = analisis.fraccion;
    let frase, extra = '';
    if (fraccion >= 0.6) {
      frase = t('shadeShade', 'tramo en sombra');
      if (analisis.lado === 'ambos') extra = t('shadeBothSides', 'Hay sombra en los dos lados de la calle.');
    } else if (fraccion <= 0.25) {
      frase = t('shadeSun', 'tramo al sol');
      // Aunque el CENTRO de la calle vaya al sol, una acera puede ir a la
      // sombra: es justo el aviso que le salva al peatón, así que manda
      // sobre el "sol de cara/espalda" (que se reserva para cuando no hay
      // lado bueno). Solo en tramos con recorrido: en 10 m no aporta.
      if (analisis.lado === 'izquierda') extra = t('shadeSideLeft', 'La sombra va por tu lado izquierdo.');
      else if (analisis.lado === 'derecha') extra = t('shadeSideRight', 'La sombra va por tu lado derecho.');
      else if (analisis.lado === 'ambos') extra = t('shadeBothSides', 'Hay sombra en los dos lados de la calle.');
      else if (dirSol != null && rumboTramo != null && metros >= 60) {
        const rel = Math.abs(normalizarGiro(rumboTramo, dirSol));
        if (rel < 40) extra = t('shadeSunFront', 'El sol te da de cara.');
        else if (rel > 140) extra = t('shadeSunBack', 'El sol te da en la espalda.');
      }
    } else {
      frase = t('shadeMixed', 'tramo con sol y sombra');
      if (analisis.lado === 'izquierda') extra = t('shadeSideLeft', 'La sombra va por tu lado izquierdo.');
      else if (analisis.lado === 'derecha') extra = t('shadeSideRight', 'La sombra va por tu lado derecho.');
      else if (analisis.lado === 'ambos') extra = t('shadeBothSides', 'Hay sombra en los dos lados de la calle.');
    }
    if (extra) frase += '. ' + extra;
    // Consejo de calor solo donde de verdad duele: tramo largo y casi sin sombra.
    const consejo = (fraccion <= 0.25 && metros >= 120)
      ? t('shadeTip', 'Consejo: es un tramo largo al sol, ve despacio, camina por el lado con edificios y lleva agua.')
      : '';
    return { frase, consejo };
  }

  function redondearMetros(m) {
    return Math.max(10, Math.round(m / 5) * 5);
  }

  function nombreCalleBonito(nombre) {
    return nombre && nombre.trim() ? nombre.trim() : t('stepUnnamed', 'la calle sin nombre');
  }

  // Construye los pasos a partir del camino del Dijkstra térmico (grafo propio).
  // Devuelve { pasos: [texto...], guiados: [{ texto, punto }] }: cada paso
  // lleva el punto del mapa donde empieza, para que la caminata con GPS
  // pueda anunciarlo justo al llegar.
  function generarPasosDesdeGrafo(grafo, caminoIdx, sombras) {
    const pasos = [];
    const guiados = [];
    if (!grafo || !caminoIdx || caminoIdx.length < 2) return { pasos, guiados };

    // 1. Agrupar aristas consecutivas de la misma calle.
    const grupos = [];
    for (let i = 0; i < caminoIdx.length - 1; i++) {
      const u = caminoIdx[i], v = caminoIdx[i + 1];
      const arista = (grafo.adj[u] || []).find(a => a.to === v && a.nombre) || (grafo.adj[u] || []).find(a => a.to === v);
      if (!arista) continue;
      const nombre = arista.nombre || '';
      const a = grafo.nodos[u], b = grafo.nodos[v];
      const ultimo = grupos[grupos.length - 1];
      if (ultimo && ultimo.nombre === nombre) {
        ultimo.metros += arista.longitudM;
        ultimo.coords.push(b);
      } else {
        grupos.push({ nombre, metros: arista.longitudM, coords: [a, b] });
      }
    }
    if (!grupos.length) return { pasos, guiados };

    // 2. Convertir cada grupo en una frase con su giro y su sombra.
    // El índice espacial se crea UNA vez para toda la guía (antes cada
    // calle barría todas las sombras de nuevo).
    const indiceSombrasGuia = (sombras && sombras.length) ? crearIndiceSombras(sombras) : null;
    // Rumbo del sol UNA vez por guía: a escala de paseo no cambia, y sirve
    // para avisar "sol de cara / de espaldas" en los tramos soleados.
    const dirSolGuia = direccionSolEn(grupos[0].coords[0]);
    let bearingAnterior = null;
    grupos.forEach((g, i) => {
      const metros = redondearMetros(g.metros);
      const calle = nombreCalleBonito(g.nombre);
      const bearingIni = turf.bearing(g.coords[0], g.coords[1]);
      const bearingFin = turf.bearing(g.coords[g.coords.length - 2], g.coords[g.coords.length - 1]);
      const { frase, consejo } = textoSombra(analisisSombraTramo(g.coords, sombras, indiceSombrasGuia), metros, bearingIni, dirSolGuia);
      const colaSombra = frase ? '. ' + frase : '';

      let texto;
      if (i === 0) {
        texto = tp('stepDepart', 'Sal por {calle} hacia el {dir}, {metros} metros', {
          calle, dir: direccionCardinalTexto(bearingIni), metros,
        }) + colaSombra + '.';
      } else {
        const giro = normalizarGiro(bearingAnterior, bearingIni);
        const abs = Math.abs(giro);
        if (abs < 25) {
          texto = tp('stepContinue', 'Sigue por {calle} durante {metros} metros', { calle, metros }) + colaSombra + '.';
        } else if (abs > 135) {
          texto = tp('stepUturn', 'Da la vuelta y toma {calle}, {metros} metros', { calle, metros }) + colaSombra + '.';
        } else {
          const leve = abs < 60;
          const clave = giro < 0 ? (leve ? 'stepSlightLeft' : 'stepTurnLeft') : (leve ? 'stepSlightRight' : 'stepTurnRight');
          const fallback = giro < 0
            ? (leve ? 'Gira levemente a la izquierda en {calle} y sigue {metros} metros' : 'Gira a la izquierda en {calle} y sigue {metros} metros')
            : (leve ? 'Gira levemente a la derecha en {calle} y sigue {metros} metros' : 'Gira a la derecha en {calle} y sigue {metros} metros');
          texto = tp(clave, fallback, { calle, metros }) + colaSombra + '.';
        }
      }
      if (consejo) texto += ' ' + consejo;
      pasos.push(texto);
      guiados.push({ texto, punto: g.coords[0] });
      bearingAnterior = bearingFin;
    });

    const textoLlegada = t('stepArrive', 'Has llegado a tu destino.');
    pasos.push(textoLlegada);
    const ultimoGrupo = grupos[grupos.length - 1];
    guiados.push({ texto: textoLlegada, punto: ultimoGrupo.coords[ultimoGrupo.coords.length - 1], esLlegada: true });
    return { pasos, guiados };
  }

  // Lo mismo pero para las rutas OSRM (respaldo y alternativas): la respuesta
  // con steps=true ya trae maniobras, nombres de calle y distancias.
  function generarPasosDesdeOSRM(rutaOsrm, sombras) {
    const pasos = [];
    const guiados = [];
    const pasosOsrm = (rutaOsrm.legs || []).flatMap(l => l.steps || []);
    if (!pasosOsrm.length) return { pasos, guiados };

    // Índice espacial UNA vez para toda la guía (antes cada paso barría
    // todas las sombras de nuevo, sep-2026).
    const indiceSombrasGuia = (sombras && sombras.length) ? crearIndiceSombras(sombras) : null;
    // Rumbo del sol una vez por guía (igual que en el grafo propio).
    const dirSolGuia = direccionSolEn(pasosOsrm[0]?.geometry?.coordinates?.[0] || pasosOsrm[0]?.maneuver?.location);

    for (const s of pasosOsrm) {
      const calle = nombreCalleBonito(s.name);
      const metros = redondearMetros(s.distance || 0);
      const coords = s.geometry?.coordinates || [];
      const rumboPaso = coords.length >= 2 ? turf.bearing(coords[0], coords[1]) : null;
      const { frase, consejo } = textoSombra(analisisSombraTramo(coords, sombras, indiceSombrasGuia), metros, rumboPaso, dirSolGuia);
      const colaSombra = frase ? '. ' + frase : '';
      const maniobra = s.maneuver || {};
      const tipo = maniobra.type || '';
      const mod = maniobra.modifier || '';

      let texto = null;
      if (tipo === 'depart') {
        const dir = coords.length >= 2 ? direccionCardinalTexto(turf.bearing(coords[0], coords[1])) : '';
        texto = tp('stepDepart', 'Sal por {calle} hacia el {dir}, {metros} metros', { calle, dir, metros }) + colaSombra + '.';
      } else if (tipo === 'arrive') {
        texto = t('stepArrive', 'Has llegado a tu destino.');
      } else if (tipo === 'roundabout' || tipo === 'rotary') {
        texto = tp('stepRoundabout', 'En la rotonda, toma la salida hacia {calle} y sigue {metros} metros', { calle, metros }) + colaSombra + '.';
      } else if (mod === 'uturn') {
        texto = tp('stepUturn', 'Da la vuelta y toma {calle}, {metros} metros', { calle, metros }) + colaSombra + '.';
      } else if (mod.includes('left') || mod.includes('right')) {
        const izq = mod.includes('left');
        const leve = mod.includes('slight');
        const clave = izq ? (leve ? 'stepSlightLeft' : 'stepTurnLeft') : (leve ? 'stepSlightRight' : 'stepTurnRight');
        const fallback = izq
          ? (leve ? 'Gira levemente a la izquierda en {calle} y sigue {metros} metros' : 'Gira a la izquierda en {calle} y sigue {metros} metros')
          : (leve ? 'Gira levemente a la derecha en {calle} y sigue {metros} metros' : 'Gira a la derecha en {calle} y sigue {metros} metros');
        texto = tp(clave, fallback, { calle, metros }) + colaSombra + '.';
      } else if (metros > 0) {
        texto = tp('stepContinue', 'Sigue por {calle} durante {metros} metros', { calle, metros }) + colaSombra + '.';
      }
      if (texto) {
        if (consejo && tipo !== 'arrive') texto += ' ' + consejo;
        pasos.push(texto);
        // Punto de la maniobra: donde empieza este paso, para la guía GPS.
        const puntoManiobra = Array.isArray(maniobra.location) ? maniobra.location
          : (coords.length ? coords[0] : null);
        if (puntoManiobra) guiados.push({ texto, punto: puntoManiobra, esLlegada: tipo === 'arrive' });
      }
    }
    // Si OSRM no cerró con "arrive", lo añadimos nosotros.
    const ultimo = pasos[pasos.length - 1] || '';
    if (!ultimo.startsWith(t('stepArrive', 'Has llegado').slice(0, 10))) {
      const textoLlegada = t('stepArrive', 'Has llegado a tu destino.');
      pasos.push(textoLlegada);
      const ultCoords = pasosOsrm[pasosOsrm.length - 1]?.geometry?.coordinates;
      const puntoFin = ultCoords?.length ? ultCoords[ultCoords.length - 1] : null;
      if (puntoFin) guiados.push({ texto: textoLlegada, punto: puntoFin, esLlegada: true });
    }
    return { pasos, guiados };
  }

  // Genera los polígonos de sombra proyectados por una lista de edificios.
  async function generarPoligonosSombraPara(listaEdificios, posSolActual) {
    if (!posSolActual || posSolActual.altitude <= 0) return [];
    const azimutGrados = (posSolActual.azimuth * 180) / Math.PI + 180;
    const bearingSombra = (azimutGrados + 180) % 360;
    const poligonos = [];
    for (const edificio of listaEdificios) {
      try {
        const altura = alturaDeEdificio(edificio.properties);
        const longitudSombraM = altura / Math.tan(posSolActual.altitude);
        if (!isFinite(longitudSombraM) || longitudSombraM <= 0) continue;
        const geom = edificio.geometry;
        if (!geom || (geom.type !== 'Polygon' && geom.type !== 'MultiPolygon')) continue;
        const distanciaKm = longitudSombraM / 1000;
        const partes = turf.flatten(turf.feature(geom)).features;
        for (const parte of partes) {
          const volumen = calcularVolumenSombra(parte, distanciaKm, bearingSombra);
          if (volumen) poligonos.push(volumen);
        }
      } catch (e) {
        continue;
      }
    }
    return poligonos;
  }

  function esperarMapaListo(timeoutMs = 4000) {
    return new Promise((resolve) => {
      let resuelto = false;
      const terminar = () => { if (!resuelto) { resuelto = true; resolve(); } };
      map.once('idle', terminar);
      setTimeout(terminar, timeoutMs);
    });
  }

  async function calcularRutaConPrioridadSombra(origen, destino) {
    if (!CONFIG.priorizarSombra) return calcularRutaReal(origen, destino);

    if (CONFIG.usarRedLocalTermica) {
      try {
        return await calcularRutaDijkstraTermico(origen, destino);
      } catch (e) {
        console.debug('[Routing] Dijkstra térmico local no disponible, se recurre a OSRM:', e.message);
      }
    }

    try {
      const coords = `${origen.lon},${origen.lat};${destino.lon},${destino.lat}`;
      const url = `${CONFIG.osrmUrl}/foot/${coords}?overview=full&geometries=geojson&alternatives=true&steps=true`;
      const datos = await fetchConReintentos(url);

      if (datos?.code !== 'Ok' || !datos.routes?.length) {
        return calcularRutaReal(origen, destino);
      }

      const candidatas = datos.routes.slice(0, CONFIG.maxAlternativasSombra);
      if (candidatas.length === 1) {
        return calcularRutaReal(origen, destino);
      }

      const todasLasCoords = candidatas.flatMap((r) => r.geometry.coordinates);
      if (todasLasCoords.length < 2) return calcularRutaReal(origen, destino);

      const bboxCombinado = turf.bbox(turf.lineString(todasLasCoords));
      map.jumpTo({
        center: [(bboxCombinado[0] + bboxCombinado[2]) / 2, (bboxCombinado[1] + bboxCombinado[3]) / 2],
        zoom: Math.max(map.getZoom(), 16),
      });
      await esperarMapaListo();
      actualizarCacheEdificios();

      const centro = { lat: (origen.lat + destino.lat) / 2, lon: (origen.lon + destino.lon) / 2 };
      const posSolActual = SunCalc.getPosition(obtenerHoraEfectiva(), centro.lat, centro.lon);

      let poligonosSombra = [];
      if (posSolActual.altitude > 0 && capaEdificiosDisponible && edificiosCacheados.length) {
        poligonosSombra = await generarPoligonosSombraPara(edificiosCacheados, posSolActual);
      }
      // Catastro 3D: las sombras de relleno (cacheadas por su módulo)
      // también puntúan en la ruta alternativa OSRM, igual que en la
      // térmica local (que las recibe vía ultimaColeccionSombras).
      try {
        const extra = (typeof window.__manolitoSombrasCatastro === 'function')
          ? window.__manolitoSombrasCatastro(posSolActual) : null;
        if (extra && extra.length) poligonosSombra = poligonosSombra.concat(extra);
      } catch (e) { /* sin Catastro: como antes */ }

      const distanciaMinimaKm = Math.min(...candidatas.map((r) => r.distance / 1000));

      let mejor = null;
      for (const ruta of candidatas) {
        const distanciaKm = ruta.distance / 1000;
        const cobertura = poligonosSombra.length ? calcularCoberturaSombra(ruta.geometry, poligonosSombra) : 0;
        const dentroDeMargen = distanciaKm <= distanciaMinimaKm * CONFIG.maxDetourSombra;
        const candidato = { ruta, distanciaKm, cobertura, dentroDeMargen };
        if (!mejor) { mejor = candidato; continue; }
        if (dentroDeMargen && !mejor.dentroDeMargen) { mejor = candidato; continue; }
        if (dentroDeMargen === mejor.dentroDeMargen) {
          if (cobertura > mejor.cobertura + 0.02) mejor = candidato;
          else if (Math.abs(cobertura - mejor.cobertura) <= 0.02 && distanciaKm < mejor.distanciaKm) mejor = candidato;
        }
      }

      const distanciaKmNum = mejor.distanciaKm;
      let duracionMinNum = mejor.ruta.duration / 60;
      const velocidadKmh = duracionMinNum > 0 ? distanciaKmNum / (duracionMinNum / 60) : 0;
      let duracionEstimada = false;
      if (velocidadKmh > 9 || duracionMinNum <= 0) {
        duracionMinNum = (distanciaKmNum / CONFIG.velocidadCaminandoKmh) * 60;
        duracionEstimada = true;
      }

      // La guía paso a paso se genera UNA vez: antes se llamaba dos
      // veces seguidas a la misma función con los mismos datos, el
      // doble de trabajo justo en el momento más cargado (sep-2026).
      let pasosGeneradosRuta = { pasos: [], guiados: [] };
      try { pasosGeneradosRuta = generarPasosDesdeOSRM(mejor.ruta, poligonosSombra); }
      catch (ePasos) { /* sin guía, la ruta se pinta igual */ }

      return {
        geojson: mejor.ruta.geometry,
        distanciaKm: distanciaKmNum.toFixed(2),
        duracionMin: Math.round(duracionMinNum),
        esReal: true,
        duracionEstimada,
        coberturaSombraPct: poligonosSombra.length ? Math.round(mejor.cobertura * 100) : null,
        pasos: pasosGeneradosRuta.pasos || [],
        pasosGuiados: pasosGeneradosRuta.guiados || [],
      };
    } catch (err) {
      console.debug('Routing con prioridad de sombra no disponible, usando ruta normal:', err);
      return calcularRutaReal(origen, destino);
    }
  }

  /* ---------------- Calidad del aire (Open-Meteo) ---------------- */

  async function obtenerCalidadAire(lat, lon) {
    // Caché de 10 min por zona (~1 km): la calidad del aire no cambia en
    // minutos y así mover el slider o recalcular la ruta no repite la llamada.
    const claveCache = `manolito_cache_aire_${lat.toFixed(2)}_${lon.toFixed(2)}`;
    const cacheado = cacheLocalObtener(claveCache, CACHE_AIRE_TTL_MS);
    if (cacheado) return cacheado;

    const url = new URL(CONFIG.airQualityUrl, window.location.origin);
    url.searchParams.set('latitude', lat);
    url.searchParams.set('longitude', lon);
    url.searchParams.set('current', ['us_aqi', 'pm2_5', 'pm10', 'ozone', 'nitrogen_dioxide'].join(','));
    url.searchParams.set('timezone', 'auto');

    const datos = await fetchConReintentos(url.toString());
    // Respaldo directo (sep-2026, ADITIVO): si el proxy no consigue datos
    // (devuelve objeto vacío), se pregunta directo a Open-Meteo (admite CORS).
    if (!datos || !datos.current) {
      const directo = new URL('https://air-quality-api.open-meteo.com/v1/air-quality');
      directo.searchParams.set('latitude', lat);
      directo.searchParams.set('longitude', lon);
      directo.searchParams.set('current', ['us_aqi', 'pm2_5', 'pm10', 'ozone', 'nitrogen_dioxide'].join(','));
      directo.searchParams.set('timezone', 'auto');
      const datosDirectos = await fetchConReintentos(directo.toString());
      if (!datosDirectos || !datosDirectos.current) throw new Error('La API de calidad del aire no ha devuelto datos.');
      cacheLocalGuardar(claveCache, datosDirectos.current);
      return datosDirectos.current;
    }
    cacheLocalGuardar(claveCache, datos.current);
    return datos.current;
  }

  function clasificarAQI(valor) {
    if (valor == null || Number.isNaN(valor)) return { etiqueta: t('aqiNoData', 'Sin datos'), color: leerVar('--sky-mid') };
    if (valor <= 50) return { etiqueta: t('aqiGood', 'Buena'), color: leerVar('--breath-good') };
    if (valor <= 100) return { etiqueta: t('aqiModerate', 'Moderada'), color: leerVar('--breath-mid') };
    return { etiqueta: t('aqiBad', 'Mala'), color: leerVar('--breath-bad') };
  }

  function pintarPanelAQI(current) {
    if (!current) return;
    const placeholder = document.getElementById('rsAqiPlaceholder');
    const contenido = document.getElementById('rsAqiContent');
    const categoriaElChk = document.getElementById('rsAqiCategory');
    if (!placeholder || !contenido || !categoriaElChk) return;
    const aqi = current.us_aqi;
    const clasificacion = clasificarAQI(aqi);

    document.getElementById('rsAqiValue').textContent = aqi != null ? Math.round(aqi) : '--';
    const categoriaEl = document.getElementById('rsAqiCategory');
    categoriaEl.textContent = clasificacion.etiqueta;
    categoriaEl.style.color = clasificacion.color;
    categoriaEl.style.background = clasificacion.color + '26';

    document.getElementById('rsPm25').textContent = current.pm2_5 != null ? `${current.pm2_5} µg/m³` : '--';
    document.getElementById('rsPm10').textContent = current.pm10 != null ? `${current.pm10} µg/m³` : '--';
    document.getElementById('rsO3').textContent = current.ozone != null ? `${current.ozone} µg/m³` : '--';
    document.getElementById('rsNo2').textContent = current.nitrogen_dioxide != null ? `${current.nitrogen_dioxide} µg/m³` : '--';

    placeholder.style.display = 'none';
    contenido.style.display = 'block';
  }

  /* ---------------- Marcadores ---------------- */

  let marcadorOrigen = null, marcadorDestino = null;
  let marcadorDestinoMascota = null, mascotaDestino = null;
  let ultimoDestinoMarcador = null;

  function cancelarPuntoMarcado() {
    if (marcadorDestino) { marcadorDestino.remove(); marcadorDestino = null; }
    actualizarMascotaDestino(null);
    map.getSource('puntos-manuales')?.setData(turf.featureCollection([]));
    // (28-nov-2026) Si el origen también se marcó en el mapa (dos pulsaciones
    // largas), la ✕ lo quita igualmente. «Mi ubicación» (GPS) no se toca:
    // solo se limpia cuando el campo origen es EXACTAMENTE el punto marcado.
    const origenMarcado = window.__manolitOrigenPuntoMarcado || null;
    ultimoDestinoMarcador = null;
    puntoOrigenPendiente = null;
    window.__manolitOrigenPuntoMarcado = null;
    mascotaEnPuntoMarcado = false;
    if (typeof inputDestino !== 'undefined' && inputDestino) {
      inputDestino.value = '';
      seleccionPorInput.delete(inputDestino);
    }
    if (origenMarcado && typeof inputOrigen !== 'undefined' && inputOrigen) {
      const selOrigen = seleccionPorInput.get(inputOrigen);
      if (selOrigen && mismoPunto(selOrigen, origenMarcado)) {
        inputOrigen.value = '';
        seleccionPorInput.delete(inputOrigen);
      }
    }
    actualizarBotonCompartirPunto();
  }

  function actualizarBotonCompartirPunto() {
    const boton = document.getElementById('rsBtnCompartirPunto');
    if (!boton) return;
    const hayPunto = Boolean(
      ultimoDestinoMarcador &&
      Number.isFinite(Number(ultimoDestinoMarcador.lat)) &&
      Number.isFinite(Number(ultimoDestinoMarcador.lon))
    );
    boton.classList.toggle('rs-visible', hayPunto);
    boton.hidden = !hayPunto;
    const botonIr = document.getElementById('rsBtnIrAlPunto');
    if (botonIr) botonIr.hidden = !hayPunto;
    const botonQuitar = document.getElementById('rsBtnQuitarPunto');
    if (botonQuitar) botonQuitar.hidden = !hayPunto;
    pintarBotonCalcularPuntos();
    if (hayPunto) acomodarAccionesPunto();
  }

  // Etiqueta del botón de cálculo bajo demanda (28-nov-2026): con dos puntos
  // marcados (o un origen elegido) es «Calcular ruta»; con un solo punto y
  // sin origen, el cálculo saldrá de tu ubicación GPS y lo dice claramente.
  function pintarBotonCalcularPuntos() {
    const botonIr = document.getElementById('rsBtnIrAlPunto');
    if (!botonIr) return;
    const origenMarcado = (ultimoDestinoMarcador && ultimoDestinoMarcador.puntoPartida) || window.__manolitOrigenPuntoMarcado || null;
    const desdeTuUbicacion = !origenMarcado;
    const texto = desdeTuUbicacion
      ? t('calcRouteFromMe', 'Calcular desde tu ubicación')
      : t('calcRoute', 'Calcular ruta');
    const txt = botonIr.querySelector('.rs-ir-txt');
    if (txt) txt.textContent = texto;
    botonIr.title = texto;
    botonIr.setAttribute('aria-label', texto);
  }

  // «Ir al punto» y «Compartir» cuelgan justo debajo de la botonera de cámara
  // (#rsCamCtl, centrada en vertical) con su mismo ancho, así no tapan ningún
  // control sea cual sea el alto de pantalla. Si debajo no caben, se ponen a
  // su lado, nunca encima. El panel de compartir se abre al otro lado de ellos.
  // Las medidas salen de la botonera real para no depender de cifras fijas.
  let acomodoPuntoObservador = null;
  let acomodoPuntoReintentos = 0;
  function acomodarAccionesPunto() {
    const ir = document.getElementById('rsBtnIrAlPunto');
    const compartir = document.getElementById('rsBtnCompartirPunto');
    const quitar = document.getElementById('rsBtnQuitarPunto');
    const pila = document.getElementById('rsCamCtl');
    const cont = ir && ir.parentElement;
    if (!ir || !compartir || !cont) return;
    if (!pila || !pila.offsetWidth) {
      // La botonera de cámara se crea un poco después: reintento corto.
      if (acomodoPuntoReintentos++ < 12) setTimeout(acomodarAccionesPunto, 400);
      return;
    }
    if (!acomodoPuntoObservador && typeof ResizeObserver === 'function') {
      acomodoPuntoObservador = new ResizeObserver(() => acomodarAccionesPunto());
      acomodoPuntoObservador.observe(cont);
      acomodoPuntoObservador.observe(pila);
    }
    const rc = cont.getBoundingClientRect();
    const rp = pila.getBoundingClientRect();
    // left/top/right/bottom se miden desde el borde interior del contenedor.
    const origenX = rc.left + cont.clientLeft;
    const origenY = rc.top + cont.clientTop;
    const anchoCont = cont.clientWidth;
    const altoCont = cont.clientHeight;
    if (!anchoCont || !altoCont) return;
    const lado = Math.round(rp.width);
    const sep = 10;
    const hueco = 8;
    const xPila = rp.left - origenX;
    const bajoPila = rp.bottom - origenY;
    // Tres piezas (28-nov-2026): «Calcular ruta» + Compartir + Quitar punto.
    // SIEMPRE en columna bajo la botonera, encajadas a su borde derecho:
    // nunca a un lado de la pila (rompe la alineación del conjunto).
    const x = xPila;
    const yIr = bajoPila + sep;
    const yCompartir = yIr + lado + hueco;
    const yQuitar = yCompartir + lado + hueco;
    const fijar = (el, top) => {
      if (!el) return;
      const estilo = el.style;
      estilo.setProperty('left', `${Math.round(x)}px`, 'important');
      estilo.setProperty('top', `${Math.round(top)}px`, 'important');
      estilo.setProperty('right', 'auto', 'important');
      estilo.setProperty('bottom', 'auto', 'important');
      estilo.setProperty('width', `${lado}px`, 'important');
      estilo.setProperty('min-width', `${lado}px`, 'important');
      estilo.setProperty('height', `${lado}px`, 'important');
    };
    // «Calcular ruta» es una píldora con texto: se ancla por su borde DERECHO
    // al borde derecho de la pila de cámara y crece hacia la izquierda, así
    // el texto nunca se sale del mapa por la derecha.
    const fijarPildora = (el, top) => {
      if (!el) return;
      const estilo = el.style;
      estilo.setProperty('left', 'auto', 'important');
      estilo.setProperty('right', `${Math.round(anchoCont - (x + lado))}px`, 'important');
      estilo.setProperty('top', `${Math.round(top)}px`, 'important');
      estilo.setProperty('bottom', 'auto', 'important');
      estilo.setProperty('width', 'auto', 'important');
      estilo.setProperty('min-width', `${lado}px`, 'important');
      estilo.setProperty('height', `${lado}px`, 'important');
    };
    fijarPildora(ir, yIr);
    fijar(compartir, yCompartir);
    fijar(quitar, yQuitar);

    const panel = document.getElementById('rsSharePanel');
    if (panel) {
      const hayHuecoIzquierda = x + lado / 2 > anchoCont / 2;
      panel.style.setProperty('top', 'auto', 'important');
      panel.style.setProperty('bottom', `${Math.max(8, Math.round(altoCont - (yCompartir + lado)))}px`, 'important');
      if (hayHuecoIzquierda) {
        panel.style.setProperty('left', 'auto', 'important');
        panel.style.setProperty('right', `${Math.round(anchoCont - (x - hueco))}px`, 'important');
        panel.style.setProperty('max-width', `${Math.max(120, Math.round(x - hueco - 8))}px`, 'important');
      } else {
        panel.style.setProperty('right', 'auto', 'important');
        panel.style.setProperty('left', `${Math.round(x + lado + hueco)}px`, 'important');
        panel.style.setProperty('max-width', `${Math.max(120, Math.round(anchoCont - (x + lado + hueco) - 8))}px`, 'important');
      }
    }
  }

  function cargarPuntoCompartido() {
    let valor = '';
    try { valor = new URLSearchParams(window.location.search).get('manolit-punto') || ''; } catch (e) { return; }
    const partes = valor.split(',').map(Number);
    if (partes.length !== 2 || !partes.every(Number.isFinite)) return;
    const [lat, lon] = partes;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return;
    const destino = { lat, lon, nombre: t('sharedPoint', 'Punto compartido') };
    ultimoDestinoMarcador = destino;
    actualizarBotonCompartirPunto();
    inputDestino.value = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
    mascotaEnPuntoMarcado = true;
    window.__manolitPuntoCompartidoPendiente = { lat, lon };
    map.getSource('puntos-manuales')?.setData(turf.featureCollection([
      turf.point([lon, lat], { tipo: 'destino-compartido' }),
    ]));
    actualizarMascotaDestino(destino, true);
    // essential:true: iOS Safari aborta vuelos no esenciales si llega otro
    // movimiento de cámara, y este NO se debe poder cancelar.
    map.flyTo({ center: [lon, lat], zoom: Math.max(map.getZoom(), 16), duration: 900, essential: true });
    mostrarEstado(t('sharedPointLoaded', 'Punto compartido cargado.'), 'ok');
  }

  function textoCoordenadasPunto(lat, lon) {
    return `${Number(lat).toFixed(6)}, ${Number(lon).toFixed(6)}`;
  }

  function mismoPunto(a, b) {
    return Boolean(
      a && b &&
      Number.isFinite(Number(a.lat)) && Number.isFinite(Number(a.lon)) &&
      Number.isFinite(Number(b.lat)) && Number.isFinite(Number(b.lon)) &&
      Math.abs(Number(a.lat) - Number(b.lat)) <= 0.00001 &&
      Math.abs(Number(a.lon) - Number(b.lon)) <= 0.00001
    );
  }

  // Sin un origen distinto del destino no hay ruta que trazar, pero «Ir al
  // punto» sigue acercando la cámara con Manolit encima, como al marcarlo.
  function acercarAlPuntoMarcado(destino) {
    try {
      actualizarMascotaDestino(destino, true);
      map.flyTo({
        center: [Number(destino.lon), Number(destino.lat)],
        zoom: Math.min(17, Math.max(map.getZoom(), 16)),
        duration: 800,
        essential: true
      });
    } catch (e) { /* la cámara nunca debe romper el cálculo de la ruta */ }
  }

  // Muestra u oculta el atajo «Iniciar caminata» que acompaña al resumen de la
  // ruta (#rsAccionCaminar). Solo cambia su visibilidad.
  function mostrarAtajoCaminar(visible) {
    const caja = document.getElementById('rsAccionCaminar');
    if (!caja) return;
    caja.hidden = !visible;
  }

  // Hay un punto marcado y todavía no se ha trazado la ruta a pie hasta él.
  function puntoMarcadoSinRutaAPie() {
    return Boolean(
      ultimoDestinoMarcador &&
      Number.isFinite(Number(ultimoDestinoMarcador.lat)) &&
      Number.isFinite(Number(ultimoDestinoMarcador.lon)) &&
      !(rutaActual && destinoDeRutaActual === ultimoDestinoMarcador)
    );
  }

  window.manolitAirePuntoCompartidoActual = () => {
    if (!ultimoDestinoMarcador || !Number.isFinite(Number(ultimoDestinoMarcador.lat)) || !Number.isFinite(Number(ultimoDestinoMarcador.lon))) return null;
    const origenGuardado = ultimoDestinoMarcador.puntoPartida || window.__manolitOrigenPuntoMarcado || null;
    return Object.assign({
    lat: Number(ultimoDestinoMarcador.lat),
    lon: Number(ultimoDestinoMarcador.lon),
    nombre: ultimoDestinoMarcador.nombre || t('sharedPoint', 'Punto marcado en el mapa')
    }, origenGuardado && !mismoPunto(origenGuardado, ultimoDestinoMarcador)
      ? { puntoPartida: Object.assign({}, origenGuardado) }
      : {});
  };

  // 08-nov-2026: marcar un punto por coordenadas SIN calcular ruta. Lo usa
  // el botón «Cómo llegar» del anuncio de la feria (index.html): sube el
  // mapa y muestra dónde está el lugar, sin recargar la página. Reutiliza
  // exactamente el mismo marcado que el punto compartido; solo evita pedir
  // geolocalización ni trazar nada: quien quiera la ruta, la pide.
  window.manolitAireMarcarPunto = function (lat, lon, nombre) {
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return false;
    // El mapa puede seguir inicializándose cuando llega el clic (la carga
    // es en cascada). Reintento breve en vez de fallar: hasta ~10 s.
    const marcar = function (intentos) {
      if (!map || !map.getSource || !map.getSource('puntos-manuales')) {
        if (intentos > 0) { setTimeout(function () { marcar(intentos - 1); }, 500); }
        return;
      }
      const destino = { lat: Number(lat), lon: Number(lon), nombre: String(nombre || t('sharedPoint', 'Punto marcado en el mapa')) };
      ultimoDestinoMarcador = destino;
      mascotaEnPuntoMarcado = true;
      window.__manolitPuntoCompartidoPendiente = { lat: destino.lat, lon: destino.lon };
      map.getSource('puntos-manuales').setData(turf.featureCollection([
        turf.point([destino.lon, destino.lat], { tipo: 'destino-compartido' }),
      ]));
      try { actualizarBotonCompartirPunto(); } catch (e) { /* aún no existe */ }
      try { actualizarMascotaDestino(destino, true); } catch (e) { /* sin mascota aún */ }
      try {
        map.flyTo({ center: [destino.lon, destino.lat], zoom: Math.max(map.getZoom(), 16), duration: 900, essential: true });
      } catch (e) { /* la cámara nunca rompe el marcado */ }
    };
    marcar(20);
    return true;
  };

  window.manolitAireCalcularRutaPuntoCompartido = async function (destino, modoForzado) {
    if (!destino || !Number.isFinite(Number(destino.lat)) || !Number.isFinite(Number(destino.lon))) return false;
    try {
      let origen;
      if (modoForzado === 'caminar' && destino.puntoPartida &&
          Number.isFinite(Number(destino.puntoPartida.lat)) && Number.isFinite(Number(destino.puntoPartida.lon)) &&
          !mismoPunto(destino.puntoPartida, destino)) {
        origen = { lat: Number(destino.puntoPartida.lat), lon: Number(destino.puntoPartida.lon), nombre: destino.puntoPartida.nombre || t('pointMap', 'Punto marcado en el mapa') };
      } else if (Number.isFinite(Number(destino.lat)) && Number.isFinite(Number(destino.lon))) {
        const origenElegido = seleccionPorInput.get(inputOrigen);
        if (origenElegido && origenElegido.texto === inputOrigen.value.trim() && !mismoPunto(origenElegido, destino)) {
          origen = origenElegido;
        } else if (inputOrigen.value.trim()) {
          const origenResuelto = await resolverPunto(inputOrigen);
          if (!mismoPunto(origenResuelto, destino)) origen = origenResuelto;
        }
        if (!origen) {
          const ultimaPos = window.__manolitUltimaPos;
          origen = ultimaPos && Number.isFinite(Number(ultimaPos.lat)) && Number.isFinite(Number(ultimaPos.lon)) && !mismoPunto(ultimaPos, destino)
            ? { lat: Number(ultimaPos.lat), lon: Number(ultimaPos.lon), nombre: t('myLocation', 'Mi ubicación') }
            : null;
        }
        if (!origen && navigator.geolocation) {
          mostrarEstado(t('locationAsking', 'Pidiendo permiso de ubicación…'));
          try {
            origen = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
              pos => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, nombre: t('myLocation', 'Mi ubicación') }),
              reject,
              { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
            ));
            window.__manolitUltimaPos = { lat: origen.lat, lon: origen.lon, precisionM: null, ts: Date.now() };
          } catch (errorGps) {
            mostrarEstado(t('chatRouteDenied', 'Sin permiso de ubicación. Selecciona un origen en el panel de rutas.'), 'error');
            acercarAlPuntoMarcado(destino);
            return false;
          }
        }
      } else if (inputOrigen.value.trim()) {
        origen = await resolverPunto(inputOrigen);
      } else {
        const ultima = window.__manolitUltimaPos;
        if (ultima && Number.isFinite(Number(ultima.lat)) && Number.isFinite(Number(ultima.lon))) {
          origen = { lat: Number(ultima.lat), lon: Number(ultima.lon), nombre: t('myLocation', 'Mi ubicación') };
        } else if (navigator.geolocation) {
          mostrarEstado(t('locationAsking', 'Pidiendo permiso de ubicación…'));
          try {
            origen = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
              pos => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude, nombre: t('myLocation', 'Mi ubicación') }),
              reject,
              { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 }
            ));
          } catch (errorGps) {
            mostrarEstado(t('chatRouteDenied', 'Sin permiso de ubicación no puedo salir desde donde estás. Escribe un origen en el panel de rutas.'), 'error');
            return false;
          }
          window.__manolitUltimaPos = { lat: origen.lat, lon: origen.lon, precisionM: null, ts: Date.now() };
        } else {
          mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
          return false;
        }
      }
      if (!origen) {
        mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
        acercarAlPuntoMarcado(destino);
        return false;
      }
      if (modoForzado === 'caminar' && destino.puntoPartida &&
          Number.isFinite(Number(destino.puntoPartida.lat)) && Number.isFinite(Number(destino.puntoPartida.lon)) &&
          !mismoPunto(destino.puntoPartida, destino)) {
        origen = { lat: Number(destino.puntoPartida.lat), lon: Number(destino.puntoPartida.lon), nombre: destino.puntoPartida.nombre || t('pointMap', 'Punto marcado en el mapa') };
      }
      if (mismoPunto(origen, destino)) {
        mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
        acercarAlPuntoMarcado(destino);
        return false;
      }
      const destinoPunto = { ...destino, lat: Number(destino.lat), lon: Number(destino.lon), nombre: destino.nombre || t('sharedPoint', 'Punto marcado en el mapa') };
      // Tu ubicación no se guarda como punto de partida fijo: cada vez se
      // vuelve a leer, así la ruta sale de donde estás ahora y no de donde
      // estabas la primera vez. Solo un origen elegido a mano se recuerda.
      const nombreMiUbicacion = t('myLocation', 'Mi ubicación');
      const origenEsMiUbicacion = origen.nombre === nombreMiUbicacion;
      const recordarOrigen = () => {
        if (origenEsMiUbicacion) {
          delete destinoPunto.puntoPartida;
          window.__manolitOrigenPuntoMarcado = null;
        } else {
          destinoPunto.puntoPartida = { lat: origen.lat, lon: origen.lon, nombre: origen.nombre || '' };
          window.__manolitOrigenPuntoMarcado = { ...destinoPunto.puntoPartida };
        }
        ultimoDestinoMarcador = destinoPunto;
        actualizarBotonCompartirPunto();
      };
      puntoOrigenPendiente = null;
      seleccionPorInput.set(inputOrigen, origen);
      if (!inputOrigen.value.trim()) {
        inputOrigen.value = origenEsMiUbicacion ? nombreMiUbicacion : textoCoordenadasPunto(origen.lat, origen.lon);
      }
      seleccionPorInput.set(inputOrigen, { ...origen, texto: inputOrigen.value.trim() });
      inputDestino.value = textoCoordenadasPunto(destinoPunto.lat, destinoPunto.lon);
      // Con .texto puesto, el resumen por pestañas (lanzarResumenesModos)
      // reutiliza este punto en vez de intentar geocodificar las
      // coordenadas como si fueran una dirección de texto: antes esa
      // búsqueda fallaba sola y borraba a los pocos segundos el resumen
      // que el motor activo ya había pintado bien.
      seleccionPorInput.set(inputDestino, { ...destinoPunto, texto: inputDestino.value });
      if (modoForzado) {
        window.__manolitoModoRuta = modoForzado;
        sincronizarBotonesModo();
      }
      if (modoForzado === 'bici' && typeof window.manolitAirePlanificarRutaBici === 'function') {
        const res = await window.manolitAirePlanificarRutaBici(inputOrigen.value, textoCoordenadasPunto(destinoPunto.lat, destinoPunto.lon), { origen, destino: destinoPunto });
        if (res) recordarOrigen();
        return Boolean(res);
      }
      if (modoForzado === 'coche' && window.manolitoViaje && typeof window.manolitoViaje.planificar === 'function') {
        const res = await window.manolitoViaje.planificar(inputOrigen.value, textoCoordenadasPunto(destinoPunto.lat, destinoPunto.lon), { origenCoordenadas: origen, destinoCoordenadas: destinoPunto });
        if (res) recordarOrigen();
        return Boolean(res);
      }
      const ruta = await ejecutarBusquedaConPuntos(origen, destinoPunto);
      if (ruta && ruta.esReal === true) recordarOrigen();
      return Boolean(ruta && ruta.esReal === true);
    } catch (error) {
      mostrarEstado(error.message || t('errorSearch', 'No se ha podido calcular la ruta.'), 'error');
      return false;
    }
  };

  function actualizarMascotaDestino(destino, forzar) {
    if (marcadorDestinoMascota) marcadorDestinoMascota.remove();
    if (mascotaDestino) mascotaDestino.destroy();
    marcadorDestinoMascota = null;
    mascotaDestino = null;
    actualizarBotonCompartirPunto();
    const btnCaminar = document.getElementById('rsBtnWalk');
    if (!destino || (!forzar && (!btnCaminar || !btnCaminar.classList.contains('rs-activo'))) ||
        typeof window.ManolitWalker !== 'function') return;
    try {
      mascotaDestino = new window.ManolitWalker({ size: 40 });
      mascotaDestino.setIdle();
      marcadorDestinoMascota = new maplibregl.Marker({
        element: mascotaDestino.element,
        rotationAlignment: 'viewport',
        pitchAlignment: 'viewport',
        anchor: 'center',
        offset: [0, -10],
      }).setLngLat([destino.lon, destino.lat]).addTo(map);
    } catch (e) {
      marcadorDestinoMascota = null;
      mascotaDestino = null;
    }
  }

  function pintarMarcadores(origen, destino) {
    const puntoMarcado = mascotaEnPuntoMarcado;
    mascotaEnPuntoMarcado = false;
    if (marcadorOrigen) marcadorOrigen.remove();
    if (marcadorDestino) marcadorDestino.remove();
    actualizarMascotaDestino(null);
    ultimoDestinoMarcador = destino;

    const pin = (color) => {
      const el = document.createElement('div');
      el.style.cssText = `position:absolute;top:0;left:0;width:16px;height:16px;border-radius:50%;background:${color};border:3px solid var(--paper);box-shadow:0 0 0 2px ${color}66;`;
      return el;
    };

    if (!puntoMarcado) {
      marcadorOrigen = new maplibregl.Marker({ element: pin(leerVar('--accent') || '#00f2ff') })
        .setLngLat([origen.lon, origen.lat])
        .setPopup(new maplibregl.Popup().setHTML(`<b>${t('origin', 'Origen')}</b><br>${origen.nombre}`))
        .addTo(map);

      marcadorDestino = new maplibregl.Marker({ element: pin(leerVar('--sky-deep') || '#0E3B47') })
        .setLngLat([destino.lon, destino.lat])
        .setPopup(new maplibregl.Popup().setHTML(`<b>${t('destiny', 'Destino')}</b><br>${destino.nombre}`))
        .addTo(map);
    }
    actualizarMascotaDestino(destino, puntoMarcado);
    actualizarBotonCompartirPunto();
  }

  /* ---------------- UI principal ---------------- */

  const inputOrigen = document.getElementById('rsOrigen');
  const inputDestino = document.getElementById('rsDestino');
  const btnBuscar = document.getElementById('rsBuscarBtn');
  const statusEl = document.getElementById('rsStatus');
  // AÑADIDO: la tarjeta de resumen de ruta («Ruta: X km · Y min») vive DENTRO
  // del mapa, no encima. Solo se mueve su etiqueta contenedora; el resto de
  // mensajes de estado siguen apareciendo donde siempre, fuera del mapa.
  const etiquetaEstado = statusEl ? statusEl.closest('label.rs-status-toggle') : null;
  function fijarTarjetaRutaFlotante(dentro) {
    if (!etiquetaEstado || !contenedorMapa) return;
    if (dentro) {
      if (etiquetaEstado.parentElement === contenedorMapa) return;
      if (!etiquetaEstado.__sitioOriginal) {
        etiquetaEstado.__sitioOriginal = {
          padre: etiquetaEstado.parentElement,
          antes: etiquetaEstado.nextElementSibling
        };
      }
      contenedorMapa.appendChild(etiquetaEstado);
    } else {
      const sitio = etiquetaEstado.__sitioOriginal;
      if (!sitio || etiquetaEstado.parentElement !== contenedorMapa) return;
      sitio.padre.insertBefore(etiquetaEstado, sitio.antes);
    }
  }

  function mostrarEstado(texto, tipo) {
    statusEl.classList.remove('rs-status-ruta');
    fijarTarjetaRutaFlotante(false);
    statusEl.textContent = texto;
    statusEl.style.color = tipo === 'error' ? leerVar('--breath-bad') : tipo === 'ok' ? leerVar('--breath-good') : leerVar('--sky-mid');
  }

  function ponerCargando(cargando) {
    btnBuscar.disabled = cargando;
    btnBuscar.textContent = cargando ? t('searching', 'Buscando…') : t('searchBtn', 'Buscar ruta');
  }

  /* ---------------- Autocompletado tipo Google (Nominatim) ---------------- */

  const seleccionPorInput = new Map();

  let centroAutocompletadoCache = null;
  let promesaCentroAutocompletado = null;

  async function obtenerCentroPreferido(input) {
    const origenElegido = input === inputDestino ? seleccionPorInput.get(inputOrigen) : null;
    // El centro del mapa es la "zona que estás mirando" (como en Google
    // Maps): si te mueves a otra ciudad y buscas, las sugerencias son de ESE
    // lugar aunque el GPS diga otra cosa. Solo le gana un origen ya elegido.
    let centroMapa = null;
    try {
      const c = map && map.getCenter ? map.getCenter() : null;
      if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
        centroMapa = { lat: c.lat, lon: c.lng };
      }
    } catch (eMapa) { /* el mapa aún no está listo: se sigue sin él */ }
    for (const punto of [origenElegido, origenParaAutoRuta, centroMapa, window.__manolitUltimaPos]) {
      if (punto && Number.isFinite(Number(punto.lat)) && Number.isFinite(Number(punto.lon))) {
        return { lat: Number(punto.lat), lon: Number(punto.lon) };
      }
    }

    if (centroAutocompletadoCache && Date.now() - centroAutocompletadoCache.ts < 5 * 60 * 1000) {
      return centroAutocompletadoCache.punto;
    }
    // Solo aprovecha GPS si ya está autorizado: escribir en el buscador no
    // dispara una solicitud de permiso ni enciende el GPS del móvil.
    if (!navigator.geolocation || !navigator.permissions?.query) return null;
    if (!promesaCentroAutocompletado) {
      promesaCentroAutocompletado = (async () => {
        try {
          const permiso = await navigator.permissions.query({ name: 'geolocation' });
          if (permiso.state !== 'granted') return null;
          return await new Promise((resolve) => {
            navigator.geolocation.getCurrentPosition(
              (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
              () => resolve(null),
              { enableHighAccuracy: false, timeout: 1500, maximumAge: 5 * 60 * 1000 }
            );
          });
        } catch (e) {
          return null;
        }
      })();
    }
    const punto = await promesaCentroAutocompletado;
    promesaCentroAutocompletado = null;
    if (punto) centroAutocompletadoCache = { punto, ts: Date.now() };
    return punto;
  }

  function aplicarPreferenciaCercania(url, punto) {
    if (!punto) return;
    const medioGrado = 0.45;
    const lonGrados = Math.min(8, medioGrado / Math.max(0.2, Math.cos(punto.lat * Math.PI / 180)));
    // Nominatim prioriza esta zona, pero bounded=0 mantiene resultados de
    // cualquier país para que una búsqueda explícita siga siendo mundial.
    url.searchParams.set('viewbox', [
      punto.lon - lonGrados, punto.lat + medioGrado,
      punto.lon + lonGrados, punto.lat - medioGrado,
    ].join(','));
    url.searchParams.set('bounded', '0');
  }

  // Mismo pin direccional que usan las fuentes de agua (ICONO_DIRECCION en
  // js/fuentes-agua.js, copiado tal cual): logo Manolit inclinado, con su
  // resplandor y la vesica oscura para leerse sobre cualquier fondo.
  const ICONO_UBICACION_SUGERENCIA =
    '<svg class="rs-sug-icono-ubicacion" viewBox="-30 0 260 320" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" focusable="false">' +
    '<defs><filter id="glowSugUbicacion" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="5" result="blur"/><feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>' +
    '<g transform="rotate(18 100 160)" filter="url(#glowSugUbicacion)">' +
    '<path d="M100,30 C30,110 30,210 100,290 C170,210 170,110 100,30 Z" fill="rgba(8,12,20,0.92)" stroke="#ff2a4b" stroke-width="13" stroke-linejoin="round"/>' +
    '<circle cx="100" cy="150" r="45" fill="none" stroke="#ffcc00" stroke-width="11"/>' +
    '<path d="M100,146 C75,121 75,171 100,146 C125,121 125,171 100,146 Z" fill="none" stroke="#ff2a4b" stroke-width="13" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M60,165 Q80,155 100,165 T140,165" fill="none" stroke="#00e5ff" stroke-width="11" stroke-linecap="round"/>' +
    '<path d="M65,180 Q82.5,172 100,180 T135,180" fill="none" stroke="#00e5ff" stroke-width="9" stroke-linecap="round"/>' +
    '</g></svg>';

  function crearAutocompletado(input, contenedorSugerenciasId) {
    const contenedor = document.getElementById(contenedorSugerenciasId);
    if (!contenedor) return;

    let temporizador = null;
    let controladorActual = null;
    let indiceActivo = -1;
    let ultimosResultados = [];
    const esOrigen = input === inputOrigen;

    // «Mi ubicación» como primera opción, al estilo Google Maps: sale al
    // enfocar el campo de origen vacío y encabeza las sugerencias al
    // escribir, para que buscar DESDE donde estás cueste un toque.
    function sugerenciaMiUbicacion() {
      return {
        miUbicacion: true,
        nombre: t('myLocation', 'Mi ubicación'),
        detalle: '',
        texto: t('myLocation', 'Mi ubicación'),
      };
    }

    function elegirMiUbicacion() {
      const texto = t('myLocation', 'Mi ubicación');
      const poner = (lat, lon) => {
        input.value = texto;
        seleccionPorInput.set(input, { lat, lon, nombre: texto, texto });
        contenedor.innerHTML = '';
        contenedor.style.display = 'none';
        indiceActivo = -1;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      };
      const ultima = window.__manolitUltimaPos;
      if (ultima && Number.isFinite(Number(ultima.lat)) && Number.isFinite(Number(ultima.lon))) {
        poner(Number(ultima.lat), Number(ultima.lon));
        return;
      }
      if (!('geolocation' in navigator)) return;
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          try { window.__manolitUltimaPos = { lat: pos.coords.latitude, lon: pos.coords.longitude, precisionM: pos.coords.accuracy, ts: Date.now() }; } catch (e) { }
          poner(pos.coords.latitude, pos.coords.longitude);
        },
        () => {
          contenedor.innerHTML = '';
          contenedor.style.display = 'none';
          input.setAttribute('aria-expanded', 'false');
          mostrarEstado(t('locationDenied', 'No se ha podido obtener tu ubicación (¿has denegado el permiso?).'), 'error');
        },
        { enableHighAccuracy: false, timeout: 4000, maximumAge: 60000 }
      );
    }

    // «Mi ubicación» se ofrece tanto en origen como en destino (como Google
    // Maps), pero si ya está elegida en el OTRO campo no se repite aquí.
    function ofreceMiUbicacion() {
      if (!('geolocation' in navigator)) return false;
      const otro = esOrigen ? inputDestino : inputOrigen;
      const nombre = t('myLocation', 'Mi ubicación');
      const textoOtro = otro.value.trim();
      const seleccionOtro = seleccionPorInput.get(otro);
      const yaElegidaEnElOtro = textoOtro === nombre ||
        Boolean(seleccionOtro && seleccionOtro.nombre === nombre && seleccionOtro.texto === textoOtro);
      return !yaElegidaEnElOtro;
    }

    input.addEventListener('input', () => {
      seleccionPorInput.delete(input);
      indiceActivo = -1;
      const texto = input.value.trim();

      clearTimeout(temporizador);
      if (texto.length < 3) {
        contenedor.innerHTML = '';
        contenedor.style.display = 'none';
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
        return;
      }

      temporizador = setTimeout(async () => {
        if (controladorActual) controladorActual.abort();
        controladorActual = new AbortController();

        try {
          const centroCercano = await obtenerCentroPreferido(input);
          const idiomaDoc = (document.documentElement.lang || 'es').split('-')[0];
          const opcionesFetch = {
            headers: { 'Accept-Language': idiomaDoc },
            signal: controladorActual.signal,
          };

          // Autocompletado mientras se escribe: Photon (vía el proxy propio
          // /geo-sugerencias). Nominatim prohíbe búsqueda por tecleo en su
          // política de uso; Photon no, y acepta sesgo lat/lon hacia la zona
          // visible del mapa, como hace Google Maps.
          let resultados = null;
          try {
            const url = new URL(CONFIG.sugerenciasUrl, window.location.origin);
            url.searchParams.set('q', texto);
            if (centroCercano) {
              url.searchParams.set('lat', centroCercano.lat.toFixed(2));
              url.searchParams.set('lon', centroCercano.lon.toFixed(2));
            }
            url.searchParams.set('lang', idiomaDoc);

            const resp = await fetch(url.toString(), opcionesFetch);
            if (!resp.ok) throw new Error('HTTP ' + resp.status);
            const lugares = await resp.json();
            // El proxy devuelve [{name, detail, lat, lon, type}]: se
            // normaliza una sola vez al formato del desplegable.
            resultados = (Array.isArray(lugares) ? lugares : [])
              .filter((l) => l && Number.isFinite(Number(l.lat)) && Number.isFinite(Number(l.lon)))
              .map((l) => {
                const nombre = String(l.name || '');
                const detalle = String(l.detail || '');
                return {
                  lat: Number(l.lat),
                  lon: Number(l.lon),
                  nombre: nombre,
                  detalle: detalle,
                  texto: detalle ? nombre + ', ' + detalle : nombre,
                };
              })
              .filter((l) => l.texto);
          } catch (ePhoton) {
            if (ePhoton.name === 'AbortError') throw ePhoton;
            resultados = null; // cae al respaldo Nominatim
          }

          // Respaldo: si el proxy de sugerencias no existe todavía en el
          // despliegue o Photon está caído, se consulta Nominatim como antes
          // para que el desplegable nunca se quede mudo.
          if (!resultados) {
            const url = new URL(CONFIG.nominatimUrl, window.location.origin);
            url.searchParams.set('q', texto);
            url.searchParams.set('format', 'json');
            url.searchParams.set('limit', '8');
            url.searchParams.set('addressdetails', '1');
            aplicarPreferenciaCercania(url, centroCercano);
            const resp = await fetch(url.toString(), opcionesFetch);
            const datos = await resp.json();
            resultados = (Array.isArray(datos) ? datos : [])
              .filter((r) => r && r.lat != null && r.lon != null && r.display_name)
              .map((r) => {
                const partes = String(r.display_name).split(',');
                return {
                  lat: parseFloat(r.lat),
                  lon: parseFloat(r.lon),
                  nombre: partes[0].trim(),
                  detalle: partes.slice(1).join(',').trim(),
                  texto: String(r.display_name),
                };
              });
          }
          pintarSugerencias(resultados, texto, { conMiUbicacion: false });
        } catch (e) {
          if (e.name !== 'AbortError') contenedor.innerHTML = '';
        }
      }, 350);
    });

    function escHtml(s) {
      return String(s).replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      }[c]));
    }

    function reordenarPorCiudadEscrita(resultados, textoOriginal) {
      const textoLower = textoOriginal.toLowerCase();
      // Si el texto escrito menciona una ciudad/zona del resultado (p. ej.
      // «calle X, Sevilla»), ese resultado sube arriba.
      const coincide = (r) => (r.nombre + ',' + r.detalle).toLowerCase().split(',')
        .map((p) => p.trim())
        .some((p) => p.length >= 3 && textoLower.includes(p)) ? 1 : 0;
      return [...resultados].sort((a, b) => coincide(b) - coincide(a));
    }

    function seleccionarSugerencia(r) {
      if (r && r.miUbicacion) { elegirMiUbicacion(); return; }
      input.value = r.texto;
      seleccionPorInput.set(input, {
        lat: r.lat,
        lon: r.lon,
        nombre: r.texto,
        texto: r.texto,
      });
      contenedor.innerHTML = '';
      contenedor.style.display = 'none';
      indiceActivo = -1;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }

    function resaltarActivo() {
      const items = contenedor.querySelectorAll('li[data-idx]');
      // El resaltado lo pone la hoja de estilos con aria-selected (mismos
      // colores fijos que al pasar el ratón), sin colores en línea.
      items.forEach((li, i) => {
        li.style.background = '';
        li.setAttribute('aria-selected', i === indiceActivo ? 'true' : 'false');
      });
      // Patrón combobox: el foco queda en el input y el lector de pantalla
      // sabe qué opción está activa por aria-activedescendant.
      if (indiceActivo >= 0 && items[indiceActivo]) {
        items[indiceActivo].scrollIntoView({ block: 'nearest' });
        input.setAttribute('aria-activedescendant', items[indiceActivo].id);
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    }

    function pintarSugerencias(resultados, textoOriginal, opciones) {
      opciones = opciones || {};
      ultimosResultados = [];
      // «Mi ubicación» solo ocupa fila al enfocar un campo vacío
      // (opciones.conMiUbicacion:true); al escribir una calle no entra en
      // la lista, dejando sitio a más resultados reales en el mismo alto.
      const conMiUbicacion = Boolean(opciones.conMiUbicacion) && ofreceMiUbicacion();
      const items = [];
      if (conMiUbicacion) items.push(sugerenciaMiUbicacion());
      if (resultados && resultados.length) {
        items.push(...reordenarPorCiudadEscrita(resultados, textoOriginal));
      }
      if (!items.length) {
        contenedor.innerHTML = `<li class="rs-sug-empty" role="option" aria-disabled="true">${t('noResults', 'Sin resultados')}</li>`;
        contenedor.style.display = 'block';
        input.setAttribute('aria-expanded', 'true');
        return;
      }
      // Sin resultados de lugares pero con «Mi ubicación» encima: se avisa
      // igualmente debajo, sin ocultar la opción del GPS.
      const sinResultadosLugares = !resultados || !resultados.length;
      ultimosResultados = items;
      indiceActivo = -1;

      contenedor.innerHTML = items
        .map((r, i) => {
          const clase = r.miUbicacion ? ' class="rs-sug-ubicacion"' : '';
          // «Mi ubicación» lleva delante el mismo pin direccional que usan
          // las fuentes de agua (ICONO_DIRECCION en js/fuentes-agua.js): el
          // logo Manolit inclinado, idéntico trazo y colores, sin inventar
          // un icono nuevo.
          const icono = r.miUbicacion ? ICONO_UBICACION_SUGERENCIA : '';
          return `<li data-idx="${i}" id="${contenedorSugerenciasId}-opt-${i}" role="option" aria-selected="false"${clase}>
            <span class="rs-sug-linea1">${icono}${escHtml(r.nombre)}</span>
            <span class="rs-sug-linea2">${escHtml(r.detalle)}</span>
          </li>`;
        })
        .join('') +
        (sinResultadosLugares && !opciones.silenciarNota
          ? `<li class="rs-sug-empty" role="option" aria-disabled="true">${t('noResults', 'Sin resultados')}</li>`
          : '');
      contenedor.style.display = 'block';
      input.setAttribute('aria-expanded', 'true');
      input.removeAttribute('aria-activedescendant');

      contenedor.querySelectorAll('li[data-idx]').forEach((li) => {
        li.addEventListener('click', () => seleccionarSugerencia(items[Number(li.dataset.idx)]));
      });
    }

    // Al enfocar un campo vacío se ofrece «Mi ubicación» directamente,
    // como hace Google Maps, sin obligar a escribir nada. Al escribir una
    // calle, en cambio, ya NO aparece: ese hueco lo ocupan las calles
    // encontradas, para que quepan más sin agrandar el cuadro.
    input.addEventListener('focus', () => {
      if (input.value.trim()) return;
      if (!ofreceMiUbicacion()) return;
      pintarSugerencias([], '', { silenciarNota: true, conMiUbicacion: true });
    });

    input.addEventListener('keydown', (e) => {
      const visible = contenedor.style.display !== 'none' && ultimosResultados.length > 0;
      if (!visible) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        indiceActivo = (indiceActivo + 1) % ultimosResultados.length;
        resaltarActivo();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        indiceActivo = (indiceActivo - 1 + ultimosResultados.length) % ultimosResultados.length;
        resaltarActivo();
      } else if (e.key === 'Enter' && indiceActivo >= 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        seleccionarSugerencia(ultimosResultados[indiceActivo]);
      } else if (e.key === 'Escape') {
        contenedor.style.display = 'none';
        indiceActivo = -1;
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      }
    });

    document.addEventListener('click', (e) => {
      if (e.target !== input && !contenedor.contains(e.target)) {
        contenedor.style.display = 'none';
        input.setAttribute('aria-expanded', 'false');
        input.removeAttribute('aria-activedescendant');
      }
    });
  }

  crearAutocompletado(inputOrigen, 'rsSugerenciasOrigen');
  crearAutocompletado(inputDestino, 'rsSugerenciasDestino');

  async function resolverPunto(input) {
    const seleccionado = seleccionPorInput.get(input);
    const texto = input.value.trim();
    if (seleccionado && seleccionado.texto === texto) return seleccionado;
    return geocodificar(texto, input);
  }

  /* -------- Resalte seguro desde el buscador (fuera del ámbito del mapa) --
     El buscador llama a estas funciones; si el módulo del mapa aún no
     arrancó, no pasa nada (guard de tipo). */
  function resaltarLugarBuscado(geometria) {
    try { window.manolitAireMarcarLugarBuscado?.(geometria || null); } catch (e) { }
  }
  function encuadrarLugarBuscado(geometria) {
    try { return window.manolitAireEncuadrarGeometria ? window.manolitAireEncuadrarGeometria(geometria) : false; } catch (e) { return false; }
  }

  async function manejarBusqueda(origenDirecto, destinoDirecto) {
    if (origenDirecto && destinoDirecto) {
      return ejecutarBusquedaConPuntos(origenDirecto, destinoDirecto);
    }

    const textoOrigen = inputOrigen.value.trim();
    const textoDestino = inputDestino.value.trim();
    // BÚSQUEDA DE UN SOLO SITIO (nov-2026): si solo hay texto en UN campo
    // (origen o destino) y el otro está vacío, ese texto se toma como el
    // lugar a buscar: se geocodifica y el mapa lleva hasta él, sin exigir
    // marcar origen y destino a la vez. Mismo flujo que siempre: si hay los
    // dos textos, se calcula la ruta; si solo hay destino, origen = GPS.
    if (textoOrigen && !textoDestino) {
      ponerCargando(true);
      mostrarEstado(t('geocoding', 'Geocodificando direcciones…'));
      try {
        const punto = await resolverPunto(inputOrigen);
        seleccionPorInput.delete(inputOrigen); // era una búsqueda, no un origen fijado
        inputOrigen.value = '';
        seleccionPorInput.set(inputDestino, punto);
        inputDestino.value = punto.nombre || textoOrigen;
        mostrarEstado(t('placeFound', 'Lugar encontrado. Ya puedes verlo en el mapa o trazarte la ruta desde aquí.'), 'ok');
        ponerCargando(false);
        // Resalte del área/calle buscada como hace Google (aditivo): el
        // polígono manda para encuadrar; sin él, vuelo al punto de siempre.
        let encuadrado = false;
        try {
          const conPoligono = await geocodificarConPoligono(textoOrigen, inputOrigen);
          if (conPoligono && conPoligono.geometria) {
            resaltarLugarBuscado(conPoligono.geometria);
            encuadrado = encuadrarLugarBuscado(conPoligono.geometria);
          }
        } catch (e) { /* resalte decorativo */ }
        if (!encuadrado) resaltarLugarBuscado(null);
        if (!encuadrado) map.flyTo({ center: [punto.lon, punto.lat], zoom: Math.max(map.getZoom(), 15), duration: 1200 });
        // Solo se ha PEDIDO MIRAR un lugar: sin origen no hay distancias que
        // mostrar. Se limpian los resúmenes bici/coche de una búsqueda
        // anterior para que no aparezcan cifras sin sentido (km/min desde un
        // punto que el usuario nunca pidió).
        try {
          document.getElementById('rsResumenBici')?.querySelector('.rs-res-min')?.closest('.rs-res-modo')?.remove();
          document.getElementById('rsResumenCoche')?.querySelector('.rs-res-min')?.closest('.rs-res-modo')?.remove();
        } catch (e) { /* sin resúmenes previos: nada que limpiar */ }
      } catch (err) {
        console.debug(err);
        mostrarEstado(err.message || t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
        ponerCargando(false);
      }
      return;
    }
    if (!textoDestino) {
      mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
      return;
    }
    // Origen vacio = «desde mi ubicacion», como en Google Maps: se usa la
    // ultima posicion GPS conocida o, si no hay, se pide una vez (pulsar
    // «Buscar ruta» ya es el gesto explicito que justifica el permiso).
    if (!textoOrigen) {
      const ultima = window.__manolitUltimaPos;
      if (ultima && Number.isFinite(Number(ultima.lat)) && Number.isFinite(Number(ultima.lon))) {
        const nombreUbicacion = t('myLocation', 'Mi ubicación');
        seleccionPorInput.set(inputOrigen, { lat: Number(ultima.lat), lon: Number(ultima.lon), nombre: nombreUbicacion, texto: nombreUbicacion });
        inputOrigen.value = nombreUbicacion;
        return manejarBusqueda();
      }
      if (navigator.geolocation) {
        mostrarEstado(t('locationAsking', 'Pidiendo permiso de ubicación…'));
        return new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              try { window.__manolitUltimaPos = { lat: pos.coords.latitude, lon: pos.coords.longitude, precisionM: pos.coords.accuracy, ts: Date.now() }; } catch (e) {}
              const nombreUbicacion = t('myLocation', 'Mi ubicación');
              seleccionPorInput.set(inputOrigen, { lat: pos.coords.latitude, lon: pos.coords.longitude, nombre: nombreUbicacion, texto: nombreUbicacion });
              inputOrigen.value = nombreUbicacion;
              resolve(manejarBusqueda());
            },
            () => { mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error'); resolve(null); },
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 5 * 60 * 1000 }
          );
        });
      }
      mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
      return;
    }

    ponerCargando(true);
    mostrarEstado(t('geocoding', 'Geocodificando direcciones…'));

    try {
      const [origen, destino] = await Promise.all([resolverPunto(inputOrigen), resolverPunto(inputDestino)]);
      await ejecutarBusquedaConPuntos(origen, destino);
    } catch (err) {
      console.debug(err);
      mostrarEstado(err.message || t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
      ponerCargando(false);
    }
  }

  // Puente aditivo para la búsqueda de agua desde el chat. Reutiliza el
  // mismo cálculo peatonal y sus preferencias actuales (sombra/invierno),
  // sin cambiar el estado de los interruptores ni la lógica de los árboles.
  window.manolitAireCalcularRutaAgua = async function (origen, destino) {
    const puntoValido = punto => punto && Number.isFinite(Number(punto.lat)) && Number.isFinite(Number(punto.lon));
    if (!puntoValido(origen) || !puntoValido(destino)) throw new Error('Los puntos de la ruta no son válidos.');
    const escaparHtml = texto => String(texto).replace(/[&<>"']/g, caracter => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[caracter]);
    const origenSeguro = {
      lat: Number(origen.lat), lon: Number(origen.lon),
      nombre: escaparHtml(origen.nombre || 'Mi ubicación')
    };
    const destinoSeguro = {
      lat: Number(destino.lat), lon: Number(destino.lon),
      nombre: escaparHtml(destino.nombre || 'Fuente pública de agua')
    };
    const rutaCalculada = await ejecutarBusquedaConPuntos(origenSeguro, destinoSeguro);
    if (!rutaCalculada || rutaCalculada.esReal !== true) return false;
    try {
      const source = map.getSource('ruta');
      const data = source && (source._data || (source.serialize && source.serialize().data));
      const feature = data && data.type === 'Feature' ? data :
        (data && Array.isArray(data.features) ? data.features.find(item => item && item.geometry) : null);
      const coordinates = feature && feature.geometry && feature.geometry.coordinates;
      const end = Array.isArray(coordinates) && coordinates[coordinates.length - 1];
      return Array.isArray(end) && Math.abs(end[0] - destinoSeguro.lon) < 0.005 &&
        Math.abs(end[1] - destinoSeguro.lat) < 0.005;
    } catch (error) {
      return false;
    }
  };

  /* ---------------- Indicaciones paso a paso accesibles ----------------
     (sep-2026) Todo el motor A11Y (guía por voz, lectura de indicaciones,
     permiso de voz, lista accesible) vive ahora en js/a11y-guia.js, un
     módulo propio. Aquí solo se le delega con window.ManolitA11y. */

  window.manolitAireCalcularRutaParada = async function (destino) {
    if (!destino || !Number.isFinite(Number(destino.lat)) || !Number.isFinite(Number(destino.lon))) return false;
    const origenElegido = seleccionPorInput.get(inputOrigen);
    const origen = origenElegido || await resolverPunto(inputOrigen);
    const destinoParada = { lat: Number(destino.lat), lon: Number(destino.lon), nombre: destino.nombre || 'Parada', texto: destino.nombre || 'Parada' };
    seleccionPorInput.set(inputDestino, destinoParada);
    inputDestino.value = destinoParada.nombre;
    return ejecutarBusquedaConPuntos(origen, destinoParada);
  };

  async function ejecutarBusquedaConPuntos(origen, destino) {
    ponerCargando(true);
    mostrarEstado(t('calculating', 'Calculando ruta real por calles…'));
    // Con ruta real el resalte del lugar buscado sobra: la ruta ya guía.
    try { resaltarLugarBuscado(null); } catch (e) { }

    try {
      const ruta = await calcularRutaConPrioridadSombra(origen, destino);

      // Control manual total (sep-2026, corrección por ): NINGUNA casilla se auto-marca nunca. Al abrir la app solo
      // vienen marcadas «Edificios 3D» y «Nubes»; el resto se elige a mano.
      // Buscar una ruta ya ES una orden explícita, así que la ruta se
      // muestra igualmente, pero sin tocar las casillas: las capas se
      // hacen visibles directamente en el mapa (las capas nacen visibles;
      // esto solo importa si el usuario las había ocultado a mano antes).
      ['capa-ruta', 'capa-ruta-outline', 'capa-ruta-glow', 'capa-ruta-sombra', 'capa-ruta-sombra-outline', 'capa-ruta-recorrida']
        .forEach((idCapa) => {
          try { if (map.getLayer(idCapa)) map.setLayoutProperty(idCapa, 'visibility', 'visible'); } catch (e) { /* capa aún no creada */ }
        });
      map.getSource('ruta').setData(turf.feature(ruta.geojson));
      limpiarTramoRecorrido(); // ruta nueva: el gris de la caminata anterior sobra
      // Tramos fantasma: si «Sombras» está apagada, la ruta nueva sale
      // limpia (sin marcas cian/naranja) y hay que borrar los tramos
      // CONGELADOS de la ruta anterior, si no, las marcas viejas se
      // quedaban pintadas encima de la ruta nueva. Con «Sombras»
      // encendida, los tramos nuevos se calculan unas líneas más abajo
      // (actualizarTramosSombraRuta) y machacan a los viejos.
      if (!document.getElementById('rsToggleSombras')?.checked) {
        map.getSource('ruta-sombra')?.setData(turf.featureCollection([]));
        mostrarBadgeSombra(null);
      }
      map.getSource('puntos-manuales')?.setData(turf.featureCollection([]));
      map.getSource('precision-ubicacion')?.setData(turf.featureCollection([]));
      pintarMarcadores(origen, destino);

      const bounds = ruta.geojson.coordinates.reduce(
        (b, c) => b.extend(c),
        new maplibregl.LngLatBounds(ruta.geojson.coordinates[0], ruta.geojson.coordinates[0])
      );
      map.fitBounds(bounds, { padding: 70, maxZoom: 17, duration: 800 });

      puntoReferenciaSol = { lat: origen.lat, lon: origen.lon };
      rutaActual = ruta.esReal ? turf.feature(ruta.geojson) : null;
      destinoDeRutaActual = ruta.esReal ? destino : null;
      asegurarActivacionSolar();
      await recalcularSombrasVisibles();
      actualizarIluminacionSolar();
      await actualizarTramosSombraRuta();
      sincronizarArboles();
      // Alerta UV: se dispara sola con cada ruta nueva. La serie UV se pide
      // una vez (caché 30 min) y la rejilla de árboles se construye con lo
      // ya descargado; si los árboles llegan después, el aviso de
      // manolitAireActualizarSombraRuta reevalúa.
      uvRutaDescartado = false;
      construirRejillaArbolesUv();
      try { evaluarAlertasUvRuta(); } catch (e) { /* nunca rompe la búsqueda */ }

      if (ruta.esReal) {
        const nota = ruta.duracionEstimada ? ` (${t('routeEstimated', 'tiempo estimado a paso normal')})` : '';
        const notaSombra = ruta.coberturaSombraPct != null ? ` · ${ruta.coberturaSombraPct}% ${t('shadeCoverage', 'en sombra')}` : '';
        const resumenRuta = `${t('routeReal', 'Ruta real')}: ${ruta.distanciaKm} km · ${ruta.duracionMin} ${t('minWalk', 'min a pie')}${nota}${notaSombra}.`;
        // El resumen de la ruta ya vive en el panel de modos (derecha del
        // mapa): la tarjeta flotante duplicada («Ruta: X km · Y min») fue
        // eliminada porque estropeaba el mapa. La clase rs-status-ruta se
        // mantiene porque es el latido que sigue confort-ruta.js para saber
        // que hay ruta viva; sin ella, el panel UTCI se cerraría solo a los
        // 700 ms.
        statusEl.classList.add('rs-status-ruta');
        resumenRutaAccesible = resumenRuta;
        actualizarResumenAccesible();
        mostrarBadgeSombra(ruta.coberturaSombraPct);
        // UTCI (nov-2026, ADITIVO): comparativa fresca/rápida, confianza de
        // los datos y avisos de confort. Si el módulo no cargó, no pasa
        // nada: la ruta se muestra exactamente como antes.
        try {
          if (window.ManolitConfortRuta && typeof window.ManolitConfortRuta.mostrar === 'function') {
            window.ManolitConfortRuta.mostrar(ruta);
          }
        } catch (e) { /* el panel nunca rompe la ruta */ }
        // Hay ruta: el atajo de «Iniciar caminata» se enciende junto al
        // resumen (sobre todo en móvil, donde la botonera va en iconos).
        mostrarAtajoCaminar(true);
        pintarResumenRutaActiva('caminar', {
          distanciaKm: ruta.distanciaKm,
          duracionMin: ruta.duracionMin
        });
        // Mantener bici/coche en segundo plano; el resumen a pie exacto ya se
        // rellena desde esta ruta y no depende de que el perfil OSRM responda.
        lanzarResumenesModos();
        // CO2 evitado (27-sep): encuesta puntual tras enseñar la ruta.
        // Vive en js/co2.js, no guarda nada y se reinicia con cada ruta.
        if (window.ManolitCO2) window.ManolitCO2.mostrar(ruta.distanciaKm);
        if (window.ManolitA11y) {
          window.ManolitA11y.setResumen(resumenRuta);
          window.ManolitA11y.renderizarPasos(ruta.pasos || [], ruta.pasosGuiados || []);
        }
      } else {
        mostrarEstado(t('routeFallback', 'No se pudo calcular la ruta por calles (servidor de rutas ocupado), mostrando línea directa.'), 'error');
        mostrarBadgeSombra(null);
        if (window.ManolitCO2) window.ManolitCO2.ocultar();
        if (window.ManolitA11y) window.ManolitA11y.ocultarPasos();
      }

      try {
        const aire = await obtenerCalidadAire(origen.lat, origen.lon);
        pintarPanelAQI(aire);
      } catch (errAire) {
        console.debug(errAire);
        mostrarEstado(t('airDataUnavailable', 'No se ha podido cargar la calidad del aire ahora mismo (demasiadas peticiones). Prueba de nuevo en unos segundos.'), 'error');
      }
      return ruta;
    } catch (err) {
      console.debug(err);
      if (window.ManolitA11y) window.ManolitA11y.ocultarPasos();
      if (window.ManolitCO2) window.ManolitCO2.ocultar();
      mostrarEstado(err.message || t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
      return null;
    } finally {
      ponerCargando(false);
    }
  }

  ponerCargando(false);
  if (inputOrigen && !inputOrigen.value) inputOrigen.setAttribute('placeholder', t('originPlaceholder', inputOrigen.getAttribute('placeholder')));
  if (inputDestino && !inputDestino.value) inputDestino.setAttribute('placeholder', t('destinationPlaceholder', inputDestino.getAttribute('placeholder')));
  const tituloRuta = document.getElementById('rsRouteMapTitle');
  if (tituloRuta) tituloRuta.textContent = t('routeMapTitle', tituloRuta.textContent);

  /* ---------------- Buscador UNIFICADO (nov-2026) ----------------
     Una sola pareja origen/destino para los tres motores. El modo activo
     decide a cuál se despacha: caminar (este archivo), bici
     (window.manolitAirePlanificarRutaBici) o coche (window.manolitoViaje).
     Los paneles de bici y viaje viven ocultos dentro del propio formulario
     y solo se enseñan al calcular: no hay buscadores flotantes aparte y
     al cambiar de modo el anterior se desconecta (panel oculto y ruta
     limpiada del mapa). */
  window.__manolitoModoRuta = 'caminar';

  function sincronizarBotonesModo() {
    const modo = window.__manolitoModoRuta || 'caminar';
    document.querySelectorAll('.rs-modo-ruta button[data-modo-ruta]').forEach((b) => {
      const activo = b.dataset.modoRuta === modo;
      b.classList.toggle('activa', activo);
      b.setAttribute('aria-pressed', activo ? 'true' : 'false');
    });
    const btnBiciCapas = document.getElementById('rsBtnBici');
    if (btnBiciCapas) btnBiciCapas.setAttribute('aria-pressed', modo === 'bici' ? 'true' : 'false');
    const btnViajeCapas = document.getElementById('rsBtnViaje');
    if (btnViajeCapas) btnViajeCapas.setAttribute('aria-pressed', modo === 'coche' ? 'true' : 'false');
  }

  /* ---------------- Tiempos por modo bajo las pestañas (nov-2026) --------
     Al pulsar «Buscar ruta» se piden EN PARALELO los tres perfiles OSRM ya
     servidos por el proxy propio (a pie /ruta, bici /ruta-bici y coche
     /ruta-coche) con overview=false: solo distancia y duración, sin pintar
     nada en el mapa. La ruta que se dibuja sigue saliendo del motor de la
     pestaña activa, como siempre. Mientras llegan, cada pestaña enseña un
     esqueleto; si un perfil no encuentra trayecto, un «sin ruta» corto. */
  var RESUMEN_OSRM_URL = {
    caminar: CONFIG.osrmUrl + '/foot/',
    bici: '/ruta-bici/driving/',
    coche: '/ruta-coche/driving/',
  };
  var resumenPeticionId = 0;
  var resumenClaveUltima = '';
  var resumenesMapa = { destino: null, modos: {} };
  var marcadorResumenMapa = null;

  function registrarResumenMapa(modo, r) {
    if (!r || !Number.isFinite(r.duracionS) || !Number.isFinite(r.distanciaM)) return;
    resumenesMapa.modos[modo] = {
      min: Math.round(r.duracionS / 60),
      km: r.distanciaM / 1000,
    };
    pintarEtiquetaResumenMapa();
  }

  function formatoKmResumen(km) {
    return String(km >= 10 ? Math.round(km) : Math.round(km * 10) / 10).replace('.', ',') + ' km';
  }

  // Etiqueta sobre el destino con min y km desde el origen para cada modo.
  function pintarEtiquetaResumenMapa() {
    try {
      if (marcadorResumenMapa) { marcadorResumenMapa.remove(); marcadorResumenMapa = null; }
      const d = resumenesMapa.destino;
      if (!d || typeof maplibregl === 'undefined' || !map) return;
      const nombres = { caminar: t('modoCaminar', 'A pie'), bici: t('modoBici', 'Bici'), coche: t('modoCoche', 'Coche') };
      const lineas = ['caminar', 'bici', 'coche']
        .filter((modo) => resumenesMapa.modos[modo])
        .map((modo) => {
          const r = resumenesMapa.modos[modo];
          return nombres[modo] + ': ' + r.min + ' min · ' + formatoKmResumen(r.km);
        });
      if (!lineas.length) return;
      const caja = document.createElement('div');
      caja.setAttribute('dir', 'auto');
      caja.style.cssText = 'background:var(--paper,#fff);color:var(--ink,#1b2a33);border:2px solid var(--accent,#00f2ff);border-radius:8px;padding:4px 8px;font:600 12px/1.35 system-ui,sans-serif;white-space:nowrap;box-shadow:0 2px 6px rgba(0,0,0,.25);pointer-events:none;';
      lineas.forEach((linea) => {
        const fila = document.createElement('div');
        fila.textContent = linea;
        caja.appendChild(fila);
      });
      marcadorResumenMapa = new maplibregl.Marker({ element: caja, anchor: 'bottom', offset: [0, -20] })
        .setLngLat([d.lon, d.lat])
        .addTo(map);
    } catch (e) {
      console.debug(e);
    }
  }

  document.addEventListener('langChanged', pintarEtiquetaResumenMapa);

  function resumenElementos() {
    return {
      caminar: document.getElementById('rsResumenCaminar'),
      bici: document.getElementById('rsResumenBici'),
      coche: document.getElementById('rsResumenCoche'),
    };
  }

  function limpiarResumenesModos() {
    resumenClaveUltima = '';
    resumenPeticionId++;
    resumenesMapa = { destino: null, modos: {} };
    pintarEtiquetaResumenMapa();
    const cont = document.getElementById('rsModoRuta');
    if (cont) {
      cont.classList.remove('con-resumenes');
      cont.querySelectorAll('button[data-modo-ruta]').forEach((boton) => {
        boton.removeAttribute('aria-label');
        boton.removeAttribute('title');
      });
    }
    const els = resumenElementos();
    Object.keys(els).forEach((k) => {
      const el = els[k];
      if (el) { el.className = 'rs-modo-resumen'; el.textContent = ''; }
    });
  }

  // La ruta calculada por el motor del modo activo fija su propio resumen
  // (min y km exactos) bajo su pestaña, por encima del aproximado OSRM.
  function pintarResumenRutaActiva(modo, ruta) {
    if (!ruta) return;
    const distanciaM = Number.isFinite(Number(ruta.distanciaM))
      ? Number(ruta.distanciaM)
      : Number.isFinite(Number(ruta.distanciaKm)) ? Number(ruta.distanciaKm) * 1000 : NaN;
    const duracionS = Number.isFinite(Number(ruta.duracionS))
      ? Number(ruta.duracionS)
      : Number.isFinite(Number(ruta.duracionMin)) ? Number(ruta.duracionMin) * 60 : NaN;
    if (!Number.isFinite(distanciaM) || !Number.isFinite(duracionS)) return;
    const els = resumenElementos();
    const cont = document.getElementById('rsModoRuta');
    if (cont) cont.classList.add('con-resumenes');
    pintarResumenModo(els[modo], { distanciaM, duracionS });
    registrarResumenMapa(modo, { distanciaM, duracionS });
  }

  function ocultarPanelRutaAntiguo(id) {
    const panel = document.getElementById(id);
    if (!panel) return;
    panel.classList.remove('rs-panel-viaje-abierto');
    panel.setAttribute('hidden', '');
  }

  function pintarResumenModo(el, r) {
    if (!el) return;
    el.classList.remove('cargando');
    el.textContent = '';
    if (!r) {
      el.classList.add('sin-ruta');
      el.textContent = t('modeNoRoute', 'sin ruta');
      return;
    }

    el.classList.remove('sin-ruta');
    const min = Math.round(r.duracionS / 60);
    const txtMin = min >= 60 ? Math.floor(min / 60) + ' h ' + (min % 60) + ' min' : min + ' min';
    const km = r.distanciaM / 1000;
    const txtKm = String(km >= 10 ? Math.round(km) : Math.round(km * 10) / 10).replace('.', ',') + ' km';
    const sMin = document.createElement('span');
    sMin.className = 'rs-res-min';
    sMin.textContent = txtMin;
    const sKm = document.createElement('span');
    sKm.className = 'rs-res-km';
    sKm.textContent = txtKm;
    el.appendChild(sMin);
    el.appendChild(sKm);
    const botonModo = el.closest('button[data-modo-ruta]');
    if (botonModo) {
      const nombreModo = botonModo.querySelector('[data-i18n]');
      const etiqueta = nombreModo ? nombreModo.textContent.trim() : '';
      const resumen = txtMin + ' · ' + txtKm;
      botonModo.setAttribute('aria-label', etiqueta ? etiqueta + ': ' + resumen : resumen);
      botonModo.setAttribute('title', resumen);
    }
  }

  async function pedirResumenModo(modo, origen, destino) {
    const url = RESUMEN_OSRM_URL[modo] +
      origen.lon + ',' + origen.lat + ';' + destino.lon + ',' + destino.lat +
      '?overview=false';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const resp = await fetch(url, { signal: controller.signal, credentials: 'omit' });
      if (!resp.ok) return null;
      const datos = await resp.json();
      const r = datos && datos.code === 'Ok' && Array.isArray(datos.routes) && datos.routes[0];
      if (!r) return null;
      return { duracionS: r.duration || 0, distanciaM: r.distance || 0 };
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function puntoOrigenResumen() {
    // Mismo criterio que los tres motores con origen vacío: tu ubicación si
    // ya se conoce; si no, el centro del mapa que estás mirando.
    const ultima = window.__manolitUltimaPos;
    if (ultima && Number.isFinite(Number(ultima.lat)) && Number.isFinite(Number(ultima.lon))) {
      return { lat: Number(ultima.lat), lon: Number(ultima.lon) };
    }
    try {
      const c = map.getCenter();
      if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) return { lat: c.lat, lon: c.lng };
    } catch (e) { /* sin mapa todavía */ }
    return null;
  }

  async function lanzarResumenesModos() {
    const els = resumenElementos();
    if (!els.caminar || !els.bici || !els.coche) return;
    const oTxt = inputOrigen ? inputOrigen.value.trim() : '';
    const dTxt = inputDestino ? inputDestino.value.trim() : '';
    if (!dTxt) return;
    // El motor de a pie no siempre responde al perfil OSRM genérico; por eso
    // se preserva el resultado real de la ruta sombreada y se completa el resto.
    const clave = oTxt + '|' + dTxt;
    if (clave === resumenClaveUltima) return;
    resumenClaveUltima = clave;
    const peticion = ++resumenPeticionId;

    const cont = document.getElementById('rsModoRuta');
    if (cont) {
      cont.classList.add('con-resumenes');
      cont.querySelectorAll('button[data-modo-ruta]').forEach((boton) => {
        const nombreModo = boton.querySelector('[data-i18n]');
        boton.removeAttribute('title');
        boton.setAttribute('aria-label', nombreModo ? nombreModo.textContent.trim() : boton.textContent.trim());
      });
    }
    Object.keys(els).forEach((k) => {
      const el = els[k];
      const yaTieneRuta = el.querySelector('.rs-res-min');
      el.className = 'rs-modo-resumen' + (yaTieneRuta ? '' : ' cargando');
      if (!yaTieneRuta) el.textContent = '';
    });

    let destino = null;
    let origen = null;
    try { destino = await resolverPunto(inputDestino); } catch (e) { /* abajo */ }
    if (destino) {
      if (oTxt) {
        try { origen = await resolverPunto(inputOrigen); } catch (e) { /* abajo */ }
      } else {
        origen = puntoOrigenResumen();
      }
    }
    if (!destino || !origen) {
      // El motor activo ya enseña su propio error; los huecos se retiran.
      if (peticion === resumenPeticionId) limpiarResumenesModos();
      return;
    }
    if (peticion !== resumenPeticionId) return;
    resumenesMapa = { destino: { lat: destino.lat, lon: destino.lon }, modos: {} };
    pintarEtiquetaResumenMapa();

    ['caminar', 'bici', 'coche'].forEach((modo) => {
      pedirResumenModo(modo, origen, destino).then((r) => {
        if (peticion !== resumenPeticionId) return;
        // Si el resumen aproximado no está disponible no reemplazar la ruta
        // exacta calculada por el motor de ese modo.
        if (r) { pintarResumenModo(els[modo], r); registrarResumenMapa(modo, r); return; }
        // (nov-2026) Si ese modo YA TIENE su ruta dibujada en el mapa (HUD
        // del coche o de la bici), jamás se pinta «sin ruta»: el dato real
        // lo pondrá pintarResumenRutaActiva; si aún no llegó, se deja el
        // hueco en vez de mentir con «sin ruta».
        const rutaDibujada = (modo === 'coche' && window.__manolitHudCoche) ||
          (modo === 'bici' && window.__manolitHudBici);
        if (rutaDibujada && !els[modo].querySelector('.rs-res-min')) {
          els[modo].classList.remove('cargando', 'sin-ruta');
          els[modo].textContent = '';
          return;
        }
        if (!els[modo].querySelector('.rs-res-min')) pintarResumenModo(els[modo], null);
      });
    });
  }

  // Al editar un campo los números mostrados ya no valen: se retiran para
  // no dejar datos de una búsqueda vieja junto a un texto nuevo.
  [inputOrigen, inputDestino].forEach((input) => {
    if (input) input.addEventListener('input', () => {
      if (resumenClaveUltima) limpiarResumenesModos();
    });
  });

  function elegirModoRuta(modo, opciones) {
    if (!['caminar', 'bici', 'coche'].includes(modo)) return;
    const anterior = window.__manolitoModoRuta || 'caminar';
    if (anterior !== modo) {
      window.__manolitoModoRuta = modo;
      // Limpieza de interfaz secundaria al cambiar de modo (nov-2026,
      // flujo tipo Google Maps): las indicaciones a pie (con su logo
      // «IR HASTA AQUÍ» y su flecha), el aviso de CO2 y el panel de
      // compartir punto no pueden quedarse huérfanos detrás del buscador.
      // Son capas aditivas: su ausencia no rompe el cambio de modo.
      try { if (window.ManolitA11y) window.ManolitA11y.ocultarPasos(); } catch (e) { /* aún sin A11Y */ }
      try { if (window.ManolitCO2) window.ManolitCO2.ocultar(); } catch (e) { /* aún sin CO2 */ }
      try {
        const panelCompartir = document.getElementById('rsSharePanel');
        if (panelCompartir) { panelCompartir.classList.remove('rs-visible'); panelCompartir.hidden = true; }
      } catch (e) { /* sin panel de compartir */ }
      // Al cambiar de perfil limpiamos solo la línea activa, no el punto destino.
      if (anterior === 'caminar') {
        // Las capas de ruta se dejan activas; el modo seleccionado las sustituye al terminar su cálculo.
      }
      if (anterior === 'bici') {
        const p = document.getElementById('rsPanelBici');
        if (p) { p.classList.remove('rs-panel-viaje-abierto'); p.setAttribute('hidden', ''); }
        try { if (window.manolitAireLimpiarRutaBici) window.manolitAireLimpiarRutaBici({ conservarRuta: true, conservarCampos: true }); } catch (e) {}
      }
      if (anterior === 'coche') {
        const p = document.getElementById('rsPanelViaje');
        if (p) { p.classList.remove('rs-panel-viaje-abierto'); p.setAttribute('hidden', ''); }
        try { if (window.manolitoViaje) window.manolitoViaje.limpiar({ conservarRuta: true }); } catch (e) {}
      }
    }
    sincronizarBotonesModo();
    if (opciones && opciones.enfocarDestino && inputDestino) inputDestino.focus();
    // Al tocar otra pestaña con una búsqueda ya escrita, el mapa calcula el
    // perfil alternativo sin descartar las geometrías ya dibujadas.
    // Un punto elegido en el mapa sigue siendo el mismo destino.
    const destinoMarcadoCambioModo = typeof window.manolitAirePuntoCompartidoActual === 'function'
      ? window.manolitAirePuntoCompartidoActual()
      : null;
    if (destinoMarcadoCambioModo && modo === 'caminar') {
      const origenPunto = destinoMarcadoCambioModo.puntoPartida || window.__manolitOrigenPuntoMarcado;
      // Sin origen elegido a mano la ruta sale de tu ubicación; solo se
      // calcula aquí si el punto aún no tiene su ruta a pie (el resto de
      // cambios de modo siguen por el camino de abajo).
      if (origenPunto || (anterior === modo && puntoMarcadoSinRutaAPie())) {
        const destinoPunto = Object.assign({}, destinoMarcadoCambioModo);
        if (origenPunto) destinoPunto.puntoPartida = Object.assign({}, origenPunto);
        window.manolitAireCalcularRutaPuntoCompartido(destinoPunto, 'caminar').then((ok) => {
          if (!ok) mostrarEstado(t('errorSearch', 'No he podido recalcular esa ruta. Mantengo el punto marcado; prueba otra vez.'), 'error');
        });
        return;
      }
    }
    if (anterior !== modo && destinoMarcadoCambioModo) {
      const textoDestino = textoCoordenadasPunto(destinoMarcadoCambioModo.lat, destinoMarcadoCambioModo.lon);
      const destinoParaModo = { ...destinoMarcadoCambioModo };
      const origenGuardado = destinoParaModo.puntoPartida || window.__manolitOrigenPuntoMarcado;
      if (origenGuardado) destinoParaModo.puntoPartida = { ...origenGuardado };
      inputDestino.value = textoDestino;
      seleccionPorInput.set(inputDestino, { ...destinoParaModo, texto: textoDestino });
      const origenElegido = seleccionPorInput.get(inputOrigen);
      const origen = origenElegido && origenElegido.texto === inputOrigen.value.trim()
        ? origenElegido
        : (destinoParaModo.puntoPartida || puntoOrigenResumen());
      if (origen) {
        if (!inputOrigen.value.trim()) inputOrigen.value = textoCoordenadasPunto(origen.lat, origen.lon);
        seleccionPorInput.set(inputOrigen, { ...origen, texto: inputOrigen.value.trim() });
        window.manolitAireCalcularRutaPuntoCompartido(destinoParaModo, modo).then((ok) => {
          if (!ok) mostrarEstado(t('errorSearch', 'No he podido recalcular esa ruta. Mantengo el punto marcado; prueba otra vez.'), 'error');
        });
        return;
      }
    }
    if (anterior !== modo && inputDestino && inputDestino.value.trim()) manejarBusquedaUnificada();
  }
  window.manolitAireElegirModoRuta = elegirModoRuta;

  document.querySelectorAll('.rs-modo-ruta button[data-modo-ruta]').forEach((b) => {
    b.addEventListener('click', () => elegirModoRuta(b.dataset.modoRuta));
  });
  sincronizarBotonesModo();

  // Plegado del buscador en escritorio (nov-2026): la X vive DENTRO del
  // panel y lo pliega; una píldora glass en el mismo hueco (top:60px
  // centrada) lo reabre. En móvil el CSS oculta ambos y todo sigue igual.
  {
    const formRuta = document.querySelector('#main-content .rs-form');
    const btnCerrarForm = document.getElementById('rsBtnCerrarForm');
    let btnAbrirForm = null;
    const actualizarPildoraForm = () => {
      if (!btnAbrirForm || !formRuta) return;
      const plegado = formRuta.classList.contains('rs-form-plegado');
      btnAbrirForm.classList.toggle('rs-visible', plegado);
      btnAbrirForm.setAttribute('aria-expanded', plegado ? 'false' : 'true');
    };
    if (formRuta && btnCerrarForm && contenedorMapa) {
      btnAbrirForm = document.createElement('button');
      btnAbrirForm.type = 'button';
      btnAbrirForm.id = 'rsBtnAbrirForm';
      btnAbrirForm.setAttribute('aria-expanded', 'true');
      btnAbrirForm.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg><span></span>';
      contenedorMapa.appendChild(btnAbrirForm);
      const pintarPildora = () => {
        const txt = btnAbrirForm.querySelector('span');
        if (txt) txt.textContent = t('searchBtn', 'Buscar ruta');
      };
      pintarPildora();
      document.addEventListener('langChanged', pintarPildora);
      btnCerrarForm.addEventListener('click', () => {
        formRuta.classList.add('rs-form-plegado');
        actualizarPildoraForm();
      });
      btnAbrirForm.addEventListener('click', () => {
        formRuta.classList.remove('rs-form-plegado');
        actualizarPildoraForm();
        const dest = document.getElementById('rsDestino');
        if (dest && window.matchMedia('(min-width:768px)').matches) dest.focus({ preventScroll: true });
      });
    }
  }


  async function manejarBusquedaUnificada(origenDirecto, destinoDirecto) {
    const modo = window.__manolitoModoRuta || 'caminar';
    // Los resúmenes de bici/coche se consultan en paralelo. El tiempo y km a
    // pie salen del motor real de la ruta sombreada más abajo.
    lanzarResumenesModos();

    if (modo === 'bici') {
      const textoDestino = inputDestino.value.trim();
      const textoOrigenBici = inputOrigen.value.trim();
      // BÚSQUEDA DE UN SOLO SITIO (nov-2026): texto solo en el origen de bici
      // = buscar ese lugar y llevar el mapa hasta él (sin exigir destino).
      if (!textoDestino && textoOrigenBici) {
        ponerCargando(true);
        mostrarEstado(t('geocoding', 'Geocodificando direcciones…'));
        try {
          const punto = await resolverPunto(inputOrigen);
          seleccionPorInput.delete(inputOrigen);
          inputOrigen.value = '';
          seleccionPorInput.set(inputDestino, punto);
          inputDestino.value = punto.nombre || textoOrigenBici;
          mostrarEstado(t('placeFound', 'Lugar encontrado. Ya puedes verlo en el mapa o trazarte la ruta desde aquí.'), 'ok');
          // Resalte del área/calle buscada (aditivo, como en caminar).
          let encuadrado = false;
          try {
            const conPoligono = await geocodificarConPoligono(textoOrigenBici, inputOrigen);
            if (conPoligono && conPoligono.geometria) {
              resaltarLugarBuscado(conPoligono.geometria);
              encuadrado = encuadrarLugarBuscado(conPoligono.geometria);
            }
          } catch (e) { /* resalte decorativo */ }
          if (!encuadrado) resaltarLugarBuscado(null);
          if (!encuadrado) map.flyTo({ center: [punto.lon, punto.lat], zoom: Math.max(map.getZoom(), 15), duration: 1200 });
        } catch (err) {
          console.debug(err);
          mostrarEstado(err.message || t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
        } finally {
          ponerCargando(false);
        }
        return;
      }
      if (!textoDestino) {
        mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
        if (inputDestino) inputDestino.focus();
        return;
      }
      if (typeof window.manolitAirePlanificarRutaBici !== 'function') {
        mostrarEstado(t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
        return;
      }
      mostrarEstado(t('bikeSearching', 'Buscando la mejor ruta en bici…'));
      ponerCargando(true);
      try {
        const res = await window.manolitAirePlanificarRutaBici(inputOrigen.value.trim(), textoDestino);
          pintarResumenRutaActiva('bici', res);
          ocultarPanelRutaAntiguo('rsPanelBici');
          mostrarEstado(res ? '' : t('bikeNoRoute', 'No he podido trazar la ruta en bici. Inténtalo en un momento.'), res ? 'ok' : 'error');
      } catch (err) {
        console.debug(err);
        if (document.getElementById('rsModoRuta')?.classList.contains('con-resumenes') &&
            document.getElementById('rsResumenBici')?.querySelector('.rs-res-min')) {
          mostrarEstado('');
        } else {
          mostrarEstado(t('bikeNoRoute', 'No he podido trazar la ruta en bici. Inténtalo en un momento.'), 'error');
        }
      } finally {
        ponerCargando(false);
      }
      return;
    }

    if (modo === 'coche') {
      const textoDestino = inputDestino.value.trim();
      const textoOrigenCoche = inputOrigen.value.trim();
      // BÚSQUEDA DE UN SOLO SITIO (nov-2026): texto solo en el origen de coche
      // = buscar ese lugar y llevar el mapa hasta él (sin exigir destino).
      if (!textoDestino && textoOrigenCoche) {
        ponerCargando(true);
        mostrarEstado(t('geocoding', 'Geocodificando direcciones…'));
        try {
          const punto = await resolverPunto(inputOrigen);
          seleccionPorInput.delete(inputOrigen);
          inputOrigen.value = '';
          seleccionPorInput.set(inputDestino, punto);
          inputDestino.value = punto.nombre || textoOrigenCoche;
          mostrarEstado(t('placeFound', 'Lugar encontrado. Ya puedes verlo en el mapa o trazarte la ruta desde aquí.'), 'ok');
          // Resalte del área/calle buscada (aditivo, como en caminar).
          let encuadrado = false;
          try {
            const conPoligono = await geocodificarConPoligono(textoOrigenCoche, inputOrigen);
            if (conPoligono && conPoligono.geometria) {
              resaltarLugarBuscado(conPoligono.geometria);
              encuadrado = encuadrarLugarBuscado(conPoligono.geometria);
            }
          } catch (e) { /* resalte decorativo */ }
          if (!encuadrado) resaltarLugarBuscado(null);
          if (!encuadrado) map.flyTo({ center: [punto.lon, punto.lat], zoom: Math.max(map.getZoom(), 15), duration: 1200 });
        } catch (err) {
          console.debug(err);
          mostrarEstado(err.message || t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
        } finally {
          ponerCargando(false);
        }
        return;
      }
      if (!textoDestino) {
        mostrarEstado(t('fillBoth', 'Introduce origen y destino.'), 'error');
        if (inputDestino) inputDestino.focus();
        return;
      }
      if (!window.manolitoViaje || typeof window.manolitoViaje.planificar !== 'function') {
        mostrarEstado(t('errorSearch', 'Error al buscar la ruta. Inténtalo de nuevo.'), 'error');
        return;
      }
      mostrarEstado(t('calculating', 'Calculando ruta real por calles…'));
      ponerCargando(true);
      try {
        const res = await window.manolitoViaje.planificar(inputOrigen.value.trim(), textoDestino, { unified: true });
        pintarResumenRutaActiva('coche', res && res.ruta);
        ocultarPanelRutaAntiguo('rsPanelViaje');
        mostrarEstado('');
      } catch (err) {
        console.debug(err);
        if (document.getElementById('rsModoRuta')?.classList.contains('con-resumenes') &&
            document.getElementById('rsResumenCoche')?.querySelector('.rs-res-min')) {
          mostrarEstado('');
        } else {
          mostrarEstado(t('errorSearch', 'No he podido trazar la ruta. Prueba otra vez en un ratito.'), 'error');
        }
      } finally {
        ponerCargando(false);
      }
      return;
    }

    return manejarBusqueda(origenDirecto, destinoDirecto);
  }

  btnBuscar.addEventListener('click', () => manejarBusquedaUnificada());
  const btnEscucharPasos = document.getElementById('rsBtnEscucharPasos');
  // El botón "Escuchar indicaciones" lo enlaza el módulo A11Y (js/a11y-guia.js).
  [inputOrigen, inputDestino].forEach((input) => {
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); manejarBusquedaUnificada(); }
    });
  });
  // Intercambiar origen y destino permite calcular el trayecto de vuelta sin
  // alterar el tamaño de la barra ni sus campos.
  const btnInvertirRuta = document.getElementById('rsBtnInvertirRuta');
  if (btnInvertirRuta) btnInvertirRuta.addEventListener('click', () => {
    const origen = inputOrigen.value;
    const destino = inputDestino.value;
    const puntoOrigen = seleccionPorInput.get(inputOrigen);
    const puntoDestino = seleccionPorInput.get(inputDestino);
    inputOrigen.value = destino;
    inputDestino.value = origen;
    if (puntoDestino) seleccionPorInput.set(inputOrigen, { ...puntoDestino, texto: destino });
    else seleccionPorInput.delete(inputOrigen);
    if (puntoOrigen) seleccionPorInput.set(inputDestino, { ...puntoOrigen, texto: origen });
    else seleccionPorInput.delete(inputDestino);
    limpiarResumenesModos();
    if (inputDestino.value.trim()) manejarBusquedaUnificada();
  });

  // Los colores de ruta son fijos y de alto contraste (naranja al sol, cyan en sombra)
  // para que se distingan siempre del mapa base, independientemente del tema.

  document.addEventListener('langChanged', () => {
    if (btnInvertirRuta) {
      btnInvertirRuta.title = t('reverseRoute', 'Invertir origen y destino');
      btnInvertirRuta.setAttribute('aria-label', btnInvertirRuta.title);
    }
    const btnLoc = document.getElementById('rsBtnMyLocation');
    if (btnLoc) {
      btnLoc.textContent = t('myLocation', 'Mi ubicación');
      btnLoc.title = t('myLocationHint', 'Usa tu GPS: Manolit∞ será tu punto de ubicación en el mapa; otros lugares pueden aparecer como puntos.');
      btnLoc.setAttribute('aria-label', btnLoc.title);
    }
    const btnCamUbiIdioma = document.getElementById('rsCamUbicacion');
    if (btnCamUbiIdioma) {
      // Con el seguimiento o la brújula encendidos el título depende del
      // estado: lo repinta el módulo de ubicación ya en el idioma nuevo.
      if (window.manolitModoBrujula && typeof window.manolitModoBrujula.repintar === 'function') window.manolitModoBrujula.repintar();
      else btnCamUbiIdioma.title = t('myLocationHint', 'Usa tu GPS: Manolit∞ será tu punto de ubicación en el mapa; otros lugares pueden aparecer como puntos.');
    }
        const btnWalk = document.getElementById('rsBtnWalk');
    if (btnWalk && !btnWalk.classList.contains('rs-activo')) btnWalk.textContent = t('walkModeStart', 'Iniciar caminata');
    // El atajo del resumen habla el mismo idioma que el botón de siempre.
    const atajoCaminar = document.getElementById('rsBtnCaminarResumen');
    if (atajoCaminar) {
      const andando = !!(btnWalk && btnWalk.classList.contains('rs-activo'));
      const txtAtajoCaminar = atajoCaminar.querySelector('.rs-atajo-caminar-txt');
      if (txtAtajoCaminar) txtAtajoCaminar.textContent = andando ? t('walkModeStopShort', 'Detener') : t('walkModeStartShort', 'Iniciar');
    }

    const btnPaseo = document.getElementById('rsBtnPaseo');
    if (btnPaseo) btnPaseo.textContent = paseoActivo ? t('virtualWalkStop', 'Salir del paseo') : t('virtualWalkStart', 'Paseo virtual 3D');
    // Botones del punto marcado: «Calcular ruta / desde tu ubicación» y la ✕.
    pintarBotonCalcularPuntos();
    const btnQuitarPuntoIdioma = document.getElementById('rsBtnQuitarPunto');
    if (btnQuitarPuntoIdioma) {
      btnQuitarPuntoIdioma.title = t('removeMarkedPoint', 'Quitar punto');
      btnQuitarPuntoIdioma.setAttribute('aria-label', btnQuitarPuntoIdioma.title);
    }

    const btnDark = document.getElementById('rsBtnMapaOscuro');
    // 07-oct: el id histórico rsBtnMapaOscuro es ahora el segmento «Mapa
    // claro» del control de mapa base. Su etiqueta es fija y aquí solo se
    // retraduce; el estado activo lo marcan los aria-pressed del segmentado.
    if (btnDark) btnDark.textContent = t('darkMapOff', 'Mapa claro');
    const btnOsc2 = document.getElementById('rsBtnMapaOsc');
    if (btnOsc2) btnOsc2.textContent = t('darkMapOn', 'Mapa oscuro');
    const eyebrow = document.getElementById('rsEyebrowSol');
    if (eyebrow) eyebrow.textContent = t('sunPosition', 'Posición solar');
    const btnCapturar = document.getElementById('rsBtnCapturar');
    if (btnCapturar) btnCapturar.textContent = t('captureView', 'Capturar vista');
    const btnAhora = document.getElementById('rsBtnAhora');
    if (btnAhora) btnAhora.textContent = t('now', 'Ahora');
    const btnMediodia = document.getElementById('rsBtnMediodia');
    if (btnMediodia) btnMediodia.setAttribute('aria-label', '12:00');
    const btnTarde = document.getElementById('rsBtnTarde');
    if (btnTarde) btnTarde.setAttribute('aria-label', '17:00');
    const grupoPreajustes = document.querySelector('#rsTimeControls .rs-botones [role="group"]');
    if (grupoPreajustes) grupoPreajustes.setAttribute('aria-label', t('timePresets', 'Preajustes de hora'));
    const btnVerano = document.getElementById('rsBtnVerano');
    if (btnVerano) btnVerano.textContent = t('btnSummer', 'Verano');
    const btnInvierno = document.getElementById('rsBtnInvierno');
    if (btnInvierno) btnInvierno.textContent = t('btnWinter', 'Invierno');
    ponerCargando(false);
    if (etiquetaTiempo) actualizarEtiquetaTiempo(false);
    if (inputOrigen && !inputOrigen.value) inputOrigen.setAttribute('placeholder', t('originPlaceholder', inputOrigen.getAttribute('placeholder')));
    if (inputDestino && !inputDestino.value) inputDestino.setAttribute('placeholder', t('destinationPlaceholder', inputDestino.getAttribute('placeholder')));
    const tituloRuta = document.getElementById('rsRouteMapTitle');
    if (tituloRuta) tituloRuta.textContent = t('routeMapTitle', tituloRuta.textContent);
    const btnReset = document.getElementById('rsBtnReset');
    if (btnReset) btnReset.textContent = t('resetBtn', 'Reiniciar');

    // 01-oct-2026: la guia por voz, el enlace de sincronizacion del pie y
    // los seis botones naranjas de camara tambien se retraducen en caliente.
    const btnVoz = document.getElementById('rsBtnGuiaVoz');
    if (btnVoz) {
      btnVoz.textContent = t('voiceGuide', 'Guía por voz');
    }
    const enlaceSync = document.getElementById('rsLinkSync');
    if (enlaceSync) enlaceSync.textContent = t('syncData', 'Sincronizar / Exportar datos');
    const grupoCam = document.getElementById('rsCamCtl');
    if (grupoCam) grupoCam.setAttribute('aria-label', t('camGroupLabel', 'Zoom e inclinación del mapa'));
    [['rsCamZoomIn', 'camZoomIn', 'Acercar'], ['rsCamZoomOut', 'camZoomOut', 'Alejar'],
     ['rsCamPitchUp', 'camPitchUp', 'Mirar hacia arriba'], ['rsCamPitchDown', 'camPitchDown', 'Mirar hacia abajo'],
     ['rsCamBrujula', 'camBrujula', 'Brújula, volver al norte y nivelar la vista'], ['rsCamFull', 'camFull', 'Pantalla completa']
    ].forEach(([id, clave, fallback]) => {
      const b = document.getElementById(id);
      if (b) { const txt = t(clave, fallback); b.title = txt; b.setAttribute('aria-label', txt); }
    });
  });

  /* ============================================================
     JOYSTICK VIRTUAL + EVENTOS POINTER PARA PASEO 3D
     ============================================================ */
  function inyectarJoystick() {
    if (document.getElementById('rsJoystick')) return;
    const joy = document.createElement('div');
    joy.id = 'rsJoystick';
    const knob = document.createElement('div');
    knob.id = 'rsJoystickKnob';
    joy.appendChild(knob);
    contenedorMapa.appendChild(joy);

    const maxR = 28; 

    joy.addEventListener('pointerdown', (e) => {
      if (!paseoActivo) return;
      e.preventDefault();
      joy.setPointerCapture(e.pointerId);
      paseoJoystick.active = true;
      paseoJoystick.pointerId = e.pointerId;
      const rect = joy.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      paseoJoystick.startX = cx;
      paseoJoystick.startY = cy;
      paseoJoystick.dx = 0;
      paseoJoystick.dy = 0;
      knob.style.transform = `translate(-50%, -50%) translate(0px, 0px)`;
      joy.classList.add('rs-visible');
    });

    joy.addEventListener('pointermove', (e) => {
      if (!paseoActivo || !paseoJoystick.active || e.pointerId !== paseoJoystick.pointerId) return;
      const dx = e.clientX - paseoJoystick.startX;
      const dy = e.clientY - paseoJoystick.startY;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const scale = dist > maxR ? maxR / dist : 1;
      paseoJoystick.dx = (dx * scale) / maxR; 
      paseoJoystick.dy = (dy * scale) / maxR; 
      knob.style.transform = `translate(-50%, -50%) translate(${dx * scale}px, ${dy * scale}px)`;
    });

    const limpiarJoystick = () => {
      paseoJoystick.active = false;
      paseoJoystick.dx = 0;
      paseoJoystick.dy = 0;
      knob.style.transform = `translate(-50%, -50%) translate(0px, 0px)`;
    };

    joy.addEventListener('pointerup', limpiarJoystick);
    joy.addEventListener('pointercancel', limpiarJoystick);
    joy.addEventListener('lostpointercapture', limpiarJoystick);
  }

  /* ----- Botonera única de cámara (sep-2026) -----
     TODOS los manejos del mapa en un mismo lugar: un mando compacto
     de dos columnas en el borde DERECHO del mapa, centrado en
     vertical, con botones grandes, oscuros y borde naranja. Pensado
     para quien NO tiene rueda de ratón.
       +  −     zoom (en el paseo, caminan adelante y atrás)
       ▲  ▼     mirar arriba y abajo, hasta 85° (en el paseo, la mirada)
       🧭 ⛶     brújula que gira con el mapa y vuelve al norte al
                tocarla, y pantalla completa (nativa en Android y
                ordenador, plan B por CSS en iPhone)
     Mantener pulsado +, -, ▲ o ▼ repite la acción, como la rueda del
     ratón pero con el dedo quieto. */
  function inyectarControlesCamara() {
    if (document.getElementById('rsCamCtl')) return;
    const estiloCam = document.createElement('style');
    estiloCam.id = 'rsCamCtlEstilos';
    estiloCam.textContent = `
      #rsCamCtl{
        position:absolute; right:12px; top:50%; transform:translateY(-50%); z-index:6;
        display:grid; grid-template-columns:1fr; gap:5px;
      }
      #rsCamCtl button{
        width:36px; height:36px; border-radius:10px; font-size:15px; font-weight:700;
        font-family:inherit; line-height:1; cursor:pointer;
        /* Naranja Manolit FIJO en los dos temas: con variables de tema
           el oscuro lo aclaraba y quedaba texto claro sobre fondo claro. */
        color:#0E3B47; background:#FF6B1A;
        border:2px solid rgba(14,59,71,0.35);
        box-shadow:0 3px 10px rgba(22,35,46,0.25);
        touch-action:none; user-select:none; -webkit-user-select:none;
        transition:filter .15s, transform .1s;
      }
      #rsCamCtl button:hover{ filter:brightness(1.12); }
      #rsCamCtl button:active{ transform:scale(0.94); }
      /* La brújula gira con el mapa (su flecha lleva la punta naranja
         al norte, como la de siempre). */
      #rsCamBrujula svg{ display:block; margin:auto; width:18px; height:18px; transition:transform .08s linear; }
      /* Mi ubicación: el logo Manolit en miniatura (bucle infinito, sol
         dorado, corazón vino), diseño propio en vez de la diana genérica. */
      #rsCamUbicacion svg{ display:block; margin:auto; width:16px; height:23px; }
      /* Estados del botón de ubicación (dic-2026): centrado = anillo teal;
         brújula = anillo naranja y flecha cuadrada en vez del logo alto. */
      #rsCamUbicacion.rs-seguimiento-activo{ box-shadow:0 0 0 2px rgba(0,122,135,.85), 0 3px 10px rgba(22,35,46,.25); }
      #rsCamUbicacion.rs-brujula-activa{ box-shadow:0 0 0 2px rgba(255,107,26,.95), 0 3px 10px rgba(22,35,46,.25); }
      #rsCamUbicacion.rs-brujula-activa svg{ width:18px; height:18px; }
      /* En la consola oscura del mapa (style.css manda con !important) el
         anillo va por dentro para no alterar el tamaño del botón. */
      #main-content #rsCamUbicacion.rs-seguimiento-activo{ box-shadow:inset 0 0 0 2px #35B6C6 !important; }
      #main-content #rsCamUbicacion.rs-brujula-activa{ box-shadow:inset 0 0 0 2px #FF6B1A !important; }
      #main-content #rsCamUbicacion.rs-brujula-activa svg{ width:20px !important; height:20px !important; }
      /* Pulso al tocarla: así se nota que ha respondido aunque el
         mapa ya estuviera al norte y nivelado. */
      @keyframes rsBrujulaPulso{ 0%{ scale:1; } 40%{ scale:1.3; } 100%{ scale:1; } }
      #rsCamBrujula.rs-pulsada svg{ animation:rsBrujulaPulso .35s ease; }
      /* El icono de pantalla completa se dibuja aquí (la regla vieja de
         la hoja de estilos solo cubría el botón cuando vivía en la
         esquina de MapLibre). Va DESPUÉS del :hover para que el icono
         no desaparezca al pasar el dedo. */
      #rsCamCtl button.manolito-fs-btn{
        background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%230E3B47' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 3H5a2 2 0 0 0-2 2v3'/%3E%3Cpath d='M16 3h3a2 2 0 0 1 2 2v3'/%3E%3Cpath d='M8 21H5a2 2 0 0 1-2-2v-3'/%3E%3Cpath d='M16 21h3a2 2 0 0 0 2-2v-3'/%3E%3C/svg%3E");
        background-repeat:no-repeat; background-position:center; background-size:18px 18px;
      }
      #rsCamCtl button.manolito-fs-btn.manolito-fs-activo,
      #rsCamCtl button.manolito-fs-btn[aria-pressed="true"]{
        background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%230E3B47' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 3v3a2 2 0 0 1-2 2H3'/%3E%3Cpath d='M21 8h-3a2 2 0 0 1-2-2V3'/%3E%3Cpath d='M3 16h3a2 2 0 0 1 2 2v3'/%3E%3Cpath d='M16 21v-3a2 2 0 0 1 2-2h3'/%3E%3C/svg%3E");
      }
      /* En modo oscuro propio del mapa la botonera es clara: el icono se pinta oscuro,
       igual que los símbolos + - ▲ ▼ N. */
      .rs-mapa-oscuro-activo #rsCamCtl button.manolito-fs-btn{
        background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%230E3B47' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 3H5a2 2 0 0 0-2 2v3'/%3E%3Cpath d='M16 3h3a2 2 0 0 1 2 2v3'/%3E%3Cpath d='M8 21H5a2 2 0 0 1-2-2v-3'/%3E%3Cpath d='M16 21h3a2 2 0 0 0 2-2v-3'/%3E%3C/svg%3E");
      }
      .rs-mapa-oscuro-activo #rsCamCtl button.manolito-fs-btn.manolito-fs-activo,
      .rs-mapa-oscuro-activo #rsCamCtl button.manolito-fs-btn[aria-pressed="true"]{
        background-image:url("data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%230E3B47' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M8 3v3a2 2 0 0 1-2 2H3'/%3E%3Cpath d='M21 8h-3a2 2 0 0 1-2-2V3'/%3E%3Cpath d='M3 16h3a2 2 0 0 1 2 2v3'/%3E%3Cpath d='M16 21v-3a2 2 0 0 1 2-2h3'/%3E%3C/svg%3E");
      }
      @media (max-width:480px){
        #rsCamCtl{ right:8px; gap:4px; }
        #rsCamCtl button{ width:28px; height:28px; font-size:12px; border-radius:8px; border-width:1.5px; }
        #rsCamBrujula svg{ width:14px; height:14px; }
        #rsCamUbicacion svg{ width:12px; height:18px; }
        #rsCamUbicacion.rs-brujula-activa svg{ width:14px; height:14px; }
        #rsCamCtl button.manolito-fs-btn{ background-size:14px 14px; }
      }
    `;
    document.head.appendChild(estiloCam);

    const grupo = document.createElement('div');
    grupo.id = 'rsCamCtl';
    grupo.setAttribute('role', 'group');
    grupo.setAttribute('aria-label', 'Zoom e inclinación del mapa');

    function hacerBotonCam(id, simbolo, titulo) {
      const b = document.createElement('button');
      b.type = 'button';
      b.id = id;
      b.textContent = simbolo;
      b.title = titulo;
      b.setAttribute('aria-label', titulo);
      return b;
    }
    const btnCamMas    = hacerBotonCam('rsCamZoomIn',    '+', t('camZoomIn', 'Acercar'));
    const btnCamMenos  = hacerBotonCam('rsCamZoomOut',   '−', t('camZoomOut', 'Alejar'));
    const btnCamArriba = hacerBotonCam('rsCamPitchUp',   '▲', t('camPitchUp', 'Mirar hacia arriba'));
    const btnCamAbajo  = hacerBotonCam('rsCamPitchDown', '▼', t('camPitchDown', 'Mirar hacia abajo'));
    const btnCamBrujula = hacerBotonCam('rsCamBrujula', '', t('camBrujula', 'Brújula, volver al norte y nivelar la vista'));
    // Flecha de brújula como la de MapLibre de siempre: punta naranja
    // al norte, cuerpo del color del texto del tema. Gira con el mapa.
    btnCamBrujula.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 2l4.5 10-4.5 10-4.5-10z" fill="currentColor"/><path d="M12 2l4.5 10h-9z" fill="#FBFAF7"/></svg>';
    // Mi ubicación JUNTO a los zooms, la inclinación y la N (sep-2026). El icono es el LOGO OFICIAL de Manolit∞, con la
    // geometría exacta del splash (06-oct-2026): gota
    // granate, sol dorado y las DOS ondas teal (agua y aire). Para que
    // las dos ondas se distingan en tamaño pequeño el trazo va engrosado
    // y la segunda onda un poco más separada, misma curva y colores.
    const btnCamUbi = hacerBotonCam('rsCamUbicacion', '', t('myLocationHint', 'Usa tu GPS: Manolit∞ será tu punto de ubicación en el mapa; otros lugares pueden aparecer como puntos.'));
    btnCamUbi.innerHTML = '<svg viewBox="0 0 200 300" aria-hidden="true"><circle cx="100" cy="150" r="45" fill="#E6A100"/><path d="M 60,163 Q 80,153 100,163 T 140,163" fill="none" stroke="#007A87" stroke-width="7" stroke-linecap="round"/><path d="M 65,183 Q 82.5,175 100,183 T 135,183" fill="none" stroke="#007A87" stroke-width="6" stroke-linecap="round"/><path d="M 100,150 C 75,125 75,175 100,150 C 125,125 125,175 100,150 Z" fill="none" stroke="#7A0016" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M 100,30 C 30,110 30,210 100,290 C 170,210 170,110 100,30 Z" fill="none" stroke="#7A0016" stroke-width="14" stroke-linejoin="round"/></svg>';
    btnCamUbi.addEventListener('click', () => {
      const original = document.getElementById('rsBtnMyLocation');
      if (original) { original.click(); return; }
      try { mostrarEstado(t('errorGeolocation', 'Este navegador no permite compartir tu ubicación.'), 'error'); } catch (e) { /* panel a medio montar */ }
    });
    const btnCamFull   = hacerBotonCam('rsCamFull', '', t('camFull', 'Pantalla completa'));
    // La clase manolito-fs-btn conecta con la lógica de pantalla
    // completa de siempre: ella misma pone el icono de salir.
    btnCamFull.classList.add('manolito-fs-btn');

    // + y - : en el mapa normal acercan y alejan (con repetición al
    // mantener); en el paseo virtual caminan mientras se mantienen
    // pulsados, reutilizando las teclas del propio paseo para que la
    // inercia y la física sean exactamente las mismas.
    function prepararAvanceCam(btn, tecla, accionNormal) {
      let timer = null;
      const soltar = () => {
        keysDown.delete(tecla);
        if (timer) { clearTimeout(timer); timer = null; }
      };
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (paseoActivo) { keysDown.add(tecla); return; }
        accionNormal();
        const repetir = () => { accionNormal(); timer = setTimeout(repetir, 130); };
        timer = setTimeout(repetir, 350);
      });
      btn.addEventListener('pointerup', soltar);
      btn.addEventListener('pointerleave', soltar);
      btn.addEventListener('pointercancel', soltar);
    }
    prepararAvanceCam(btnCamMas, 'KeyW', () => map.zoomIn());
    prepararAvanceCam(btnCamMenos, 'KeyS', () => map.zoomOut());

    // ▲ y ▼ : inclinan la vista. En el mapa normal suben o bajan el
    // pitch (0 a 85°); en el paseo mueven la mirada del jugador dentro
    // de sus topes (10 a 85°).
    function prepararPitchCam(btn, delta) {
      let timer = null;
      const paso = () => {
        if (paseoActivo) {
          if (typeof paseoJugador.pitch !== 'number') paseoJugador.pitch = CONFIG.paseoPitchInicial;
          paseoJugador.pitch = Math.min(CONFIG.paseoMaxPitch,
            Math.max(CONFIG.paseoPitchMin, paseoJugador.pitch + delta));
        } else {
          map.easeTo({ pitch: Math.min(85, Math.max(0, map.getPitch() + delta)), duration: 180, essential: true });
        }
      };
      const soltar = () => { if (timer) { clearTimeout(timer); timer = null; } };
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        paso();
        const repetir = () => { paso(); timer = setTimeout(repetir, 130); };
        timer = setTimeout(repetir, 350);
      });
      btn.addEventListener('pointerup', soltar);
      btn.addEventListener('pointerleave', soltar);
      btn.addEventListener('pointercancel', soltar);
    }
    prepararPitchCam(btnCamArriba, 5);
    prepararPitchCam(btnCamAbajo, -5);

    // Brújula: al tocarla vuelve al norte Y nivela la vista (si estás
    // mirando al cielo o con el mapa girado, un toque te devuelve al
    // mapa plano de siempre; en el paseo, encara al norte con la
    // mirada cómoda de entrada). La flecha gira sola con el mapa, así
    // que siempre se ve hacia dónde apunta la vista.
    btnCamBrujula.addEventListener('click', () => {
      if (paseoActivo) {
        paseoJugador.bearing = 0;
        paseoJugador.pitch = CONFIG.paseoPitchInicial;
        return;
      }
      // Si la brújula automática estaba encendida, «volver al norte» la
      // apaga y te deja en seguimiento centrado (como en Google Maps).
      try { if (window.manolitModoBrujula && window.manolitModoBrujula.estado() === 2) window.manolitModoBrujula.fijar(1, { silencioso: true }); } catch (e) { }
      try { map.easeTo({ bearing: 0, pitch: CONFIG.pitchInicial, duration: 400, essential: true }); } catch (e) { /* mapa a medio crear */ }
    });
    const brujulaSvg = btnCamBrujula.querySelector('svg');
    const girarBrujula = () => {
      if (brujulaSvg) brujulaSvg.style.transform = `rotate(${-map.getBearing()}deg)`;
    };
    map.on('rotate', girarBrujula);
    girarBrujula(); // deja la flecha puesta segun el rumbo de entrada
    btnCamBrujula.addEventListener('click', () => {
      btnCamBrujula.classList.remove('rs-pulsada');
      void btnCamBrujula.offsetWidth; // reinicia la animacion
      btnCamBrujula.classList.add('rs-pulsada');
      setTimeout(() => btnCamBrujula.classList.remove('rs-pulsada'), 400);
    });

    // Pantalla completa: la clase ManolitoPantallaCompleta ya no se
    // añade como control de MapLibre (su botón es este), así que le
    // pasamos el mapa y el botón a mano. Nativa donde se puede y plan
    // B por CSS en iPhone, como siempre.
    controlPantallaCompleta._map = map;
    controlPantallaCompleta._btn = btnCamFull;
    btnCamFull.addEventListener('click', () => controlPantallaCompleta._alternar());

    grupo.append(btnCamMas, btnCamMenos, btnCamArriba, btnCamAbajo, btnCamBrujula, btnCamUbi, btnCamFull);
    contenedorMapa.appendChild(grupo);

    // Mantiene el botón de capas alineado justo encima de la botonera real
    // de zoom, también en ventanas bajas y al cambiar el tamaño del mapa.
    function alinearCapasSobreZoom() {
      const botonCapas = document.getElementById('rsBtnCapasFlotante');
      const botoneraZoom = document.getElementById('rsCamCtl');
      const contenedor = botonCapas && botonCapas.offsetParent;
      if (!botonCapas || !botoneraZoom || !contenedor) return;
      const cajaContenedor = contenedor.getBoundingClientRect();
      const cajaZoom = botoneraZoom.getBoundingClientRect();
      const altoCapas = botonCapas.getBoundingClientRect().height;
      botonCapas.style.top = Math.round(cajaZoom.top - cajaContenedor.top - altoCapas - 8) + 'px';
    }
    let alinearCapasRaf = 0;
    const programarAlineacionCapas = () => {
      if (alinearCapasRaf) return;
      alinearCapasRaf = requestAnimationFrame(() => {
        alinearCapasRaf = 0;
        alinearCapasSobreZoom();
      });
    };
    programarAlineacionCapas();
    window.addEventListener('resize', programarAlineacionCapas, { passive: true });
    map.on('resize', programarAlineacionCapas);
  }

  let controlesCamaraInyectados = false;
  function inicializarControlesCamara() {
    if (controlesCamaraInyectados) return;
    controlesCamaraInyectados = true;
    inyectarJoystick();
    inyectarControlesCamara();
  }
  map.on('load', inicializarControlesCamara);
  map.on('style.load', inicializarControlesCamara);
  if (map.isStyleLoaded()) queueMicrotask(inicializarControlesCamara);

  mapEl.addEventListener('pointerdown', (e) => {
    if (!paseoActivo) return;
    if (e.target.closest('#rsJoystick')) return;
    if (e.target.closest('#rsCamCtl')) return; // la botonera de cámara no inicia arrastre de mirada
    paseoToques.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { mapEl.setPointerCapture(e.pointerId); } catch(_){}
  });

  mapEl.addEventListener('pointermove', (e) => {
    if (!paseoActivo) return;
    const prev = paseoToques.get(e.pointerId);
    if (!prev) return;

    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    const sensibilidad = 0.3; 

    paseoJugador.bearing -= dx * sensibilidad;
    // Mirada vertical libre: arrastrar hacia arriba levanta la vista
    // (hasta 85°, casi el horizonte/cielo); hacia abajo la baja (10°).
    if (typeof paseoJugador.pitch !== 'number') paseoJugador.pitch = CONFIG.paseoPitchInicial;
    paseoJugador.pitch = Math.min(CONFIG.paseoMaxPitch,
      Math.max(CONFIG.paseoPitchMin, paseoJugador.pitch - dy * 0.25));

    prev.x = e.clientX;
    prev.y = e.clientY;
  });

  mapEl.addEventListener('pointerup', (e) => paseoToques.delete(e.pointerId));
  mapEl.addEventListener('pointercancel', (e) => paseoToques.delete(e.pointerId));

  /* ============================================================
     v6, MODO OTOÑO/INVIERNO: «RUTA DE SOL» (Dijkstra inverso)
     ------------------------------------------------------------
     En verano el motor térmico de más arriba penaliza las aristas
     EXPUESTAS AL SOL para darte el camino más fresco. Este bloque
     hace exactamente lo contrario: penaliza las aristas EN SOMBRA,
     para que en otoño/invierno la ruta busque el sol (luz y calor
     radiante cuando apetece).

     100% ADITIVO, no se ha tocado ni una línea del código de
     siempre:
     - Los cálculos de aquí son la VERSIÓN INVERSA de los
       originales (misma red peatonal, mismo grafo, mismo MinHeap).
     - Al final se ENVUELVE calcularRutaConPrioridadSombra
       guardando antes la referencia original: con el modo
       apagado, TODO funciona exactamente igual que antes.
     - Si el Dijkstra solar no puede (sin red local, de noche...),
       se recurre a la ruta real normal (la corta de siempre).
     ============================================================ */

  // Penalización INVERSA: lo que cuesta es la SOMBRA.
  // Misma magnitud que la penalización solar del verano (así el
  // algoritmo es igual de estable en ambos modos) y mismo efecto
  // de la nubosidad: con el cielo cubierto la sombra importa menos.
  function calcularPenalizacionSombra(puntoMedio, posSol, indiceSombras) {
    if (!posSol || posSol.altitude <= 0) return 0; // de noche no hay sol que buscar
    let enSombra = false;
    try {
      if (indiceSombras && indiceSombras.size) {
        enSombra = indiceSombras.consultar(puntoMedio[0], puntoMedio[1]);
      } else {
        const sombras = typeof obtenerTodasLasSombras === 'function'
          ? obtenerTodasLasSombras()
          : ((typeof ultimaColeccionSombras !== 'undefined' && ultimaColeccionSombras && ultimaColeccionSombras.features) ? ultimaColeccionSombras.features : []);
        for (const poligono of sombras) {
          if (turf.booleanPointInPolygon(turf.point(puntoMedio), poligono)) { enSombra = true; break; }
        }
      }
    } catch (e) { /* sin sombras calculadas todavía: todo cuenta como soleado */ }
    if (!enSombra) return 0; // al sol, la arista no penaliza
    const intensidad = Math.max(0, Math.sin(posSol.altitude));
    const factorSolNubes = 1 - (typeof nubosidadActual !== 'undefined' ? nubosidadActual : 0) * 0.85;
    return CONFIG.factorPenalizacionSol * intensidad * factorSolNubes;
  }

  // Dijkstra inverso: idéntico al térmico, pero pesando con la
  // penalización por SOMBRA de arriba.
  function dijkstraSolar(grafo, inicioIdx, finIdx, posSol, indiceSombras) {
    const n = grafo.nodos.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const visitado = new Uint8Array(n);

    dist[inicioIdx] = 0;
    const heap = new MinHeap();
    heap.push({ nodo: inicioIdx, dist: 0 });
    // Penalización memorizada por arista: cada una se evalúa una sola
    // vez aunque el algoritmo la relaje varias (sep-2026, anti-cuelgues).
    const penalizacionPorArista = new Map();

    while (!heap.isEmpty()) {
      const actual = heap.pop();
      if (!actual) break;
      const u = actual.nodo;
      if (visitado[u]) continue;
      visitado[u] = 1;
      if (u === finIdx) break;

      const ux = grafo.nodos[u][0], uy = grafo.nodos[u][1];
      for (let i = 0; i < grafo.adj[u].length; i++) {
        const arista = grafo.adj[u][i];
        const v = arista.to;
        if (visitado[v]) continue;

        const vx = grafo.nodos[v][0], vy = grafo.nodos[v][1];
        const claveArista = u * n + v;
        let penalizacion = penalizacionPorArista.get(claveArista);
        if (penalizacion === undefined) {
          const puntoMedio = [(ux + vx) * 0.5, (uy + vy) * 0.5];
          penalizacion = calcularPenalizacionSombra(puntoMedio, posSol, indiceSombras);
          penalizacionPorArista.set(claveArista, penalizacion);
        }
        const peso = arista.longitudM * (1 + penalizacion);

        const nuevaDist = dist[u] + peso;
        if (nuevaDist < dist[v]) {
          dist[v] = nuevaDist;
          prev[v] = u;
          heap.push({ nodo: v, dist: nuevaDist });
        }
      }
    }

    if (dist[finIdx] === Infinity) return { camino: [], caminoIdx: [], costeSolarM: Infinity };

    const camino = [];
    const caminoIdx = [];
    for (let at = finIdx; at !== -1; at = prev[at]) {
      camino.push(grafo.nodos[at]);
      caminoIdx.push(at);
    }
    camino.reverse();
    caminoIdx.reverse();
    return { camino, caminoIdx, costeSolarM: dist[finIdx] };
  }

  async function calcularRutaDijkstraSolar(origen, destino) {
    const t0 = performance.now();

    const lineaOD = turf.lineString([[origen.lon, origen.lat], [destino.lon, destino.lat]]);
    const bboxBase = turf.bboxPolygon(turf.bbox(lineaOD));
    const bboxAmpliado = turf.bbox(turf.buffer(bboxBase, CONFIG.redPeatonalMargenM, { units: 'meters' }));
    const redCompleta = await obtenerRedPeatonal(bboxAmpliado, [origen, destino]);
    if (!redCompleta) throw new Error('Red peatonal no disponible (ni local ni Overpass)');

    const redFiltrada = filtrarRedPorBBox(redCompleta, bboxAmpliado);
    if (!redFiltrada.features.length) throw new Error('La red peatonal no cubre el área de la ruta');

    const grafo = construirGrafoDesdeGeojson(redFiltrada);
    if (grafo.nodos.length > CONFIG.maxNodosRedPeatonal) {
      throw new Error('La red peatonal filtrada es demasiado densa para este cálculo');
    }

    const inicioIdx = encontrarNodoCercano(grafo, origen.lon, origen.lat);
    const finIdx = encontrarNodoCercano(grafo, destino.lon, destino.lat);
    if (inicioIdx === -1 || finIdx === -1) throw new Error('No se ha podido enganchar origen/destino a la red peatonal');

    const centro = { lat: (origen.lat + destino.lat) * 0.5, lon: (origen.lon + destino.lon) * 0.5 };
    const posSol = SunCalc.getPosition(obtenerHoraEfectiva(), centro.lat, centro.lon);

    // Igual que en la ruta de sombras: colección e índice espacial UNA
    // vez por ruta, no en cada arista (sep-2026, anti-cuelgues).
    const sombrasParaCobertura = typeof obtenerTodasLasSombras === 'function'
      ? obtenerTodasLasSombras()
      : (ultimaColeccionSombras?.features || []);
    const indiceSombrasRuta = crearIndiceSombras(sombrasParaCobertura);

    const resultado = dijkstraSolar(grafo, inicioIdx, finIdx, posSol, indiceSombrasRuta);
    if (resultado.camino.length < 2) throw new Error('Dijkstra solar no ha encontrado camino');

    const distanciaRealKm = turf.length(turf.lineString(resultado.camino), { units: 'kilometers' });
    const duracionMin = (distanciaRealKm / CONFIG.velocidadCaminandoKmh) * 60;

    let coberturaSombraPct = null;
    if (sombrasParaCobertura.length) {
      try {
        const lineaRuta = turf.lineString(resultado.camino);
        coberturaSombraPct = Math.round(calcularCoberturaSombra(lineaRuta, sombrasParaCobertura, indiceSombrasRuta) * 100);
      } catch (e) { /* el badge se actualizará después con los tramos en sombra */ }
    }

    if (window.MANOLIT_DEBUG) console.log(`[Dijkstra solar] ${resultado.camino.length} nodos · coste ${resultado.costeSolarM.toFixed(1)} m · ${(performance.now() - t0).toFixed(2)} ms`);

    let pasos = [];
    let pasosGuiados = [];
    try {
      const generados = generarPasosDesdeGrafo(grafo, resultado.caminoIdx, sombrasParaCobertura);
      pasos = generados.pasos;
      pasosGuiados = generados.guiados;
    } catch (e) {
      console.debug('No se han podido generar las indicaciones de la ruta de sol:', e);
    }

    return {
      geojson: { type: 'LineString', coordinates: resultado.camino },
      distanciaKm: distanciaRealKm.toFixed(2),
      duracionMin: Math.round(duracionMin),
      esReal: true,
      duracionEstimada: true,
      // OJO: en modo invierno este % debe salir BAJO, es la parte
      // del paseo que queda a la sombra (el panel ya lo muestra).
      coberturaSombraPct,
      esDijkstraSolar: true,
      esRutaSolar: true,
      pasos,
      pasosGuiados,
    };
  }

  // ---- Interruptor «Modo invierno: ruta por el sol» ----
  // Fila ESTANDAR del panel de Capas (nov-2026): el mismo componente visual
  // que el resto de toggles (rs-capa-fila + icono rs-ico-sol + interruptor
  // estandar de .rs-layer-toggles), sin tratamiento especial de fondo,
  // tamano ni tipografia. Vive en el grupo «Sombras y Sol», justo detras
  // de «Posicion del sol». La logica (Dijkstra solar) no cambia.
  let modoInviernoRuta = false;

  function inyectarToggleRutaSol() {
    if (document.getElementById('rsToggleRutaSol')) return;

    const etiqueta = document.createElement('label');
    etiqueta.className = 'rs-capa-fila rs-ico-sol';
    const caja = document.createElement('input');
    caja.type = 'checkbox';
    caja.id = 'rsToggleRutaSol';
    const texto = document.createElement('span');
    texto.textContent = t('winterSunRoute', 'Modo invierno: ruta por el sol');
    etiqueta.append(caja, texto);

    const listaCapas = document.getElementById('rsListaCapas');
    const filaSol = document.getElementById('rsToggleSol');
    const filaSolCont = filaSol && filaSol.closest ? filaSol.closest('.rs-capa-fila') : null;
    if (filaSolCont) filaSolCont.after(etiqueta);
    else if (listaCapas) listaCapas.appendChild(etiqueta);
    else document.querySelector('.rs-form')?.appendChild(etiqueta);

    caja.addEventListener('change', () => {
      modoInviernoRuta = caja.checked;
      mostrarEstado(modoInviernoRuta
        ? t('winterModeOn', 'Modo invierno activado: la próxima ruta buscará el sol (los tramos en sombra pesan más).')
        : t('winterModeOff', 'Modo invierno desactivado: las rutas vuelven a buscar la sombra.'), 'ok');
    });

    document.addEventListener('langChanged', () => {
      texto.textContent = t('winterSunRoute', 'Modo invierno: ruta por el sol');
    });
  }
  inyectarToggleRutaSol();

  // Puente ADITIVO: envolvemos la función de enrutado de siempre.
  // Con el modo apagado delega tal cual; con el modo encendido
  // intenta primero el Dijkstra solar y, si no es posible, cae a
  // la ruta real normal (NUNCA a la de sombra: no tendría sentido
  // en invierno).
  const calcularRutaConPrioridadSombraOriginal = calcularRutaConPrioridadSombra;
  calcularRutaConPrioridadSombra = async function (origen, destino) {
    if (!modoInviernoRuta) return calcularRutaConPrioridadSombraOriginal(origen, destino);
    try {
      return await calcularRutaDijkstraSolar(origen, destino);
    } catch (e) {
      console.debug('[Modo invierno] Dijkstra solar no disponible; se usa la ruta real normal:', e && e.message);
      return calcularRutaReal(origen, destino);
    }
  };


  /* ============================================================
     ALTURAS OFICIALES DEL CATASTRO, sombras con la altura real
     ------------------------------------------------------------
     El ~90% de los edificios de OSM no trae altura ni plantas
     (comprobado en Carretera de Carmona: 232 de 249 sin dato),
     así que caían a la altura por defecto y su sombra salía
     demasiado corta: calles que a media tarde están tapadas por
     los bloques aparecían al sol. El Catastro publica GRATIS y
     SIN CLAVE las plantas reales de cada edificio (WFS INSPIRE
     bu:BuildingPart → numberOfFloorsAboveGround) con CORS
     abierto, así que el navegador lo consulta directo, sin
     proxy y sin tocar el Worker.

     Cómo encaja: cuando una parte de edificio del Catastro
     contiene el centroide de un edificio del mapa, se escribe
     su altura oficial (plantas × alturaPorPlantaM) en
     properties.height, que es lo PRIMERO que mira
     alturaDeEdificio: todo el motor (sombras de suelo y
     fachadas oscurecidas) pasa a usar el dato real del Estado
     sin tocar una sola línea anterior. Si el Catastro no cubre
     la zona o la red falla, no cambia nada: sigue la cadena de
     siempre (altura OSM → plantas OSM → altura por defecto).
     ============================================================ */
  if (!window.__manolitoCatastroAlturas) {
    window.__manolitoCatastroAlturas = true;

    const CATASTRO = {
      celdaGrados: 0.006,       // ~600 m: la zona que se pide de una vez
      maxCeldasPorPasada: 3,    // no saturar: como mucho 3 celdas nuevas por parada
      zoomMinimo: 14,           // de lejos la sombra apenas se aprecia: no gastar datos
      ttlLocalMs: 30 * 24 * 60 * 60 * 1000, // el Catastro cambia muy despacio
      ttlErrorMs: 10 * 60 * 1000,           // si una celda falla, se reintenta a los 10 min
      plantaM: CONFIG.alturaPorPlantaM,     // 3.2 m por planta, como el resto del motor
      celdaRejilla: 0.001,      // rejilla fina (~110 m) para casar edificio ↔ parte
    };
    const celdasCatastro = new Map();  // clave -> { t, estado: 'ok'|'vacia'|'error'|'cargando' }
    const partesCatastro = [];         // { ring: [[lon,lat],...], alturaM }
    const rejillaCatastro = new Map(); // "cx:cy" (0.001°) -> array de índices de partesCatastro

    function claveCeldaCatastro(lat, lon) {
      return Math.floor(lat / CATASTRO.celdaGrados) + 'x' + Math.floor(lon / CATASTRO.celdaGrados);
    }
    function claveRejillaCatastro(lat, lon) {
      return Math.floor(lat / CATASTRO.celdaRejilla) + ':' + Math.floor(lon / CATASTRO.celdaRejilla);
    }

    function registrarParteCatastro(ring, alturaM) {
      if (!ring || ring.length < 4 || !(alturaM > 0)) return;
      const indice = partesCatastro.length;
      partesCatastro.push({ ring, alturaM });
      let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
      for (const p of ring) {
        if (p[0] < minLon) minLon = p[0]; if (p[0] > maxLon) maxLon = p[0];
        if (p[1] < minLat) minLat = p[1]; if (p[1] > maxLat) maxLat = p[1];
      }
      for (let cy = Math.floor(minLat / CATASTRO.celdaRejilla); cy <= Math.floor(maxLat / CATASTRO.celdaRejilla); cy++) {
        for (let cx = Math.floor(minLon / CATASTRO.celdaRejilla); cx <= Math.floor(maxLon / CATASTRO.celdaRejilla); cx++) {
          const clave = cy + ':' + cx;
          let lista = rejillaCatastro.get(clave);
          if (!lista) { lista = []; rejillaCatastro.set(clave, lista); }
          lista.push(indice);
        }
      }
    }

    // Ray casting clásico: ¿está el punto dentro del anillo?
    function puntoEnAnilloCatastro(lon, lat, ring) {
      let dentro = false;
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
        if (((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)) dentro = !dentro;
      }
      return dentro;
    }

    // Altura oficial (m) en un punto: la parte del Catastro con más
    // plantas que contiene el punto. 0 = sin dato oficial aquí.
    function alturaOficialEn(lon, lat) {
      const lista = rejillaCatastro.get(claveRejillaCatastro(lat, lon));
      if (!lista) return 0;
      let mejor = 0;
      for (const indice of lista) {
        const parte = partesCatastro[indice];
        if (parte.alturaM > mejor && puntoEnAnilloCatastro(lon, lat, parte.ring)) mejor = parte.alturaM;
      }
      return mejor;
    }

    // Escribe la altura oficial en properties.height de cada edificio
    // cacheado cuyo centro cae dentro de una parte del Catastro. Como
    // alturaDeEdificio mira props.height antes que nada, el motor
    // entero (sombra de suelo + fachadas) usa el dato real al instante.
    function aplicarAlturasCatastroACache(recalcular) {
      if (!partesCatastro.length || !edificiosCacheados.length) return 0;
      let cambiados = 0;
      for (const edificio of edificiosCacheados) {
        try {
          const props = edificio.properties || (edificio.properties = {});
          if (props._alturaCatastroOK) continue;
          const anillo = edificio.geometry && edificio.geometry.coordinates && edificio.geometry.coordinates[0];
          if (!anillo || anillo.length < 4) continue;
          let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
          for (const p of anillo) {
            if (p[0] < minLon) minLon = p[0]; if (p[0] > maxLon) maxLon = p[0];
            if (p[1] < minLat) minLat = p[1]; if (p[1] > maxLat) maxLat = p[1];
          }
          const alturaM = alturaOficialEn((minLon + maxLon) / 2, (minLat + maxLat) / 2);
          if (alturaM > 0) {
            props.height = alturaM;      // el Catastro manda: es el dato oficial del Estado
            props._alturaCatastroOK = 1; // no volver a procesar este edificio
            cambiados++;
          }
        } catch (e) { continue; }
      }
      if (cambiados > 0 && recalcular && document.getElementById('rsToggleSombras')?.checked) {
        recalcularSombrasVisibles();
      }
      return cambiados;
    }

    // El GML del Catastro es muy regular: cada <bu-ext2d:BuildingPart>
    // trae sus anillos exteriores (posList "lat lon lat lon ...") y sus
    // plantas. Se extrae con expresiones regulares acotadas, sin parser
    // XML pesado; si un trozo no encaja, simplemente se salta.
    function parsearGmlCatastro(texto) {
      let registradas = 0;
      if (!texto || texto.indexOf('BuildingPart') === -1) return 0;
      const trozos = texto.split('<bu-ext2d:BuildingPart');
      for (let i = 1; i < trozos.length; i++) {
        try {
          const trozo = trozos[i];
          const mPlantas = trozo.match(/numberOfFloorsAboveGround[^>]*>\s*(\d+)/);
          if (!mPlantas) continue;
          const plantas = parseInt(mPlantas[1], 10);
          if (!(plantas > 0)) continue;
          const alturaM = plantas * CATASTRO.plantaM;
          const reAnillos = /<gml:exterior>[\s\S]*?<gml:posList[^>]*>([^<]+)<\/gml:posList>/g;
          let mAnillo;
          while ((mAnillo = reAnillos.exec(trozo)) !== null) {
            const numeros = mAnillo[1].trim().split(/\s+/).map(Number);
            const ring = [];
            for (let k = 0; k + 1 < numeros.length; k += 2) {
              if (isFinite(numeros[k]) && isFinite(numeros[k + 1])) ring.push([numeros[k + 1], numeros[k]]); // [lon, lat]
            }
            if (ring.length >= 4) { registrarParteCatastro(ring, alturaM); registradas++; }
          }
        } catch (e) { continue; }
      }
      return registradas;
    }

    function guardarCeldaCatastro(clave, alturasYRings) {
      try {
        localStorage.setItem('manolito_catastro_v1_' + clave,
          JSON.stringify({ t: Date.now(), p: alturasYRings }));
      } catch (e) { /* cuota llena: se vuelve a pedir otra vez, sin drama */ }
    }

    function cargarCeldaCatastroLocal(clave) {
      try {
        const crudo = localStorage.getItem('manolito_catastro_v1_' + clave);
        if (!crudo) return false;
        const datos = JSON.parse(crudo);
        if (!datos || !datos.t || Date.now() - datos.t > CATASTRO.ttlLocalMs) return false;
        let n = 0;
        for (const par of datos.p || []) {
          if (par && par[1] && par[1].length >= 4) { registrarParteCatastro(par[1], par[0]); n++; }
        }
        celdasCatastro.set(clave, { t: Date.now(), estado: n ? 'ok' : 'vacia' });
        return true;
      } catch (e) { return false; }
    }

    async function descargarCeldaCatastro(clave, s, w, n, e) {
      const previa = celdasCatastro.get(clave);
      if (previa && (previa.estado === 'ok' || previa.estado === 'vacia' || previa.estado === 'cargando')) return false;
      if (previa && previa.estado === 'error' && Date.now() - previa.t < CATASTRO.ttlErrorMs) return false;
      if (cargarCeldaCatastroLocal(clave)) return true;
      celdasCatastro.set(clave, { t: Date.now(), estado: 'cargando' });
      try {
        const url = 'https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx?service=wfs&version=2&request=getfeature'
          + '&typenames=bu:BuildingPart&srsname=EPSG:4326'
          + '&BBOX=' + s.toFixed(6) + ',' + w.toFixed(6) + ',' + n.toFixed(6) + ',' + e.toFixed(6);
        const resp = await fetch(url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const texto = await resp.text();
        const antes = partesCatastro.length;
        parsearGmlCatastro(texto);
        const nuevas = partesCatastro.length - antes;
        // Guardado local compacto (solo altura + anillos), para no repetir
        // la descarga al volver a la misma zona otro día.
        const compacto = [];
        for (let i = antes; i < partesCatastro.length; i++) {
          compacto.push([partesCatastro[i].alturaM, partesCatastro[i].ring]);
        }
        guardarCeldaCatastro(clave, compacto);
        celdasCatastro.set(clave, { t: Date.now(), estado: nuevas ? 'ok' : 'vacia' });
        return nuevas > 0;
      } catch (e) {
        celdasCatastro.set(clave, { t: Date.now(), estado: 'error' });
        return false;
      }
    }

    let catastroTemporizador = null;
    function programarCatastro() {
      clearTimeout(catastroTemporizador);
      catastroTemporizador = setTimeout(async () => {
        try {
          if (!map || !map.getBounds || map.getZoom() < CATASTRO.zoomMinimo) return;
          const vista = map.getBounds();
          const filas = [];
          for (let cy = Math.floor(vista.getSouth() / CATASTRO.celdaGrados); cy <= Math.floor(vista.getNorth() / CATASTRO.celdaGrados); cy++) {
            for (let cx = Math.floor(vista.getWest() / CATASTRO.celdaGrados); cx <= Math.floor(vista.getEast() / CATASTRO.celdaGrados); cx++) {
              filas.push([cy, cx]);
            }
          }
          if (filas.length > 9) return; // vista enorme: no gastar datos
          let pedidas = 0, llegaronDatos = false;
          for (const [cy, cx] of filas) {
            if (pedidas >= CATASTRO.maxCeldasPorPasada) break;
            const clave = cy + 'x' + cx;
            const previa = celdasCatastro.get(clave);
            if (previa && previa.estado !== 'error') continue;
            pedidas++;
            const s = cy * CATASTRO.celdaGrados, n = s + CATASTRO.celdaGrados;
            const w = cx * CATASTRO.celdaGrados, e = w + CATASTRO.celdaGrados;
            if (await descargarCeldaCatastro(clave, s, w, n, e)) llegaronDatos = true;
          }
          // Siempre que haya partes disponibles (nuevas o ya en memoria)
          // se repasa la caché: los edificios recién entrados en pantalla
          // también reciben su altura oficial.
          if (partesCatastro.length) aplicarAlturasCatastroACache(true);
          void llegaronDatos;
        } catch (e) { /* nunca ensuciar la consola: a la próxima parada se reintenta */ }
      }, 700);
    }

    // Puente aditivo: cada vez que el motor refresca su caché de
    // edificios, se les aplican las alturas oficiales ya descargadas
    // (instantáneo, sin red). Si aún no hay partes de la zona, no pasa
    // nada y quedan con la altura de siempre hasta que lleguen.
    const actualizarCacheEdificiosBase = actualizarCacheEdificios;
    actualizarCacheEdificios = function () {
      actualizarCacheEdificiosBase();
      try { aplicarAlturasCatastroACache(false); } catch (e) { /* sin Catastro: como antes */ }
    };

    map.on('moveend', programarCatastro);
    map.once('idle', programarCatastro);
    programarCatastro();
  }



  // Helper reutilizable para esperar a que los elementos del DOM aparezcan y
  // poder inyectar controles adicionales (footer, botones del mapa, etc.) sin
  // depender de una carga concreta en un bloque concreto del archivo.
  function cuandoExista(selector, cb, intentos = 0) {
    const el = document.querySelector(selector);
    if (el) { cb(el); return; }
    if (intentos < 40) setTimeout(() => cuandoExista(selector, cb, intentos + 1), 250);
  }

  /* ============================================================
     LA FLECHA MANOLIT, puntero caminante que avanza contigo
     ------------------------------------------------------------
     La figura del logo (cabeza dorada, ojos teal, corazón vino)
     con piernas y brazos articulados. Aparece en el mapa cuando:
       · pulsas MI UBICACIÓN (se planta donde estás),
       · pulsas INICIAR CAMINATA (camina contigo por GPS en vivo),
       · pulsas PASEO VIRTUAL 3D (camina con tu avatar virtual).
     El paso se anima por DISTANCIA recorrida, no por tiempo:
     si te paras, las piernas se paran. 100% aditivo: escucha los
     botones que ya existen y NO toca la lógica anterior. El punto
     azul de precisión de siempre sigue ahí debajo, intacto.
     Detalle técnico: pitchAlignment 'viewport' (no 'map') para que
     la figura se vea de pie en pantalla aunque el mapa esté muy
     inclinado; el rumbo sí sigue al mapa (rotationAlignment 'map').
     ============================================================ */
  /* Puente hacia la figura de Manolit (bloque de más abajo).
     Ese bloque va dentro de un `if` de guarda y, en modo estricto, todo lo
     que declara (manolit, asegurarManolitEnMapa, ocultarIndicadoresUbicacion)
     solo existe dentro de él. El código de arriba (Reiniciar, caminata, GPS,
     pulsación larga) lo llamaba directamente y lanzaba ReferenceError: en
     Reiniciar eso cortaba el reinicio a medias. El bloque rellena este
     puente al cargarse; mientras tanto los huecos no hacen nada. */
  const manolitPuente = {
    ultimoLonCaminata: null,
    asegurar: () => ({ update() {}, setIdle() {} }),
    ocultarIndicadores: () => {},
  };

  if (!window.__manolitWalkerIntegrado) {
    window.__manolitWalkerIntegrado = true;

    class ManolitWalker {
      // Manolit va SIEMPRE derecho (como un muñeco de pie), nunca tumbado.
      // Para mirar a izquierda/derecha se usa un espejo scaleX, no una
      // rotación en el plano: así la figura no se "dobla" nunca.
      constructor(opts = {}) {
        this.size = opts.size ?? 48;
        this.strideMeters = opts.strideMeters ?? 1.4;
        this.maxLegSwing = opts.maxLegSwing ?? 24;
        this.maxArmSwing = opts.maxArmSwing ?? 14;
        this.colors = {
          gold: opts.gold ?? '#E6A100',
          teal: opts.teal ?? '#007A87',
          wine: opts.wine ?? '#7A0016',
        };
        this._reduced = false;
        try {
          this._reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (e) { this._reduced = false; }
        this._distanceAccum = 0;
        this._frasesAndaluz = [
          // Saludos y ánimos
          '¡Ea, miarma! ¿Nó vamoh a pasear o qué?',
          '¡Venga, alma de cántaro, que la sombrita noh espera!',
          '¡Hola, qué arte! Yo te llevo por lo fresquito, tú tranquilo.',
          '¡Ea, ya está Manolit aquí, que esto se arregla andando!',
          '¡Vamoh poco a poco, que el que corre en Sevilla se derrite!',
          '¡Qué ilusión verte, compare! ¿Buscamo la sombra o qué?',
          // Calor y solana
          '¡Ojú, qué calor, miarma! Esto es un horno con vistas.',
          '¡Madre mía, qué solana! Hasta los lagartos andan buscando toldo.',
          '¡Qué bochorno, compare! Esto no es Sevilla, es la freidora del cielo.',
          '¡Ojú, qué calor más malo! Voy a derretirme como un helao de cucurucho.',
          '¡Qué flama, miarma! Ni los chicharrones aguantan esta tarde.',
          '¡Anda que no pega el Lorenzo ni ná! Menos mal que me tienes a mí.',
          '¡Socorro, que esto achicharra! Vamoh por la sombra o no vamoh.',
          '¡Qué calorón, shiquillo! Esto no lo aguanta ni el botijo.',
          '¡Ojú! Con esta temperatura el asfalto hace tortilla sin huevo.',
          'Si sobrevives a una tarde de julio cruzando la Plaza de España a las cuatro, la NASA te convalida el viaje a Marte.',
          'A las 16:00 en Sevilla no hay calles, hay carriles de lava con fachadas blancas.',
          '¿El infierno? El infierno es un simulacro comparado con el termómetro de un coche aparcado al sol en Nervión a las cinco de la tarde.',
          'En Sevilla el verano no es una estación, es una mudanza temporal al interior del congelador.',
          'De tres a seis de la tarde, el único deporte extremo que se practica en la ciudad es abrir las persianas.',
          'Sevilla en las tardes de verano: ese lugar donde el aire acondicionado no es un electrodoméstico, es un miembro más de la familia.',
          'Cruzar la acera al sol a las 17:00 no es andar, es un acto de fe con zapatillas que se derriten.',
          // Sombra y ruta
          '¡Mira qué sombrita más rica ahí al lao! Eso sí que es vida.',
          '¡Por aquí, por aquí! Que en esta calle hay más sombra que en la Giralda.',
          '¡Fíjate qué fresquito bajo los naranjos! Esto es una maravilla.',
          '¡Agárrate a la pared de la sombra, que eso es oro puro!',
          '¡Tira pa cá, miarma, que esta plaza tiene toldo y glorietas!',
          '¡Qué bien se está aquí a la sombrita! Ni en el pilón de mi casa.',
          '¡Crucemos de sombra en sombra como los gatos, que son mu listos!',
          '¡Esta callejuela es una gozada! Fresquito y sin sol de cara.',
          // Árboles y aire
          '¡Ay, qué bien huele este naranjo! Respira hondo, miarma.',
          '¡Mira qué arbolío! Con árboles así se respira otra cosa.',
          '¡Este airecito sí que entra bien! Nada que ver con la avenida.',
          '¡Benditos sean los árboles, compare, que ellos sí que se dan prisa fresquecito!',
          '¡Respira, respira! Que por aquí el aire está fino filipino.',
          // Ánimo andaluz general
          '¡No te preocupeh, que Manolit te guía como si ná!',
          '¡Tú camina con calma, que la prisa no es buena ni pa el gazpacho!',
          '¡Ea, ya queda menos! Menos que un minuto de sombra al mediodía.',
          '¡Qué arte tienes caminando, miarma! Pareces de Triana.',
          '¡Vamoh que noh vamoh! Y con este paseo, ni a la Macarena.',
          '¡Alegría, que la vida son dos días y en Sevilla hace sol en casi todos!',
          '¡Tú a tu ritmo, que aquí el único que corre es el Guadalquivir!',
          '¡Y si te cansa, noh paramo un momentito y ya está! Esto no es la Vuelta.',
          // Despedidas y llegada
          '¡Ya hemoh llegao, miarma! Qué paseo más bonito noh hemoh dao.',
          '¡Hasta luego, Mari... digo, hasta la próxima caminata, compare!',
          '¡Esto ya está hecho! Un aplauso pa nosotros, que lo vale.'
        ];
        /* ---- FRASES EN CASTELLANO (nov-2026) ----
           La mascota habla en andaluz SOLO cuando la detección compartida
           (window.__manolitEnAndalucia, la misma que usa el chat, definida
           en js/chat.js) confirma que estás en Andalucía. Fuera, usa estos
           pools equivalentes en castellano neutro. Una sola lógica para
           chat y mascota: nunca dos fuentes de verdad distintas. */
        this._frasesCastellano = [
          // Saludos y ánimos
          '¡Ea, hola! ¿Damos un paseo o qué?',
          '¡Venga, alma de cántaro, que la sombra nos espera!',
          '¡Hola! Yo te llevo por lo fresquito, tú tranquilo.',
          '¡Ya está aquí Manolit, que esto se arregla andando!',
          '¡Poco a poco, que quien corre no llega a la sombra!',
          '¡Qué ilusión verte! ¿Buscamos sombra o qué?',
          // Calor y sol
          '¡Uf, qué calor! Esto es un horno con vistas.',
          '¡Menuda solana! Hasta los lagartos busquen toldo.',
          '¡Qué bochorno! Esto no es una calle, es la freidora del cielo.',
          '¡Qué calor tan malo! Me derrito como un helado de cucurucho.',
          '¡Qué tartera! Ni los chicharrones aguantan esta tarde.',
          '¡El sol no perdona! Menos mal que me tienes a mí.',
          '¡Socorro, que esto achicharra! Por la sombra o no vamos.',
          '¡Qué calor! Esto no lo aguanta ni el botijo.',
          '¡Uf! Con esta temperatura el asfalto hace tortilla sin huevo.',
          'Si sobrevives a una tarde de julio cruzando la plaza a las cuatro, la NASA te convalida el viaje a Marte.',
          'A las 16:00 no hay calles, hay carriles de lava con fachadas blancas.',
          '¿El infierno? Un simulacro comparado con el termómetro de un coche aparcado al sol a las cinco de la tarde.',
          'El verano no es una estación, es una mudanza temporal al interior del congelador.',
          'De tres a seis de la tarde, el único deporte extremo es abrir las persianas.',
          'En las tardes de verano, el aire acondicionado no es un electrodoméstico, es un miembro más de la familia.',
          'Cruzar la acera al sol a las 17:00 no es andar, es un acto de fe con zapatillas que se derriten.',
          // Sombra y ruta
          '¡Mira qué sombrita ahí al lado! Eso sí que es vida.',
          '¡Por aquí, por aquí! Que en esta calle hay sombra de sobra.',
          '¡Fíjate qué fresquito bajo los árboles! Esto es una maravilla.',
          '¡Agárrate a la pared de la sombra, que eso es oro puro!',
          '¡Por aquí, que esta plaza tiene toldo y glorietas!',
          '¡Qué bien se está a la sombrita! Como en casa no se está en ningún lado.',
          'Crucemos de sombra en sombra como los gatos, que son muy listos.',
          '¡Esta callejuela es una gozada! Fresquito y sin sol de cara.',
          // Árboles y aire
          '¡Ay, qué bien huele este árbol! Respira hondo.',
          '¡Mira qué arboleda! Con árboles así se respira otra cosa.',
          '¡Este airecito sí que entra bien! Nada que ver con la avenida.',
          '¡Benditos sean los árboles, que ellos sí que dan la cara fresquita!',
          '¡Respira, respira! Que por aquí el aire está de lujo.',
          // Ánimo general
          '¡No te preocupes, que Manolit te guía sin problema!',
          'Tú camina con calma, que la prisa no es buena consejera.',
          '¡Ea, ya queda menos! Menos que un minuto de sombra al mediodía.',
          '¡Qué arte tienes caminando! Pareces profesional.',
          '¡Vamos que nos vamos! Y con este paseo, ni un museo.',
          '¡Alegría, que la vida son dos días y hoy hace un día estupendo!',
          'Tú a tu ritmo, que aquí el único que corre contra ti es el reloj.',
          'Y si te cansas, paramos un momentito y ya está. Esto no es una competición.',
          // Despedidas y llegada
          '¡Ya hemos llegado! Qué paseo más bonito nos hemos dado.',
          '¡Hasta la próxima caminata!',
          '¡Esto ya está hecho! Un aplauso para nosotros, que lo vale.'
        ];
        this._frasesHoraCastellano = {
          madrugada: [
            '¡Madrugada y tú todavía dando paseos! Eso es afición.',
            '¡A estas horas hasta los gatos hablan bajito! Vamos con cuidado.',
            '¡La madrugada es para dormir, pero aquí estamos, haciendo kilómetros!',
            '¡Qué silencio más agradable! La ciudad duerme y nosotros de paseo secreto.'
          ],
          mañana: [
            '¡Buenos días! La mañana está recién estrenada, como una tostada.',
            '¡Mañanita buena! Antes de que el sol suba, nos movemos.',
            '¡Ea, a por el día! Con calma, que el café no se bebe solo.',
            '¡Qué bien empieza la mañana! Tú pones las piernas y yo pongo el estilo.'
          ],
          mediodía: [
            '¡Mediodía! Busca sombra, que el sol viene con ganas.',
            '¡A esta hora el sol aprieta! Tira por lo fresquito.',
            '¡Son horas de sombra! Yo voto por la sombra.',
            '¡El mediodía no perdona! Menos mal que llevamos la ruta bien encaminada.'
          ],
          tarde: [
            '¡Buenas tardes! El sol ya va bajando el tono, qué detalle.',
            '¡Buena tarde para caminar! Ni corras ni te hagas el héroe.',
            '¡La tarde es para paseo y charla! Yo hablo, tú no te pierdas.',
            '¡Ea, que la tarde se pone fresquita! Vamos a aprovecharla.'
          ],
          noche: [
            '¡Buenas noches! Ojo con los baches, que de noche todos parecen artistas.',
            '¡Noche cerrada y paseo abierto! Tú mira por dónde pisas y yo hago de farolillo.',
            '¡A estas horas la ciudad tiene otro compás! Despacito y con estilo.',
            '¡La noche está fresquita! Pero no te despistes, que la sombra no lleva reflectante.'
          ]
        };
        this._frasesHora = {
          madrugada: [
            '¡Madrugada y tú todavía dando paseos! Eso es afición, miarma.',
            '¡A estas horas hasta los gatos hablan bajito! Vamoh con cuidadito.',
            '¡La madrugada está pa dormir, pero ea, aquí estamos, haciendo kilómetros!',
            '¡Qué silencio más apañao! La ciudad duerme y nosotros de paseo secreto.'
          ],
          mañana: [
            '¡Buenos días, miarma! La mañana está recién estrená, como una tostada.',
            '¡Mañanita buena! Antes de que el sol se venga arriba, nos movemos.',
            '¡Ea, a por el día! Con calma, que el café no se bebe solo.',
            '¡Qué bien empieza la mañana! Tú pones las piernas y yo pongo el arte.'
          ],
          mediodía: [
            '¡Mediodía, criatura! Busca sombra, que el Lorenzo viene con ganas.',
            '¡A esta hora el sol aprieta más que una suegra en feria! Tira por lo fresquito.',
            '¡Son horas de sombra y gazpacho, miarma! Yo voto por las dos cosas.',
            '¡El mediodía no perdona! Menos mal que llevamos la ruta con arte.'
          ],
          tarde: [
            '¡Buenas tardes, compare! El sol ya va bajando el tono, qué detalle.',
            '¡Tardecita buena pa caminar! Ni corras ni te me hagas el héroe.',
            '¡La tarde está pa paseíto y charla! Yo hablo, tú no te pierdas.',
            '¡Ea, que la tarde se pone fresquita! Vamos a aprovecharla, miarma.'
          ],
          noche: [
            '¡Buenas noches, miarma! Ojo con los baches, que de noche todos parecen artistas.',
            '¡Noche cerrá y paseo abierto! Tú mira por dónde pisas y yo hago de farolillo.',
            '¡A estas horas la ciudad tiene otro compás! Despacito y con arte.',
            '¡La noche está fresquita! Pero no te me despistes, compare, que la sombra no lleva reflectante.'
          ]
        };
        this._frasesEstacionesCastellano = {
          invierno: [
            '¡Uf, qué frío! Esto parece una nevera.',
            '¡Qué me congelo! Yo nací para la sombrita, no para la escarcha.',
            '¡Qué fresquita está la mañana! Vamos andando, que eso calienta más que la manta.',
            '¡Brrr! Si me quedo quieto me plantan en un belén.',
            '¡El invierno es llevadero, pero ojo con la humedad, que atraviesa!',
            '¡Venga, al sol que calienta! En invierno la sombra sobra.',
            '¡Qué frío tan serio! Me faltan las castañas asadas y me sobra el airecito.',
            '¡Anda que no se agradece nada un cafelito caliente con este tiempo!',
            '¡Mira qué árboles tan valientes! Verdes en diciembre, eso es resistencia.',
            '¡Abrígate bien, que el invierno no perdona!',
            '¡Estamos a {t}! Que me tiembla hasta el corazón.',
            '¡{t} ahí fuera! Abrígate, que el invierno parece de broma pero muerde.',
            '¡Marcando {t}! Y yo aquí, plantado como un árbol sin manta.'
          ],
          otono: [
            '¡Ya está aquí el otoño! Caen las hojas y yo me pongo nostálgico.',
            '¡Qué bien se está! Ni frío ni calor, el otoño es el término medio.',
            '¡Mira qué alfombra de hojas! Pisa despacio, que crujen como patatas fritas.',
            '¡El otoño es la primavera al revés! Cada hoja que cae es una flor del suelo.',
            '¡Con este tiempo apetecen castañas! Y un paseo sin prisa.',
            '¡Ojo, que anochece antes! No te confíes, que la tarde se te echa encima.',
            '¡Qué olorcito a tierra mojada! Eso no lo embotella el perfume más caro.',
            '¡Los árboles aguantan verdes, qué valientes! Otros ya van soltando.',
            '¡Octubre es un mes traicionero! De mañana chaqueta y de tarde manga corta.',
            '¡Si llega el chaparrón, corre! Que la lluvia de otoño no avisa.',
            '¡Estamos a {t}! Tiempo de chaqueta fina, que el otoño va por capas.',
            '¡{t} y olor a otoño! Esto sí que es vivir.'
          ],
          primavera: [
            '¡Primavera! La floración huele tan bien que hasta yo me pongo poeta.',
            '¡Qué florecida está la ciudad! La primavera no se aguanta de bonita.',
            '¡Ojo, el polen anda suelto! Si estornudo yo, que soy de mentira, imagínate tú.',
            '¡Los ojos llorosos son el precio de tanta flor! Pero qué bien huele.',
            '¡Las golondrinas ya están aquí! Una no hace verano, pero alegra la tarde.',
            '¡Ni frío ni calor! La primavera es como yo, templada y agradable.',
            '¡Mira qué árboles tan contentos! En primavera hasta las sombras huelen bien.',
            '¡Abril, aguas mil! Si te pilla el chaparrón, yo te cubro con la hoja.',
            '¡Los jazmines ya se están preparando! Dentro de nada esto huele a gloria.',
            '¡Estamos a {t} y huele a flores! Esto es lo mejor del año.',
            '¡{t} de primavera! Ni frío ni calor.'
          ],
          verano: [
            '¡Verano oficial! Empieza la temporada de la sombra buena.',
            '¡Ya está aquí el verano! A partir de ahora la sombra es oro y yo soy el banquero.',
            '¡El verano es un horno, pero contigo hasta el horno se pasa bien!',
            '¡Agosto no perdona! Botijo lleno y a vivir de sombra en sombra.',
            '¡En verano madruga, que a las doce el sol no tiene piedad!',
            '¡Qué noches tan buenas las de verano! De día sombra y de noche terraza.',
            '¡{t}! Esto no es una calle, es una sartén.',
            '¡Estamos a {t}! Vamos por la sombra o nos fundimos como el helado.',
            '¡Marcando {t}! Y eso a la sombra, que al sol ni te lo cuento.'
          ]
        };
        this._frasesLugarCastellano = [
          'Por cierto, que estamos en {lugar}. No sé tú, pero yo aquí me quedo un ratito a la sombra.',
          '¿Sabes dónde estamos? En {lugar}, que tiene su encanto.',
          'Estamos en {lugar}. ¡Ya puede presumir el paseo!',
          'Mira que estamos en {lugar}. {reco}',
          'Como soy muy curioso, te cuento: estamos en {lugar}. {reco}'
        ];
        this._recoPromptsCastellano = [
          '{reco}, por si quieres darle un capricho al paseo.',
          'Y ya de paso, {reco}.',
          '{reco}. Total, andando se llega a todos los lados.',
          'Además {reco}.'
        ];
        /* ---- VOZ DE ESTACIÓN (sep-2026) ----
           Manolit comenta la estación del año real, como los árboles que
           cambian solos: en invierno se queja del frío, en otoño y en
           primavera suelta sus bromitas y en verano oficial (desde el 21
           de junio) habla de calor y sombrita. Fechas de hemisferio
           norte. Las frases con {t} solo salen cuando conocemos la
           temperatura real de la calle (ver _refrescarTemperatura). */
        this._frasesEstaciones = {
          invierno: [
            '¡Ojú, qué frío, miarma! Esto no es Sevilla, es una nevera con Giralda.',
            '¡Que me congelo, compare! Yo nací pa la sombrita, no pa la escarcha.',
            '¡Qué fresquita está la mañana! Vamoh andando, que eso calienta má que la manta.',
            '¡Brrr! Si me quedo quieto me plantan en un belén.',
            '¡El invierno aquí es suavecito, pero ojú con la humedad, que traspasa!',
            '¡Venga, al sol que calienta! En invierno la sombra sobra, miarma.',
            '¡Qué frío má serio! Me faltan lah castañah asáh y me sobra el airecito.',
            '¡Anda que no se agradece ná un cafelito caliente con este tiempo!',
            '¡Mira qué naranjos má valientes! Verdes en diciembre, eso es casta.',
            '¡Abrígate bien, compare, que el invierno no perdona ni en Triana!',
            '¡Estamos a {t}! Que me tiembla hasta el corazoncito, miarma.',
            '¡{t} ahí fuera! Abrígate, que el invierno parece de broma pero muerde.',
            '¡Marcando {t}! Y yo aquí, plantaito como un naranjo sin manta.'
          ],
          otono: [
            '¡Ya está aquí el otoño, miarma! Caen las hojas y yo me pongo nostálgico.',
            '¡Qué bien se está! Ni frío ni calor, el otoño es el término medio de los listos.',
            '¡Mira qué alfombra de hojas! Pisa despacito, que crujen como patá fritá.',
            '¡El otoño es la primavera al revé! Cada hoja que cae es una flor del suelo.',
            '¡Con este tiempo apetecen castañas, miarma! Y un paseíto sin prisa.',
            '¡Ojú, que anochece antes! No te fíes, que la tarde se te echa encima.',
            '¡Qué olorcito a tierra mojá! Eso no lo embotella ni la perfume má cara.',
            '¡Los naranjos aguantan verdes, que son así de valientes! Otros ya van soltando.',
            '¡Octubre es un mes traidor! De mañana chaqueta y de tarde manga corta.',
            '¡Si llega el chaparrón, corre, miarma! Que la lluvia de otoño no avisa.',
            '¡Estamos a {t}! Tiempo de chaquetilla fina, que el otoño va por capas.',
            '¡{t} y olor a otoño! Esto sí que es vivir, miarma.'
          ],
          primavera: [
            '¡Primavera, miarma! El azahar huele tan rico que hasta yo me pongo poeta.',
            '¡Qué florecita está la ciudad! Sevilla en primavera no se aguanta de bonita.',
            '¡Ojú, el polen anda suelto! Si estornudo yo, que soy de mentira, imagínate tú.',
            '¡Los ojillos llorosos son el precio de tanta flor! Pero qué bien huele.',
            '¡Qué ganas de Feria que tiene el aire! Aunque yo con la sombrita me conformo.',
            '¡Las golondrinas ya están aquí! Una no hace verano, pero alegra la tarde.',
            '¡Ni frío ni calorón! La primavera es como yo, miarma, templaita y agradable.',
            '¡Mira qué naranjos má contentos! En primavera hasta las sombras huelen bien.',
            '¡Abril, aguas mil! Si te pilla el chaparrón, yo te cubro con la hoja.',
            '¡Los jazmines ya se están preparando! Dentro de ná esto huele a gloria.',
            '¡Estamos a {t} y huele a azahar! Esto es lo mejor del año, compare.',
            '¡{t} de primavera del buen libro! Ni frío ni calor, miarma.'
          ],
          verano: [
            '¡Verano oficial, miarma! Empieza la temporada de la sombrita fina.',
            '¡Ya está aquí el verano! A partir de ahora la sombra es oro y yo soy el banquero.',
            '¡El verano en Sevilla es un horno, pero contigo hasta el horno se pasa bien!',
            '¡Agosto no perdona, compare! Botijo lleno y a vivir de sombra en sombra.',
            '¡En verano madruga, que a las doce el Lorenzo no tiene piedad!',
            '¡Qué noches má ricas las de verano! De día sombra y de noche terracita.',
            '¡{t}, miarma! Esto no es una calle, es un sartén de los gordos.',
            '¡Estamos a {t}! Vamoh por la sombra o noh fundimo como el helao.',
            '¡Marcando {t}! Y eso a la sombra, que al sol ni te lo cuento.'
          ]
        };
        // Memoria de lo hablado (nov-2026): Manolit no repite la frase
        // anterior ni el mismo tipo de frase seguido. Con esto el reloj y la
        // temperatura dejan de monopolizar el saludo: salen de vez en cuando,
        // y entre medias tira de lugar, estación y frases andaluzas sueltas.
        this._ultimaFrase = '';
        this._ultimoTipo = '';
        // Lugar donde estás (ciudad/barrio) y una recomendación cercana
        // (museo, restaurante...). Se rellena en segundo plano, sin bloquear
        // nunca la voz, y se reutiliza mientras no te muevas de zona.
        this._lugarCache = { ts: 0, lat: null, lon: null, nombre: null, reco: null };
        this._lugarPendiente = false;
        this._frasesLugar = [
          'Por cierto, que estamoh en {lugar}. No sé tú, pero yo aquí me quedo un ratito a la sombra.',
          '¿Sabes dónde estamoh, miarma? En {lugar}, que tiene su aquel.',
          'Estamoh en {lugar}. ¡Ea, ya puede presumir el paseo!',
          'Mira que estamoh en {lugar}. {reco}',
          'Como soy mu curioso, te cuento: estamoh en {lugar}. {reco}'
        ];
        this._recoPrompts = [
          '{reco}, por si quieres darle un capricho al paseo.',
          'Y ya de paso, {reco}.',
          '{reco}. Total, andando se llega a to los laos.',
          'Además {reco}.'
        ];
        this._lastLngLat = null;
        this._moving = false;
        this._ultimoMovMs = Date.now();
        this._idleTimer = null;
        this._onda = { x: 0, y: 0 };
        this._ondaRaf = null;
        this._mirando = 1; // 1 = derecha, -1 = izquierda (espejo)
        this._sentado = false;
        this._descansando = false;      // siesta: llega tras 4 min explorando sin que le toquen
        this._explorandoDesdeMs = 0;    // cuándo empezó a explorar (para echarse la siesta)
        this._saludando = false;
        this._explorando = false;
        this._caprichoTimer = null;
        ManolitWalker._inyectarEstilos();
        this._buildElement();
        this._tick();
      }
      get element() { return this._el; }
      update(lngLat, dxPantalla) {
        if (this._lastLngLat) {
          const dist = ManolitWalker._haversine(this._lastLngLat, lngLat);
          if (dist > 0.05) this._distanceAccum += dist;
        }
        if (typeof dxPantalla === 'number' && Math.abs(dxPantalla) > 0.5) {
          this._mirando = dxPantalla > 0 ? 1 : -1;
        }
        this._lastLngLat = lngLat;
        this._markMoving();
      }
      setIdle() { this._distanceAccum = 0; }
      stopWalkingRoute() {
        if (this._ondaRaf) { cancelAnimationFrame(this._ondaRaf); this._ondaRaf = null; }
      }
      destroy() {
        this.stopWalkingRoute();
        if (this._idleTimer) clearTimeout(this._idleTimer);
        if (this._caprichoTimer) clearTimeout(this._caprichoTimer);
        this._explorando = false;
        this._el.remove();
      }
      _markMoving() {
        this._moving = true;
        this._ultimoMovMs = Date.now();
        clearTimeout(this._idleTimer);
        this._idleTimer = setTimeout(() => { this._moving = false; }, 900);
        // Si se había echado la siesta, al moverte tú se despierta.
        if (this._descansando) {
          this._descansando = false;
          this._sentado = false;
          try { this._applyPose(); } catch (e) { }
        }
        // Si estaba de capricho por el mapa, vuelve corriendo a tu punto y saluda.
        if (this._explorando) this._volverATuPunto();
      }
      // Estación del año real por fecha oficial (hemisferio norte):
      // primavera desde el 20 de marzo, verano desde el 21 de junio,
      // otoño desde el 23 de septiembre e invierno desde el 21 de
      // diciembre. Como los árboles, cambia sola cada año.
      _estacionActual() {
        const ahora = new Date();
        const m = ahora.getMonth(), d = ahora.getDate();
        if ((m === 2 && d >= 20) || m === 3 || m === 4 || (m === 5 && d < 21)) return 'primavera';
        if ((m === 5 && d >= 21) || m === 6 || m === 7 || (m === 8 && d < 23)) return 'verano';
        if ((m === 8 && d >= 23) || m === 9 || m === 10 || (m === 11 && d < 21)) return 'otono';
        return 'invierno';
      }
      // Elige la frase con variedad y sin repetir: el reloj y la temperatura
      // salen de vez en cuando, pero Manolit intercala lugar, estación y
      // andaluzas sueltas. Nunca repite la frase anterior ni el tipo seguido.
      _elegirFraseEstacional() {
        try {
          const cache = ManolitWalker._tempCache;
          const t = cache && isFinite(cache.t) ? cache.t : null;
          const est = this._estacionActual();
          const lugar = (this._lugarCache && this._lugarCache.nombre) ? this._lugarCache : null;

          const gen = [];
          gen.push({ peso: 16, tipo: 'hora', fn: () => this._elegirFraseHora() });
          if (t !== null) gen.push({ peso: 14, tipo: 'temp', fn: () => this._elegirFraseTemperatura(t) });
          gen.push({ peso: 22, tipo: 'estacion', fn: () => this._elegirFraseEstacion(est, t) });
          if (lugar) gen.push({ peso: 16, tipo: 'lugar', fn: () => this._elegirFraseLugar(lugar) });
          gen.push({ peso: 32, tipo: 'general', fn: () => this._elegirFraseGeneral(est) });

          // Evita encadenar el mismo tipo; si no queda otro, repite tipo pero
          // nunca la misma frase.
          const alternativos = gen.filter((g) => g.tipo !== this._ultimoTipo);
          const pool = alternativos.length ? alternativos : gen;
          const total = pool.reduce((s, g) => s + g.peso, 0);
          let umbral = Math.random() * total;
          let elegido = pool[pool.length - 1];
          for (const g of pool) {
            umbral -= g.peso;
            if (umbral < 0) { elegido = g; break; }
          }

          let frase = elegido.fn();
          let intentos = 0;
          while (frase === this._ultimaFrase && intentos < 3) {
            frase = elegido.fn();
            intentos++;
          }
          this._ultimaFrase = frase;
          this._ultimoTipo = elegido.tipo;
          return frase;
        } catch (e) {
          const banco = this._poolAndaluz();
          return banco[Math.floor(Math.random() * banco.length)];
        }
      }
      // Frases con temperatura real: junta todas las de {t} (de cualquier
      // estación) y elige una, sustituyendo el número.
      // Misma fuente de verdad que el chat (js/chat.js): si la detección
      // geolocalizada no confirma Andalucía, la mascota habla castellano.
      _enAndalucia() {
        try { return window.__manolitEnAndalucia === true; } catch (e) { return false; }
      }
      _poolAndaluz() { return this._enAndalucia() ? this._frasesAndaluz : this._frasesCastellano; }
      _elegirFraseTemperatura(t) {
        const bancos = this._enAndalucia() ? this._frasesEstaciones : this._frasesEstacionesCastellano;
        const todas = [];
        Object.keys(bancos || {}).forEach((est) => {
          (bancos[est] || []).forEach((f) => {
            if (f.indexOf('{t}') >= 0) todas.push(f);
          });
        });
        const pool = todas.length ? todas : this._poolAndaluz();
        let frase = pool[Math.floor(Math.random() * pool.length)];
        if (frase.indexOf('{t}') >= 0) {
          const g = Math.round(t);
          frase = frase.replace('{t}', g === 1 ? '1 grado' : g + ' grados');
        }
        return frase;
      }
      _elegirFraseEstacion(est, t) {
        const banco = this._enAndalucia() ? this._frasesEstaciones : this._frasesEstacionesCastellano;
        const deEstacion = (banco && banco[est]) || [];
        const pool = deEstacion.length ? deEstacion : this._poolAndaluz();
        let frase = pool[Math.floor(Math.random() * pool.length)];
        if (t !== null && frase.indexOf('{t}') >= 0) {
          const g = Math.round(t);
          frase = frase.replace('{t}', g === 1 ? '1 grado' : g + ' grados');
        }
        return frase;
      }
      _elegirFraseGeneral(est) {
        const banco = this._poolAndaluz();
        const generales = est === 'verano' ? banco
          : banco.filter((f) => !/calor|solana|bochorno|derrit|flama|lorenzo|achicharra|tortilla|freidora/i.test(f));
        const pool = generales.length ? generales : banco;
        return pool[Math.floor(Math.random() * pool.length)];
      }
      _elegirFraseLugar(lugar) {
        const nombre = String(lugar.nombre || 'por aquí');
        const reco = lugar.reco ? this._recomendacionTexto(lugar.reco) : '';
        const bancoLugar = this._enAndalucia() ? this._frasesLugar : this._frasesLugarCastellano;
        const bancoReco = this._enAndalucia() ? this._recoPrompts : this._recoPromptsCastellano;
        let pool;
        if (reco) {
          pool = bancoLugar.filter((f) => f.indexOf('{reco}') >= 0);
          if (!pool.length) pool = bancoLugar;
        } else {
          pool = bancoLugar.filter((f) => f.indexOf('{reco}') < 0);
        }
        if (!pool.length) pool = bancoLugar;
        let frase = pool[Math.floor(Math.random() * pool.length)];
        frase = frase.replace('{lugar}', nombre);
        // Si la frase lleva {reco} pero no hay recomendación, se sustituye por
        // una coletilla neutra para que no quede hueco.
        frase = frase.replace('{reco}', reco || (this._enAndalucia()
          ? 'y aquí no hay quien se pierda'
          : 'y por aquí no se pierde nadie'));
        return frase;
      }
      _recomendacionTexto(reco) {
        if (!reco) return '';
        const nombre = String(reco.nombre || '').trim();
        const tipo = String(reco.tipo || 'sitio');
        const detalle = nombre ? `${tipo} llamado «${nombre}»` : `un ${tipo}`;
        const bancoReco = this._enAndalucia() ? this._recoPrompts : this._recoPromptsCastellano;
        const plantilla = bancoReco[Math.floor(Math.random() * bancoReco.length)];
        return plantilla.replace('{reco}', `cerca tienes ${detalle}, muy recomendable`);
      }
      _elegirFraseHora() {
        const ahora = new Date();
        const hora = ahora.getHours();
        const minuto = ahora.getMinutes();
        const franja = hora < 6 ? 'madrugada'
          : hora < 12 ? 'mañana'
          : hora < 15 ? 'mediodía'
          : hora < 20 ? 'tarde' : 'noche';
        const bancoHora = this._enAndalucia() ? this._frasesHora : this._frasesHoraCastellano;
        const frases = bancoHora[franja] || bancoHora.mañana;
        const frase = frases[Math.floor(Math.random() * frases.length)];
        const horaTexto = ahora.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
        const coletillas = [
          ` Son las ${horaTexto}.`,
          ` Ahora mismo son las ${horaTexto}, que conste en acta.`,
          ` Son las ${horaTexto}; el reloj no miente, aunque a veces se haga el interesante.`
        ];
        return `${frase} ${coletillas[minuto % coletillas.length]}`;
      }
      _decirFraseAndaluza() {
        try {
          if (!('speechSynthesis' in window)) return;
          // Permiso de voz (sep-2026): la mascota solo habla si lo concediste.
          if (window.ManolitA11y && !window.ManolitA11y.vozPermitida()) {
            window.ManolitA11y.pedirPermisoVoz();
            return;
          }
          const frase = new SpeechSynthesisUtterance(this._elegirFraseEstacional());
          // 01-oct-2026: la voz habla en el idioma elegido, no siempre es-ES.
          const vocesRs = { es: 'es-ES', ca: 'ca-ES', eu: 'eu-ES', gl: 'gl-ES', en: 'en-GB', ka: 'ka-GE', ar: 'ar-SA' };
          frase.lang = vocesRs[(typeof currentLang !== 'undefined' && vocesRs[currentLang]) ? currentLang : 'es'];

          // VOZ SIN GÉNERO: ningún navegador ofrece hoy una voz española
          // declarada "neutral" (comprobado en la lista Readium Speech, la
          // referencia de voces de la Web Speech API: todas las es-* son
          // femeninas o masculinas). Lo que SÍ podemos hacer es buscar la voz
          // española de más calidad disponible y compensar su tono hacia el
          // centro: las femeninas bajan un poco y las masculinas suben un
          // poco, hasta un registro intermedio que no suena ni a mujer ni a
          // hombre. El acento andaluz lo ponen las palabras escritas (seseo,
          // aspiraciones, "miarma", "vamoh"...): no existe ninguna voz TTS
          // andaluza gratuita en 2026.
          const voces = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
          const elegida = ManolitWalker._vozMasNeutra(voces);
          if (elegida && elegida.voz) frase.voice = elegida.voz;

          // Tono base según el género de la voz encontrada, llevado al centro,
          // con un pelín de variedad en cada frase para que no suene a disco.
          const base = elegida && elegida.genero === 'f' ? 0.88
            : elegida && elegida.genero === 'm' ? 1.18
            : 1.04;
          frase.pitch = Math.min(2, Math.max(0.5, base + (Math.random() * 0.12 - 0.06)));
          frase.rate = 0.92 + Math.random() * 0.16;
          frase.volume = 0.9;

          window.speechSynthesis.cancel();
          // Al acabar el saludo, soltamos la sesión de audio del sistema
          // para no dejar pillados los AirPods/Bluetooth (sep-2026).
          frase.onend = () => window.ManolitA11y && window.ManolitA11y.liberarSesionDeAudio();
          frase.onerror = frase.onend;
          window.speechSynthesis.speak(frase);
        } catch (e) { /* si no hay voz disponible, no rompe la app */ }
      }
      // Temperatura ambiente para las frases de estación: una consulta cada
      // 15 minutos como mucho y solo si hay red. Primero pregunta al Worker
      // (/clima ya devuelve temperatura) y, si no hay dato, directamente a
      // Open-Meteo, que no pide clave. Si todo falla, Manolit habla sin
      // número y tan contento. Nunca bloquea y nunca ensucia la consola.
      // Lugar y recomendación cercana (nov-2026): rellena la caché de
      // ubicación en segundo plano. La voz jamás espera a estas peticiones:
      // se usan en la frase siguiente si ya están listas.
      async _enriquecerLugar(lat, lon) {
        if (this._lugarPendiente || !isFinite(Number(lat)) || !isFinite(Number(lon))) return;
        const cache = this._lugarCache || (this._lugarCache = { ts: 0, lat: null, lon: null, nombre: null, reco: null });
        const mismaZona = cache.lat !== null && Math.abs(cache.lat - lat) < 0.15 && Math.abs(cache.lon - lon) < 0.15;
        if (cache.ts && Date.now() - cache.ts < 600000 && mismaZona) return;
        this._lugarPendiente = true;
        try {
          const [nombre, reco] = await Promise.all([
            ManolitWalker._consultarLugar(lat, lon),
            ManolitWalker._consultarRecomendacion(lat, lon),
          ]);
          this._lugarCache = { ts: Date.now(), lat, lon, nombre, reco };
        } catch (e) {
          /* sin lugar ni recomendación no pasa nada */
        } finally {
          this._lugarPendiente = false;
        }
      }
      static async _refrescarTemperatura(lat, lon) {
        try {
          const c = ManolitWalker._tempCache || (ManolitWalker._tempCache = { t: null, ts: 0, lat: null, lon: null });
          const ahora = Date.now();
          const mismaZona = c.lat !== null && Math.abs(c.lat - lat) < 0.25 && Math.abs(c.lon - lon) < 0.25;
          if (c.ts && ahora - c.ts < 900000 && mismaZona) return c.t;
          let temp = null;
          try {
            const r = await fetch(`/clima?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}`);
            if (r.ok) {
              const d = await r.json();
              if (d && isFinite(Number(d.temperatura))) temp = Number(d.temperatura);
            }
          } catch (e) { /* sin Worker o sin datos, se intenta Open-Meteo */ }
          if (temp === null && navigator.onLine !== false) {
            try {
              const r2 = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}&current=temperature_2m&timezone=auto`);
              if (r2.ok) {
                const d2 = await r2.json();
                const v = d2 && d2.current && Number(d2.current.temperature_2m);
                if (isFinite(v)) temp = v;
              }
            } catch (e) { /* sin temperatura no pasa nada */ }
          }
          ManolitWalker._tempCache = { t: temp, ts: ahora, lat, lon };
          return temp;
        } catch (e) { return null; }
      }
      // Nombre corto del lugar (ciudad, pueblo, barrio) vía el proxy propio
      // /geo-reverso (Nominatim). Devuelve null si no se puede resolver.
      static async _consultarLugar(lat, lon) {
        try {
          const url = new URL('/geo-reverso', window.location.origin);
          url.searchParams.set('lat', lat);
          url.searchParams.set('lon', lon);
          url.searchParams.set('format', 'json');
          url.searchParams.set('addressdetails', '1');
          const r = await fetch(url.toString(), { headers: { 'Accept-Language': 'es' } });
          if (!r.ok) return null;
          const d = await r.json();
          const a = d && d.address;
          if (!a) return null;
          return a.city || a.town || a.village || a.municipality || a.suburb || a.neighbourhood || a.county || a.state || null;
        } catch (e) { return null; }
      }
      // Recomendación cercana (museo, restaurante, café...) vía Overpass.
      // Mejor esfuerzo: si la red o los espejos fallan, devuelve null en
      // silencio y Manolit habla solo del lugar, sin romper la voz.
      static async _consultarRecomendacion(lat, lon) {
        const query = '[out:json][timeout:6];(' +
          'node["tourism"~"museum|attraction|gallery"](around:600,' + lat + ',' + lon + ');' +
          'node["amenity"~"restaurant|cafe|bar|ice_cream"](around:600,' + lat + ',' + lon + ');' +
          ');out body 5;';
        const espejos = [
          'https://overpass.kumi.systems/api/interpreter',
          'https://overpass-api.de/api/interpreter',
          'https://lz4.overpass-api.de/api/interpreter',
          'https://overpass.private.coffee/api/interpreter',
        ];
        for (const url of espejos) {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 6000);
            const r = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
              body: 'data=' + encodeURIComponent(query),
              signal: controller.signal,
            });
            clearTimeout(timer);
            if (!r.ok) continue;
            const d = await r.json();
            const el = d && Array.isArray(d.elements) ? d.elements[0] : null;
            if (!el) return null;
            const tags = el.tags || {};
            const nombre = tags.name || tags['name:es'] || '';
            let tipo = 'sitio con encanto';
            if (tags.amenity === 'restaurant') tipo = 'restaurante';
            else if (tags.amenity === 'cafe') tipo = 'café';
            else if (tags.amenity === 'bar') tipo = 'bar';
            else if (tags.amenity === 'ice_cream') tipo = 'heladería';
            else if (tags.tourism === 'museum') tipo = 'museo';
            else if (tags.tourism === 'attraction') tipo = 'lugar con encanto';
            else if (tags.tourism === 'gallery') tipo = 'galería';
            return { nombre, tipo };
          } catch (e) { /* se prueba el siguiente espejo */ }
        }
        return null;
      }
      // Elige la voz española de mejor calidad disponible y detecta su
      // género por el nombre para poder neutralizar el tono después.
      static _vozMasNeutra(voces) {
        try {
          const espanolas = (voces || []).filter((v) => (v.lang || '').toLowerCase().replace('_', '-').startsWith('es'));
          if (!espanolas.length) return null;
          const FEMENINAS = /elvira|helena|laura|marisol|mónica|monica|paloma|salome|dalia|elena|isabella|femenina|female|mujer|woman|sabina|carlota/i;
          const MASCULINAS = /alvaro|álvaro|jorge|pablo|tomas|gonzalo|alonso|enrique|andres|andrés|masculina|\bmale\b|hombre|\bman\b|emilio/i;
          // De mayor a menor calidad según la lista Readium Speech:
          // neurales de Edge/Windows, luego Google, luego las del sistema.
          const puntuar = (v) => {
            const n = (v.name || '').toLowerCase();
            let p = 0;
            if (/online \(natural\)|neural|natural/.test(n)) p += 30;
            if (/google/.test(n)) p += 20;
            if ((v.lang || '').toLowerCase().startsWith('es-es')) p += 10; // castellano: lo más cercano al texto andaluz
            if (v.localService) p += 2;
            return p;
          };
          const ordenadas = espanolas.slice().sort((a, b) => puntuar(b) - puntuar(a));
          const voz = ordenadas[0];
          const nombre = voz.name || '';
          let genero = 'n';
          if (MASCULINAS.test(nombre)) genero = 'm';
          else if (FEMENINAS.test(nombre)) genero = 'f';
          return { voz, genero };
        } catch (e) { return null; }
      }
      _bindClickSpeech() {
        if (!this._el || this._el.dataset.manolitClickBound) return;
        this._el.dataset.manolitClickBound = '1';
        this._el.style.cursor = 'pointer';
        this._el.style.userSelect = 'none';
        this._el.style.pointerEvents = 'auto';
        this._el.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          // Si estaba echando la siesta, al tocarlo se despierta y se levanta.
          if (this._descansando) {
            this._descansando = false;
            this._sentado = false;
            this._ultimoMovMs = Date.now();
            try { this._applyPose(); } catch (e) { }
          }
          // Si la temperatura lleva más de 15 min sin refrescarse, la pide
          // en segundo plano para la PRÓXIMA frase (esta habla ya, sin esperar).
          try {
            const mk = this._markerRef;
            const ll = mk && mk.getLngLat ? mk.getLngLat() : null;
            if (ll) ManolitWalker._refrescarTemperatura(ll.lat, ll.lng);
          } catch (e) { }
          this._decirFraseAndaluza();
        });
      }
      _bindClickSpeechToMarker(marker) {
        if (!marker || !marker.getElement) return;
        this._markerRef = marker; // para la charla de estación y su temperatura
        const root = marker.getElement();
        if (!root || root.dataset.manolitMarkerBound) return;
        root.dataset.manolitMarkerBound = '1';
        root.style.cursor = 'pointer';
        root.style.pointerEvents = 'auto';
        root.style.zIndex = '999';
        root.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._decirFraseAndaluza();
        });
      }
      _tick() {
        const paso = () => {
          // Ahorro de batería (sep-2026): con la pestaña oculta el muñeco
          // se duerme, nada de mover poses 15 veces por segundo sin nadie
          // mirando. Al volver, el bucle sigue donde estaba.
          if (document.hidden) { this._tickTimer = setTimeout(paso, 500); return; }
          const now = Date.now();
          if (this._moving) this._ultimoMovMs = now;
          else if (!this._reduced && !this._explorando && !this._descansando && now - this._ultimoMovMs > 10000) {
            // Llevas 10 s parado: Manolit se aburre y empieza su vida.
            this._explorando = true;
            this._explorandoDesdeMs = now;
            this._capricho();
          }
          // Rendimiento (sep-2026, ADITIVO): si Manolit está quieto (no
          // camina, no explora, no saluda, no está sentándose/levantándose),
          // la pose NO cambia, re-aplicarla 15 veces por segundo solo
          // servía para forzar recálculos de estilo en el navegador (calor).
          // Quieto: saltamos _applyPose y el tic baja a 4 Hz (la detección
          // de "10 s aburrido" sigue funcionando igual, con margen de sobra).
          // En cuanto hay actividad, el tic vuelve a 66 ms y se ve IDÉNTICO.
          // Calor bis (sep-2026): «explorando» y «sentado»
          // ya NO cuentan como actividad, porque entre capricho y capricho
          // (y sentado) la pose no cambia y el tic a 15 fps solo repintaba
          // el SVG sin parar. Tic rápido solo con movimiento real de pose.
          const enActividad = this._moving || this._saludando
            || this._ondaRaf || this._reduced;
          if (enActividad || !this._poseAplicadaAlgunaVez) {
            this._applyPose();
            this._poseAplicadaAlgunaVez = true;
          }
          this._tickTimer = setTimeout(paso, enActividad ? 66 : 250);
        };
        paso();
      }
      _capricho() {
        if (!this._explorando || this._moving) return;
        // La siesta de Manolit (sep-2026,  del calor): tras
        // 4 minutos explorando sin que nadie le toque, se sienta y se echa
        // la siesta. Deja de animarse del todo (el tic baja a 4 Hz y la
        // batería descansa) hasta que lo toques o te muevas de verdad.
        if (this._explorandoDesdeMs && Date.now() - this._explorandoDesdeMs > 240000) {
          this._explorando = false;
          this._descansando = true;
          this._sentado = true;
          try { this._applyPose(); } catch (e) { }
          return;
        }
        const r = Math.random();
        if (r < 0.55) {
          // Paseíto por los alrededores de tu punto (sin salirse de cerca).
          const tx = (Math.random() * 60 - 30);
          const ty = (Math.random() * 32 - 16);
          this._irCaminandoPx(tx, ty, () => {
            if (Math.random() < 0.4) this._saluda();
            if (this._explorando && !this._moving) {
              this._caprichoTimer = setTimeout(() => this._capricho(), 1800 + Math.random() * 2200);
            }
          });
        } else if (r < 0.8) {
          // Se sienta un rato a descansar.
          this._sentado = true;
          try { this._applyPose(); } catch (e) { } // la pose cambia aquí, no en el tic
          this._caprichoTimer = setTimeout(() => {
            this._sentado = false;
            try { this._applyPose(); } catch (e) { }
            if (this._explorando && !this._moving) {
              this._caprichoTimer = setTimeout(() => this._capricho(), 1800 + Math.random() * 2200);
            }
          }, 3200 + Math.random() * 2200);
        } else {
          this._saluda();
          this._caprichoTimer = setTimeout(() => this._capricho(), 2600 + Math.random() * 2000);
        }
      }
      _volverATuPunto() {
        this._explorando = false;
        if (this._caprichoTimer) { clearTimeout(this._caprichoTimer); this._caprichoTimer = null; }
        this._sentado = false;
        this._irCaminandoPx(0, 0, () => { this._saluda(); }, true);
      }
      // Caminata suavizada hasta un desplazamiento en píxeles respecto a tu punto.
      _irCaminandoPx(tx, ty, alLlegar, rapido) {
        this.stopWalkingRoute();
        if (this._reduced) {
          this._onda = { x: tx, y: ty };
          if (alLlegar) alLlegar();
          return;
        }
        const sx = this._onda.x, sy = this._onda.y;
        const dx = tx - sx, dy = ty - sy;
        const distancia = Math.hypot(dx, dy);
        if (distancia < 1) { if (alLlegar) alLlegar(); return; }
        this._mirando = dx >= 0 ? 1 : -1;
        const velocidad = rapido ? 90 : 42; // px por segundo
        const duracion = (distancia / velocidad) * 1000;
        const t0 = performance.now();
        const frame = (t) => {
          if (!this._explorando && !rapido) return; // interrumpido: manda _volverATuPunto
          let p = (t - t0) / duracion;
          if (p >= 1) p = 1;
          // 30 fps bastan para un muñeco de 46 px (calor, sep-2026): solo se
          // escribe la pose una vez cada 33 ms; los fotogramas intermedios
          // del navegador se saltan y el chip gráfico trabaja la mitad.
          if (p === 1 || t - (frame._ultimaEscritura || 0) >= 33) {
            frame._ultimaEscritura = t;
            const e = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; // ease in-out
            this._onda = { x: sx + dx * e, y: sy + dy * e };
            // Las piernas también avanzan con este paseíto.
            this._distanceAccum += (distancia * (e - (frame._e || 0))) * (this.strideMeters / 26);
            frame._e = e;
          }
          if (p < 1) this._ondaRaf = requestAnimationFrame(frame);
          else {
            this._ondaRaf = null;
            frame._e = 0;
            if (alLlegar) alLlegar();
          }
        };
        frame._e = 0;
        this._ondaRaf = requestAnimationFrame(frame);
      }
      _saluda() {
        if (this._reduced || this._saludando || !this._armWave) return;
        this._saludando = true;
        this._armWave.classList.add('waving');
        const fin = () => {
          this._armWave.classList.remove('waving');
          this._saludando = false;
          this._armWave.removeEventListener('animationend', fin);
        };
        this._armWave.addEventListener('animationend', fin);
      }
      _applyPose() {
        const phase = (this._distanceAccum / this.strideMeters) * Math.PI * 2;
        const legPhase = Math.sin(phase);
        if (this._sentado) {
          // Pose de sentado: piernas recogidas y cuerpo bajado.
          this._legL.style.transform = 'rotate(70deg)';
          this._legR.style.transform = 'rotate(-70deg)';
          this._body.style.transform = 'translateY(5px)';
          this._armR.style.transform = 'rotate(-12deg)';
          if (!this._saludando) this._armWave.style.transform = 'rotate(12deg)';
        } else {
          const legAngle = legPhase * this.maxLegSwing;
          const armAngle = legPhase * this.maxArmSwing;
          this._legL.style.transform = `rotate(${legAngle}deg)`;
          this._legR.style.transform = `rotate(${-legAngle}deg)`;
          this._armR.style.transform = `rotate(${-armAngle}deg)`;
          if (!this._saludando) this._armWave.style.transform = `rotate(${armAngle}deg)`;
          const bob = Math.abs(legPhase) * 2.2;
          this._body.style.transform = `translateY(${-bob}px)`;
        }
        // OJO: el transform del elemento raíz lo ESCRIBE MapLibre para
        // colocar el marcador en el mapa. Jamás se toca desde aquí.
        // Espejo para mirar a izquierda/derecha SIN tumbear la figura.
        this._flipEl.style.transform = `scaleX(${this._mirando})`;
        this._ondaEl.style.transform = `translate(${this._onda.x}px, ${this._onda.y}px)`;
      }
      static _inyectarEstilos() {
        if (document.getElementById('manolit-walker-estilos')) return;
        const st = document.createElement('style');
        st.id = 'manolit-walker-estilos';
        st.textContent = `
          .manolit-walker .mw-body { animation: mwBreathe 3.4s ease-in-out infinite; }
          .manolit-walker .mw-eyes { animation: mwBlink 4.6s linear infinite; transform-origin: 60px 63px; }
          .manolit-walker .mw-heart { animation: mwPulse 1.6s ease-in-out infinite; transform-origin: 60px 58px; }
          .manolit-walker .mw-armwave.waving { animation: mwWave 1.15s ease-in-out 1; }
          @keyframes mwBreathe {
            0%, 100% { transform: translateY(0px); }
            50% { transform: translateY(1.2px); }
          }
          @keyframes mwBlink {
            0%, 92%, 100% { transform: scaleY(1); }
            95% { transform: scaleY(0.08); }
          }
          @keyframes mwPulse {
            0%, 100% { transform: scale(1); }
            50% { transform: scale(1.12); }
          }
          @keyframes mwWave {
            0% { transform: rotate(0deg); }
            12% { transform: rotate(-150deg); }
            24% { transform: rotate(-168deg); }
            36% { transform: rotate(-150deg); }
            48% { transform: rotate(-168deg); }
            60% { transform: rotate(-152deg); }
            82% { transform: rotate(-30deg); }
            100% { transform: rotate(0deg); }
          }
          @media (prefers-reduced-motion: reduce) {
            .manolit-walker .mw-body,
            .manolit-walker .mw-eyes,
            .manolit-walker .mw-heart,
            .manolit-walker .mw-armwave.waving { animation: none !important; }
          }
        `;
        document.head.appendChild(st);
      }
      _buildElement() {
        const { colors } = this;
        // El SVG es 120×170: el contenedor respeta esa proporción para
        // que la figura no se aplaste.
        const w = this.size, h = Math.round(this.size * 170 / 120);
        const wrap = document.createElement('div');
        wrap.className = 'manolit-walker';
        // OJO: la raíz del marcador debe ser position:absolute (regla de
        // MapLibre .maplibregl-marker). Con 'relative' el elemento entra en
        // flujo normal DEBAJO del canvas y MapLibre lo desplaza con su
        // transform desde ahí: el muñeco quedaba una pantalla más abajo,
        // recortado por el overflow del mapa, o sea INVISIBLE. Los hijos
        // absolutos (.mw-onda, .mw-sway) se anclan igual a esta raíz.
        wrap.style.cssText = `
          position:absolute;
          top:0;left:0;
          width:${w}px;height:${h}px;
          overflow:visible;
          pointer-events:auto;
          cursor:pointer;
        `;
        // Sombra (sep-2026, calor): antes era un filter drop-shadow CSS y el
        // navegador recalculaba el desenfoque ENTERO en cada fotograma que
        // el muñeco se movía (en móvil, GPU a tope). Ahora es una elipse
        // con degradado pintada dentro del propio SVG: se dibuja una vez,
        // se mueve con él gratis y se ve igual.
        wrap.innerHTML = `
          <div class="mw-onda" style="position:absolute;inset:0;overflow:visible;">
          <div class="mw-flip" style="width:100%;height:100%;transform-origin:50% 50%;">
          <svg viewBox="0 0 120 170" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg" style="overflow:visible;">
            <defs><radialGradient id="mwSombraSuelo" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stop-color="rgba(0,0,0,0.38)"/>
              <stop offset="100%" stop-color="rgba(0,0,0,0)"/>
            </radialGradient></defs>
            <ellipse cx="60" cy="161" rx="30" ry="9" fill="url(#mwSombraSuelo)"/>
            <g class="mw-body" style="transform-origin:60px 90px;">
              <g class="leg leg-l" style="transform-origin:60px 118px;">
                <line x1="60" y1="118" x2="45" y2="155" stroke="${colors.wine}" stroke-width="6" stroke-linecap="round"/>
                <ellipse cx="42" cy="158" rx="7" ry="4" fill="${colors.wine}"/>
              </g>
              <g class="leg leg-r" style="transform-origin:60px 118px;">
                <line x1="60" y1="118" x2="75" y2="155" stroke="${colors.wine}" stroke-width="6" stroke-linecap="round"/>
                <ellipse cx="78" cy="158" rx="7" ry="4" fill="${colors.wine}"/>
              </g>
              <g class="arm arm-r" style="transform-origin:94px 76px;">
                <line x1="94" y1="76" x2="114" y2="104" stroke="${colors.wine}" stroke-width="5" stroke-linecap="round"/>
              </g>

              <!-- La forma del logo Manolit: dos líneas internas + bucle infinito + corazón.
                   Coincide con la versión del HTML pegado: no es un muñeco de pie, es la marca del proyecto. -->
              <path d="M 60,18 C 22,58 22,108 60,132 C 98,108 98,58 60,18 Z"
                    fill="rgba(2,4,6,0.35)" stroke="${colors.wine}" stroke-width="5" stroke-linejoin="round"/>
              <circle cx="60" cy="63" r="26" fill="${colors.gold}"/>
              <path d="M 40,68 Q 50,61 60,68 T 80,68" fill="none" stroke="${colors.teal}" stroke-width="3" stroke-linecap="round"/>
              <path d="M 43,75 Q 51.5,69.5 60,75 T 77,75" fill="none" stroke="${colors.teal}" stroke-width="2.4" stroke-linecap="round"/>
              <path class="mw-heart" d="M 60,58 C 45,42 45,72 60,58 C 75,42 75,72 60,58 Z" fill="none" stroke="${colors.wine}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
              <g class="mw-armwave" style="transform-origin:26px 76px;">
                <line x1="26" y1="76" x2="6" y2="104" stroke="${colors.wine}" stroke-width="5" stroke-linecap="round"/>
                <circle cx="5" cy="106" r="4.5" fill="${colors.gold}" stroke="${colors.wine}" stroke-width="2.5"/>
              </g>
            </g>
          </svg>
          </div>
          </div>
        `;
        this._el = wrap;
        this._ondaEl = wrap.querySelector('.mw-onda');
        this._flipEl = wrap.querySelector('.mw-flip');
        this._body = wrap.querySelector('.mw-body');
        this._legL = wrap.querySelector('.leg-l');
        this._legR = wrap.querySelector('.leg-r');
        this._armR = wrap.querySelector('.arm-r');
        this._armWave = wrap.querySelector('.mw-armwave');
        this._bindClickSpeech();
      }
      static _haversine([lng1, lat1], [lng2, lat2]) {
        const R = 6371000;
        const toRad = (d) => (d * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLng = toRad(lng2 - lng1);
        const a = Math.sin(dLat / 2) ** 2
          + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      }
      static _angleDelta(from, to) {
        return ((to - from + 540) % 360) - 180;
      }
    }
    window.ManolitWalker = window.ManolitWalker || ManolitWalker;

    /* ----- Marcador en el mapa: uno solo, reutilizado por los 3 modos ----- */
    const manolit = { walker: null, marker: null, watchId: null, paseoTimer: null, vigilanciaCaminata: null, versionUbicacion: 0 };

    function asegurarManolitEnMapa(lngLat) {
      ocultarIndicadoresUbicacion();
      if (!manolit.walker) {
        manolit.walker = new ManolitWalker({ size: 46 });
        manolit.marker = new maplibregl.Marker({
          element: manolit.walker.element,
          rotationAlignment: 'viewport',
          pitchAlignment: 'viewport',
          anchor: 'center',
          offset: [0, -12],
        });
        if (manolit.walker && typeof manolit.walker._bindClickSpeechToMarker === 'function') {
          manolit.walker._bindClickSpeechToMarker(manolit.marker);
        }
      } else if (manolit.marker && manolit.walker && typeof manolit.walker._bindClickSpeechToMarker === 'function') {
        manolit.walker._bindClickSpeechToMarker(manolit.marker);
      }
      manolit.marker.setLngLat(lngLat); // primero posición: un Marker sin LngLat rompe al añadirse
      // Precalienta la temperatura de la zona para que la primera frase
      // de estación ya pueda decir los grados (perezosa, una cada 15 min).
      try {
        const lon = Array.isArray(lngLat) ? lngLat[0] : (lngLat.lng ?? lngLat.lon);
        const lat = Array.isArray(lngLat) ? lngLat[1] : lngLat.lat;
        if (isFinite(lat) && isFinite(lon)) ManolitWalker._refrescarTemperatura(lat, lon);
      } catch (e) { /* sin temperatura habla igual */ }
      if (!manolit.marker._map) manolit.marker.addTo(map);
      const root = manolit.marker && manolit.marker.getElement ? manolit.marker.getElement() : null;
      if (root) {
        root.style.pointerEvents = 'auto';
        root.style.cursor = 'pointer';
      }
      return manolit.walker;
    }
    function ocultarIndicadoresUbicacion() {
      ['capa-puntos-manuales', 'capa-precision-ubicacion', 'capa-precision-ubicacion-borde'].forEach((id) => {
        try {
          if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
        } catch (e) { /* el estilo puede estar cambiando */ }
      });
    }
    function mostrarIndicadoresUbicacion() {
      ['capa-puntos-manuales', 'capa-precision-ubicacion', 'capa-precision-ubicacion-borde'].forEach((id) => {
        try {
          if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'visible');
        } catch (e) { /* el estilo puede estar cambiando */ }
      });
    }
    document.addEventListener('manolitUbicacionNueva', (event) => {
      try {
        const detalle = event && event.detail;
        if (!detalle || !Number.isFinite(Number(detalle.lat)) || !Number.isFinite(Number(detalle.lon))) return;
        const punto = [Number(detalle.lon), Number(detalle.lat)];
        asegurarManolitEnMapa(punto).update(punto, 0);
      } catch (e) { /* una lectura GPS no debe romper el mapa */ }
    });
    function quitarManolitDeMapa() {
      try { if (manolit.marker) manolit.marker.remove(); } catch (e) { /* ya fuera */ }
      if (manolit.walker) { manolit.walker.destroy(); }
      manolit.walker = null;
      manolit.marker = null;
      mostrarIndicadoresUbicacion();
    }
    manolitPuente.asegurar = asegurarManolitEnMapa;
    manolitPuente.ocultarIndicadores = ocultarIndicadoresUbicacion;

    // Compat: la caminata ya no usa un watchPosition propio (seguimos el
    // punto azul de la app), pero REINICIAR aún llama a esta función.
    function detenerManolitGPS() { pararVigilanciaCaminata(); }

    /* ----- MI UBICACIÓN: la flecha se planta EXACTAMENTE donde
       la app marca tu punto (leemos la misma fuente 'puntos-manuales'
       que pinta la app, así nunca hay dos posiciones distintas) ----- */
    cuandoExista('#rsBtnMyLocation', (btn) => {
      btn.addEventListener('click', () => {
        const version = ++manolit.versionUbicacion;
        let intentos = 0;
        const buscar = () => {
          if (version !== manolit.versionUbicacion) return; // clic más reciente manda
          try {
            const src = map.getSource('puntos-manuales');
            const datos = src && (src._data || (src.serialize && src.serialize().data));
            const feat = datos && datos.features && datos.features.find(
              (f) => f && f.geometry && f.geometry.type === 'Point'
            );
            if (feat) {
              const ll = feat.geometry.coordinates;
              asegurarManolitEnMapa(ll).setIdle();
              return;
            }
          } catch (e) { /* fuente aún no lista: reintenta */ }
          // GPS real de móvil: la cadena fina (12 s) + respaldo (15 s) puede
          // tardar casi medio minuto en interior. 150 intentos × 400 ms = 60 s
          // de margen; antes eran 12 s y Manolit nunca llegaba a plantarse.
          if (++intentos < 150) setTimeout(buscar, 400);
        };
        setTimeout(buscar, 300);
      });
    });

    /* ----- INICIAR CAMINATA: la flecha ES tu punto azul -----
       Antes lanzábamos un segundo watchPosition propio: en PC sin GPS
       la ubicación por IP salta de sitio y la flecha aparecía y
       desaparecía. Ahora NO pedimos otra ubicación: seguimos el
       marcador que la propia app ya mueve (el punto azul), leyendo
       su posición en pantalla y convirtiéndola a coordenadas con
       map.unproject. La flecha va siempre pegada a tu punto real,
       y las piernas se animan con tu movimiento real. */
    function buscarMarcadorPuntoAzul() {
      try {
        const marcadores = document.querySelectorAll('.maplibregl-marker');
        // PRIMERO el punto de la caminata ("el punto blanco"): el que crea
        // "Iniciar caminata" tiene un halo de 6px (box-shadow 0 0 0 6px) que
        // no tiene ningún otro marcador. OJO: MapLibre usa el div que le das
        // COMO raíz del marcador, así que el estilo redondo puede estar en la
        // propia raíz o en su primer hijo; se miran los dos.
        for (const m of marcadores) {
          const estiloRaiz = m.getAttribute('style') || '';
          const hijo = m.firstElementChild;
          const estiloHijo = (hijo && hijo.getAttribute('style')) || '';
          if ((/border-radius:\s*50%/.test(estiloRaiz) && /0 0 0 6px/.test(estiloRaiz))
            || (/border-radius:\s*50%/.test(estiloHijo) && /0 0 0 6px/.test(estiloHijo))) return m;
        }
        // Si no hay caminata en marcha, cualquier punto redondo sirve
        // (compatibilidad con el comportamiento anterior).
        for (const m of marcadores) {
          const hijo = m.firstElementChild;
          const estiloRaiz = m.getAttribute('style') || '';
          if (/border-radius:\s*50%/.test(estiloRaiz)) return m;
          if (hijo && /border-radius:\s*50%/.test(hijo.getAttribute('style') || '')) return m;
        }
      } catch (e) { /* DOM a medias: siguiente pasada */ }
      return null;
    }
    function pararVigilanciaCaminata() {
      if (manolit.vigilanciaCaminata) { clearInterval(manolit.vigilanciaCaminata); manolit.vigilanciaCaminata = null; }
    }
    cuandoExista('#rsBtnWalk', (btn) => {
      btn.addEventListener('click', () => {
        setTimeout(() => {
          try {
            if (!btn.classList.contains('rs-activo')) {
              pararVigilanciaCaminata();
              actualizarMascotaDestino(null);
              return;
            }
            actualizarMascotaDestino(ultimoDestinoMarcador);
            pararVigilanciaCaminata();
            manolit.vigilanciaCaminata = setInterval(() => {
              try {
                // Pestaña oculta (sep-2026, ADITIVO): no sondear el DOM 7
                // veces por segundo sin nadie mirando; al volver, el
                // intervalo sigue y la flecha retoma su sitio sola.
                if (document.hidden) return;
                // Si la caminata se paró por otra vía (paseo, reiniciar),
                // la clase ya no está: paramos solos y la flecha se queda
                // quieta en la última posición conocida.
                if (!btn.classList.contains('rs-activo')) {
                  pararVigilanciaCaminata();
                  // La caminata se paró por otra vía: la voz también se calla.
                  try { if ('speechSynthesis' in window) window.speechSynthesis.cancel(); } catch (e0) { }
                  return;
                }
                const m = buscarMarcadorPuntoAzul();
                if (!m || !m.isConnected) return; // aún no llegó la 1ª posición GPS
                // Sustitución de verdad: el punto azul se oculta y en su
                // sitio queda la flecha Manolit (mismo marcador, misma
                // posición exacta que mueve la app).
                const puntoAzul = m.firstElementChild || m;
                if (!m.dataset.manolitOculto) {
                  m.dataset.manolitOculto = '1';
                  // visibility (no display): el marcador sigue existiendo y
                  // MapLibre lo sigue moviendo, que es de donde leemos la
                  // posición para plantar a Manolit encima.
                  puntoAzul.style.visibility = 'hidden';
                }
                const r = m.getBoundingClientRect();
                if (!r.width && !r.height) return;
                const c = map.getCanvas().getBoundingClientRect();
                const cx = r.left + r.width / 2 - c.left;
                const ll = map.unproject([
                  cx,
                  r.top + r.height / 2 - c.top,
                ]);
                const dx = (typeof manolit._ultimoXCaminata === 'number') ? cx - manolit._ultimoXCaminata : 0;
                manolit._ultimoXCaminata = cx;
                const arr = [ll.lng, ll.lat];
                asegurarManolitEnMapa(arr).update(arr, dx);
              } catch (e) { /* un tic fallido no rompe nada */ }
            }, 150);
          } catch (e) { /* nunca romper el botón original */ }
        }, 50);
      });
    });

    /* ----- PASEO VIRTUAL 3D: la flecha sigue a tu avatar -----
       En cámara libre el "centro" del mapa no es el jugador; la
       posición real está en la cámara (getFreeCameraOptions). */
    function detenerManolitPaseo() {
      if (manolit.paseoTimer) { clearTimeout(manolit.paseoTimer); manolit.paseoTimer = null; }
    }
    cuandoExista('#rsBtnPaseo', (btn) => {
      btn.addEventListener('click', () => {
        setTimeout(() => {
          try {
            if (!btn.classList.contains('rs-activo')) { detenerManolitPaseo(); return; }
            detenerManolitPaseo();
            const paso = () => {
              manolit.paseoTimer = null;
              // Pestaña oculta (sep-2026, ADITIVO): la flecha del paseo no
              // necesita reposicionarse 8 veces por segundo sin nadie
              // mirando; reintentamos más despacio y sin trabajo.
              if (document.hidden) { manolit.paseoTimer = setTimeout(paso, 500); return; }
              // Si se salió del paseo sin botón (tecla Escape), la clase
              // ya no está: paramos solos y sin ruido.
              if (!btn.classList.contains('rs-activo')) return;
              try {
                if (typeof map.getFreeCameraOptions === 'function') {
                  const mc = map.getFreeCameraOptions().position;
                  if (mc) {
                    const ll = mc.toLngLat();
                    const arr = [ll.lng, ll.lat];
                    let dx = 0;
                    if (typeof manolit._ultimoLngPaseo === 'number') {
                      dx = arr[0] - manolit._ultimoLngPaseo;
                    }
                    manolit._ultimoLngPaseo = arr[0];
                    asegurarManolitEnMapa(arr).update(arr, dx * 1e5);
                  }
                }
              } catch (e) { /* cámara a medio mover: siguiente tic */ }
              manolit.paseoTimer = setTimeout(paso, 120);
            };
            paso();
          } catch (e) { /* nunca romper el botón original */ }
        }, 50);
      });
    });

    /* ----- REINICIAR: la flecha también se retira ----- */
    cuandoExista('#rsBtnReset', (btn) => {
      btn.addEventListener('click', () => {
        detenerManolitGPS();
        detenerManolitPaseo();
        pararVigilanciaCaminata();
        quitarManolitDeMapa();
      });
    });

    /* ============================================================
       BOTÓN DE CHAT MANOLIT, el FAB de siempre con nuestra figura
       y una burbuja «¡Pregúntame!» encima. El clic sigue abriendo
       el chat de siempre (su onclick no se toca). La burbuja se
       despide en cuanto la tocas una vez.
       ============================================================ */
    function inyectarManolitChat(intentos = 0) {
      let fab;
      try { fab = document.querySelector('.chat-fab'); } catch (e) { return; }
      if (!fab) {
        if (intentos < 40) setTimeout(() => inyectarManolitChat(intentos + 1), 250);
        return;
      }
      if (fab.dataset.manolitListo) return;
      fab.dataset.manolitListo = '1';
      try {
        const estilo = document.createElement('style');
        estilo.id = 'manolit-chat-estilos';
        estilo.textContent = `
          .chat-fab{display:flex;align-items:center;justify-content:center;overflow:visible;}
          .chat-fab .manolit-walker-chat{pointer-events:none;animation:manolitSaludo 3.2s ease-in-out infinite;}
          .manolit-chat-bubble{
            position:absolute; bottom:calc(100% + 10px); right:0;
            background:rgba(2,4,6,0.92); color:#fff;
            border:1px solid rgba(230,161,0,0.55);
            padding:7px 12px; border-radius:14px 14px 4px 14px;
            font-size:13px; font-weight:600; white-space:nowrap;
            pointer-events:none;
            box-shadow:0 4px 14px rgba(0,0,0,0.35);
            animation:manolitSaludo 3.2s ease-in-out infinite;
          }
          @keyframes manolitSaludo{
            0%,100%{transform:translateY(0);}
            50%{transform:translateY(-4px);}
          }
          @media (prefers-reduced-motion: reduce){
            .chat-fab .manolit-walker-chat,
            .manolit-chat-bubble{animation:none;}
          }
        `;
        document.head.appendChild(estilo);

        // Figura estática (la misma del caminante, en pose neutra)
        const figura = document.createElement('span');
        figura.className = 'manolit-walker-chat';
        figura.innerHTML = `
          <svg viewBox="0 0 120 170" width="30" height="43" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <g>
              <line x1="60" y1="118" x2="45" y2="155" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/>
              <ellipse cx="42" cy="158" rx="7" ry="4" fill="#7A0016"/>
              <line x1="60" y1="118" x2="75" y2="155" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/>
              <ellipse cx="78" cy="158" rx="7" ry="4" fill="#7A0016"/>
              <path d="M 60,18 C 22,58 22,108 60,132 C 98,108 98,58 60,18 Z"
                    fill="rgba(2,4,6,0.35)" stroke="#7A0016" stroke-width="5" stroke-linejoin="round"/>
              <circle cx="60" cy="63" r="26" fill="#E6A100"/>
              <path d="M 40,68 Q 50,61 60,68 T 80,68" fill="none" stroke="#007A87" stroke-width="3" stroke-linecap="round"/>
              <path d="M 43,75 Q 51.5,69.5 60,75 T 77,75" fill="none" stroke="#007A87" stroke-width="2.4" stroke-linecap="round"/>
              <path d="M 60,58 C 45,42 45,72 60,58 C 75,42 75,72 60,58 Z"
                    fill="none" stroke="#7A0016" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
            </g>
          </svg>
        `;
        fab.innerHTML = '';
        fab.appendChild(figura);

        // Burbuja «¡Pregúntame!» (01-oct-2026,
        // tarea 3): antes buscaba window.i18n.t, un objeto que i18n.js NO
        // expone (i18n.js cuelga window.translations + window.getMessages),
        // así que la burbuja salía SIEMPRE en español fuera cual fuese el
        // idioma, y tampoco se repintaba al cambiar. Ahora sale del
        // diccionario de verdad con t() (la clave askMe existe en los 6
        // idiomas) y escucha langChanged para repintarse al vuelo.
        const burbuja = document.createElement('span');
        burbuja.className = 'manolit-chat-bubble';
        burbuja.textContent = t('askMe', '¡Pregúntame!');
        document.addEventListener('langChanged', () => {
          burbuja.textContent = t('askMe', '¡Pregúntame!');
        });
        fab.appendChild(burbuja);
        fab.addEventListener('click', () => { burbuja.style.display = 'none'; }, { once: true });
      } catch (e) { /* si algo falla, el FAB original sigue funcionando */ }
    }
    inyectarManolitChat();
  }



  /* ============================================================
     LOGO DEL PANEL DE CHAT, la figura Manolit también cuando el
     chat se despliega: sustituye al círculo multicolor de la
     cabecera «Manolit∞ te lo explica». El panel y sus funciones
     no se tocan; solo cambia el icono.
       ============================================================ */
  if (!window.__manolitChatLogoListo) {
    window.__manolitChatLogoListo = true;
    (function ponerLogoManolitEnPanel(intentos) {
      let logo;
      try { logo = document.querySelector('#chatOverlay .chat-logo'); } catch (e) { return; }
      if (!logo) {
        if ((intentos || 0) < 40) setTimeout(() => ponerLogoManolitEnPanel((intentos || 0) + 1), 250);
        return;
      }
      if (logo.dataset.manolitListo) return;
      logo.dataset.manolitListo = '1';
      try {
        logo.style.cssText += ';background:none!important;box-shadow:none!important;border:none!important;padding:0;width:auto;height:auto;';
        logo.innerHTML = `
          <svg viewBox="0 0 120 170" width="20" height="28" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <g>
              <line x1="60" y1="118" x2="45" y2="155" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/>
              <ellipse cx="42" cy="158" rx="7" ry="4" fill="#7A0016"/>
              <line x1="60" y1="118" x2="75" y2="155" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/>
              <ellipse cx="78" cy="158" rx="7" ry="4" fill="#7A0016"/>
              <path d="M 60,18 C 22,58 22,108 60,132 C 98,108 98,58 60,18 Z"
                    fill="rgba(2,4,6,0.35)" stroke="#7A0016" stroke-width="5" stroke-linejoin="round"/>
              <line x1="26" y1="76" x2="6" y2="104" stroke="#7A0016" stroke-width="5" stroke-linecap="round"/>
              <line x1="94" y1="76" x2="114" y2="104" stroke="#7A0016" stroke-width="5" stroke-linecap="round"/>
              <circle cx="60" cy="63" r="26" fill="#E6A100"/>
              <path d="M 40,68 Q 50,61 60,68 T 80,68" fill="none" stroke="#007A87" stroke-width="3" stroke-linecap="round"/>
              <path d="M 43,75 Q 51.5,69.5 60,75 T 77,75" fill="none" stroke="#007A87" stroke-width="2.4" stroke-linecap="round"/>
              <path d="M 60,58 C 45,42 45,72 60,58 C 75,42 75,72 60,58 Z"
                    fill="none" stroke="#7A0016" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
            </g>
          </svg>
        `;
      } catch (e) { /* si falla, el logo original sigue ahí */ }
    })(0);
  }



  /* ==================== SINCRONIZAR / EXPORTAR DATOS ====================
     Botón discreto en el PIE de la web (fuera del mapa), junto a
     «Aviso legal · Privacidad · Cookies». Exporta/importa en un archivo
     JSON los ajustes de la persona (tema, idioma, tamaño de letra,
     caché de alturas del Catastro...) y sus puntos guardados en el mapa.
     Todo ocurre en el dispositivo: sin servidores, sin cuentas, gratis. */
  (function inyectarSyncDatos() {
    function inyectarEstilosSync() {
      if (document.getElementById('rs-sync-estilos')) return;
      const st = document.createElement('style');
      st.id = 'rs-sync-estilos';
      st.textContent = `
        #rsLinkSync{ cursor:pointer; }
        #rsSyncOverlay{
          position:fixed; inset:0; z-index:12000; display:none;
          align-items:center; justify-content:center;
          background:rgba(14,25,32,0.45);
          backdrop-filter:blur(4px); -webkit-backdrop-filter:blur(4px);
          padding:16px;
        }
        #rsSyncOverlay.rs-sync-abierto{ display:flex; }
        #rsSyncPanel{
          width:min(420px, 94vw);
          background:var(--paper, #FBFAF7); color:var(--sky-deep, #0E3B47);
          border:1px solid var(--line, rgba(14,59,71,0.14));
          border-radius:16px; box-shadow:0 14px 40px rgba(10,20,26,0.28);
          padding:20px 22px; font-family:inherit;
        }
        #rsSyncPanel h2{
          margin:0 0 6px; font-size:1.05rem; font-weight:800; letter-spacing:.01em;
        }
        #rsSyncPanel p{ margin:6px 0; font-size:0.86rem; line-height:1.45; opacity:0.88; }
        #rsSyncPanel .rs-sync-botones{ display:flex; flex-direction:column; gap:8px; margin-top:14px; }
        #rsSyncPanel button{
          font-family:inherit; font-size:0.9rem; font-weight:700;
          padding:10px 14px; border-radius:999px; cursor:pointer;
          border:1px solid var(--line, rgba(14,59,71,0.18));
          background:var(--surface, rgba(251,250,247,0.9)); color:var(--sky-deep, #0E3B47);
          transition:background .15s, border-color .15s;
        }
        #rsSyncPanel button:hover{
          background:var(--accent-soft, rgba(255,107,26,0.16));
          border-color:var(--accent, #FF6B1A);
        }
        #rsSyncPanel button.rs-sync-principal{
          background:var(--accent, #FF6B1A); border-color:var(--accent, #FF6B1A);
          color:var(--paper, #FBFAF7);
        }
        #rsSyncPanel .rs-sync-nota{
          margin-top:12px; font-size:0.72rem; opacity:0.6; line-height:1.4;
        }
        #rsSyncEstado{ min-height:1.1em; font-weight:700; }
      `;
      document.head.appendChild(st);
    }

    function recogerPuntosManuales() {
      try {
        if (typeof map === 'undefined' || !map || !map.getSource) return [];
        const src = map.getSource('puntos-manuales');
        if (!src) return [];
        const data = src._data || (src.serialize && src.serialize().data);
        const feats = (data && data.features) || [];
        return feats
          .filter((f) => f && f.geometry && f.geometry.type === 'Point')
          .map((f) => ({ geometry: f.geometry, properties: f.properties || {} }));
      } catch (e) { return []; }
    }

    function recogerAjustes() {
      const ajustes = {};
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && (k.indexOf('manolito_') === 0 || k === 'lang')) {
            ajustes[k] = localStorage.getItem(k);
          }
        }
      } catch (e) { /* sin localStorage: se exporta solo lo demás */ }
      return ajustes;
    }

    function exportarDatos() {
      const paquete = {
        app: 'manolito-aire',
        formato: 1,
        fecha: new Date().toISOString(),
        ajustes: recogerAjustes(),
        puntos: recogerPuntosManuales(),
      };
      const blob = new Blob([JSON.stringify(paquete, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const marca = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
      a.href = url;
      a.download = 'manolito-datos-' + marca + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      return paquete;
    }

    function importarDatos(paquete) {
      if (!paquete || paquete.app !== 'manolito-aire' || typeof paquete !== 'object') {
        throw new Error('archivo-no-manolito');
      }
      let nAjustes = 0;
      const ajustes = paquete.ajustes || {};
      Object.keys(ajustes).forEach((k) => {
        if ((k.indexOf('manolito_') === 0 || k === 'lang') && typeof ajustes[k] === 'string') {
          try { localStorage.setItem(k, ajustes[k]); nAjustes++; } catch (e) { /* lleno o bloqueado */ }
        }
      });
      let nPuntos = 0;
      const nuevos = Array.isArray(paquete.puntos) ? paquete.puntos : [];
      try {
        if (nuevos.length && typeof map !== 'undefined' && map && map.getSource) {
          const src = map.getSource('puntos-manuales');
          if (src && src.setData) {
            const actuales = recogerPuntosManuales();
            const validos = nuevos.filter((f) =>
              f && f.geometry && f.geometry.type === 'Point' &&
              Array.isArray(f.geometry.coordinates) &&
              f.geometry.coordinates.every((c) => typeof c === 'number' && isFinite(c)));
            nPuntos = validos.length;
            const fc = (typeof turf !== 'undefined' && turf.featureCollection)
              ? turf.featureCollection(actuales.concat(validos))
              : { type: 'FeatureCollection', features: actuales.concat(validos) };
            src.setData(fc);
          }
        }
      } catch (e) { /* puntos opcionales: los ajustes ya se han llevado */ }
      return { ajustes: nAjustes, puntos: nPuntos };
    }

    function montarPanelSync() {
      if (document.getElementById('rsSyncOverlay')) return;
      inyectarEstilosSync();
      const overlay = document.createElement('div');
      overlay.id = 'rsSyncOverlay';
      overlay.innerHTML = `
        <div id="rsSyncPanel" role="dialog" aria-modal="true" aria-labelledby="rsSyncTitulo">
          <h2 id="rsSyncTitulo">Sincronizar / Exportar datos</h2>
          <p>Guarda en un archivo tus ajustes de Manolit∞ Aire (tema, idioma, tamaño de letra,
             alturas del Catastro ya descargadas) y tus puntos del mapa. Así los llevas a otro
             móvil u ordenador, o los recuperas si borras el navegador.</p>
          <div class="rs-sync-botones">
            <button type="button" class="rs-sync-principal" id="rsBtnSyncExportar">⤓ Exportar mis datos</button>
            <button type="button" id="rsBtnSyncImportar">⤒ Importar / Sincronizar</button>
            <button type="button" id="rsBtnSyncCerrar">Cerrar</button>
          </div>
          <p id="rsSyncEstado" aria-live="polite"></p>
          <p class="rs-sync-nota">Todo pasa solo en tu dispositivo. Nada se sube a ningún servidor:
             el archivo lo guardas tú y lo compartes tú si quieres.</p>
          <input type="file" id="rsSyncFichero" accept="application/json,.json" style="display:none">
        </div>
      `;
      document.body.appendChild(overlay);

      const estado = overlay.querySelector('#rsSyncEstado');
      const cerrar = () => overlay.classList.remove('rs-sync-abierto');
      overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cerrar(); });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && overlay.classList.contains('rs-sync-abierto')) cerrar();
      });
      overlay.querySelector('#rsBtnSyncCerrar').addEventListener('click', cerrar);
      overlay.querySelector('#rsBtnSyncExportar').addEventListener('click', () => {
        try {
          const p = exportarDatos();
          const nA = Object.keys(p.ajustes || {}).length;
          const nP = (p.puntos || []).length;
          estado.textContent = 'Exportado: ' + nA + ' ajustes y ' + nP + ' puntos. Revisa tu carpeta de descargas.';
        } catch (e) {
          estado.textContent = 'No se pudo exportar en este navegador.';
        }
      });
      const input = overlay.querySelector('#rsSyncFichero');
      overlay.querySelector('#rsBtnSyncImportar').addEventListener('click', () => input.click());
      input.addEventListener('change', () => {
        const f = input.files && input.files[0];
        input.value = '';
        if (!f) return;
        const lector = new FileReader();
        lector.onload = () => {
          try {
            const paquete = JSON.parse(String(lector.result));
            const r = importarDatos(paquete);
            estado.textContent = t('syncDoneTpl', 'Sincronizado: {a} ajustes y {b} puntos. Recarga con Ctrl+Mayús+R para verlo todo aplicado.')
              .split('{a}').join(r.ajustes).split('{b}').join(r.puntos);
          } catch (e) {
            estado.textContent = t('syncImportError', 'Ese archivo no es una copia válida de Manolit∞ Aire.');
          }
        };
        lector.onerror = () => { estado.textContent = t('syncReadError', 'No se pudo leer el archivo.'); };
        lector.readAsText(f);
      });
    }

    function abrirPanelSync() {
      montarPanelSync();
      const overlay = document.getElementById('rsSyncOverlay');
      if (overlay) overlay.classList.add('rs-sync-abierto');
    }

    // El enlace va en el PIE, junto a Aviso legal · Privacidad · Cookies:
    // discreto, con el estilo de la web y fuera del mapa.
    // (sep-2026) El pie ya trae de serie el botón #btnSyncExport: se USA
    // ESE y no se crea un segundo enlace, antes salía "Sincronizar /
    // Exportar datos" DOS veces en el pie (botón + enlace). Solo si la
    // página no tuviera el botón se crearía el enlace como respaldo.
    cuandoExista('.footer a[href="aviso-legal.html"]', (enlaceLegal) => {
      const botonExistente = document.getElementById('btnSyncExport');
      if (botonExistente && !botonExistente.dataset.rsSyncBound) {
        botonExistente.dataset.rsSyncBound = '1';
        botonExistente.addEventListener('click', (ev) => {
          ev.preventDefault();
          try { abrirPanelSync(); } catch (e) { /* nunca romper el pie */ }
        });
        return; // ya hay entrada visible: no crear el enlace duplicado
      }
      if (botonExistente) return; // ya enlazado en otra pasada
      if (document.getElementById('rsLinkSync')) return;
      const contenedor = enlaceLegal.parentElement;
      if (!contenedor) return;
      const separador = document.createTextNode(' · ');
      const enlace = document.createElement('a');
      enlace.id = 'rsLinkSync';
      enlace.href = '#';
      enlace.textContent = t('syncData', 'Sincronizar / Exportar datos');
      enlace.addEventListener('click', (ev) => {
        ev.preventDefault();
        try { abrirPanelSync(); } catch (e) { /* nunca romper el pie */ }
      });
      contenedor.appendChild(separador);
      contenedor.appendChild(enlace);
    });
  })();

  /* ==================== GUÍA POR VOZ DE CAMINATA ====================
     (sep-2026) El botón "Guía por voz", su permiso y la voz neutral de la
     guía viven en el módulo js/a11y-guia.js, que adopta el botón
     #rsBtnGuiaVoz que nace con el panel. Nada que hacer aquí. */

  /* ==================== CHAT → RUTA CON SOMBRA (sep-2026, pliego) ====
     Un chip pill dentro del chat («¿Calculo tu ruta con sombra desde aquí?»)
     pide tu ubicación REUTILIZANDO el GPS fino con siesta del mapa (alta
     precisión, filtro de 20 m y apagado inmediato: no se duplica lógica),
     centra el mapa, dibuja una ruta de ejemplo hasta el punto de interés
     más cercano (Overpass por el proxy /arboles ya existente, sin backend
     nuevo) y despliega un campo «Ir desde mi ubicación actual hasta…» que
     recalcula la ruta en cuanto confirmas el destino. El motor de rutas y
     de sombras NO se toca: se entra por manejarBusqueda(), la misma puerta
     que usa el panel de la izquierda. */
  (function chatRutaSombra() {
    try {
      if (window.__chatRutaSombra) return;
      window.__chatRutaSombra = true;

      const ICONO_CAMINANTE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="13" cy="4.5" r="1.8"/><path d="M13 7.5 L10.5 12 L8 14.5 L6.5 20"/><path d="M13 7.5 L15.5 11.5 L18 13.5"/><path d="M10.5 12 L13.5 15.5 L12.5 20"/></svg>';

      // Burbujas del chat con el mismo marcado que usa chat.js.
      const burbujaChat = (texto, quien) => {
        const cuerpo = document.getElementById('chatBody');
        if (!cuerpo) return;
        const div = document.createElement('div');
        div.className = 'chat-msg ' + (quien === 'user' ? 'user' : 'mano');
        div.textContent = texto;
        cuerpo.appendChild(div);
        cuerpo.scrollTop = cuerpo.scrollHeight;
      };

      // Caché local de las últimas 20 geocodificaciones del chat.
      const CACHE_GEO_CHAT = 'manolito_cache_geo_chat';
      const leerCacheGeo = () => cacheLocalObtener(CACHE_GEO_CHAT, 30 * 24 * 3600 * 1000) || [];
      const guardarCacheGeo = (entrada) => {
        const arr = leerCacheGeo().filter((e) => e.q !== entrada.q);
        arr.unshift(entrada);
        cacheLocalGuardar(CACHE_GEO_CHAT, arr.slice(0, 20));
      };

      // Geocodificador MUNDIAL del chat: tanto el panel como el chat admiten
      // cualquier plaza o ciudad del mundo, sin filtro de país.
      const geocodificarMundial = async (q) => {
        const url = new URL(CONFIG.nominatimUrl, window.location.origin);
        url.searchParams.set('q', q);
        url.searchParams.set('format', 'json');
        url.searchParams.set('limit', '1');
        const r = await fetch(url.toString(), { headers: { 'Accept-Language': 'es' } });
        if (!r.ok) throw new Error('sin-red');
        const datos = await r.json();
        if (!datos || !datos.length) throw new Error('no-encontrado');
        return { lat: parseFloat(datos[0].lat), lon: parseFloat(datos[0].lon), nombre: datos[0].display_name };
      };

      // España a efectos del aviso de aire: península, Baleares y Canarias.
      // El rectángulo de antes se tragaba Portugal entero (Lisboa caía
      // dentro): ahora la península es un polígono que sigue la frontera.
      const ESPANA_POLI = [
        [-1.79, 43.37], [-0.5, 42.85], [0.9, 42.65], [2.0, 42.5], [3.17, 42.43],
        [3.05, 41.85], [2.15, 41.35], [0.9, 40.75], [0.0, 40.0], [-0.35, 39.3],
        [-0.55, 38.5], [-1.3, 37.6], [-2.15, 36.7], [-3.8, 36.72], [-4.8, 36.5],
        [-5.4, 36.0], [-6.3, 36.45], [-7.35, 37.18],
        [-7.4, 37.75], [-7.2, 38.2], [-7.05, 38.75], [-7.2, 39.05], [-7.0, 39.4],
        [-7.3, 39.7], [-6.9, 40.0], [-7.0, 40.5], [-6.8, 41.0], [-6.5, 41.5],
        [-6.2, 41.6], [-6.9, 41.95], [-7.6, 41.9], [-8.1, 41.85], [-8.35, 41.75],
        [-8.87, 41.9], [-8.8, 42.5], [-9.29, 43.05], [-8.4, 43.4], [-7.4, 43.75],
        [-6.2, 43.5], [-4.5, 43.4], [-2.9, 43.35]
      ];
      const puntoEnPoligono = (lon, lat, poli) => {
        let dentro = false;
        for (let i = 0, j = poli.length - 1; i < poli.length; j = i++) {
          const xi = poli[i][0], yi = poli[i][1], xj = poli[j][0], yj = poli[j][1];
          if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi)) dentro = !dentro;
        }
        return dentro;
      };
      const estaEnEspana = (lat, lon) =>
        (lat >= 27.5 && lat <= 29.5 && lon >= -18.3 && lon <= -13.3) || // Canarias
        (lat >= 38.55 && lat <= 40.15 && lon >= 2.3 && lon <= 4.35) ||   // Baleares
        puntoEnPoligono(lon, lat, ESPANA_POLI);

      // Nivel de aire en palabras desde el índice europeo. Lo sirve el
      // worker en /api/air-quality (Open-Meteo, cobertura mundial).
      const nivelAirePalabra = (aqi) => {
        if (aqi <= 20) return t('airLvlGood', 'bueno');
        if (aqi <= 40) return t('airLvlFair', 'aceptable');
        if (aqi <= 60) return t('airLvlModerate', 'moderado');
        if (aqi <= 80) return t('airLvlPoor', 'malo');
        if (aqi <= 100) return t('airLvlVeryPoor', 'muy malo');
        return t('airLvlHazard', 'peligroso');
      };
      const consultarAirePunto = async (lat, lon) => {
        try {
          const url = new URL('/api/air-quality', window.location.origin);
          url.searchParams.set('latitude', lat.toFixed(4));
          url.searchParams.set('longitude', lon.toFixed(4));
          url.searchParams.set('current', 'european_aqi');
          url.searchParams.set('timezone', 'auto');
          const r = await fetch(url.toString());
          if (!r.ok) return null;
          const d = await r.json();
          const aqi = d && d.current && typeof d.current.european_aqi === 'number' ? d.current.european_aqi : null;
          return aqi == null ? null : { aqi, nivel: nivelAirePalabra(aqi) };
        } catch (e) { return null; }
      };

      // Calles por las que pasa la ruta pintada: tres puntos de la línea
      // (inicio, mitad y final) con su nombre vía geocodificación inversa.
      const callesDeLaRuta = async () => {
        const nombres = [];
        try {
          const coords = rutaActual && rutaActual.geometry && rutaActual.geometry.coordinates;
          if (!coords || coords.length < 2) return nombres;
          const linea = turf.lineString(coords);
          const largo = turf.length(linea, { units: 'kilometers' });
          const puntos = [0, largo / 2, largo].map((d) => turf.along(linea, Math.min(d, largo), { units: 'kilometers' }).geometry.coordinates);
          for (const par of puntos) {
            const nombre = await geocodificarInverso(par[1], par[0]);
            const calle = String(nombre || '').split(',')[0].trim();
            if (calle && !/^\d/.test(calle) && !nombres.includes(calle)) nombres.push(calle);
          }
        } catch (e) { }
        return nombres;
      };

      // Informe de aire para rutas fuera de España (sep-2026): la capa de aire del mapa es solo España, pero el chat
      // informa en texto de cualquier ruta del mundo. Las sombras son
      // mundiales y no llevan aviso. Si el país no tiene soporte de
      // datos de aire, se dice con seriedad.
      const informeAireRuta = async (origen, destino) => {
        if (estaEnEspana(origen.lat, origen.lon) && estaEnEspana(destino.lat, destino.lon)) return;
        const mitad = { lat: (origen.lat + destino.lat) / 2, lon: (origen.lon + destino.lon) / 2 };
        const aire = await consultarAirePunto(mitad.lat, mitad.lon);
        if (!aire) {
          burbujaChat(t('chatAirUnavailable', 'Calidad del aire no disponible para este país.'));
          return;
        }
        const calles = await callesDeLaRuta();
        if (calles.length) {
          const lista = calles.length === 1 ? calles[0] : `${calles.slice(0, -1).join(', ')} ${t('and', 'y')} ${calles[calles.length - 1]}`;
          burbujaChat(`${t('chatRouteStreets', 'Vas a pasar por')} ${lista}, ${t('chatRouteStreetsAir', 'calles donde se estima un nivel de contaminación')} ${aire.nivel}.`);
        } else {
          burbujaChat(`${t('chatRouteAirOnly', 'En esta ruta se estima un nivel de contaminación')} ${aire.nivel}.`);
        }
      };

      // El mapa carga perezoso al acercarte a su sección: espera corta y
      // amable hasta que el puente exista, en vez de fallar.
      const esperarMapaListo = async () => {
        let esperaMs = 0;
        while (typeof window.manolitUbicacionParaRuta !== 'function' && esperaMs < 20000) {
          await new Promise((r) => setTimeout(r, 500));
          esperaMs += 500;
        }
        return typeof window.manolitUbicacionParaRuta === 'function';
      };

      // «Ver un ejemplo» (sep-2026): ruta simulada con
      // datos reales entre dos lugares del mundo. No toca tu GPS, el
      // origen es simulado. La ruta se dibuja de verdad en el mapa y el
      // informe de aire sigue las mismas reglas que una ruta real.
      const EJEMPLOS_MUNDO = [
        { origen: { lat: 41.7151, lon: 44.8271, nombre: 'Tiflis, la capital de Georgia' }, destino: { lat: 41.7015, lon: 44.8009, nombre: 'Café Gallery' } },
        { origen: { lat: 48.8566, lon: 2.3522, nombre: 'París' }, destino: { lat: 48.8540, lon: 2.3325, nombre: 'Café de Flore' } },
        { origen: { lat: 41.9028, lon: 12.4964, nombre: 'Roma' }, destino: { lat: 41.8992, lon: 12.4731, nombre: 'Piazza Navona' } },
        { origen: { lat: 40.7580, lon: -73.9855, nombre: 'Nueva York' }, destino: { lat: 40.7812, lon: -73.9665, nombre: 'Central Park' } },
        { origen: { lat: -34.6037, lon: -58.3816, nombre: 'Buenos Aires' }, destino: { lat: -34.6088, lon: -58.3780, nombre: 'Café Tortoni' } },
        { origen: { lat: 35.6812, lon: 139.7671, nombre: 'Tokio' }, destino: { lat: 35.6595, lon: 139.7005, nombre: 'el cruce de Shibuya' } },
        { origen: { lat: 19.4326, lon: -99.1332, nombre: 'Ciudad de México' }, destino: { lat: 19.3467, lon: -99.1617, nombre: 'Coyoacán' } },
        { origen: { lat: 51.5074, lon: -0.1278, nombre: 'Londres' }, destino: { lat: 51.5117, lon: -0.1240, nombre: 'Covent Garden' } },
      ];
      let ultimoEjemplo = -1;
      const verEjemploMundo = async () => {
        const btn = document.getElementById('rsChatEjemploBtn');
        if (btn) btn.disabled = true;
        try {
          let i = Math.floor(Math.random() * EJEMPLOS_MUNDO.length);
          if (i === ultimoEjemplo) i = (i + 1) % EJEMPLOS_MUNDO.length;
          ultimoEjemplo = i;
          const ej = EJEMPLOS_MUNDO[i];
          burbujaChat(t('chatExamplePrep', 'Preparo un ejemplo con datos reales, un momento.'));
          if (!(await esperarMapaListo())) {
            burbujaChat(t('chatRouteMapLoading', 'El mapa todavía se está cargando. Baja hasta él, deja que termine y vuelve a pulsarme.'));
            return;
          }
          // Minutos a pie con el mismo criterio que la app: duración de
          // OSRM y, si sale una velocidad imposible para un peatón,
          // distancia a paso de caminante.
          let minutos = null;
          try {
            const r = await fetch(`${CONFIG.osrmUrl}/foot/${ej.origen.lon},${ej.origen.lat};${ej.destino.lon},${ej.destino.lat}?overview=false`);
            const d = await r.json();
            if (d && d.routes && d.routes[0]) {
              const km = d.routes[0].distance / 1000;
              let min = d.routes[0].duration / 60;
              if (min <= 0 || (km / (min / 60)) > 9) min = (km / CONFIG.velocidadCaminandoKmh) * 60;
              minutos = Math.max(1, Math.round(min));
            }
          } catch (e) { }
          await manejarBusqueda({ ...ej.origen }, { ...ej.destino });
          try {
            seleccionPorInput.set(inputOrigen, { lat: ej.origen.lat, lon: ej.origen.lon, nombre: ej.origen.nombre, texto: ej.origen.nombre });
            inputOrigen.value = ej.origen.nombre;
            seleccionPorInput.set(inputDestino, { lat: ej.destino.lat, lon: ej.destino.lon, nombre: ej.destino.nombre, texto: ej.destino.nombre });
            inputDestino.value = ej.destino.nombre;
          } catch (e) { }
          const tiempoTxt = minutos != null ? `${minutos} ${t('chatExampleMin', 'minutos andando')}` : t('chatExampleNoTime', 'tiempo por estimar');
          burbujaChat(`${t('chatExampleFrom', 'Desde')} ${ej.origen.nombre} ${t('chatExampleTo', 'hasta')} ${ej.destino.nombre}, ${tiempoTxt}.`);
          await informeAireRuta(ej.origen, ej.destino);
        } catch (e) {
          burbujaChat(t('chatExampleFail', 'No he podido dibujar el ejemplo. Inténtalo otra vez.'));
        } finally {
          if (btn) btn.disabled = false;
        }
      };

      let origenActual = null;    // {lat, lon} de tu punto calibrado
      let ultimaSugerencia = null;
      let geoAbort = null;
      let geoDebounce = null;
      let filaWrap = null, inputRuta = null, cajaSugerencia = null;

      const ocultarSugerencia = () => {
        ultimaSugerencia = null;
        if (cajaSugerencia) cajaSugerencia.textContent = '';
      };
      const mostrarSugerencia = (destino) => {
        if (!cajaSugerencia) return;
        ultimaSugerencia = destino;
        cajaSugerencia.textContent = '';
        const pill = document.createElement('button');
        pill.type = 'button';
        // Mismo pill que los chips del chat, sin tocar la hoja de estilos.
        pill.style.cssText = 'font-size:0.7rem;border:1px solid var(--line);background:transparent;border-radius:999px;padding:5px 11px;cursor:pointer;color:var(--sky-deep);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
        pill.textContent = destino.nombre.split(',')[0];
        pill.addEventListener('click', () => confirmarDestino(destino));
        cajaSugerencia.appendChild(pill);
      };

      // Vista previa del destino mientras escribes: debounce de 400 ms,
      // AbortController para que una respuesta tardía nunca pise a la
      // nueva, y caché local antes de llamar a Nominatim.
      const previsualizarDestino = (texto) => {
        if (geoDebounce) clearTimeout(geoDebounce);
        geoDebounce = setTimeout(async () => {
          const q = texto.trim();
          if (q.length < 3) { ocultarSugerencia(); return; }
          const enCache = leerCacheGeo().find((e) => e.q === q.toLowerCase());
          if (enCache) { mostrarSugerencia(enCache); return; }
          if (geoAbort) geoAbort.abort();
          geoAbort = new AbortController();
          try {
            const url = new URL(CONFIG.nominatimUrl, window.location.origin);
            url.searchParams.set('q', q);
            url.searchParams.set('format', 'json');
            url.searchParams.set('limit', '1');
            // Sin filtro de país: el chat admite cualquier lugar del mundo.
            const r = await fetch(url.toString(), { headers: { 'Accept-Language': 'es' }, signal: geoAbort.signal });
            if (!r.ok) { ocultarSugerencia(); return; }
            const datos = await r.json();
            if (!datos || !datos.length) { ocultarSugerencia(); return; }
            const entrada = { q: q.toLowerCase(), lat: parseFloat(datos[0].lat), lon: parseFloat(datos[0].lon), nombre: datos[0].display_name };
            guardarCacheGeo(entrada);
            mostrarSugerencia(entrada);
          } catch (e) { /* abortada o sin red: sin sugerencia y sin ruido */ }
        }, 400);
      };

      // Dibuja (o sustituye) la ruta: entra por manejarBusqueda(), que es
      // exactamente la puerta que usa el botón «Buscar ruta» del panel.
      // Orden del flujo (sep-2026): PRIMERO el destino
      // y DESPUÉS el GPS. Aquí llegas con el destino ya elegido; ahora
      // toca saber desde dónde sales.
      const confirmarDestino = async (destino) => {
        if (!destino) return;
        burbujaChat(t('chatRouteLocating', 'Buscando tu ubicación…'));
        let pos;
        try {
          if (!(await esperarMapaListo())) {
            burbujaChat(t('chatRouteMapLoading', 'El mapa todavía se está cargando. Baja hasta él, deja que termine y vuelve a pulsarme.'));
            return;
          }
          pos = await window.manolitUbicacionParaRuta();
        } catch (err) {
          const motivo = err && err.message;
          if (motivo === 'sin-geolocalizacion') burbujaChat(t('chatRouteNoGeo', 'Este navegador no me deja saber dónde estás. Escribe el origen a mano en el panel de rutas y te lo preparo.'));
          else if (motivo === 'denegado') burbujaChat(t('chatRouteDenied', 'Sin permiso de ubicación no puedo salir desde donde estás. Si cambias de idea, actívalo en el navegador y vuelve a pulsarme.'));
          else if (motivo === 'ocupado') burbujaChat(t('chatRouteBusy', 'Ya estoy buscándote, dame unos segundos.'));
          else burbujaChat(t('chatRouteNoGps', 'El GPS no consigue fijarte con buena precisión. Acércate a una ventana o sal a cielo abierto y vuelve a pulsarme.'));
          return;
        }
        origenActual = { lat: pos.lat, lon: pos.lon };
        // Origen fresco: por si el GPS se despertó y actualizó tu punto.
        let o = origenActual;
        try {
          const src = map.getSource('puntos-manuales');
          const datos = src && (src._data || (src.serialize && src.serialize().data));
          const feat = datos && datos.features && datos.features.find((f) => f && f.geometry && f.geometry.type === 'Point');
          if (feat) o = { lon: feat.geometry.coordinates[0], lat: feat.geometry.coordinates[1] };
        } catch (e) { }
        const nombreCorto = String(destino.nombre || '').split(',')[0] || t('chatRouteDestFallback', 'tu destino');
        try {
          await manejarBusqueda(
            { lat: o.lat, lon: o.lon, nombre: t('myLocation', 'Mi ubicación') },
            { lat: destino.lat, lon: destino.lon, nombre: destino.nombre }
          );
          // El panel de la izquierda refleja lo que se ve en el mapa.
          try {
            seleccionPorInput.set(inputOrigen, { lat: o.lat, lon: o.lon, nombre: t('myLocation', 'Mi ubicación'), texto: t('myLocation', 'Mi ubicación') });
            inputOrigen.value = t('myLocation', 'Mi ubicación');
            seleccionPorInput.set(inputDestino, { lat: destino.lat, lon: destino.lon, nombre: destino.nombre, texto: destino.nombre });
            inputDestino.value = destino.nombre;
          } catch (e) { }
          burbujaChat(`${t('chatRouteDone', 'Ruta nueva hasta')} ${nombreCorto}. ${t('chatRouteSeeMap', 'La tienes pintada en el mapa.')}`);
          ocultarSugerencia();
          if (inputRuta) inputRuta.value = '';
          // Fuera de España, informe de aire en texto (el mapa no pinta
          // la capa de aire fuera, pero el chat sí informa).
          await informeAireRuta(o, destino);
        } catch (e) {
          burbujaChat(t('chatRouteFail', 'No he podido calcular esa ruta. Prueba con otro destino cercano.'));
        }
      };

      // El campo «Ir desde mi ubicación actual hasta…», con el estilo del
      // input del chat (misma clase chat-input-row, cero CSS nuevo).
      const construirFilaRuta = () => {
        if (filaWrap) return;
        const qs = document.querySelector('#chatOverlay .quick-qs');
        if (!qs || !qs.parentNode) return;
        filaWrap = document.createElement('div');
        filaWrap.id = 'rsChatRutaWrap';
        filaWrap.style.display = 'none';
        const fila = document.createElement('div');
        fila.className = 'chat-input-row';
        inputRuta = document.createElement('input');
        inputRuta.type = 'text';
        inputRuta.id = 'rsChatRutaInput';
        inputRuta.placeholder = t('chatRouteDestPlaceholder', 'Ir desde mi ubicación actual hasta…');
        inputRuta.setAttribute('aria-label', t('chatRouteDestPlaceholder', 'Ir desde mi ubicación actual hasta…'));
        fila.appendChild(inputRuta);
        // «Ver un ejemplo» (sep-2026): ruta simulada por
        // el mundo con datos reales, sin tocar tu GPS.
        const btnEjemplo = document.createElement('button');
        btnEjemplo.type = 'button';
        btnEjemplo.id = 'rsChatEjemploBtn';
        btnEjemplo.textContent = t('chatExampleBtn', 'Ver un ejemplo');
        btnEjemplo.addEventListener('click', () => {
          burbujaChat(t('chatExampleBtn', 'Ver un ejemplo'), 'user');
          verEjemploMundo();
        });
        fila.appendChild(btnEjemplo);
        cajaSugerencia = document.createElement('div');
        cajaSugerencia.style.cssText = 'margin-top:6px;';
        filaWrap.appendChild(fila);
        filaWrap.appendChild(cajaSugerencia);
        qs.parentNode.insertBefore(filaWrap, qs.nextSibling);

        inputRuta.addEventListener('input', () => previsualizarDestino(inputRuta.value));
        inputRuta.addEventListener('keydown', async (e) => {
          if (e.key !== 'Enter') return;
          e.preventDefault();
          const q = inputRuta.value.trim();
          if (!q) return;
          if (ultimaSugerencia && ultimaSugerencia.q === q.toLowerCase()) { confirmarDestino(ultimaSugerencia); return; }
          try {
            const destino = await geocodificarMundial(q);
            guardarCacheGeo({ q: q.toLowerCase(), lat: destino.lat, lon: destino.lon, nombre: destino.nombre });
            confirmarDestino(destino);
          } catch (err) {
            burbujaChat(t('chatRouteNotFound', 'No encuentro ese destino tal cual. Prueba con calle y número o con el nombre del sitio.'));
          }
        });
      };
      const mostrarFilaRuta = () => {
        construirFilaRuta();
        if (filaWrap) filaWrap.style.display = '';
        if (inputRuta) inputRuta.focus();
      };

      // El chip (sep-2026): click → te pide el DESTINO
      // primero (cualquier lugar del mundo) y solo después, al confirmar,
      // se enciende el GPS para salir desde donde estás. También ofrece
      // «Ver un ejemplo», una ruta simulada por el mundo con datos reales.
      const alPulsarChipRuta = () => {
        burbujaChat(t('chatRouteChip', '¿Calculo tu ruta con sombra desde aquí?'), 'user');
        burbujaChat(t('chatRouteAskDest', 'Dime el destino, vale cualquier lugar del mundo. Después uso tu ubicación para trazar la ruta. Si prefieres ver cómo funciona, pulsa «Ver un ejemplo».'));
        mostrarFilaRuta();
      };

      cuandoExista('#chatOverlay .quick-qs', (qs) => {
        if (document.getElementById('rsChipRutaChat')) return;
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.id = 'rsChipRutaChat';
        chip.style.cssText = 'display:inline-flex;align-items:center;gap:6px;';
        chip.innerHTML = ICONO_CAMINANTE + '<span></span>';
        chip.querySelector('span').textContent = t('chatRouteChip', '¿Calculo tu ruta con sombra desde aquí?');
        chip.addEventListener('click', alPulsarChipRuta);
        qs.appendChild(chip);
      });

      // Retraducción del chat de rutas (26-sep): estos
      // textos se crean a mano con t() en el idioma de ese momento y se
      // quedaban congelados si cambiabas de idioma con el chat abierto.
      // Ahora escuchan langChanged (lo emite i18n.js) y se vuelven a
      // pedir en el idioma activo: en castellano, castellano.
      document.addEventListener('langChanged', () => {
        try {
          const chipTxt = document.querySelector('#rsChipRutaChat span');
          if (chipTxt) chipTxt.textContent = t('chatRouteChip', '¿Calculo tu ruta con sombra desde aquí?');
          if (inputRuta) {
            inputRuta.placeholder = t('chatRouteDestPlaceholder', 'Ir desde mi ubicación actual hasta…');
            inputRuta.setAttribute('aria-label', t('chatRouteDestPlaceholder', 'Ir desde mi ubicación actual hasta…'));
          }
          const btnEj = document.getElementById('rsChatEjemploBtn');
          if (btnEj) btnEj.textContent = t('chatExampleBtn', 'Ver un ejemplo');
        } catch (e) { }
      });
    } catch (e) { /* aditivo: jamás rompe el chat ni el mapa */ }
  })();


})();

/* ============================================================
   MÓDULO DE ÁRBOLES GLOBALES (INTEGRADO)
   Antes era js/arboles-globales.js, un archivo aparte con carga
   perezosa que daba fallos ("unas veces sale y otras no"). Ahora
   vive aquí dentro: un solo motor de sombras, un solo archivo,
   cero puntos de fallo de carga. Sigue esperando a
   window.manolitAireMap, que este mismo archivo define arriba.
   ============================================================ */
/* ============================================================
   ÁRBOLES GLOBALES + SOMBRA, capa independiente, vía Overpass/OSM

   v8, Especies realistas con estaciones (ADITIVO, sep-2026):
   - Naranjo (Citrus × sinensis / aurantium): copa redondeada y densa
     inspirada en una malla real low-poly (6,2 m de referencia), tronco
     marrón oscuro, naranjas visibles de otoño a invierno y flor de
     azahar (blanca) en primavera. Perenne: nunca se queda sin hoja.
   - Albizia julibrissin (acacia de Constantinopla): copa en sombrilla
     de 8-10 m, flor rosa en verano, hoja dorada que CAE en otoño
     (animación suave de caída) y ramas desnudas en invierno.
   - Las estaciones salen de la fecha real (obtenerHoraEfectiva) y la
     caída se acelera con la nubosidad real (manolitAireNubosidad).
   - El resto de especies y las sombras quedan EXACTAMENTE como estaban.

   v7, Robustez Overpass + formas por especie:
   - Cooldown exponencial ante errores 429/502/504/CORS para no saturar Overpass.
   - Timeout y área de consulta reducidos.
   - Clasificación por species/genus y sombras realistas por tipo de árbol.

   v5, FIX CRÍTICO de unidades + Sombras Orgánicas Asimétricas
   ============================================================ */

'use strict';

(function () {
  // El botón del mapa puede cargar este script dos veces (precarga en cadena
  // + carga perezosa al pulsar). La segunda ejecución no debe hacer nada.
  if (window.__arbolesGlobalesCargado) return;
  window.__arbolesGlobalesCargado = true;

  const CONFIG = {
    overpassUrls: [
      // 1º: nuestro propio proxy en Cloudflare, same-origin (sin CORS y sin
      // depender del dominio workers.dev). Lleva caché KV de 6 h: si la zona
      // ya se pidió, responde al instante aunque Overpass esté caído.
      // Si el Worker no tiene la ruta, cae a los espejos públicos de abajo.
      // En la vista local abierta como file:// no existe una ruta relativa
      // /arboles; se consulta el mismo proxy público con CORS habilitado.
      window.location.protocol === 'file:' ? 'https://manolitoaire.com/arboles' : '/arboles',
      // Espejos públicos de respaldo en Europa y Taiwán (nada de
      // infraestructura rusa). lz4/z.overpass-api.de son colas alternativas
      // del operador alemán, suelen ir menos saturadas que la principal.
      'https://lz4.overpass-api.de/api/interpreter',
      'https://overpass-api.de/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
      'https://overpass.private.coffee/api/interpreter',
      // OJO: el espejo de Taiwán (overpass.nchc.org.tw) cayó — el dominio ya no
      // resuelve (NXDOMAIN, verificado 2026-11-23). Tampoco overpass.osm.ch:
      // está devolviendo respuestas 200 VACÍAS y corruptas (timestamp_osm_base:"116617"), fuera de la lista.
    ],
    overpassTimeoutS: 15,

    alturaMinimaM: 2,
    alturaEstimadaSinDatoM: 6,
    radioCopaPorDefectoM: 2.2,

    maxArbolesEnPantalla: 1000,
    maxArbolesConSombra: 250,
    loteSombraSize: 20,
    sincroSombraMs: 60 * 1000,
    esperaMoveendMs: 500,
    maxLadoConsultaKm: 2.5,
    cacheCeldasGrados: 0.01,
    esperaMapaMs: 15000,
  };

  /* ---------------- Tipología de árboles (forma + sombra realista) ---------------- */

  const TIPOS_ARBOL = {
    // --- PALMÁCEAS (nov-2026, orden corregido). Antes 'palmera' iba PRIMERA con
    // las keywords genéricas ('phoenix', 'washingtonia', 'palm'…) y se comía a
    // las específicas: TODAS las Phoenix acababan como 'palmera' y un
    // "Pinus canariensis" salía como palmera canaria. Ahora:
    //   1º datilera y canaria (keywords de especie, con el género Phoenix)
    //   2º washingtonia (género Washingtonia)
    //   3º pino (Pinus…, sigue ganando a 'canariensis' por 'pinus')
    //   4º 'palmera' genérica, la última de la familia.
    // Albizia y naranjo NO se tocan: quedan donde estaban.
    palmera_datilera: {
      keywords: ['dactylifera', 'datilera', 'dátil', 'date palm', 'phoenix dactylifera'],
      alturaMediaM: 12,
      radioCopaMedioM: 2.2,
      forma: 'palmera',
      color: '#7a9b4a',
    },
    palmera_canaria: {
      keywords: ['phoenix canariensis', 'palmera canaria', 'canary island date palm'],
      alturaMediaM: 13,
      radioCopaMedioM: 2.6,
      forma: 'palmera',
      color: '#7a9b4a',
    },
    palmera_washingtonia: {
      keywords: ['washingtonia', 'palmera de california', 'abanico'],
      alturaMediaM: 14,
      radioCopaMedioM: 2.4,
      forma: 'palmera',
      color: '#7a9b4a',
    },
    pino: {
      // (nov-2026) SIN 'fir': capturaba "Fi"rmiana" simplex" (1.085 ejemplares
      // del parque de María Luisa salían de PINO). 'abeto' ya cubre Abies;
      // si hiciera falta Pinus fir-…, siempre gana la 'pinus'.
      keywords: ['pinus', 'pino', 'pine', 'cedrus', 'cedro', 'cedar', 'abeto'],
      alturaMediaM: 14,
      radioCopaMedioM: 3.0,
      forma: 'conica',
      color: '#2d5a3d',
    },
    // Palmáceo sin especie reconocible (Phoenix sp, "palmera canaria" abreviada
    // "canariensis"…): va DESPUÉS de pino, así "Pinus canariensis" sigue
    // siendo pino por 'pinus' y no se lo roba la 'canariensis' de la palmera.
    palmera: {
      keywords: ['phoenix', 'palma', 'palm', 'datilera', 'canariensis'],
      alturaMediaM: 10,
      radioCopaMedioM: 2.0,
      forma: 'palmera',
      color: '#7a9b4a',
    },
    encina_roble: {
      keywords: ['quercus', 'encina', 'roble', 'oak', 'alcornoque', 'cork oak', 'quejigo'],
      alturaMediaM: 10,
      radioCopaMedioM: 6.0,
      forma: 'ancha_redondeada',
      color: '#4f7a35',
    },
    olivo: {
      keywords: ['olea', 'olivo', 'olive', 'acebuche'],
      alturaMediaM: 8,
      radioCopaMedioM: 4.0,
      forma: 'ancha_irregular',
      color: '#6b8c42',
    },
    // Naranjo realista (va ANTES que 'citrico' para que los cítricos con
    // nombre de naranjo:naranjo, orange, sinensis, aurantium: usen este
    // modelo; limoneros, mandarinos y pomelos siguen con 'citrico').
    naranjo: {
      keywords: ['naranjo', 'naranja', 'orange', 'aurantium', 'sinensis', 'bitter orange', 'seville orange', 'sweet orange'],
      alturaMediaM: 6.2, // altura de referencia de la malla real low-poly
      radioCopaMedioM: 2.9,
      forma: 'naranjo',
      color: '#4f7a3d', // verde oscuro del follaje de la malla real
    },
    // Albizia julibrissin, acacia de Constantinopla: sombrilla de 8-10 m.
    albizia: {
      keywords: ['albizia', 'julibrissin', 'acacia de constantinopla', 'acacia de persia', 'silk tree', 'árbol de la seda', 'arbol de la seda'],
      alturaMediaM: 9,
      radioCopaMedioM: 5.0, // copa más ancha: la sombrilla real abre casi tanto como alta es
      forma: 'sombrilla',
      color: '#5c9e3f',
    },
    citrico: {
      keywords: ['citrus', 'naranjo', 'limonero', 'orange', 'lemon', 'mandarino', 'pomelo'],
      alturaMediaM: 5,
      radioCopaMedioM: 2.8,
      forma: 'redondeada',
      color: '#5a8a3a',
    },
    platanero: {
      keywords: ['platanus', 'plátano', 'platano', 'plane', 'sicomoro'],
      alturaMediaM: 16,
      radioCopaMedioM: 5.5,
      forma: 'ancha_redondeada',
      color: '#4a8a3f',
    },
    eucalipto: {
      keywords: ['eucalyptus', 'eucalipto', 'gum'],
      alturaMediaM: 18,
      radioCopaMedioM: 3.0,
      forma: 'oval_alargada',
      color: '#3d6b4a',
    },
    olmo: {
      keywords: ['ulmus', 'olmo', 'elm'],
      alturaMediaM: 12,
      radioCopaMedioM: 5.0,
      forma: 'ancha_redondeada',
      color: '#5a8f3d',
    },
    chopo: {
      keywords: ['populus', 'chopo', 'poplar', 'álamo', 'alamo'],
      alturaMediaM: 15,
      radioCopaMedioM: 4.0,
      forma: 'oval_alargada',
      color: '#4f9a45',
    },
    // --- Más especies típicas de calle (sep-2026): para que un árbol con
    // solo name/description ("tipuana", "jacarandá", "laurel"...) salga con
    // su porte real en vez de genérico. Todas usan formas ya existentes.
    tipuana: {
      keywords: ['tipuana', 'tipu '],
      alturaMediaM: 12,
      radioCopaMedioM: 4.2,
      forma: 'ancha_redondeada',
      color: '#5e9b4c',
    },
    jacaranda: {
      keywords: ['jacaranda', 'jacarandá'],
      alturaMediaM: 10,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#5f9e4f',
    },
    morera: {
      keywords: ['morus', 'morera', 'moral', 'mulberry'],
      alturaMediaM: 8,
      radioCopaMedioM: 3.5,
      forma: 'ancha_irregular',
      color: '#4e8f3f',
    },
    ficus: {
      keywords: ['ficus', 'higuera', 'fig tree', 'figuier'],
      alturaMediaM: 8,
      radioCopaMedioM: 4.5,
      forma: 'ancha_redondeada',
      color: '#4d8a3e',
    },
    laurel: {
      // (nov-2026) La definición completa está MÁS ABAJO, junto a las 5
      // especies nuevas: aquí se deja solo la keyword para no duplicar la
      // silueta (antes este laurel salía genérico por no tener preset EZ).
      keywords: ['laurus', 'laurel'],
      alturaMediaM: 8,
      radioCopaMedioM: 3.0,
      forma: 'ancha_redondeada',
      color: '#3f7a38',
    },
    granado: {
      keywords: ['punica', 'granado', 'pomegranate'],
      alturaMediaM: 4,
      radioCopaMedioM: 2.0,
      forma: 'redondeada',
      color: '#5a8f40',
    },
    paraiso: {
      keywords: ['melia', 'paraíso', 'paraiso', 'chinaberry', 'azedarach'],
      alturaMediaM: 10,
      radioCopaMedioM: 3.5,
      forma: 'ancha_irregular',
      color: '#5b9348',
    },
    ginkgo: {
      keywords: ['ginkgo', 'gingko'],
      alturaMediaM: 12,
      radioCopaMedioM: 3.0,
      forma: 'oval_alargada',
      color: '#7cb342',
    },
    // --- 4 especies NUEVAS (nov-2026): las más abundantes del inventario
    // oficial que aún no tenían tipo propio (iban a 'generico' y por eso no
    // salían en EZ). Solo entradas nuevas: no se toca nada existente.
    almez: {
      keywords: ['celtis', 'almez', 'latonero', 'hackberry', 'nettle tree'],
      alturaMediaM: 12,
      radioCopaMedioM: 4.5,
      forma: 'ancha_redondeada',
      color: '#5a9440',
    },
    brachychiton: {
      keywords: ['brachychiton', 'braquiquito', 'belote', 'arbol botella'],
      alturaMediaM: 12,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#679d3e',
    },
    robinia: {
      keywords: ['robinia', 'falsa acacia', 'black locust'],
      alturaMediaM: 12,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#619b46',
    },
    algarrobo: {
      keywords: ['ceratonia', 'algarrobo', 'algarroba', 'carob', 'st john\'s bread'],
      alturaMediaM: 9,
      radioCopaMedioM: 4.5,
      forma: 'ancha_irregular',
      color: '#4e8a38',
    },
    fresno: {
      keywords: ['fraxinus', 'fresno', 'ash tree', 'fraxino'],
      alturaMediaM: 14,
      radioCopaMedioM: 4.0,
      forma: 'oval_alargada',
      color: '#5f9443',
    },
    cipres: {
      keywords: ['cupressus', 'cipres', 'ciprés', 'cypress', 'ciprés mediterráneo'],
      alturaMediaM: 12,
      radioCopaMedioM: 1.8,
      forma: 'conica', // forma YA SOPORTADA por las copas planas/sombras
      color: '#3d6b34',
    },
    sophora: {
      keywords: ['styphnolobium', 'sophora japonica', 'sophora', 'acacia de japón', 'arbol de las pagodas', 'pagoda tree'],
      alturaMediaM: 11,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#639b45',
    },
    // --- 6 especies del parque de María Luisa (nov-2026). Solo entradas
    // nuevas: nada existente cambia.
    gleditsia: {
      keywords: ['gleditsia', 'acacia de tres espinas', 'honey locust', 'triacanthos'],
      alturaMediaM: 11,
      radioCopaMedioM: 4.5,
      forma: 'ancha_redondeada',
      color: '#63a048',
    },
    ligustrum: {
      keywords: ['ligustrum', 'ligustro', 'privet', 'aligustre'],
      alturaMediaM: 7,
      radioCopaMedioM: 3.0,
      forma: 'redondeada',
      color: '#4f8f3a',
    },
    cercis: {
      keywords: ['cercis', 'arbol de judas', 'árbol de judas', 'judas tree', 'redbud', 'siliquastrum'],
      alturaMediaM: 6,
      radioCopaMedioM: 3.5,
      forma: 'ancha_redondeada',
      color: '#5f9a4a',
    },
    magnolia: {
      keywords: ['magnolia', 'magnolio'],
      alturaMediaM: 10,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#3f7a38',
    },
    catalpa: {
      keywords: ['catalpa'],
      alturaMediaM: 10,
      radioCopaMedioM: 5.0,
      forma: 'ancha_redondeada',
      color: '#5d9a44',
    },
    casuarina: {
      keywords: ['casuarina', 'pino australiano', 'beefwood'],
      alturaMediaM: 16,
      radioCopaMedioM: 3.5,
      forma: 'oval_alargada',
      color: '#487a3c',
    },
    laurel: {
      keywords: ['laurus', 'laurel'],
      alturaMediaM: 8,
      radioCopaMedioM: 3.0,
      forma: 'ancha_redondeada',
      color: '#3f7a38',
    },
    // --- 4 especies MÁS (nov-2026): árboles de alineado y de jardín que hasta
    // ahora caían en 'generico' y por eso se quedaban SIN copa 3D aunque el
    // inventario oficial los tenga a miles. Solo entradas nuevas: nada
    // existente cambia de clasificación (sus keywords no chocan con las de
    // arriba y van DESPUÉS de albizia, robinia, sophora y gleditsia).
    // 'laurel' ya existía arriba (solo le cambiamos la silueta, no el tipo).
    lagerstroemia: {
      keywords: ['lagerstroemia', 'arbol de jupiter', 'árbol de júpiter', 'jupiter tree', 'crepe myrtle', 'crape myrtle'],
      alturaMediaM: 6,
      radioCopaMedioM: 2.8,
      forma: 'redondeada',
      color: '#5f9a4a',
    },
    bauhinia: {
      keywords: ['bauhinia', 'pata de vaca', 'orquidea de los pobres', 'orquídea de los pobres', 'orchid tree', 'mountain ebony'],
      alturaMediaM: 8,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#66a04e',
    },
    grevillea: {
      keywords: ['grevillea', 'roble sedoso', 'roble australiano', 'silky oak'],
      alturaMediaM: 13,
      radioCopaMedioM: 3.2,
      forma: 'oval_alargada',
      color: '#4e7a42',
    },
    // --- FIRMIANA SIMPLEX (árbol de las pagodas): 1.085 ejemplares en el
    // inventario oficial y clásico del Parque de María Luisa. Copa ovalada
    // y elevada, tronco derecho y liso, hoja grande de plátano, verde claro.
    // (nov-2026) ANTES del pino a propósito: la keyword 'fir' del pino
    // capturaba "fi"rmiana". Firmiana va ahora en el primer pase y gana.
    firmiana: {
      keywords: ['firmiana', 'arbol de las pagodas', 'árbol de las pagodas', 'parasol chino', 'chinese parasol', 'sterculia platanifolia'],
      alturaMediaM: 11,
      radioCopaMedioM: 2.8,
      forma: 'oval_alargada',
      color: '#7fae52',
    },
    // --- FICUS DE COPA ALTA: microcarpa, benjamina, elastica, retusa...
    // Cientos de ejemplares en el inventario oficial y los árboles más
    // grandes del parque. Va ANTES de 'ficus' (que usa solo la palabra
    // genérica): así "Ficus microcarpa" recibe su copa densa y real y
    // "Ficus sp" sigue clasificándose exactamente igual que siempre.
    ficus_alto: {
      keywords: ['ficus microcarpa', 'ficus benjamina', 'ficus nitida', 'ficus retusa', 'ficus elastica', 'ficus macrophylla', 'ficus rubiginosa', 'ficus lyrata', 'laurel de indias', 'higuera de hoja de laurel', 'benjamin fig', 'weeping fig', 'indian laurel fig'],
      alturaMediaM: 8,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#4f8a3c',
    },
    generico: {
      alturaMediaM: CONFIG.alturaEstimadaSinDatoM,
      radioCopaMedioM: CONFIG.radioCopaPorDefectoM,
      forma: 'redondeada',
      color: '#7fb069',
    },
    // --- 4 GÉNEROS MÁS (nov-2026): los ejemplares del parque de María Luisa
    // que caían en 'generico' (sin tipo, sin copa 3D). Solo entradas nuevas,
    // DESPUÉS de 'generico' a propósito: no cambian la clasificación de
    // ninguna especie existente (sus keywords son únicas) y el bucle de
    // clasificarArbol se queda con la primera que encaje como hasta ahora.
    ailanto: {
      keywords: ['ailanthus', 'ailanto', 'árbol del cielo', 'arbol del cielo', 'tree of heaven', 'altissima'],
      alturaMediaM: 12,
      radioCopaMedioM: 4.0,
      forma: 'oval_alargada',
      color: '#679b48',
    },
    lagunaria: {
      keywords: ['lagunaria', 'patersonii', 'pica pica', 'pica-pica'],
      alturaMediaM: 9,
      radioCopaMedioM: 3.5,
      forma: 'ancha_redondeada',
      color: '#4f7a3d',
      // Solo si no ha encajado nada más específico (ver segunda pasada).
      debil: true,
    },
    taxodio: {
      keywords: ['taxodium', 'taxodio', 'ciprés calvo', 'cipres calvo', 'bald cypress'],
      alturaMediaM: 16,
      radioCopaMedioM: 3.5,
      forma: 'conica',
      color: '#62704a',
    },
    tejo: {
      keywords: ['thuja', 'tuya', 'tejo', 'yew', 'podocarpus', 'podocarpo', 'araucaria'],
      alturaMediaM: 10,
      radioCopaMedioM: 1.8,
      forma: 'conica',
      color: '#3f6038',
      // Segundo pase. OJO: 'araucaria' contiene 'arauca' y podría colarse en
      // descripciones de otras especies; 'tejo' no se parece a nada ya
      // clasificado (ni a 'té', ni a 'plátano'), así que aquí no hay colisión.
      debil: true,
    },
    // --- 3 GÉNEROS MÁS (nov-2026, 2ª ronda María Luisa): los aún sin tipo
    // según el inventario oficial. Keywords únicas, sin choque con las de
    // arriba ('molle' solo existe en Schinus; 'negundo' solo en Acer;
    // 'chorisia'/'speciosa'/'palo borracho' solo en Ceiba).
    // OJO firmiana: la keyword 'fir' del pino capturaba a Firmiana ("fir"miana)
    // porque entra en el 1er pase; por eso firmiana va ANTES en el orden, con
    // keyword FUERTE, y se queda con la primera coincidencia como siempre.
    schinus: {
      keywords: ['schinus', 'molle', 'pimiento', 'falso pimiento', 'pepper tree', 'aguareiro'],
      alturaMediaM: 10,
      radioCopaMedioM: 4.5,
      forma: 'ancha_irregular',
      color: '#6f9a50',
    },
    acer: {
      keywords: ['acer negundo', 'arce negundo', 'negundo', 'box elder', 'arce'],
      alturaMediaM: 9,
      radioCopaMedioM: 3.8,
      forma: 'ancha_redondeada',
      color: '#6ca048',
    },
    chorisia: {
      keywords: ['chorisia', 'ceiba speciosa', 'speciosa', 'palo borracho', 'silk floss', 'kirchneriana'],
      alturaMediaM: 12,
      radioCopaMedioM: 4.0,
      forma: 'ancha_redondeada',
      color: '#5f9e4a',
    },
    // --- 3 GÉNEROS MÁS (nov-2026, 3ª ronda): los siguientes con más ejemplares
    // del inventario oficial que caían en 'generico' (sin copa 3D). Keywords
    // únicas, sin choque con las de arriba.
    // OJO koelreuteria: estaba DENTRO de las keywords de 'sophora' (2.559
    // ejemplares iban a esa copa equivocada). Ahora tiene SU tipo y su copa.
    koelreuteria: {
      keywords: ['koelreuteria', 'paniculata', 'arbol del jabon', 'árbol del jabón', 'soplillo', 'golden rain tree', 'china tree'],
      alturaMediaM: 11,
      radioCopaMedioM: 4.0,
      forma: 'ancha_irregular',
      color: '#6fa04c',
    },
    tamarix: {
      keywords: ['tamarix', 'tamariz', 'tamarisco', 'taray', 'salt cedar', 'tamarisk'],
      alturaMediaM: 8,
      radioCopaMedioM: 3.0,
      forma: 'ancha_irregular',
      color: '#7fa883',
    },
    paulownia: {
      keywords: ['paulownia', 'tomentosa', 'pawlonia', 'princesa', 'empress tree', 'kiri'],
      alturaMediaM: 13,
      radioCopaMedioM: 4.5,
      forma: 'ancha_redondeada',
      color: '#699e46',
    },
  };

  // Expuestas para js/arboles-sevilla.js: el inventario oficial del Ayto.
  // de Sevilla se clasifica y dimensiona con LA MISMA lógica que OSM.
  window.manolitoClasificarArbol = clasificarArbol;
  window.manolitoEstimarDimensionesArbol = estimarDimensionesArbol;

  function clasificarArbol(tags) {
    const texto = [
      tags.species || '',
      tags['species:es'] || '',
      tags['species:en'] || '',
      tags.genus || '',
      tags.taxon || '',
      tags.name || '',
      tags['leaf_type'] || '',
      // Más sitios donde la gente apunta el árbol sin usar species/genus
      // (sep-2026): descripciones, nombres locales y variantes regionales.
      tags.description || '',
      tags['description:es'] || '',
      tags['name:es'] || '',
      tags.alt_name || '',
      tags.loc_name || '',
      tags['taxon:es'] || '',
      tags['species:ca'] || '',
      tags['species:gl'] || '',
      tags['species:eu'] || '',
      // Etiquetas Wikipedia de OSM (p. ej. species:wikipedia="en:Citrus ×
      // sinensis" o genus:wikipedia="es:Citrus"): contienen el nombre de la
      // especie/género y así el árbol se reconoce aunque falte "species".
      (tags['species:wikipedia'] || '').replace(/^[a-z-]+:/i, ''),
      (tags['genus:wikipedia'] || '').replace(/^[a-z-]+:/i, ''),
      (tags.wikipedia || '').replace(/^[a-z-]+:/i, ''),
      (tags['wikipedia:species'] || '').replace(/^[a-z-]+:/i, ''),
      (tags['wikipedia:genus'] || '').replace(/^[a-z-]+:/i, ''),
    ].join(' ').toLowerCase();

    // DOS PASES (nov-2026): primero las especies con keywords fuertes (las de
    // siempre, en el mismo orden) y, solo si ninguna encaja, las nuevas con
    // keywords cortas o ambíguas marcadas 'debil'. Así una descripción como
    // "Platanus, pica pica en la corteza" sigue siendo plátano y el ajo/tejo
    // no se roba ejemplares de otros árboles. Si no hay coincidencia, se
    // devuelve 'generico' exactamente como antes.
    function buscarPorKeyword(texto, debiles) {
      for (const [tipo, info] of Object.entries(TIPOS_ARBOL)) {
        if (tipo === 'generico') continue;
        if (!!info.debil !== debiles) continue;
        for (const kw of info.keywords) {
          if (texto.includes(kw.toLowerCase())) return { tipo, ...info };
        }
      }
      return null;
    }

    return buscarPorKeyword(texto, false) || buscarPorKeyword(texto, true) ||
      { tipo: 'generico', ...TIPOS_ARBOL.generico };
  }

  function estimarDimensionesArbol(tags, clasificacion) {
    let altura = leerNumero(tags, ['height', 'maxheight']);
    let diametroCopa = leerNumero(tags, ['diameter_crown', 'crown_diameter']);

    if (altura == null) {
      const circ = leerNumero(tags, ['circumference', 'circumference_dbh', 'dbh']);
      if (circ) {
        // Altura aproximada a partir del diámetro a la altura del pecho
        const factor = clasificacion.forma === 'conica' ? 2.8 : clasificacion.forma === 'palmera' ? 5.0 : 2.0;
        altura = Math.max(3, (circ / Math.PI) * factor);
      } else {
        altura = clasificacion.alturaMediaM;
      }
    }

    // Tope sanitario GLOBAL (nov-2026): el inventario oficial trae alturas
    // imposibles (46 ejemplares por encima de 35 m: un Brachychiton de 810 m,
    // naranjos de 666 m...) y OSM a veces trae la altura en cm (height=1800).
    // Un capatope evita torres-árbol gigantes en cualquier ciudad.
    altura = Math.min(altura, 40);

    if (diametroCopa == null) {
      const circ = leerNumero(tags, ['circumference', 'circumference_dbh', 'dbh']);
      if (circ) {
        diametroCopa = circ / Math.PI;
      } else {
        const proporcion = {
          palmera: 0.22,
          conica: 0.30,
          oval_alargada: 0.32,
          ancha_redondeada: 0.75,
          ancha_irregular: 0.65,
          redondeada: 0.55,
          naranjo: 0.62,   // copa globosa y densa (malla real)
          sombrilla: 0.95, // la albizia abre la copa casi como su altura
        }[clasificacion.forma] || 0.5;
        diametroCopa = altura * proporcion;
      }
    }

    // Palmera: copa siempre pequeña y alta
    if (clasificacion.forma === 'palmera') {
      diametroCopa = Math.min(diametroCopa, 3.5);
      altura = Math.max(altura, 6);
    }

    const radioCopaM = Math.max(0.6, diametroCopa / 2);
    return { altura, radioCopaM };
  }

  function leerNumero(tags, claves) {
    for (const clave of claves) {
      const v = tags?.[clave];
      if (v == null || v === '') continue;
      const n = parseFloat(String(v).replace(',', '.'));
      if (!Number.isNaN(n) && n > 0) return n;
    }
    return null;
  }

  /* --------- Estaciones reales + fenología por especie (v8, ADITIVO) ---------
     Solo afecta al naranjo y a la albizia: para el resto de árboles
     fenologiaArbol devuelve null y todo sigue exactamente como antes. */

  // Estación del hemisferio norte a partir de la fecha EFECTIVA de la app
  // (la misma que mueve las sombras: respeta el simulador horario).
  // Progreso 0..1 dentro de la estación actual (0 = recién empezada,
  // 1 = a punto de cambiar). Usado para que la caída de hoja de la
  // albizia sea gradual, no un salto brusco al cruzar de estación.
  // OJO: enero-marzo pertenece al invierno que empezó el 21 de diciembre
  // DEL AÑO ANTERIOR, sin esa primera entrada la función devolvía 0
  // (mentira: un 15 de enero ya lleva ~27% del invierno recorrido).
  function progresoEstacion(fecha) {
    const anio = fecha.getFullYear();
    const inicios = [
      new Date(anio - 1, 11, 21), // invierno del año pasado (cubre ene-mar)
      new Date(anio, 2, 20),      // primavera
      new Date(anio, 5, 21),      // verano
      new Date(anio, 8, 23),      // otoño
      new Date(anio, 11, 21),     // invierno
    ];
    const ms = fecha.getTime();
    for (let i = inicios.length - 1; i >= 0; i--) {
      if (ms >= inicios[i].getTime()) {
        const fin = i === inicios.length - 1
          ? new Date(anio + 1, 2, 20).getTime()
          : inicios[i + 1].getTime();
        return Math.max(0, Math.min(1, (ms - inicios[i].getTime()) / (fin - inicios[i].getTime())));
      }
    }
    return 0; // inalcanzable: el invierno del año pasado siempre es <= hoy
  }

  function obtenerEstacion(fecha) {
    const mes = fecha.getMonth(); // 0 = enero
    const dia = fecha.getDate();
    // Estaciones ASTRONÓMICAS de España (hemisferio norte): el verano dura
    // hasta el 22-23 de septiembre, NO acaba el 31 de agosto. Antes todo
    // septiembre se trataba como otoño y la albizia salía marrón y
    // perdiendo hoja en pleno verano (bug corregido sep-2026).
    if ((mes === 2 && dia >= 20) || mes === 3 || mes === 4 || (mes === 5 && dia < 21)) return 'primavera';
    if ((mes === 5 && dia >= 21) || mes === 6 || mes === 7 || (mes === 8 && dia < 23)) return 'verano';
    if ((mes === 8 && dia >= 23) || mes === 9 || mes === 10 || (mes === 11 && dia < 21)) return 'otono';
    return 'invierno';
  }

  // Nubosidad real (0 despejado .. 1 cubierto) que ya calcula la app vía
  // /clima; con temporal los pétalos y las hojas caen antes.
  function obtenerNubosidadArboles() {
    try {
      if (typeof window.manolitAireNubosidad === 'function') {
        const n = window.manolitAireNubosidad();
        if (typeof n === 'number' && !isNaN(n)) return Math.min(1, Math.max(0, n));
      }
    } catch (e) { /* cielo despejado */ }
    return 0;
  }

  // Qué se ve en cada especie según la estación:
  // - densidadHoja: 1 copa llena .. 0 desnudo (escala copa y sombra).
  // - colorHoja:    sustituye al verde base (null = color de siempre).
  // - conFruto:     naranjas visibles colgando de la copa.
  // - conFlor:      azahar (blanco) en el naranjo, pompones rosas en la albizia.
  // - cayendo:      hojas/pétalos cayendo (animación suave en otoño).
  function fenologiaArbol(tipo, estacion, progreso) {
    // Naranjo: PERENNE. Azahar en primavera (marzo-mayo, el patio sevillano
    // huele a azahar); naranjas de otoño a finales de invierno.
    if (tipo === 'naranjo') {
      return {
        densidadHoja: 1,
        colorHoja: null,
        // Naranjas VISIBLES todo el año (sep-2026): en
        // Sevilla el naranjo amargo guarda fruto colgando casi siempre.
        conFruto: estacion !== 'primavera',
        // En verano además cuelgan las naranjas VERDES pequeñas de la
        // cosecha nueva, mezcladas con las maduras que aún quedan.
        frutoVerde: estacion === 'verano',
        conFlor: estacion === 'primavera',
        cayendo: false,
      };
    }
    // Albizia (acacia de Constantinopla): CADUCA. Brotación en primavera,
    // flor rosa en verano, hoja dorada que cae en otoño, desnuda en invierno.
    if (tipo === 'albizia') {
      if (estacion === 'primavera') return { densidadHoja: 0.75, colorHoja: '#7fc54f', conFruto: false, conFlor: false, cayendo: false };
      if (estacion === 'verano') return { densidadHoja: 1, colorHoja: null, conFruto: false, conFlor: true, cayendo: false };
      if (estacion === 'otono') {
        // Caída GRADUAL a lo largo del otoño: empieza casi llena (0.85)
        // y termina casi pelada (0.10), en vez de saltar de golpe.
        const p = typeof progreso === 'number' ? progreso : 0.5;
        const densidad = 0.85 - 0.75 * p;
        return { densidadHoja: densidad, colorHoja: '#c9862f', conFruto: false, conFlor: false, cayendo: true };
      }
      // Invierno: NO queda a 0, se deja un residuo (0.12) que representa
      // la masa de ramas desnudas, para que el árbol siga siendo visible
      // y no un palo casi invisible.
      return { densidadHoja: 0.12, colorHoja: '#8a6d4b', conFruto: false, conFlor: false, cayendo: false };
    }
    return null;
  }

  /* --------- Sombra arbórea procedural, compacta y determinista ---------
     La copa NO se proyecta como un trapecio desde el suelo hasta la punta.
     Se modela como un elipsoide vertical: su proyección paralela en el suelo
     es una elipse cuyo semieje solar es sqrt(r² + (semialtura·cot(sol))²).
     Así, con cenit queda una copa redonda y con sol bajo se alarga solo la
     copa, mientras el tronco conserva una sombra fina e independiente.
     La MISMA envolvente exterior alimenta el mapa y el Dijkstra térmico. */
  const MAX_COT_SOMBRA_ARBOL = 8; // acotación automática con sol rasante

  // Hash entero estable de lat/lon. Cuantizar a 1e-6 evita diferencias de
  // coma flotante entre recargas y basta para distinguir árboles vecinos.
  function hashSombraCoords(lon, lat, sal) {
    const texto = `${Number(lon).toFixed(6)}|${Number(lat).toFixed(6)}|${sal}`;
    let h = 2166136261;
    for (let i = 0; i < texto.length; i++) h = Math.imul(h ^ texto.charCodeAt(i), 16777619);
    h ^= h >>> 16;
    h = Math.imul(h, 0x7feb352d);
    h ^= h >>> 15;
    h = Math.imul(h, 0x846ca68b);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  function perfilSombraArbol(arbol) {
    if (arbol.__perfilSombra) return arbol.__perfilSombra;
    const [lon, lat] = arbol.punto.geometry.coordinates;
    const r = (sal) => hashSombraCoords(lon, lat, sal);
    const forma = arbol.forma || 'redondeada';
    let densidadBase = {
      palmera: 0.50,
      conica: 0.72,
      oval_alargada: 0.78,
      ancha_redondeada: 0.88,
      ancha_irregular: 0.82,
      redondeada: 0.84,
      naranjo: 0.94,
      sombrilla: 0.78,
    }[forma] || 0.82;

    // leaf_type aporta permeabilidad real cuando OSM la incluye. La especie
    // ya está representada por `forma`; el hash solo introduce matiz local.
    const tipoHoja = String(arbol.leafType || '').toLowerCase();
    const cicloHoja = String(arbol.leafCycle || '').toLowerCase();
    if (/broad|ancha|caduca/.test(tipoHoja)) densidadBase += 0.05;
    else if (/needle|acicular|conifer/.test(tipoHoja)) densidadBase -= 0.08;
    if (/evergreen|perenne/.test(cicloHoja)) densidadBase += 0.03;

    const perfil = {
      id: `${Number(lon).toFixed(6)},${Number(lat).toFixed(6)}`,
      // Un diameter_crown medido manda. Solo las copas estimadas varían.
      radioFactor: arbol.diametroCopaMedido ? 1 : 0.90 + 0.20 * r(11),
      anchoFactor: 0.94 + 0.12 * r(23),
      densidad: Math.max(0.34, Math.min(0.98, densidadBase + (r(37) - 0.5) * 0.12)),
      faseLobulos: r(41) * Math.PI * 2,
      faseDetalle: r(53) * Math.PI * 2,
      lobulos: 3 + Math.floor(r(67) * 3),
      escalaNucleo: 0.52 + 0.08 * r(79),
    };
    // Caché interna no enumerable: no ensucia los objetos que consumen los
    // módulos 3D, el inventario oficial o las rutas.
    try { Object.defineProperty(arbol, '__perfilSombra', { value: perfil, enumerable: false }); } catch (e) { /* sin caché */ }
    return perfil;
  }

  // Centro, radios y dirección se expresan siempre en metros hasta el último
  // paso, donde Turf los convierte a lon/lat con su proyección geográfica.
  function crearElipseSombra(centro, radioSolarM, radioTransversalM, bearingSombra, forma, perfil, lon, lat, escala) {
    const pasos = forma === 'palmera' ? 28 : forma === 'tronco' ? 12 : 24;
    const factorEscala = escala == null ? 1 : escala;
    const coords = [];
    const amplitud = {
      ancha_irregular: 0.15,
      sombrilla: 0.13,
      ancha_redondeada: 0.10,
      naranjo: 0.075,
      conica: 0.055,
      oval_alargada: 0.07,
      redondeada: 0.09,
    }[forma] || 0.09;

    for (let i = 0; i < pasos; i++) {
      const a = (i / pasos) * Math.PI * 2;
      let irregularidad = 1;
      if (forma === 'palmera') {
        // Siete frondes suaves, no una estrella de picos duros. La corona
        // mantiene huecos entre palmas y una fase distinta por ejemplar.
        const palma = (Math.cos(7 * a + perfil.faseLobulos) + 1) * 0.5;
        irregularidad = (0.60 + 0.72 * palma * palma)
          * (0.97 + 0.05 * Math.sin(2 * a + perfil.faseDetalle));
      } else if (forma !== 'tronco') {
        // Lóbulos continuos y redondeados. No hay ruido independiente por
        // vértice: la silueta es orgánica sin parecer un polígono roto.
        irregularidad = 1
          + amplitud * Math.sin(perfil.lobulos * a + perfil.faseLobulos)
          + amplitud * 0.42 * Math.sin((perfil.lobulos + 2) * a + perfil.faseDetalle);
      }
      const u = Math.cos(a) * radioSolarM * irregularidad * factorEscala;
      const v = Math.sin(a) * radioTransversalM * irregularidad * factorEscala;
      const distanciaKm = Math.max(0.000001, Math.hypot(u, v) / 1000);
      const angulo = (bearingSombra + Math.atan2(v, u) * 180 / Math.PI + 360) % 360;
      coords.push(turf.transformTranslate(centro, distanciaKm, angulo, { units: 'kilometers' }).geometry.coordinates);
    }
    coords.push(coords[0]);
    return turf.polygon([coords]);
  }

  function unirCopaYTroncoSombra(copa, tronco) {
    try {
      const r = turf.union(turf.featureCollection([copa, tronco]));
      if (r) return r;
    } catch (e) { /* probamos la firma clásica */ }
    try {
      const r = turf.union(copa, tronco);
      if (r) return r;
    } catch (e) { /* MultiPolygon conserva ambas partes para las rutas */ }
    // Nunca devolver solo la copa: la sombra fina de una palmera también
    // debe seguir intersectando los tramos peatonales.
    return turf.multiPolygon([copa.geometry.coordinates, tronco.geometry.coordinates]);
  }

  function calcularSombraArbolOrganica(arbol, distanciaKm, bearingSombra, altitudSol) {
    const perfil = perfilSombraArbol(arbol);
    const [lon, lat] = arbol.punto.geometry.coordinates;
    const forma = arbol.forma || 'redondeada';
    const altura = Math.max(0.5, Number(arbol.altura) || CONFIG.alturaEstimadaSinDatoM);
    const cotReal = Number.isFinite(altitudSol) && altitudSol > 0
      ? 1 / Math.tan(altitudSol)
      : (Math.max(0, distanciaKm) * 1000) / altura;
    // Bajo 7,1° se evita una cola prácticamente infinita. Es un límite
    // geométrico, no visual: Turf y Dijkstra reciben exactamente este mismo.
    const cot = Math.min(MAX_COT_SOMBRA_ARBOL, Math.max(0, Number.isFinite(cotReal) ? cotReal : MAX_COT_SOMBRA_ARBOL));

    const fechaSombra = obtenerHoraEfectiva();
    const feno = fenologiaArbol(arbol.tipo, obtenerEstacion(fechaSombra), progresoEstacion(fechaSombra));
    const factorRadioHoja = feno ? (0.25 + 0.75 * feno.densidadHoja) : 1;
    const factorDensidadHoja = feno ? (0.35 + 0.65 * feno.densidadHoja) : 1;
    const densidad = Math.max(0.08, Math.min(0.98, perfil.densidad * factorDensidadHoja));

    const factorBaseCopa = {
      palmera: 0.80,
      conica: 0.45,
      oval_alargada: 0.50,
      ancha_redondeada: 0.30,
      ancha_irregular: 0.32,
      naranjo: 0.49,
      sombrilla: 0.38,
      redondeada: 0.35,
    }[forma] || 0.35;
    const baseCopaM = altura * factorBaseCopa;
    const alturaCopaM = Math.max(0.4, altura - baseCopaM);
    const alturaCentroCopaM = baseCopaM + alturaCopaM * 0.5;
    const radioBaseM = Math.max(0.2, (Number(arbol.radioCopaM) || CONFIG.radioCopaPorDefectoM) * perfil.radioFactor * factorRadioHoja);
    const radioCopaM = radioBaseM * (forma === 'palmera' ? 0.90 : 1);
    const radioTransversalM = radioCopaM * perfil.anchoFactor;
    // Proyección exacta de la envolvente elipsoidal de la copa. A cenit,
    // cot=0 y el eje solar coincide con el radio de copa (nada de franja).
    const radioSolarM = Math.hypot(radioCopaM, alturaCopaM * 0.5 * cot);
    const centroCopa = turf.transformTranslate(
      arbol.punto,
      Math.max(0.000001, alturaCentroCopaM * cot / 1000),
      bearingSombra,
      { units: 'kilometers' }
    );
    const copaExterior = crearElipseSombra(centroCopa, radioSolarM, radioTransversalM, bearingSombra, forma, perfil, lon, lat, 1);
    const nucleo = crearElipseSombra(centroCopa, radioSolarM, radioTransversalM, bearingSombra, forma, perfil, lon, lat, perfil.escalaNucleo);

    // El tronco llega hasta la base de la copa, no hasta la punta. Su sombra
    // es fina, redondeada y queda absorbida por la copa cuando hay sol alto.
    const radioTroncoM = Math.max(0.10, Math.min(0.34, (Number(arbol.radioCopaM) || CONFIG.radioCopaPorDefectoM) * (forma === 'palmera' ? 0.09 : 0.08)));
    const largoTroncoM = baseCopaM * cot;
    const centroTronco = largoTroncoM > 0.01
      ? turf.transformTranslate(arbol.punto, largoTroncoM / 2000, bearingSombra, { units: 'kilometers' })
      : arbol.punto;
    const tronco = crearElipseSombra(
      centroTronco,
      largoTroncoM * 0.5 + radioTroncoM,
      radioTroncoM,
      bearingSombra,
      'tronco',
      perfil,
      lon,
      lat,
      1
    );

    const efectiva = unirCopaYTroncoSombra(copaExterior, tronco);
    const props = {
      sombraId: perfil.id,
      densidadSombra: Math.round(densidad * 1000) / 1000,
      forma,
      tipoSombra: 'arbol',
    };
    efectiva.properties = Object.assign({}, efectiva.properties, props);
    nucleo.properties = Object.assign({}, nucleo.properties, props);
    return { efectiva, nucleo };
  }

  function cederAlNavegador() {
    return new Promise((resolve) => {
      if ('requestIdleCallback' in window) requestIdleCallback(() => resolve(), { timeout: 120 });
      else setTimeout(resolve, 0);
    });
  }

  function esperarMapa() {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      (function intento() {
        if (window.manolitAireMap) return resolve(window.manolitAireMap);
        if (Date.now() - t0 > CONFIG.esperaMapaMs) {
          return reject(new Error('No se ha encontrado window.manolitAireMap. Añade "window.manolitAireMap = map;" justo después de crear el mapa en manolit-aire.js'));
        }
        setTimeout(intento, 200);
      })();
    });
  }

  esperarMapa().then(iniciar).catch((e) => console.debug('[arboles-globales]', e.message));

  function obtenerHoraEfectiva() {
    if (typeof window.manolitAireHoraEfectiva === 'function') {
      try {
        const h = window.manolitAireHoraEfectiva();
        if (h instanceof Date && !isNaN(h)) return h;
      } catch (e) { /* seguimos con el respaldo */ }
    }
    return new Date();
  }

  function obtenerCentroSolar(map) {
    if (typeof window.manolitAireCentroSol === 'function') {
      try {
        const c = window.manolitAireCentroSol();
        if (c && typeof c.lat === 'number' && typeof c.lon === 'number') return c;
      } catch (e) { /* seguimos con el respaldo */ }
    }
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng != null ? c.lng : c.lon };
  }

  function sombrasActivadasEnPanel() {
    const t = document.getElementById('rsToggleSombras');
    return !t || t.checked;
  }

  async function iniciar(map) {

    function primeraCapaEdificiosOSuelo() {
      const capas = map.getStyle().layers || [];
      const edificios = capas.find((l) => l.type === 'fill-extrusion' && /building/i.test(l.id));
      return edificios ? edificios.id : undefined;
    }

    // Garantiza (también tras cada recarga de estilo) que la capa plana de
    // sombra de los árboles queda SIEMPRE por debajo de la extrusión 3D de
    // los edificios: así el edificio tapa físicamente cualquier fragmento
    // de sombra que intente colarse en su base.
    function asegurarOrdenCapas() {
      try {
        const idEdificios = primeraCapaEdificiosOSuelo();
        if (!idEdificios) return;
        if (map.getLayer('capa-sombra-arboles-globales')) {
          map.moveLayer('capa-sombra-arboles-globales', idEdificios);
        }
        if (map.getLayer('capa-sombra-arboles-globales-borde')) {
          map.moveLayer('capa-sombra-arboles-globales-borde', idEdificios);
        }
        if (map.getLayer('capa-sombra-arboles-globales-nucleo')) {
          map.moveLayer('capa-sombra-arboles-globales-nucleo', idEdificios);
        }
      } catch (e) { /* el estilo aún no está listo; se reintentará */ }
    }
    map.on('styledata', asegurarOrdenCapas);

    function asegurarCapas() {
      if (!map.getSource('arboles-globales-sombra')) {
        map.addSource('arboles-globales-sombra', { type: 'geojson', data: turf.featureCollection([]) });
      }
      if (!map.getSource('arboles-globales-sombra-nucleo')) {
        map.addSource('arboles-globales-sombra-nucleo', { type: 'geojson', data: turf.featureCollection([]) });
      }
      const densidadSombra = ['coalesce', ['get', 'densidadSombra'], 0.82];
      const colorSombra = ['coalesce', ['get', 'sqi_color'], '#0b1220'];
      if (!map.getLayer('capa-sombra-arboles-globales')) {
        map.addLayer({
          id: 'capa-sombra-arboles-globales',
          type: 'fill',
          source: 'arboles-globales-sombra',
          paint: {
            'fill-color': colorSombra,
            // Envoltura exterior tenue. El núcleo añade densidad en el centro.
            'fill-opacity': ['*', densidadSombra, 0.17],
          },
        }, primeraCapaEdificiosOSuelo());
      }
      if (!map.getLayer('capa-sombra-arboles-globales-borde')) {
        map.addLayer({
          id: 'capa-sombra-arboles-globales-borde',
          type: 'line',
          source: 'arboles-globales-sombra',
          paint: {
            'line-color': colorSombra,
            'line-opacity': ['*', densidadSombra, 0.10],
            'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.8, 16, 1.8, 20, 3.0],
            // Desenfoque WebGL nativo de MapLibre: bordes suaves sin buffers
            // Turf, texturas nuevas ni trabajo por frame.
            'line-blur': ['interpolate', ['linear'], ['zoom'], 12, 0.8, 16, 1.8, 20, 2.8],
          },
        }, primeraCapaEdificiosOSuelo());
      }
      if (!map.getLayer('capa-sombra-arboles-globales-nucleo')) {
        map.addLayer({
          id: 'capa-sombra-arboles-globales-nucleo',
          type: 'fill',
          source: 'arboles-globales-sombra-nucleo',
          paint: {
            'fill-color': colorSombra,
            'fill-opacity': ['*', densidadSombra, 0.14],
            'fill-color-transition': { duration: 300, delay: 0 },
          },
        }, primeraCapaEdificiosOSuelo());
      }
      asegurarOrdenCapas();
      if (!map.getSource('arboles-globales-copas')) {
        map.addSource('arboles-globales-copas', { type: 'geojson', data: turf.featureCollection([]) });
      }
      if (!map.getLayer('capa-arboles-globales-3d')) {
        map.addLayer({
          id: 'capa-arboles-globales-3d',
          type: 'fill-extrusion',
          source: 'arboles-globales-copas',
          paint: {
            'fill-extrusion-color': [
              'case',
              // Tronco: el naranjo lleva el marrón oscuro de su malla real;
              // el resto, el marrón de siempre.
              ['==', ['get', 'tipo'], 'tronco'], ['coalesce', ['get', 'colorTronco'], '#8b5a2b'],
              // Frutos y flores (naranjas, azahar, pompones de albizia) y
              // hojas cayendo: cada punto lleva su propio color.
              ['==', ['get', 'tipo'], 'fruto'], ['coalesce', ['get', 'color'], '#E8792A'],
              ['==', ['get', 'tipo'], 'flor'], ['coalesce', ['get', 'color'], '#FFF6E0'],
              ['==', ['get', 'tipo'], 'hoja_cayendo'], ['coalesce', ['get', 'color'], '#c9862f'],
              ['==', ['get', 'tipo'], 'copa'], [
                'case',
                ['has', 'color'], ['get', 'color'],
                [
                  'interpolate', ['linear'], ['coalesce', ['get', 'altura'], 5],
                  3, '#7fb069',
                  8, '#4f8a3d',
                  15, '#2f5d2a',
                ]
              ],
              '#7fb069'
            ],
            'fill-extrusion-base': ['coalesce', ['get', 'baseM'], 0],
            'fill-extrusion-height': ['coalesce', ['get', 'alturaTotalM'], 0],
            'fill-extrusion-opacity': 0.92,
          },
        });
      }
    }

    // El SQI actualiza las propiedades de la fuente efectiva. Se copian solo
    // esos metadatos al núcleo visual (nunca su geometría) para que toda la
    // copa comparta el mismo tinte sin duplicar cálculos meteorológicos.
    let temporizadorTinteNucleos = null;
    function sincronizarTinteNucleos() {
      temporizadorTinteNucleos = null;
      try {
        const base = map.getSource('arboles-globales-sombra');
        const destino = map.getSource('arboles-globales-sombra-nucleo');
        if (!base || !destino) return;
        const datosBase = base._data || (base.serialize && base.serialize().data);
        const datosDestino = destino._data || (destino.serialize && destino.serialize().data);
        const sombras = datosBase && datosBase.features || [];
        const nucleos = datosDestino && datosDestino.features || [];
        if (!sombras.length || !nucleos.length) return;
        const porId = new Map();
        for (const f of sombras) {
          if (f.properties && f.properties.sombraId) porId.set(f.properties.sombraId, f.properties);
        }
        const claves = ['sqi_color', 'sqi', 'sqi_hora', 'sqi_f', 'sqi_k', 'sqi_svf'];
        let cambiado = false;
        const copias = nucleos.map((f) => {
          const id = f.properties && f.properties.sombraId;
          const origen = id && porId.get(id);
          if (!origen) return f;
          const props = Object.assign({}, f.properties);
          for (const clave of claves) {
            const anterior = props[clave];
            if (origen[clave] == null) delete props[clave];
            else props[clave] = origen[clave];
            if (!Object.is(anterior, props[clave])) cambiado = true;
          }
          return cambiado ? { type: 'Feature', geometry: f.geometry, properties: props } : f;
        });
        if (cambiado) destino.setData(turf.featureCollection(copias));
      } catch (e) { /* el tinte es decorativo y nunca detiene las sombras */ }
    }
    map.on('sourcedata', (e) => {
      if (!e || e.sourceId !== 'arboles-globales-sombra' || document.hidden) return;
      clearTimeout(temporizadorTinteNucleos);
      temporizadorTinteNucleos = setTimeout(sincronizarTinteNucleos, 120);
    });
    window.addEventListener('pagehide', () => clearTimeout(temporizadorTinteNucleos), { once: true });

    if (map.loaded() || map.isStyleLoaded()) {
      asegurarCapas();
    } else {
      map.once('load', asegurarCapas);
      map.once('style.load', asegurarCapas);
    }
    // Al cambiar la base MapLibre sustituye el estilo entero y elimina las
    // capas personalizadas. Restaurarlas y volver a cargar la zona mantiene
    // los árboles visibles tras cambiar de mapa base.
    map.on('style.load', async () => {
      try {
        asegurarCapas();
        await cargarArbolesDeLaVista();
        recalcularSombrasArboles();
      } catch (e) {
        console.debug('[arboles-globales] No se pudieron restaurar las capas tras recargar el estilo:', e.message);
      }
    });

    let capaVisible = true;
    let overpassBackoffHasta = 0;
    let overpassErroresSeguidos = 0;

    // El botón ya lo crea SIEMPRE shadows-route.js (fijo en el mapa); aquí
    // solo lo "adoptamos": le ponemos el texto traducido y la lógica.
    function inyectarToggle() {
      const btn = document.getElementById('rsBtnArboles');
      if (!btn || btn.dataset.listo === '1') return false;
      btn.dataset.listo = '1';
      delete btn.dataset.cargando;
      btn.textContent = (typeof window.getMessages === 'function' ? (window.getMessages().treesBtn || 'Árboles') : 'Árboles');
      btn.classList.add('rs-activo');
      btn.setAttribute('aria-pressed', 'true');
      const textoBoton = () => (typeof window.getMessages === 'function' ? (window.getMessages().treesBtn || 'Árboles') : 'Árboles');
      btn.addEventListener('click', async () => {
        capaVisible = !capaVisible;
        btn.classList.toggle('rs-activo', capaVisible);
        btn.setAttribute('aria-pressed', capaVisible ? 'true' : 'false');
        [
          'capa-arboles-globales-3d',
          'capa-sombra-arboles-globales',
          'capa-sombra-arboles-globales-borde',
          'capa-sombra-arboles-globales-nucleo',
        ].forEach((id) => {
          if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', capaVisible ? 'visible' : 'none');
        });
        if (capaVisible) {
          // Feedback de carga: la consulta a Overpass puede tardar unos
          // segundos; sin aviso parece que el botón "no hace nada".
          const mensajes = typeof window.getMessages === 'function' ? window.getMessages() : {};
          btn.textContent = mensajes.treesLoading || 'Cargando árboles…';
          try {
            await cargarArbolesDeLaVista();
            recalcularSombrasArboles();
          } finally {
            btn.textContent = textoBoton();
          }
        }
      });
      return true;
    }
    // Retraducir el botón al cambiar el idioma (evento de i18n.js)
    document.addEventListener('langChanged', () => {
      const b = document.getElementById('rsBtnArboles');
      if (b && typeof window.getMessages === 'function') b.textContent = window.getMessages().treesBtn || 'Árboles';
    });
    // Reintenta hasta que el botón fijo exista (antes, si el panel no estaba
    // en ese momento, el botón no aparecía jamás).
    (function intentarToggle(n) {
      if (inyectarToggle()) return;
      if (n > 0) setTimeout(() => intentarToggle(n - 1), 400);
    })(50);

    let arbolesGrandes = [];
    // Rejilla espacial para el anti-duplicado OSM. Antes se hacía un
    // .some() contra TODOS los árboles acumulados por cada elemento nuevo:
    // O(n²). Tras visitar una zona con miles de árboles (p. ej. Sevilla),
    // irse a otra ciudad bloqueaba el hilo principal decenas de segundos
    // (Chrome proponía cerrar la página). Con la rejilla cada consulta es
    // O(1) sobre las 9 celdas vecinas (~85 m de lado, cubre el radio de
    // dedup de 8 m con margen).
    const CELDA_OSM = 0.001;
    let rejillaOsm = new Map();
    const claveCeldaOsm = (lon, lat) => Math.floor(lat / CELDA_OSM) + ',' + Math.floor(lon / CELDA_OSM);
    function indexarArbolOsm(a) {
      const [lon, lat] = a.punto.geometry.coordinates;
      const k = claveCeldaOsm(lon, lat);
      if (!rejillaOsm.has(k)) rejillaOsm.set(k, []);
      rejillaOsm.get(k).push(a);
    }
    function reconstruirRejillaOsm() {
      rejillaOsm = new Map();
      for (const a of arbolesGrandes) indexarArbolOsm(a);
    }
    function hayDuplicadoOsmCerca(lon, lat, radioPara) {
      const cosLat = Math.cos(lat * Math.PI / 180);
      const cy = Math.floor(lat / CELDA_OSM), cx = Math.floor(lon / CELDA_OSM);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const grupo = rejillaOsm.get((cy + dy) + ',' + (cx + dx));
          if (!grupo) continue;
          for (const previo of grupo) {
            const radioMinimo = radioPara(previo);
            const [lonPrevio, latPrevio] = previo.punto.geometry.coordinates;
            const dxc = (lonPrevio - lon) * cosLat * 111320;
            const dyc = (latPrevio - lat) * 110540;
            if (dxc * dxc + dyc * dyc < radioMinimo * radioMinimo) return true;
          }
        }
      }
      return false;
    }
    const celdasConsultadas = new Set();
    let consultaEnCurso = false;

    // Modo "árboles frescos" (sep-2026): si la URL trae ?arboles=frescos, la
    // PRIMERA consulta de esta carga de página ignora la caché de celdas de
    // la sesión y avisa al proxy (cabecera X-Arboles-Fresca) para que pida
    // los datos recién publicados en OpenStreetMap. Sirve para ver al momento
    // un árbol que acabas de plantar en OSM (OSM tarda 1-2 min en replicarse
    // a los espejos Overpass: si no sale a la primera, espera un par de
    // minutos y recarga otra vez con el mismo parámetro).
    let frescosPendiente = false;
    try {
      frescosPendiente = new URLSearchParams(window.location.search).get('arboles') === 'frescos';
    } catch (e) { /* sin URLSearchParams: modo normal */ }

    function celdasDeVista(bounds) {
      const paso = CONFIG.cacheCeldasGrados;
      const celdas = [];
      const minLat = Math.floor(bounds.getSouth() / paso) * paso;
      const maxLat = Math.ceil(bounds.getNorth() / paso) * paso;
      const minLon = Math.floor(bounds.getWest() / paso) * paso;
      const maxLon = Math.ceil(bounds.getEast() / paso) * paso;
      for (let lat = minLat; lat < maxLat; lat += paso) {
        for (let lon = minLon; lon < maxLon; lon += paso) {
          celdas.push(`${lat.toFixed(3)},${lon.toFixed(3)}`);
        }
      }
      return celdas;
    }

    function anchoVistaKm(bounds) {
      return turf.distance(
        turf.point([bounds.getWest(), bounds.getCenter ? bounds.getCenter().lat : (bounds.getNorth() + bounds.getSouth()) / 2]),
        turf.point([bounds.getEast(), bounds.getCenter ? bounds.getCenter().lat : (bounds.getNorth() + bounds.getSouth()) / 2]),
        { units: 'kilometers' }
      );
    }

    async function consultarOverpass(bbox) {
      const ahora = Date.now();
      if (ahora < overpassBackoffHasta) {
        throw new Error('Overpass en cooldown por errores recientes');
      }

      // Además de los árboles puntuales (node natural=tree) pedimos las
      // HILERAS de árboles (way natural=tree_row): en OSM se dibujan como
      // una sola línea y aquí las convertimos en árboles cada ~9 m.
      // "out geom" hace que las vías traigan su geometría en línea (los
      // nodos siguen trayendo lat/lon igual que con "out body").
      const query = `[out:json][timeout:${CONFIG.overpassTimeoutS}];(node["natural"="tree"](${bbox.join(',')});way["natural"="tree_row"](${bbox.join(',')}););out geom;`;
      let ultimoError = null;
      for (let i = 0; i < CONFIG.overpassUrls.length; i++) {
        const url = CONFIG.overpassUrls[i];
        const esProxyArboles = url.startsWith('/') || url === 'https://manolitoaire.com/arboles';
        let id = null;
        try {
          const controller = new AbortController();
          // El proxy propio prueba sus espejos en paralelo y puede servir
          // caché OSM antigua al instante; los espejos directos conservan
          // el timeout histórico de 18 s.
          const presupuestoMs = esProxyArboles ? 25000 : CONFIG.overpassTimeoutS * 1000 + 3000;
          id = setTimeout(() => controller.abort(), presupuestoMs);
          const cabecerasOverpass = { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' };
          if (frescosPendiente && esProxyArboles) cabecerasOverpass['X-Arboles-Fresca'] = '1';
          const r = await fetch(url, {
            method: 'POST',
            headers: cabecerasOverpass,
            body: 'data=' + encodeURIComponent(query),
            signal: controller.signal,
          });
          clearTimeout(id);
          id = null;
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          // Un 200 vacío del Worker marcado sin-datos es un fallo de fuente:
          // se prueba el siguiente servidor OSM, como hacía la lógica anterior.
          if (esProxyArboles && r.headers.get('X-Proxy-Aviso') === 'sin-datos') {
            throw new Error('El proxy de árboles no tiene datos; se prueba el siguiente servidor.');
          }
          const datos = await r.json();
          // Espejo corrupto: 200 con lista vacía y fecha basura (p. ej.
          // timestamp_osm_base:"116617"). Un vacío real tiene fecha válida.
          const ts = datos?.osm3s?.timestamp_osm_base;
          const corrupto =
            Array.isArray(datos?.elements) && datos.elements.length === 0 &&
            typeof ts === 'string' && ts !== '' && !ts.includes('T');
          if (corrupto) throw new Error('Espejo Overpass con datos corruptos');
          if (!datos || !Array.isArray(datos.elements)) throw new Error('Respuesta Overpass inválida');
          overpassErroresSeguidos = 0;
          return datos;
        } catch (e) {
          ultimoError = e;
          if (i < CONFIG.overpassUrls.length - 1) {
            await new Promise((res) => setTimeout(res, 700 * (i + 1)));
          }
          continue;
        } finally {
          if (id) clearTimeout(id);
        }
      }

      overpassErroresSeguidos++;
      const backoffMs = Math.min(90000, 4000 * Math.pow(2, overpassErroresSeguidos - 1));
      overpassBackoffHasta = Date.now() + backoffMs;
      console.debug(`[arboles-globales] Overpass falló ${overpassErroresSeguidos} veces seguidas. Cooldown ${(backoffMs / 1000).toFixed(0)} s.`);
      throw ultimoError || new Error('Overpass no disponible');
    }

    // Convierte una HILERA de árboles (way natural=tree_row) en puntos
    // individuales a lo largo de la línea, uno cada ~9 m (separación típica
    // de arbolado urbano en alineación). Cada punto generado se procesa
    // luego como un árbol normal con los tags de la hilera (especie, etc.).
    function expandirHilera(el) {
      if (el.type !== 'way' || !el.tags || el.tags.natural !== 'tree_row') return [];
      const geom = Array.isArray(el.geometry) ? el.geometry : [];
      if (geom.length < 2) return [];
      const coords = geom
        .filter((p) => p && p.lat != null && p.lon != null)
        .map((p) => [p.lon, p.lat]);
      if (coords.length < 2) return [];
      let linea;
      try {
        linea = turf.lineString(coords);
      } catch (e) {
        return [];
      }
      const longitudKm = turf.length(linea, { units: 'kilometers' });
      if (!isFinite(longitudKm) || longitudKm <= 0) return [];
      const SEPARACION_KM = 0.009; // separación urbana típica: 9 m
      const puntos = [];
      // Reparte los árboles uniformemente por toda la hilera, incluidos sus
      // extremos, para que el último tramo no quede artificialmente corto.
      const nIntervalos = Math.max(1, Math.round(longitudKm / SEPARACION_KM));
      const nArboles = nIntervalos + 1;
      for (let i = 0; i < nArboles; i++) {
        const d = longitudKm * i / nIntervalos;
        const p = turf.along(linea, d, { units: 'kilometers' });
        const [lon, lat] = p.geometry.coordinates;
        puntos.push({ type: 'node', lat, lon, tags: el.tags });
      }
      return puntos;
    }

    // Saca un nombre legible de las etiquetas Wikipedia de OSM
    // ("es:Naranjo" -> "Naranjo", "en:Citrus × sinensis" -> "Citrus × sinensis")
    // para los árboles que no traen species/genus pero sí wikipedia.
    function nombreDeWikipedia(tags) {
      const cruda = tags['species:wikipedia'] || tags.wikipedia || tags['genus:wikipedia'] || '';
      const limpia = cruda.replace(/^[a-z-]+:/i, '').replace(/_/g, ' ').trim();
      return limpia || null;
    }

    // (nov-2026) SEVILLA: con el inventario oficial de arbolado del Ayto.
    // COMPLETO (js/arboles-sevilla.js), los nodos de OSM SIN IDENTIFICAR
    // (sin species/genus/nota de nombre → caen en tipo 'generico') sobran:
    // solo pintan el árbol básico con hojas encima de un dato oficial vecino
    // o de un hueco real del mapa. Regla: dentro del bbox de Sevilla, un nodo
    // OSM sin ninguna etiqueta identificativa no se dibuja. FUERA de Sevilla
    // no cambia nada (ahí OSM sin etiquetar es lo único que hay).
    // (dic-2026) FIX: la caja llegaba a lon -6.12 / lat 37.28, mucho más allá
    // del inventario real (lon -6.024..-5.896, lat 37.314..37.447, medido
    // sobre el GeoJSON), y se tragaba los árboles OSM de TODO el Aljarafe
    // (Mairena, Tomares, Castilleja, Bormujos, Camas, San Juan…) sin
    // inventario que los repusiera: esos pueblos se quedaron sin árboles.
    // Ahora la caja es la extensión exacta del inventario.
    const SEVILLA_BBOX = { oeste: -6.024, este: -5.896, sur: 37.314, norte: 37.447 };
    function dentroDeSevilla(lon, lat) {
      return lon >= SEVILLA_BBOX.oeste && lon <= SEVILLA_BBOX.este &&
        lat >= SEVILLA_BBOX.sur && lat <= SEVILLA_BBOX.norte;
    }

    function procesarElementoOSM(el) {
      if (el.type !== 'node' || el.lat == null || el.lon == null) return null;
      const tags = el.tags || {};
      const clasificacion = clasificarArbol(tags);
      // Filtro anti-genéricos de Sevilla (ver comentario arriba). Las
      // hileras sintéticas (tree_row) sin especie también caen: en Sevilla
      // el inventario oficial ya trae árbol por árbol con especie medida.
      if (clasificacion.tipo === 'generico' && !tags.species && !tags['species:es'] &&
        !tags.genus && !tags['genus:es'] && !tags.name && dentroDeSevilla(el.lon, el.lat)) return null;
      const { altura, radioCopaM } = estimarDimensionesArbol(tags, clasificacion);
      if (altura <= CONFIG.alturaMinimaM) return null;
      const nombre = tags.species || tags['species:es'] || tags.genus || nombreDeWikipedia(tags) || clasificacion.tipo || 'Árbol';
      return {
        punto: turf.point([el.lon, el.lat]),
        altura,
        radioCopaM,
        nombre,
        forma: clasificacion.forma,
        color: clasificacion.color,
        tipo: clasificacion.tipo,
        // Metadatos de sombra: el dato medido no se altera. La variación
        // procedural solo completa el diámetro cuando OSM no lo aporta.
        diametroCopaMedido: leerNumero(tags, ['diameter_crown', 'crown_diameter']) != null,
        leafType: tags.leaf_type || '',
        leafCycle: tags.leaf_cycle || '',
      };
    }

    // (nov-2026) CAJA CON COLCHÓN: map.getBounds() se corta en lat ±85 y, con
    // el mapa inclinado, no incluye lo que asoma por arriba del todo. Se piden
    // las 4 esquinas reales del lienzo y además un 30 % extra: así los árboles
    // del borde (que con pitch se ven en pantalla) entran en la consulta y el
    // mapa deja de quedarse "sin árboles" en la franja superior.
    function cajaDeVista() {
      const b = map.getBounds();
      let oeste = b.getWest(), este = b.getEast(), sur = b.getSouth(), norte = b.getNorth();
      try {
        const lienzo = map.getCanvas();
        const ancho = lienzo.clientWidth, alto = lienzo.clientHeight;
        [[0, 0], [ancho, 0], [0, alto], [ancho, alto]].forEach((esquina) => {
          const p = map.unproject(esquina);
          if (!isFinite(p.lng) || !isFinite(p.lat)) return;
          if (p.lng < oeste) oeste = p.lng;
          if (p.lng > este) este = p.lng;
          if (p.lat < sur) sur = p.lat;
          if (p.lat > norte) norte = p.lat;
        });
      } catch (e) { /* sin esquinas: nos quedamos con getBounds() */ }
      const colchonLon = Math.max(0.0008, (este - oeste) * 0.3);
      const colchonLat = Math.max(0.0008, (norte - sur) * 0.3);
      return { bounds: b, oeste: oeste - colchonLon, este: este + colchonLon, sur: sur - colchonLat, norte: norte + colchonLat };
    }

    async function cargarArbolesDeLaVista() {
      if (!capaVisible || consultaEnCurso) return;
      const bounds = map.getBounds();
      if (anchoVistaKm(bounds) > CONFIG.maxLadoConsultaKm) return;

      // En modo frescos (una sola vez por carga) también se reconsultan las
      // celdas ya vistas en esta sesión: queremos el dato nuevo de OSM.
      const forzarAhora = frescosPendiente;
      const celdas = celdasDeVista(bounds).filter((c) => forzarAhora || !celdasConsultadas.has(c));
      if (!celdas.length) { dibujarArbolesVisibles(); return; }

      // Si Overpass está en cooldown, no intentamos más consultas; usamos lo que haya
      if (Date.now() < overpassBackoffHasta) {
        dibujarArbolesVisibles();
        return;
      }

      celdas.forEach((c) => celdasConsultadas.add(c));

      consultaEnCurso = true;
      try {
        const vista = cajaDeVista();
        const bbox = [vista.sur, vista.oeste, vista.norte, vista.este];
        const datos = await consultarOverpass(bbox);
        const elementos = datos.elements || [];
        if (forzarAhora) {
          // Quitamos los árboles viejos de esta zona antes de añadir los
          // recién llegados de OSM: misma zona consultada dos veces no debe
          // duplicar árboles en el mapa.
          arbolesGrandes = arbolesGrandes.filter((a) => {
            const [lonA, latA] = a.punto.geometry.coordinates;
            return !(latA >= bbox[0] && lonA >= bbox[1] && latA <= bbox[2] && lonA <= bbox[3]);
          });
          reconstruirRejillaOsm();
        }
        let procesados = 0;
        for (const el of elementos) {
          // Las hileras (way natural=tree_row) se expanden primero en
          // puntos cada ~9 m; los nodos sueltos pasan tal cual.
          const candidatos = el.type === 'way' ? expandirHilera(el) : [el];
          for (const cand of candidatos) {
            const arbol = procesarElementoOSM(cand);
            if (arbol) {
              // Anti-choque con el inventario oficial del Ayto. de Sevilla
              // (js/arboles-sevilla.js): si un árbol del inventario oficial
              // cae a <7 m de este nodo OSM, el dato oficial (con especie,
              // altura y perímetro medidos) gana y el de OSM no se añade.
              // Así no se dibuja el mismo árbol dos veces.
              const duplicadoOficial = typeof window.manolitAireArbolesOficialesDuplicado === 'function'
                ? window.manolitAireArbolesOficialesDuplicado(cand.lon, cand.lat)
                : null;
              // Una misma celda/vía puede volver a llegar en consultas Overpass
              // solapadas. No acumular copias casi idénticas en la sesión.
              const cosLat = Math.cos(cand.lat * Math.PI / 180);
              const duplicadoOSM = !duplicadoOficial && (() => {
                // En las hileras sintéticas, comparar también con el tamaño
                // de copa para absorber solapes por diferencias de alineación.
                const esMismaHilera = cand.tags && cand.tags.natural === 'tree_row';
                return hayDuplicadoOsmCerca(cand.lon, cand.lat, (previo) => esMismaHilera
                  ? Math.min(8, Math.max(3.5, (arbol.radioCopaM + (previo.radioCopaM || 0)) * 0.45))
                  : 1.5);
              })();
              if (!duplicadoOficial && !duplicadoOSM) {
                arbolesGrandes.push(arbol);
                indexarArbolOsm(arbol);
              }
            }
            // INP (2026-09-12): tramos de 80 en vez de 200. Con miles de
            // árboles, 200 seguidos secuestraban el hilo ~200-300 ms y un
            // toque en el mapa esperaba eso (INP 592 ms medido en el
            // panel de Cloudflare). Con 80 el navegador atiende el dedo
            // entre tramo y tramo; el total tarda lo mismo. El contador va
            // por candidatos PROCESADOS (no por árboles añadidos): si una
            // zona llega llena de duplicados, la longitud no crece y el
            // reparto al navegador nunca se producía.
            procesados++;
            if (procesados % 80 === 0) await cederAlNavegador();
          }
        }
        // Sello del refresco de 12 h (sep-2026): datos OSM recién bajados.
        try { localStorage.setItem('manolito_osm_refresco_ms', String(Date.now())); } catch (e2) { }
      } catch (e) {
        console.debug('[arboles-globales] Overpass no disponible ahora mismo:', e.message);
        celdas.forEach((c) => celdasConsultadas.delete(c));
      } finally {
        consultaEnCurso = false;
        // El modo frescos se gasta en la primera consulta: el resto de la
        // sesión funciona con la caché normal (y el proxy ya quedó renovado).
        frescosPendiente = false;
      }

      dibujarArbolesVisibles();
      programarSincroSombra(true);
    }

    function dibujarArbolesVisibles() {
      if (!map.getSource('arboles-globales-copas') || !capaVisible) return [];
      const b = map.getBounds();
      // El inventario oficial del Ayto. de Sevilla (js/arboles-sevilla.js)
      // entra aquí FUSIONADO con los de OSM, sin duplicados: si un árbol OSM
      // cae a <7 m de uno oficial, el oficial (dato medido) gana.
      const fusionados = (typeof window.manolitAireArbolesFusionados === 'function')
        ? window.manolitAireArbolesFusionados(arbolesGrandes, b)
        : arbolesGrandes;
      const enVista = fusionados.filter((a) => {
        const [lon, lat] = a.punto.geometry.coordinates;
        return lon >= b.getWest() && lon <= b.getEast() && lat >= b.getSouth() && lat <= b.getNorth();
      }).slice(0, CONFIG.maxArbolesEnPantalla);

      // Estación real (fecha efectiva de la app) y tope de árboles
      // decorados con fruto/flor por pasada, para no pasarnos de features.
      const estacion = obtenerEstacion(obtenerHoraEfectiva());
      const nubosidad = obtenerNubosidadArboles();
      let decoradosEstePase = 0;
      const MAX_ARBOLES_DECORADOS = 150;

      // ------- DESCAMUFLAJE 3D (ADITIVO sep-2026) -------
      // Las copas planas se ocultan solo mientras el modelo EZ 3D está activo
      // y cerca de un ejemplar 3D, evitando dibujar ambas copas superpuestas.
      const arbolesEZ3D = typeof window.manolitAireArbolesEZVisibles === 'function'
        ? window.manolitAireArbolesEZVisibles()
        : [];
      const cercaDeEZ3D = (lon, lat) => {
        const cosLat = Math.cos(lat * Math.PI / 180);
        for (const p of arbolesEZ3D) {
          const dx = (p.lon - lon) * cosLat * 111320;
          const dy = (p.lat - lat) * 110540;
          if (dx * dx + dy * dy < 1) return true;
        }
        return false;
      };
      // En OSM a veces el MISMO árbol está dos veces: una con especie
      // (Citrus × … → modelo 3D real) y otra sin etiquetar a 2-3 m. Esa
      // segunda copia dibujaba su copa plana ATRAVESADA en la copa 3D: el
      // "cubo verde" que camuflaba al naranjo y z-fighting al hacer zoom.
      // Quien tiene modelo 3D real manda: cualquier otro árbol a menos de
      // (su radio de copa + 0,6 m, mínimo 3,2 m) no se pinta en plano.
      // No se borra dato alguno: solo se deja de duplicar lo que el motor
      // 3D ya dibuja mejor.
      const protegidos3D = arbolesGrandes.filter((a) => a.tipo === 'albizia' || a.tipo === 'naranjo');
      const cercaDeProtegido3D = (lon, lat) => {
        const cosLat = Math.cos(lat * Math.PI / 180);
        for (const p of protegidos3D) {
          const [plon, plat] = p.punto.geometry.coordinates;
          const dx = (plon - lon) * cosLat * 111320;
          const dy = (plat - lat) * 110540;
          const limite = Math.max(3.2, (p.radioCopaM || 3) + 0.6);
          if (dx * dx + dy * dy < limite * limite) return true;
        }
        return false;
      };
      // (nov-2026) RESTAURADO: no hay comprobación de "a quién dibuja la
      // malla" — naranjo/albizia se pintan siempre con su copa plana de
      // siempre, exactamente igual que antes de los EZ.

      const features = [];
      for (const a of enVista) {
        const forma = a.forma || 'redondeada';
        const [lon, lat] = a.punto.geometry.coordinates;
        // Si este árbol "normal" está pegado a un naranjo/albizia con
        // modelo 3D real, no se pinta en plano: es el camuflaje del cubo.
        // (nov-2026) RESTAURADO con SU guardia original: naranjo y albizia
        // NUNCA se saltan el filtro (su motor propio y sus copas planas viven
        // por separado, como siempre fue).
        if (a.tipo !== 'albizia' && a.tipo !== 'naranjo' && cercaDeProtegido3D(lon, lat)) continue;
        // El modelo EZ ocupa ya este ejemplar; su geometría plana duplicaría
        // tronco y copa. Solo filtra cuando la capa 3D está activa.
        if (cercaDeEZ3D(lon, lat)) continue;
        // Fenología (solo naranjo y albizia; null = como siempre).
        const feno = fenologiaArbol(a.tipo, estacion, progresoEstacion(obtenerHoraEfectiva()));
        const factorHoja = feno ? (0.30 + 0.70 * feno.densidadHoja) : 1;
        const colorCopa = feno && feno.colorHoja ? feno.colorHoja : a.color;

        // Proporciones del tronco y las copas según la forma real del árbol
        let factorTronco = 0.35, factorCopaBaja = 0.40, factorCopaAlta = 0.25;
        if (forma === 'palmera') { factorTronco = 0.80; factorCopaBaja = 0.15; factorCopaAlta = 0.05; }
        else if (forma === 'conica') { factorTronco = 0.45; factorCopaBaja = 0.35; factorCopaAlta = 0.20; }
        else if (forma === 'oval_alargada') { factorTronco = 0.50; factorCopaBaja = 0.30; factorCopaAlta = 0.20; }
        else if (forma === 'ancha_redondeada') { factorTronco = 0.30; factorCopaBaja = 0.45; factorCopaAlta = 0.25; }
        else if (forma === 'ancha_irregular') { factorTronco = 0.32; factorCopaBaja = 0.43; factorCopaAlta = 0.25; }
        else if (forma === 'naranjo') { factorTronco = 0.49; factorCopaBaja = 0.36; factorCopaAlta = 0.15; }
        else if (forma === 'sombrilla') { factorTronco = 0.38; factorCopaBaja = 0.44; factorCopaAlta = 0.18; }

        const alturaTroncoM = Math.max(1, a.altura * factorTronco);
        const alturaCopaInferiorM = a.altura * factorCopaBaja;
        const alturaCopaSuperiorM = Math.max(0.5, a.altura * factorCopaAlta);
        const radioTroncoM = Math.max(0.15, a.radioCopaM * (forma === 'palmera' ? 0.10 : 0.15));

        const tronco = turf.circle(a.punto, radioTroncoM / 1000, { units: 'kilometers', steps: 8 });
        tronco.properties = { altura: a.altura, baseM: 0, alturaTotalM: alturaTroncoM, nombre: a.nombre, tipo: 'tronco', forma, color: a.color };
        // El naranjo lleva el marrón oscuro de su malla real (0x5b4230).
        if (a.tipo === 'naranjo') tronco.properties.colorTronco = '#5b4230';
        features.push(tronco);

        // COPAS. Naranjo y albizia (con hoja y de cerca) usan un RACIMO DE
        // BULTOS irregulares solapados, aspecto de follaje real como la
        // malla, nada de "dos cilindros apilados". El resto de especies
        // sigue con los dos pisos de siempre, y la albizia desnuda de
        // invierno también (copa mínima parda = ramas).
        const usaCopaRealista =
          (forma === 'naranjo' || forma === 'sombrilla') &&
          !(feno && feno.densidadHoja === 0) &&
          (forma === 'naranjo' ? map.getZoom() >= 14 : map.getZoom() >= 17);

        // (nov-2026) RESTAURADO: comportamiento ORIGINAL del motor plano
        // para naranjo/albizia (estado 8f317e7, ANTES de los EZ). Sus dos
        // copas planas se pintaban SIEMPRE, exactamente igual que el resto
        // de especies: el filtro de las EZ ya se encarga de no duplicar.
        // Ni la malla 3D ni las EZ roban copas a estas dos especies.
        if (usaCopaRealista) {
          const bultos = crearCopaRealista(a, forma, alturaTroncoM, factorHoja, feno, lon, lat);
          for (const b of bultos) features.push(b);
        } else if (forma === 'palmera') {
          // (nov-2026) PALMERA: UNA SOLA CORONA, LA DEL 3D. Mientras el motor
          // EZ dibujaba la palmera se pintaba ADEMAS una copa plana de dos
          // pisos: el resultado parecía "un árbol con hojas" en vez de un
          // fuste con corona. Con el 3D activo, este es el ÚNICO feature de
          // copa (la corona a ras de frondes) para que sombras y solape
          // sigan teniendo su silueta sin duplicar el dosel.
          const radioCorona = a.radioCopaM * 0.90 * factorHoja;
          const copa = crearFormaCopa(a.punto, radioCorona / 1000, 'palmera', lon, lat);
          copa.properties = { altura: a.altura, baseM: alturaTroncoM * 0.995, alturaTotalM: a.altura, nombre: a.nombre, tipo: 'copa', forma, color: colorCopa };
          features.push(copa);
        } else {
          // Copa inferior: forma realista según especie. En las especies con
          // fenología (naranjo/albizia) la copa se encoge con la pérdida de
          // hoja: en invierno la albizia queda en ramas desnudas.
          const radioInferior = (forma === 'palmera' ? a.radioCopaM * 0.90 : a.radioCopaM) * factorHoja;
          const copaInferior = crearFormaCopa(a.punto, radioInferior / 1000, forma, lon, lat);
          copaInferior.properties = { altura: a.altura, baseM: alturaTroncoM, alturaTotalM: alturaTroncoM + alturaCopaInferiorM * (0.5 + 0.5 * factorHoja), nombre: a.nombre, tipo: 'copa', forma, color: colorCopa };
          features.push(copaInferior);

          // Copa superior: más pequeña y cerrada (salvo palmera)
          const radioSuperior = (forma === 'palmera' ? a.radioCopaM * 0.80 : a.radioCopaM * 0.65) * factorHoja;
          const formaSuperior = forma === 'palmera' ? 'palmera' : forma === 'conica' ? 'conica' : forma === 'sombrilla' ? 'sombrilla' : forma === 'naranjo' ? 'naranjo' : 'redondeada';
          const copaSuperior = crearFormaCopa(a.punto, radioSuperior / 1000, formaSuperior, lon, lat + 0.0001);
          copaSuperior.properties = { altura: a.altura, baseM: alturaTroncoM + alturaCopaInferiorM * (0.5 + 0.5 * factorHoja), alturaTotalM: alturaTroncoM + (a.altura - alturaTroncoM) * (0.5 + 0.5 * factorHoja), nombre: a.nombre, tipo: 'copa', forma, color: colorCopa };
          features.push(copaSuperior);
        }

        // ------- Frutos, flores y hojas cayendo (v8, solo naranjo/albizia) -------
        if (feno && decoradosEstePase < MAX_ARBOLES_DECORADOS && feno.densidadHoja > 0) {
          decoradosEstePase++;
          const baseCopaM = alturaTroncoM;
          const techoCopaM = alturaTroncoM + alturaCopaInferiorM + alturaCopaSuperiorM;

          // NARANJAS: repartidas por la piel de la copa (otoño-invierno),
          // como en la malla real. Colores 0xE8792A / 0xCF6A1E del modelo.
          if (feno.conFruto) {
            for (let k = 0; k < 12; k++) {
              const ang = pseudoRandom(lon, lat, 300 + k) * 360;
              const dist = a.radioCopaM * (0.45 + 0.50 * pseudoRandom(lon, lat, 320 + k));
              const baseFruto = baseCopaM + (techoCopaM - baseCopaM) * (0.20 + 0.60 * pseudoRandom(lon, lat, 340 + k));
              const rFruto = 0.30 + 0.08 * pseudoRandom(lon, lat, 360 + k); // más grandes que la realidad: a zoom de calle deben verse
              features.push(crearPuntoDecorativo(a.punto, ang, dist, rFruto, {
                altura: a.altura, baseM: baseFruto, alturaTotalM: baseFruto + rFruto * 2,
                nombre: a.nombre, tipo: 'fruto', forma,
                color: k % 2 === 0 ? '#E8792A' : '#CF6A1E',
              }));
            }
          }

          // NARANJAS VERDES (verano): la naranja ya está colgando pero
          // aún sin madurar, pequeñas y verdes, como en la calle real en
          // septiembre. Así el naranjo se reconoce como naranjo todo el año.
          if (feno.frutoVerde) {
            for (let k = 0; k < 7; k++) {
              const ang = pseudoRandom(lon, lat, 300 + k) * 360;
              const dist = a.radioCopaM * (0.45 + 0.50 * pseudoRandom(lon, lat, 320 + k));
              const baseFruto = baseCopaM + (techoCopaM - baseCopaM) * (0.20 + 0.60 * pseudoRandom(lon, lat, 340 + k));
              const rFruto = 0.20 + 0.06 * pseudoRandom(lon, lat, 360 + k); // más pequeñas que las maduras
              features.push(crearPuntoDecorativo(a.punto, ang, dist, rFruto, {
                altura: a.altura, baseM: baseFruto, alturaTotalM: baseFruto + rFruto * 2,
                nombre: a.nombre, tipo: 'fruto', forma,
                color: k % 2 === 0 ? '#8AAF3F' : '#739632',
              }));
            }
          }

          // FLORES: azahar blanco en el naranjo (primavera); pompones
          // ROSA DELICADO (#F2A9C4, como las borlas sedosas reales de la
          // albizia) coronando la sombrilla en verano.
          if (feno.conFlor) {
            const esAlbizia = a.tipo === 'albizia';
            const nFlores = esAlbizia ? 8 : 9;
            for (let k = 0; k < nFlores; k++) {
              const ang = pseudoRandom(lon, lat, 400 + k) * 360;
              const dist = a.radioCopaM * (esAlbizia ? (0.35 + 0.55 * pseudoRandom(lon, lat, 420 + k)) : (0.25 + 0.60 * pseudoRandom(lon, lat, 420 + k)));
              const baseFlor = baseCopaM + (techoCopaM - baseCopaM) * (esAlbizia ? (0.70 + 0.28 * pseudoRandom(lon, lat, 440 + k)) : (0.55 + 0.40 * pseudoRandom(lon, lat, 440 + k)));
              const rFlor = esAlbizia ? 0.32 : 0.24; // escala mapa, no escala flor real
              features.push(crearPuntoDecorativo(a.punto, ang, dist, rFlor, {
                altura: a.altura, baseM: baseFlor, alturaTotalM: baseFlor + rFlor * 1.6,
                nombre: a.nombre, tipo: 'flor', forma,
                color: esAlbizia ? '#F2A9C4' : '#FFF6E0',
              }));
            }
          }

          // CAÍDA (albizia en otoño): hojas doradas descendiendo en bucle
          // suave. Con nubosidad alta (temporal) caen más deprisa. La fase
          // es determinista por árbol: no saltan entre repintados normales.
          if (feno.cayendo) {
            const velocidadCaida = 1 + nubosidad * 0.8;
            for (let k = 0; k < 5; k++) {
              const fase = pseudoRandom(lon, lat, 900 + k);
              const progreso = ((Date.now() / 4200) * velocidadCaida + fase) % 1;
              const ang = pseudoRandom(lon, lat, 920 + k) * 360;
              const dist = a.radioCopaM * (0.25 + 0.60 * pseudoRandom(lon, lat, 940 + k));
              const baseHoja = Math.max(0.05, baseCopaM + (techoCopaM - baseCopaM) * (1 - progreso) - 0.1);
              features.push(crearPuntoDecorativo(a.punto, ang, dist, 0.17, {
                altura: a.altura, baseM: baseHoja, alturaTotalM: baseHoja + 0.16,
                nombre: a.nombre, tipo: 'hoja_cayendo', forma, color: '#c9862f',
              }));
            }
          }
        }
      }
      map.getSource('arboles-globales-copas').setData(turf.featureCollection(features));
      return enVista;
    }

    /* ---------------- Generación de Sombras Orgánicas ---------------- */

    function pseudoRandom(x, y, seed) {
      const n = Math.sin(x * 12.9898 + y * 78.233 + seed) * 43758.5453;
      return n - Math.floor(n);
    }

    // Puntito decorativo (naranja, flor, hoja cayendo): un círculo
    // diminuto desplazado del centro del árbol, con su propia altura.
    function crearPuntoDecorativo(centro, anguloDeg, distanciaM, radioM, props) {
      const p = distanciaM > 0.01
        ? turf.transformTranslate(centro, distanciaM / 1000, anguloDeg, { units: 'kilometers' })
        : centro;
      const dot = turf.circle(p, Math.max(0.05, radioM) / 1000, { units: 'kilometers', steps: 6 });
      dot.properties = props;
      return dot;
    }

    /* --------- Copa realista en racimo de bultos (v8.1, ADITIVO) ---------
       La malla real del naranjo no es un cilindro: es una MASA de follaje
       hecha de matas irregulares solapadas con 4 tonos de verde. Aquí cada
       copa se construye así: un anillo de bultos deformes + dos bultos
       centrales que cierran la bola (naranjo) o el disco (albizia).
       Cada bulto usa semillas distintas: ningún árbol sale igual a otro. */

    // Tonos exactos del follaje de la malla real del naranjo.
    const PALETA_NARANJO = ['#4f7a3d', '#5e8c47', '#3f6733', '#6a9950'];
    // Albizia por estación: brote primaveral, verde verano, oro otoñal.
    const PALETA_ALBIZIA_PRIMAVERA = ['#7fc54f', '#8fd35f', '#6fb43f', '#9ce06f'];
    const PALETA_ALBIZIA_VERANO = ['#5c9e3f', '#6fae4a', '#4c8a35', '#7fc54f'];
    const PALETA_ALBIZIA_OTONO = ['#c9862f', '#d79a3f', '#b57728', '#cf9240'];

    function paletaPara(forma, feno) {
      if (forma === 'naranjo') return PALETA_NARANJO;
      if (feno && feno.colorHoja === '#c9862f') return PALETA_ALBIZIA_OTONO;
      if (feno && feno.colorHoja === '#7fc54f') return PALETA_ALBIZIA_PRIMAVERA;
      return PALETA_ALBIZIA_VERANO;
    }

    function crearCopaRealista(a, forma, alturaTroncoM, factorHoja, feno, lon, lat) {
      const bultos = [];
      const esNaranjo = forma === 'naranjo';
      const paleta = paletaPara(forma, feno);
      const alturaCopaTotal = Math.max(1, a.altura - alturaTroncoM);
      // Banda de follaje: el naranjo es una bola que nace bajo y tapa el
      // tronco; la albizia abre su disco ancho y plano en lo alto.
      const baseFollaje = esNaranjo
        ? alturaTroncoM + alturaCopaTotal * 0.05
        : alturaTroncoM + alturaCopaTotal * 0.30;
      const techoFollaje = a.altura;

      const empujarBulto = (centro, radioM, baseM, techoM, semilla) => {
        const bulto = crearFormaCopa(centro, Math.max(0.0002, radioM / 1000), 'ancha_irregular', lon + semilla * 0.0007, lat - semilla * 0.0005);
        bulto.properties = {
          altura: a.altura,
          baseM: Math.max(alturaTroncoM, baseM),
          alturaTotalM: Math.min(a.altura, Math.max(baseM + 0.4, techoM)),
          nombre: a.nombre, tipo: 'copa', forma,
          color: paleta[semilla % paleta.length],
        };
        bultos.push(bulto);
      };

      // Anillo de bultos exteriores (la piel irregular de la copa)
      const nAnillo = esNaranjo ? 7 : 8;
      for (let k = 0; k < nAnillo; k++) {
        const ang = (k * 360) / nAnillo + pseudoRandom(lon, lat, 700 + k) * 45;
        const dist = a.radioCopaM * (esNaranjo
          ? (0.28 + 0.34 * pseudoRandom(lon, lat, 710 + k))
          : (0.48 + 0.42 * pseudoRandom(lon, lat, 710 + k))) * factorHoja;
        const rBulto = a.radioCopaM * (esNaranjo
          ? (0.36 + 0.16 * pseudoRandom(lon, lat, 720 + k))
          : (0.30 + 0.14 * pseudoRandom(lon, lat, 720 + k))) * factorHoja;
        const baseB = baseFollaje + (techoFollaje - baseFollaje) * (esNaranjo
          ? (0.05 + 0.55 * pseudoRandom(lon, lat, 730 + k))
          : (0.30 + 0.45 * pseudoRandom(lon, lat, 730 + k)));
        const grosor = alturaCopaTotal * (esNaranjo
          ? (0.34 + 0.20 * pseudoRandom(lon, lat, 740 + k))
          : (0.24 + 0.14 * pseudoRandom(lon, lat, 740 + k)));
        const centro = dist > 0.01
          ? turf.transformTranslate(a.punto, dist / 1000, ang, { units: 'kilometers' })
          : a.punto;
        empujarBulto(centro, rBulto, baseB, baseB + grosor, k);
      }

      // Dos bultos centrales que cierran la parte alta
      for (let k = 0; k < 2; k++) {
        const rBulto = a.radioCopaM * (esNaranjo ? (0.44 - k * 0.12) : (0.38 - k * 0.10)) * factorHoja;
        const grosor = alturaCopaTotal * (esNaranjo ? (0.46 - k * 0.14) : (0.36 - k * 0.12));
        const baseB = techoFollaje - grosor;
        empujarBulto(a.punto, rBulto, baseB, baseB + grosor, nAnillo + k);
      }

      return bultos;
    }

    function crearFormaCopa(centro, radioKm, forma, lon, lat, paraSombra) {
      const pasos = {
        palmera: 28,
        conica: 14,
        oval_alargada: 18,
        ancha_redondeada: 22,
        ancha_irregular: 26,
        redondeada: 18,
        naranjo: 20,
        sombrilla: 24,
      }[forma] || 18;

      const coords = [];
      for (let i = 0; i < pasos; i++) {
        const anguloDeg = (i * 360) / pasos;
        const anguloRad = (anguloDeg * Math.PI) / 180;
        let factorRadio = 1;

        switch (forma) {
          case 'ancha_redondeada':
            factorRadio = 1.0 + 0.22 * Math.cos(2 * anguloRad);
            break;
          case 'ancha_irregular':
            factorRadio = 0.92 + 0.28 * Math.cos(2 * anguloRad) + 0.18 * pseudoRandom(lon, lat, i + 50);
            break;
          case 'conica':
            factorRadio = 0.82 + 0.12 * Math.cos(2 * anguloRad);
            break;
          case 'oval_alargada':
            factorRadio = 0.88 + 0.18 * Math.cos(2 * anguloRad);
            break;
          case 'palmera':
            // Palmera: corona pequeña con palmas que sobresalen
            const esPalma = i % 4 === 0;
            factorRadio = esPalma ? 1.55 : 0.72;
            break;
          case 'naranjo':
            if (paraSombra) {
              // Para la SOMBRA proyectada: silueta simple y casi convexa.
              // Los 3 lóbulos solo van en la copa visible, con lóbulos
              // aquí la unión con el trapecio de proyección se auto-cruza
              // y genera geometría corrupta.
              factorRadio = 0.96 + 0.07 * Math.cos(2 * anguloRad);
            } else {
              // Naranjo: copa globosa asimétrica, medida sobre la malla real
              // (bbox x≈1.49 vs z≈1.31), más ancha que profunda, con 3 lóbulos
              // suaves en vez de un círculo perfecto.
              factorRadio = (0.92 + 0.10 * Math.cos(anguloRad))
                          * (1.0 + 0.06 * Math.cos(3 * anguloRad));
            }
            break;
          case 'sombrilla':
            if (paraSombra) {
              factorRadio = 1.04 + 0.10 * Math.cos(3 * anguloRad);
            } else {
              // Albizia: parasol amplio y achatado, con 3 lóbulos marcados
              // (las ramas del multi-tronco abren en abanico, no un círculo).
              factorRadio = (0.95 + 0.14 * Math.cos(anguloRad))
                          * (1.0 + 0.14 * Math.cos(3 * anguloRad));
            }
            break;
        }

        // Ruido orgánico general
        factorRadio *= 0.82 + pseudoRandom(lon, lat, i) * 0.30;

        const radioEfectivo = Math.max(0.000001, radioKm * factorRadio);
        const pt = turf.transformTranslate(centro, radioEfectivo, anguloDeg, { units: 'kilometers' }).geometry.coordinates;
        coords.push(pt);
      }
      coords.push(coords[0]);
      return turf.polygon([coords]);
    }

    function crearCopaIrregular(centro, radioKm, lon, lat) {
      return crearFormaCopa(centro, radioKm, 'redondeada', lon, lat);
    }

    function unirDosPoligonos(a, b) {
      try {
        const r = turf.union(turf.featureCollection([a, b]));
        if (r) return r;
      } catch (e) { }
      try {
        const r = turf.union(a, b);
        if (r) return r;
      } catch (e) { }
      return a;
    }

    /* --------- Recorte geométrico: la sombra NUNCA entra en un edificio ---------
       Sombra_Final = Sombra_Proyectada − Planta_Edificio (turf.difference).
       Las plantas se obtienen de la propia capa 3D de edificios ya pintada
       (queryRenderedFeatures), se precalcula su bbox y solo se recorta contra
       los edificios cuya caja toca la de la sombra: O(sombras × edificios)
       en cajas baratas y difference solo cuando hay solape real. */

    /* --------- ¿La extrusión 3D de los edificios ya TAPA la sombra plana? ---
       Rendimiento (sep-2026, ADITIVO): el recorte sombra−edificio
       (turf.difference por cada árbol y cada edificio tocado) es, medido
       con el profiler de Chrome, LO MÁS CARO de toda la web con
       diferencia: ~10 s de hilo principal bloqueado por barrido en zonas
       densas, y la causa de que el mapa se quedara "pillado".
       Ese recorte es INVISIBLE cuando se cumplen dos cosas a la vez:
         1) la capa plana de sombra de los árboles está POR DEBAJO de la
            extrusión 3D (lo garantiza asegurarOrdenCapas() tras cada
            styledata: el edificio tapa físicamente la sombra al pintarse);
         2) la extrusión es prácticamente opaca (≥ 0,9; la web la fija a
            0,95 al cargar el estilo, en los dos temas, porque el tema
            oscuro es un filtro CSS y no cambia el estilo del mapa).
       Cumplidas ambas, restar la huella no cambia ningún píxel visible ni
       el cálculo de rutas (las calles no atraviesan edificios: la parte
       recortada nunca toca un tramo peatonal real), así que se omite.
       La comprobación se repite cada pocos segundos: si el estilo cambiara
       algún día (sombra por encima o edificios transparentes), el recorte
       vuelve a activarse solo. */
    let cacheTapaEdificios = { ms: 0, tapa: false };
    function sombrasArbolesTapadasPorEdificios() {
      const ahora = Date.now();
      if (ahora - cacheTapaEdificios.ms < 5000) return cacheTapaEdificios.tapa;
      let tapa = false;
      try {
        const capas = map.getStyle().layers || [];
        const idxSombra = capas.findIndex((l) => l.id === 'capa-sombra-arboles-globales');
        const idxEdif = capas.findIndex((l) => l.type === 'fill-extrusion' && /building/i.test(l.id));
        if (idxSombra >= 0 && idxEdif >= 0 && idxSombra < idxEdif) {
          let opacidad = 1;
          try {
            const p = map.getPaintProperty(capas[idxEdif].id, 'fill-extrusion-opacity');
            if (typeof p === 'number') opacidad = p;
          } catch (e) { /* sin dato: la capa base es opaca de fábrica */ }
          tapa = opacidad >= 0.9;
        }
      } catch (e) { /* ante la duda, se recorta como siempre */ }
      cacheTapaEdificios = { ms: ahora, tapa };
      return tapa;
    }

    function obtenerHuellasEdificios() {
      try {
        const capas = map.getStyle().layers || [];
        const capaEd = capas.find((l) => l.type === 'fill-extrusion' && /building/i.test(l.id));
        if (!capaEd || !map.getLayer(capaEd.id)) return [];
        const vistos = new Set();
        const huellas = [];
        for (const f of map.queryRenderedFeatures({ layers: [capaEd.id] })) {
          if (!f || !f.geometry) continue;
          if (f.geometry.type !== 'Polygon' && f.geometry.type !== 'MultiPolygon') continue;
          const clave = f.id != null ? f.id : JSON.stringify(f.geometry.coordinates[0] && f.geometry.coordinates[0][0]);
          if (vistos.has(clave)) continue;
          vistos.add(clave);
          try {
            huellas.push({ feature: f, caja: turf.bbox(f) });
          } catch (e) { /* geometría rara: la ignoramos */ }
        }
        return huellas;
      } catch (e) {
        return [];
      }
    }

    function cajasSeTocan(a, b) {
      return !(b[0] > a[2] || b[2] < a[0] || b[1] > a[3] || b[3] < a[1]);
    }

    function restarEdificio(sombra, edificio) {
      // Turf v6 usa FeatureCollection de 2 polígonos; probamos también la
      // firma clásica de 2 argumentos por compatibilidad.
      try {
        const r = turf.difference(turf.featureCollection([sombra, edificio]));
        if (r) return r;
      } catch (e) { /* probamos la otra firma */ }
      try {
        const r = turf.difference(sombra, edificio);
        if (r) return r;
      } catch (e) { /* nos quedamos con la sombra sin recortar */ }
      return sombra;
    }

    function recortarContraEdificios(sombra, huellas) {
      if (!huellas.length) return sombra;
      let resultado = sombra;
      let caja;
      try { caja = turf.bbox(resultado); } catch (e) { return sombra; }
      for (const h of huellas) {
        if (!cajasSeTocan(caja, h.caja)) continue;
        const antes = resultado;
        resultado = restarEdificio(resultado, h.feature);
        // Recorte vacío (la sombra quedó 100% cubierta por la planta del
        // edificio): no hay nada que pintar. Antes caía al catch de bbox y
        // devolvía la sombra SIN recortar, dibujándola dentro del edificio.
        if (!resultado) return null;
        if (resultado !== antes) {
          try { caja = turf.bbox(resultado); } catch (e) { return antes; }
        }
      }
      return resultado;
    }

    function calcularSombraArbol(arbol, distanciaKm, bearingSombra, altitudSol) {
      return calcularSombraArbolOrganica(arbol, distanciaKm, bearingSombra, altitudSol);
    }

    let versionSombra = 0;

    // Avisa a la ruta (si existe) de que las sombras de los árboles han
    // cambiado, para que repinte sus tramos cian y el % en ese momento.
    // Debounce corto: el recálculo escribe en lotes y no queremos 15 repintados.
    let avisoRutaSombra = null;
    function avisarARutaDeNuevasSombras() {
      clearTimeout(avisoRutaSombra);
      avisoRutaSombra = setTimeout(() => {
        try { window.manolitAireActualizarSombraRuta?.(); } catch (e) { /* sin ruta activa */ }
      }, 150);
    }

    // Firma de la última pasada, para la guardia anti-doble-recálculo.
    let ultimaPasadaSombraArboles = { ms: 0, horaMs: 0, panelOn: null };

    async function recalcularSombrasArboles(forzar) {
      if (!map.getSource('arboles-globales-sombra') || !capaVisible) return;

      // Rendimiento (sep-2026, ADITIVO): al mover el mapa con las sombras
      // encendidas, DOS handlers moveend llamaban aquí (el principal a los
      // ~220 ms y el del módulo de árboles a los ~500 ms): dos barridos
      // completos de árboles + recorte contra edificios por cada
      // movimiento = CPU doble y calor. Si nada relevante ha cambiado
      // (misma hora efectiva, mismo estado del panel) y la última pasada
      // fue hace menos de 1,5 s, la segunda llamada se salta. La carga de
      // árboles nuevos entra con forzar=true y NUNCA se salta; un cambio
      // de hora (slider) o del interruptor de sombras tampoco se salta
      // nunca, porque cambia la firma.
      const panelOnAhora = sombrasActivadasEnPanel();
      // Guardia por MINUTO (sep-2026): antes se comparaba la hora con
      // precisión de milisegundos, pero en hora en vivo obtenerHoraEfectiva()
      // devuelve new Date(), que cambia en CADA llamada, así que la guardia
      // anti-doble-barrido no paraba nada y cada aviso (intervalo de 60 s,
      // moveend, sincronías externas) lanzaba el barrido completo de 250
      // árboles. El sol se mueve ~0,25° por minuto (invisible en pantalla),
      // así que "misma hora" = mismo minuto. Con el slider, que va por
      // minutos, el comportamiento es idéntico al de antes.
      const horaMsAhora = (() => { try { return Math.floor(obtenerHoraEfectiva().getTime() / 60000); } catch (e) { return 0; } })();
      const ahoraMs = Date.now();
      if (!forzar
          && ultimaPasadaSombraArboles.panelOn === panelOnAhora
          && ultimaPasadaSombraArboles.horaMs === horaMsAhora
          && ahoraMs - ultimaPasadaSombraArboles.ms < 1500) {
        return;
      }
      ultimaPasadaSombraArboles = { ms: ahoraMs, horaMs: horaMsAhora, panelOn: panelOnAhora };

      if (!panelOnAhora) {
        map.getSource('arboles-globales-sombra').setData(turf.featureCollection([]));
        map.getSource('arboles-globales-sombra-nucleo')?.setData(turf.featureCollection([]));
        avisarARutaDeNuevasSombras();
        return;
      }

      const miVersion = ++versionSombra;

      const centro = obtenerCentroSolar(map);
      const posSol = SunCalc.getPosition(obtenerHoraEfectiva(), centro.lat, centro.lon);

      if (posSol.altitude <= 0) {
        map.getSource('arboles-globales-sombra').setData(turf.featureCollection([]));
        map.getSource('arboles-globales-sombra-nucleo')?.setData(turf.featureCollection([]));
        avisarARutaDeNuevasSombras();
        return;
      }

      const azimutGrados = (posSol.azimuth * 180) / Math.PI + 180;
      const bearingSombra = (azimutGrados + 180) % 360;

      const enVista = dibujarArbolesVisibles();
      const paraSombra = enVista.slice(0, CONFIG.maxArbolesConSombra);

      const tangenteSol = Math.tan(posSol.altitude);
      if (!tangenteSol) return;

      // Plantas de los edificios 3D visibles: las sombras se recortan
      // contra ellas para que jamás se dibujen "dentro" de un edificio.
      // SOLO cuando el recorte hace falta de verdad: si la extrusión 3D
      // ya tapa la sombra al pintarse (ver sombrasArbolesTapadasPorEdificios),
      // ni siquiera se consultan las huellas (queryRenderedFeatures de toda
      // la vista) ni se hace ningún turf.difference.
      const huellasEdificios = sombrasArbolesTapadasPorEdificios() ? [] : obtenerHuellasEdificios();

      const sombras = [];
      const nucleos = [];
      for (let i = 0; i < paraSombra.length; i += CONFIG.loteSombraSize) {
        if (miVersion !== versionSombra) return;
        const lote = paraSombra.slice(i, i + CONFIG.loteSombraSize);
        for (const arbol of lote) {
          const longitudSombraM = arbol.altura / tangenteSol;
          if (!isFinite(longitudSombraM) || longitudSombraM <= 0) continue;
          const distanciaKm = longitudSombraM / 1000;
          const resultado = calcularSombraArbol(arbol, distanciaKm, bearingSombra, posSol.altitude);
          let volumen = resultado && resultado.efectiva;
          let nucleo = resultado && resultado.nucleo;
          if (volumen) volumen = recortarContraEdificios(volumen, huellasEdificios);
          // El núcleo es solo acabado visual. Se recorta con la misma regla
          // cuando hace falta, pero jamás entra en la fuente que lee Dijkstra.
          if (volumen && nucleo && huellasEdificios.length) nucleo = recortarContraEdificios(nucleo, huellasEdificios);
          if (volumen) {
            sombras.push(volumen);
            if (nucleo) nucleos.push(nucleo);
          }
        }
        if (miVersion !== versionSombra) return;
        map.getSource('arboles-globales-sombra')?.setData(turf.featureCollection(sombras));
        map.getSource('arboles-globales-sombra-nucleo')?.setData(turf.featureCollection(nucleos));
        avisarARutaDeNuevasSombras();
        if (i + CONFIG.loteSombraSize < paraSombra.length) await cederAlNavegador();
      }
    }

    let temporizadorSombra = null;
    function programarSincroSombra(inmediato) {
      clearInterval(temporizadorSombra);
      // forzar=true: hay árboles NUEVOS cargados, la guardia
      // anti-doble-recálculo no debe saltarse esta pasada jamás.
      if (inmediato) recalcularSombrasArboles(true);
      temporizadorSombra = setInterval(() => {
        if (document.hidden) return; // pestaña oculta: no recalcular nada
        recalcularSombrasArboles();
      }, CONFIG.sincroSombraMs);
    }

    // Animación suave de la caída de hoja (albizia en otoño). Muy ligera:
    // solo repinta las copas si hay alguna albizia cargada, la pestaña
    // está visible y el usuario NO pidió reducir movimiento. Si algo falla,
    // se queda quieta: es decorativa, jamás rompe el mapa.
    let temporizadorCaida = null;
    function programarAnimacionCaida() {
      clearInterval(temporizadorCaida);
      temporizadorCaida = setInterval(() => {
        try {
          if (document.hidden || !capaVisible) return;
          if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
          if (obtenerEstacion(obtenerHoraEfectiva()) !== 'otono') return;
          if (!arbolesGrandes.some((a) => a.tipo === 'albizia')) return;
          // Rendimiento (sep-2026, ADITIVO): la caída de hojas solo se ve
          // con zoom cercano y albizias en pantalla. Si no, no se repinta
          // nada (antes reconstruía TODOS los árboles cada 2,4 s aunque
          // la animación fuera invisible en la vista actual).
          if (map.getZoom() < 15.5) return;
          const bCaida = map.getBounds();
          const hayAlbiziaEnVista = arbolesGrandes.some((a) => {
            if (a.tipo !== 'albizia') return false;
            const [lonA, latA] = a.punto.geometry.coordinates;
            return lonA >= bCaida.getWest() && lonA <= bCaida.getEast()
                && latA >= bCaida.getSouth() && latA <= bCaida.getNorth();
          });
          if (!hayAlbiziaEnVista) return;
          dibujarArbolesVisibles();
        } catch (e) { /* decorativo: nunca rompe */ }
      }, 2400);
    }

    let esperaMoveend = null;
    map.on('moveend', () => {
      clearTimeout(esperaMoveend);
      esperaMoveend = setTimeout(() => {
        // El inventario oficial del Ayto. de Sevilla se descarga UNA vez
        // cuando la vista toca Sevilla; luego vive en memoria.
        if (typeof window.manolitAireArbolesOficialesCargarSiToca === 'function') {
          window.manolitAireArbolesOficialesCargarSiToca(map).then((nuevo) => {
            if (nuevo) { dibujarArbolesVisibles(); recalcularSombrasArboles(); }
          });
        }
        cargarArbolesDeLaVista();
        recalcularSombrasArboles();
      }, CONFIG.esperaMoveendMs);
    });

    /* ---- Actualización de datos OSM cada 12 h (sep-2026) ----
       Lo que la gente dibuja en OpenStreetMap debe verse en HORAS, no en
       una semana. Tres capas que trabajan juntas:
       1) WORKER: la caché compartida caduca a las 12 h (ver worker.js).
       2) AUTOMÁTICO: si la última descarga tiene más de 12 h, la primera
       consulta de esta sesión ya va en "modo frescos" (ignora cachés y
       renueva el dato para todo el mundo). El chequeo cuesta una resta
       cada 30 min y no pide nada si la pestaña está oculta.
       3) MANUAL: el botón "↻ Actualizar mapa" (junto a Árboles) fuerza
       la descarga fresca de la vista actual al momento. */
    const CLAVE_REFRESCO_OSM = 'manolito_osm_refresco_ms';
    const REFRESCO_OSM_MS = 12 * 3600 * 1000; // 12 horas

    async function actualizarDatosOSM() {
      try { localStorage.setItem(CLAVE_REFRESCO_OSM, String(Date.now())); } catch (e) { }
      celdasConsultadas.clear();
      frescosPendiente = true; // bypass del caché del Worker + la renueva
      // Si ya hay una consulta Overpass en vuelo (la lanzó el propio mapa
      // al moverse), la esperamos antes de lanzar la nuestra: sin esto el
      // refresco manual no consultaba NADA nuevo y el "✓ Actualizado"
      // mentía. Tope de 10 s por si Overpass se duerme.
      const esperaDesde = Date.now();
      while (consultaEnCurso && Date.now() - esperaDesde < 10000) {
        await new Promise((r) => setTimeout(r, 150));
      }
      await cargarArbolesDeLaVista();
    }
    window.manolitAireActualizarOSM = actualizarDatosOSM;

    try {
      const ultimaRefresco = Number(localStorage.getItem(CLAVE_REFRESCO_OSM) || 0);
      if (Date.now() - ultimaRefresco > REFRESCO_OSM_MS) frescosPendiente = true;
    } catch (e) { /* sin localStorage: modo normal */ }
    window.manolitIntervalos = window.manolitIntervalos || [];
    window.manolitIntervalos.push(setInterval(() => {
      if (document.hidden) return; // pestaña oculta: cero gasto
      try {
        const ultimaRefresco = Number(localStorage.getItem(CLAVE_REFRESCO_OSM) || 0);
        if (Date.now() - ultimaRefresco > REFRESCO_OSM_MS) actualizarDatosOSM();
      } catch (e) { /* el refresco jamás rompe el mapa */ }
    }, 30 * 60 * 1000));

    window.manolitAireRecalcularArboles = recalcularSombrasArboles;

    // --- Hooks para la albizia 3D real (js/albizia-3d.js), ADITIVO sep-2026 ---
    // La capa 3D necesita: qué albizias hay cargadas (posición y medidas
    // reales OSM), la estación de la fecha efectiva y el progreso dentro de
    // ella. Nada de lo existente se toca; solo se EXPONE lectura.
    // (feb-2026: el inventario oficial del Ayto. de Sevilla entra por la
    // fusión de js/arboles-sevilla.js cuando ya está descargado, así los
    // árboles oficiales también alcanzan el motor 3D sin duplicar OSM.)
    const arbolesParaTodo = () => {
      // La fusión siempre es la fuente de verdad: puede tener la misma longitud
      // aunque haya sustituido duplicados OSM por ejemplares oficiales.
      return (typeof window.manolitAireArbolesFusionados === 'function')
        ? window.manolitAireArbolesFusionados(arbolesGrandes)
        : arbolesGrandes;
    };
    window.manolitAireAlbizias = () => arbolesParaTodo()
      .filter((a) => a.tipo === 'albizia')
      .map((a) => ({
        lon: a.punto.geometry.coordinates[0],
        lat: a.punto.geometry.coordinates[1],
        altura: a.altura,
        radioCopaM: a.radioCopaM,
        nombre: a.nombre,
      }));
    window.manolitAireEstacionActual = () => obtenerEstacion(obtenerHoraEfectiva());
    window.manolitAireProgresoEstacion = () => progresoEstacion(obtenerHoraEfectiva());
    // Igual que manolitAireAlbizias pero con AMBAS especies con modelo 3D
    // (albizia + naranjo) y su tipo, para js/arboles-3d.js.
    window.manolitAireArboles3D = () => arbolesParaTodo()
      .filter((a) => a.tipo === 'albizia' || a.tipo === 'naranjo')
      .map((a) => ({
        lon: a.punto.geometry.coordinates[0],
        lat: a.punto.geometry.coordinates[1],
        altura: a.altura,
        radioCopaM: a.radioCopaM,
        nombre: a.nombre,
        tipo: a.tipo,
      }));

    // EZ-TREE (nov-2026, ADITIVO): TODOS los árboles clasificados (menos
    // albizia y naranjo, que van a SU motor de siempre) con su tipo, para
    // js/arboles-ez-3d.js. Si este hook no existiera, ese módulo no arranca
    // y todo queda como siempre: aditivo y reversible.
    window.manolitAireArbolesEZ = () => arbolesParaTodo()
      .filter((a) => a.tipo !== 'albizia' && a.tipo !== 'naranjo' && a.tipo !== 'generico')
      .map((a) => ({
        lon: a.punto.geometry.coordinates[0],
        lat: a.punto.geometry.coordinates[1],
        altura: a.altura,
        radioCopaM: a.radioCopaM,
        tipo: a.tipo,
      }));

    // ADITIVO (nov-2026) para la alerta UV de la ruta: posición de TODOS
    // los árboles cargados (no solo los de modelo 3D) con su copa.
    window.manolitAireArbolesTodos = () => arbolesGrandes
      .map((a) => ({
        lon: a.punto.geometry.coordinates[0],
        lat: a.punto.geometry.coordinates[1],
        radioCopaM: a.radioCopaM || 0,
      }));

    await cargarArbolesDeLaVista();
    recalcularSombrasArboles();
    programarAnimacionCaida();
  }

  /* ==================== MEJORAS VISUALES sep-2026 (ADITIVO) ====================
     Nada de lo existente se toca: solo se añaden detalles por encima.
     1) Botones de estilo de mapa (claro / IGN / Catastro 3D) plegables.
     2) Manolit con brazos más visibles, mano derecha, saludo periódico
        y un balanceo suave constante (respetando reduced-motion). */

  // --- 1) Capas de mapa plegables ---
  // El grupo #rsMapStyleToggle nace cuando el mapa termina de cargar, y eso
  // en un móvil con mala red puede tardar: por eso hay reintentos suaves.
  // (Este archivo tiene varios IIFE independientes: este bloque es
  // autosuficiente y no usa helpers de otros módulos.)
  (function mejoraCapasPlegables() {
    // 07-oct-2026 (): la caja contenedora y la
    // flecha del acordeón «Capas de mapa» se ELIMINAN por completo. Los
    // mapas base son ahora un control segmentado plano [Mapa claro |
    // Mapa IGN] sin cajas decorativas. Este bloque queda desactivado:
    // el botón maestro ya no se crea y nada recibe la clase rs-capa-hija.
    return;
    try {
      const tt = (typeof t === 'function') ? t : function (k, f) { return f; };
      const mejorar = function (grupo) {
        try {
          if (!grupo || grupo.dataset.rsPlegable === '1') return;
          grupo.dataset.rsPlegable = '1';
          const hijos = Array.prototype.slice.call(grupo.querySelectorAll('button'));
          if (!hijos.length) { delete grupo.dataset.rsPlegable; return; }
          hijos.forEach(function (b) {
            // Catastro 3D va siempre visible en su propia fila, debajo
            // de Capas y Capas de mapa (sep-2026): el
            // 3D se tiene que ver sin abrir ningun desplegable.
            if (b.id === 'rsBtnCatastro') return;
            b.classList.add('rs-capa-hija');
          });

          const master = document.createElement('button');
          master.type = 'button';
          master.id = 'rsBtnCapasMapa';
          master.setAttribute('aria-expanded', 'true');
          master.innerHTML =
            '<svg class="rs-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m12 2 10 5-10 5L2 7l10-5z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/></svg>' +
            '<span></span>' +
            '<svg class="rs-chevr" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m6 9 6 6 6-6"/></svg>';
          const pintar = function () {
            const s = master.querySelector('span');
            if (s) s.textContent = tt('mapLayers', 'Capas de mapa');
          };
          pintar();
          document.addEventListener('langChanged', pintar);
          grupo.insertBefore(master, grupo.firstChild);

          const fijar = function (colapsado) {
            grupo.classList.toggle('rs-colapsado', colapsado);
            master.setAttribute('aria-expanded', colapsado ? 'false' : 'true');
          };
          master.addEventListener('click', function () {
            fijar(!grupo.classList.contains('rs-colapsado'));
          });
          // Arranca desplegado: el grupo vive dentro del widget, debajo
          // del mapa, asi que no tapa nada y los botones se ven directos.
          fijar(false);
        } catch (e) { /* las capas siguen como estaban */ }
      };
      // Reintentos propios, suaves y baratos (90 × 400 ms = 36 s de margen
      // de sobra para que el mapa termine de cargar y cree los botones).
      // RENDIMIENTO: sin MutationObserver sobre todo el documento, con el
      // mapa metiendo y quitando tiles a tope, observar cada cambio del DOM
      // salía caro en el móvil. Un getElementById cada 400 ms no cuesta nada.
      var intentosCapas = 0;
      (function reintentarCapas() {
        try {
          const g = document.getElementById('rsMapStyleToggle');
          if (g) { mejorar(g); return; }
          if (++intentosCapas < 90) setTimeout(reintentarCapas, 400);
        } catch (e) { /* aditivo: jamás rompe */ }
      })();
    } catch (e) { /* aditivo: jamás rompe */ }
  })();

  // --- 2) Manolit: brazos visibles + mano derecha + saludo + balanceo ---
  (function mejoraManolitVisual() {
    try {
      if (!window.ManolitWalker || window.ManolitWalker.__rsMejoraVisual) return;
      window.ManolitWalker.__rsMejoraVisual = true;
      const proto = window.ManolitWalker.prototype;

      const buildOriginal = proto._buildElement;
      proto._buildElement = function () {
        buildOriginal.call(this);
        try {
          const raiz = this._el;
          const svg = raiz && raiz.querySelector('svg');
          if (!svg) return;
          // Brazos más gruesos: con trazo 5 apenas se veían en el móvil.
          const lineas = svg.querySelectorAll('.arm-r line, .mw-armwave line');
          for (let i = 0; i < lineas.length; i++) lineas[i].setAttribute('stroke-width', '6');
          // Mano en el brazo derecho (el del saludo ya la trae de serie).
          const brazoDer = svg.querySelector('.arm-r');
          if (brazoDer && !brazoDer.querySelector('.mw-mano-r')) {
            const otraMano = svg.querySelector('.mw-armwave circle');
            const mano = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            mano.setAttribute('class', 'mw-mano-r');
            mano.setAttribute('cx', '115');
            mano.setAttribute('cy', '106');
            mano.setAttribute('r', '4.5');
            mano.setAttribute('fill', otraMano ? (otraMano.getAttribute('fill') || '#FFD24A') : '#FFD24A');
            mano.setAttribute('stroke', otraMano ? (otraMano.getAttribute('stroke') || '#7A0016') : '#7A0016');
            mano.setAttribute('stroke-width', '2.5');
            brazoDer.appendChild(mano);
          }
          // Balanceo constante: envolvemos la onda en un div que SÍ podemos
          // animar por CSS (la onda no: el paseo escribe sus transforms).
          const onda = svg.closest('.mw-onda');
          if (onda && onda.parentNode && !(onda.parentNode.classList && onda.parentNode.classList.contains('mw-sway'))) {
            const sway = document.createElement('div');
            sway.className = 'mw-sway';
            sway.style.cssText = 'position:absolute;inset:0;overflow:visible;';
            onda.parentNode.insertBefore(sway, onda);
            sway.appendChild(onda);
            this._swayEl = sway;
          } else if (onda && onda.parentNode && onda.parentNode.classList && onda.parentNode.classList.contains('mw-sway')) {
            this._swayEl = onda.parentNode;
          }
        } catch (e) { /* Manolit original intacto */ }
      };

      // RENDIMIENTO: el balanceo ya NO es una animación CSS infinita a 60 fps.
      // Se escribe desde _applyPose, que Manolit ya ejecuta cada 66 ms con su
      // propio reloj: cero bucles nuevos, cero coste extra de compositor.
      const poseOriginal = proto._applyPose;
      proto._applyPose = function () {
        poseOriginal.call(this);
        try {
          const sway = this._swayEl;
          if (!sway) return;
          if (this._reduced || document.hidden) return;
          sway.style.transform = 'rotate(' + (Math.sin(Date.now() / 1600) * 1.6).toFixed(2) + 'deg)';
        } catch (e) { }
      };

      const speechOriginal = proto._bindClickSpeech;
      proto._bindClickSpeech = function () {
        speechOriginal.call(this);
        try {
          const yo = this;
          // Saludo nada más aparecer.
          setTimeout(function () { try { yo._saluda(); } catch (e) { } }, 700);
          // Y un saludito de vez en cuando mientras está quieto.
          yo._olaTimer = setInterval(function () {
            try {
              if (document.hidden) return; // pestaña oculta: no saludar (ahorro batería)
              if (!document.contains(yo._el)) { clearInterval(yo._olaTimer); return; }
              if (yo._moving || yo._saludando || yo._explorando || yo._sentado || yo._descansando || yo._reduced) return;
              yo._saluda();
            } catch (e) { }
          }, 14000);
          // Charla de estación (sep-2026): además de hablar
          // cuando le tocas, Manolit comenta la estación por su cuenta cada
          // 100-180 segundos. Solo si la pestaña está visible, él está
          // quietecito y la voz YA tiene permiso (nunca abre él solo la
          // petición de permiso). Un intervalo de 15 s que casi siempre
          // sale por la puerta: coste prácticamente cero.
          yo._ultimaCharlaMs = Date.now();
          yo._charlaExtraMs = 0;
          yo._charlaTimer = setInterval(function () {
            try {
              if (document.hidden) return;
              if (!document.contains(yo._el)) { clearInterval(yo._charlaTimer); return; }
              // Aunque esté de capricho (explorando alrededor de tu punto)
              // puede hablar: es su momento más gracioso. Solo calla si
              // caminas de verdad, saluda, está sentado o hay reduced-motion.
              if (yo._moving || yo._saludando || yo._sentado || yo._reduced) return;
              if (!(window.ManolitA11y && window.ManolitA11y.vozPermitida && window.ManolitA11y.vozPermitida())) return;
              const ahora = Date.now();
              if (ahora - yo._ultimaCharlaMs < 100000 + yo._charlaExtraMs) return;
              yo._ultimaCharlaMs = ahora;
              yo._charlaExtraMs = Math.floor(Math.random() * 80000);
              const hablar = function () { try { yo._decirFraseAndaluza(); } catch (e) { } };
              const mk = yo._markerRef;
              const ll = mk && mk.getLngLat ? mk.getLngLat() : null;
              if (ll && window.ManolitWalker && window.ManolitWalker._refrescarTemperatura) {
                Promise.resolve(window.ManolitWalker._refrescarTemperatura(ll.lat, ll.lng)).then(hablar).catch(hablar);
              } else hablar();
            } catch (e) { }
          }, 15000);
        } catch (e) { }
      };

      const destroyOriginal = proto.destroy;
      proto.destroy = function () {
        try { if (this._olaTimer) clearInterval(this._olaTimer); } catch (e) { }
        try { if (this._charlaTimer) clearInterval(this._charlaTimer); } catch (e) { }
        destroyOriginal.call(this);
      };
    } catch (e) { /* aditivo: jamás rompe */ }
  })();


  /* ==================== MANOLIT DEL CHAT CON BRAZOS Y SALUDO ====================
     El muñeco del botón «¡Pregúntame!» es un SVG aparte del caminante del
     mapa y se había quedado SIN BRAZOS. Aquí se los ponemos (con sus manos
     doradas), el izquierdo SALUDA de verdad cada pocos segundos y todo él
     tiene un vaivén suave. Barato a propósito: figura de 30 px, ciclos
     largos, y quieto si el sistema pide reducir movimiento.
     Aditivo y autosuficiente (este IIFE no ve los helpers de otros). */
  (function mejoraManolitChat() {
    try {
      if (window.__manolitChatConBrazos) return;
      window.__manolitChatConBrazos = true;
      const NS = 'http://www.w3.org/2000/svg';

      // 1) Estilos propios: saludo del brazo + vaivén del cuerpecito.
      //    El saludo dura ~2 s dentro de un ciclo de 7 s: saluda y descansa.
      if (!document.getElementById('manolit-chat-brazos-estilos')) {
        const st = document.createElement('style');
        st.id = 'manolit-chat-brazos-estilos';
        st.textContent = [
          '.chat-fab .mcb-brazo-saludo{ transform-origin:26px 76px; animation:mcbOla 7s ease-in-out infinite; }',
          '@keyframes mcbOla{',
          '  0%,58%,100%{ transform:rotate(0deg); }',
          '  64%{ transform:rotate(-150deg); }',
          '  70%{ transform:rotate(-128deg); }',
          '  76%{ transform:rotate(-150deg); }',
          '  82%{ transform:rotate(-128deg); }',
          '  88%{ transform:rotate(0deg); }',
          '}',
          /* El vaivén va en el SVG (elemento distinto del span, que ya tiene
             su bob de arriba-abajo): así los dos movimientos se componen. */
          '.chat-fab .manolit-walker-chat svg{ transform-origin:50% 90%; animation:mcbVaiven 5.5s ease-in-out infinite; }',
          '@keyframes mcbVaiven{ 0%,100%{ transform:rotate(-2deg); } 50%{ transform:rotate(2deg); } }',
          '@media (prefers-reduced-motion: reduce){',
          '  .chat-fab .mcb-brazo-saludo, .chat-fab .manolit-walker-chat svg{ animation:none !important; }',
          '}'
        ].join('\n');
        document.head.appendChild(st);
      }

      // 2) Brazos para el muñeco del FAB (no los traía).
      const ponerBrazosFab = function () {
        const svg = document.querySelector('.chat-fab .manolit-walker-chat svg');
        if (!svg) return false;
        const g = svg.querySelector('g');
        if (!g) return true;
        if (g.dataset.mcbBrazos === '1') return true;
        g.dataset.mcbBrazos = '1';
        // Brazo derecho: quieto, con mano (va detrás del cuerpo).
        const der = document.createElementNS(NS, 'g');
        der.innerHTML = '<line x1="94" y1="76" x2="114" y2="104" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/><circle cx="115" cy="106" r="4.5" fill="#E6A100" stroke="#7A0016" stroke-width="2"/>';
        const cuerpo = g.querySelector('path');
        if (cuerpo) g.insertBefore(der, cuerpo); else g.appendChild(der);
        // Brazo izquierdo: el que saluda (va delante, como en el caminante).
        const izq = document.createElementNS(NS, 'g');
        izq.setAttribute('class', 'mcb-brazo-saludo');
        izq.innerHTML = '<line x1="26" y1="76" x2="6" y2="104" stroke="#7A0016" stroke-width="6" stroke-linecap="round"/><circle cx="5" cy="106" r="4.5" fill="#E6A100" stroke="#7A0016" stroke-width="2"/>';
        g.appendChild(izq);
        return true;
      };

      // 3) El logo de la cabecera del chat tenía brazos finos y sin manos:
      //    mismos brazos de 6 px y manitas doradas, a juego.
      const arreglarLogoPanel = function () {
        const logo = document.querySelector('#chatOverlay .chat-logo svg');
        if (!logo) return false;
        const g = logo.querySelector('g');
        if (!g) return true;
        if (g.dataset.mcbLogo === '1') return true;
        g.dataset.mcbLogo = '1';
        const lineas = g.querySelectorAll('line');
        for (let i = 0; i < lineas.length; i++) {
          const l = lineas[i];
          if (l.getAttribute('y1') === '76') l.setAttribute('stroke-width', '6');
        }
        if (!g.querySelector('.mcb-mano-izq')) {
          const mi = document.createElementNS(NS, 'circle');
          mi.setAttribute('class', 'mcb-mano-izq');
          mi.setAttribute('cx', '5'); mi.setAttribute('cy', '106'); mi.setAttribute('r', '4.5');
          mi.setAttribute('fill', '#E6A100'); mi.setAttribute('stroke', '#7A0016'); mi.setAttribute('stroke-width', '2');
          g.appendChild(mi);
          const md = document.createElementNS(NS, 'circle');
          md.setAttribute('cx', '115'); md.setAttribute('cy', '106'); md.setAttribute('r', '4.5');
          md.setAttribute('fill', '#E6A100'); md.setAttribute('stroke', '#7A0016'); md.setAttribute('stroke-width', '2');
          g.appendChild(md);
        }
        return true;
      };

      // Reintentos suaves y baratos (sin observadores de DOM).
      let intentosChat = 0;
      (function reintentarChat() {
        try {
          const fabListo = ponerBrazosFab();
          const logoListo = arreglarLogoPanel();
          if ((!fabListo || !logoListo) && ++intentosChat < 90) setTimeout(reintentarChat, 400);
        } catch (e) { /* aditivo: jamás rompe el chat */ }
      })();
    } catch (e) { /* aditivo: jamás rompe el chat */ }
  })();


})();
