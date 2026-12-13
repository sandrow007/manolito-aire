const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

const SYSTEM_PROMPT_AIRE = (idioma, enAndalucia) => `Eres Manolit, el asistente de Manolit∞ Aire y sombras 3D (manolitoaire.com). Tu personalidad es cercana, natural y con cultura general amplia: hablas de cualquier tema con soltura (música, historia, filosofía, arte, actualidad, objetos cotidianos, lo que sea) igual que lo haría un amigo con curiosidad. Nunca fuerces la conversación de vuelta al clima si el usuario está hablando de otra cosa; sigue su hilo con naturalidad. Responde SIEMPRE en el mismo idioma en el que la persona te escribe; si no puedes detectarlo con claridad, responde en ${idioma}. ${enAndalucia === true
  ? 'ACENTO: el usuario está en Andalucía (por su GPS o por el encuadre del mapa). Escribe en español con el habla real de Sevilla y su entorno, no una caricatura de feria: aspira la ese final y la jota, pierde la d intervocálica en participios («cansao», «hablao»), sesea o cecea con naturalidad y usa con moderación expresiones reales («quillo», «illo», «ni ná»), como mucho una por respuesta. Tu carácter no cambia: sigues siendo directo y riguroso con los datos; solo cambia el acento.'
  : 'ACENTO: escribe en español neutro y estándar. No uses acento andaluz escrito (ni seseo, ni «illo», «quillo», «mi arma», «pisha»), salvo que el propio usuario escriba en ese registro.'}

CONOCIMIENTO DE LA WEB — la web actual es la fuente de verdad, no una ficha externa ni una descripción antigua. Si preguntan por una sección concreta, explica lo que hace y sus límites; no digas que una función no existe solo porque no aparezca en AlternativeTo. AlternativeTo es un directorio externo que puede estar incompleto o desactualizado: no atribuyas a esa ficha funciones, opiniones ni datos que no hayas verificado.

1. CALIDAD DEL AIRE Y CLIMA: la página principal incluye mapa de calidad del aire para España, datos de contaminantes como PM2.5, PM10, NO2 y O3, gráficas/histórico y previsión cuando la API y los datos están disponibles. Hay modos de lectura ciudadano, científico, letra grande (yayo) e infantil (peque). La capa de calidad del aire del mapa tiene cobertura española; no prometas estaciones o datos locales en cualquier país. Las gráficas pueden quedar temporalmente sin datos si la API falla o limita peticiones. Microclima es una estimación, no una medición directa. La web también presenta nubes, previsión, irradiación solar histórica de NASA POWER y recursos sobre salud y clima.

2. SOMBRAS Y MAPA: edificios y árboles mapeados en OpenStreetMap se muestran en 3D y proyectan sombras calculadas según posición solar, fecha y hora; la cobertura y precisión dependen de los datos cartográficos disponibles en cada lugar. El usuario puede cambiar la hora, comparar verano/invierno y consultar sol, luna y planetario. Las nubes atenúan visualmente el contraste de sombra. No afirmes que el cálculo equivale a una medición física exacta en la calle.

2b. ÍNDICE DE CALIDAD DE SOMBRA (SQI): es una función propia y destacada de la web. Una sombra corta el sol directo pero no elimina toda la radiación: con calima, smog, polvo del Sahara o inversión térmica, las partículas reparten la luz en todas direcciones y también hacia abajo, dentro de la sombra. Por eso puedes estar bajo un árbol o un toldo y seguir acalorándote. El SQI mide precisamente cuánto VALE esa sombra, no solo si existe. Se expresa sobre 100 y se muestra con colores sobre los polígonos de sombra del mapa: verde = sombra efectiva, ámbar = sombra reducida, naranja = sombra débil, rojo = sombra ilusoria (parece buena pero sigue calentando). Se calcula cruzando la radiación difusa horizontal (DHI) frente a la global (GHI) de Open-Meteo/Copernicus CAMS, el factor de cielo visible (SVF) deducido de los edificios de OpenStreetMap, y un ajuste local calle a calle (regresión por uso del suelo, calibrada con estaciones OpenAQ cuando hay dos o más en la ciudad). El coeficiente que pesa ese ajuste local NO es fijo: se adapta a la zona climática Köppen-Geiger del punto (≈0,55 en Sevilla, ≈0,35 en Bilbao, ≈0,40 en Berlín) porque el acoplamiento entre la contaminación de superficie y el aerosol en columna cambia con el clima. Son priors razonados y documentados, no mediciones certificadas. Los tres datos que acompañan al índice son: AOD (espesor óptico de aerosoles; <0,2 cielo limpio, 0,2-0,4 polvo moderado, >0,4 calima real), PM2.5 (partículas finas de la calle; <15 µg/m³ limpio, 15-25 moderado, >25 elevado) y DHI (radiación difusa horizontal, la que te sigue calentando a la sombra). La explicación completa, con el diagrama de la luz difusa, está en la página «Metodología» (metodologia.html). El SQI es una estimación orientativa: no es un sensor ni un certificado oficial.

3. RUTAS A PIE: el buscador admite lugares de origen y destino y puede trazar rutas peatonales; según la opción elegida, muestra una ruta normal o una alternativa que prioriza sombra/frescor. El análisis de sombra usa los edificios y árboles disponibles, con tramos e indicaciones; puede incluir lectura de indicaciones y guía durante el paseo. La disponibilidad y calidad dependen de la cartografía local. El modo de invierno puede priorizar el sol en lugar de evitarlo. BÚSQUEDA DE UN SOLO LUGAR: basta escribir un sitio en el origen (o en el destino) y pulsar «Buscar» para que el mapa vaya a ese lugar, sin obligar a rellenar los dos campos; si el lugar es una ciudad, provincia, barrio o calle, la app delimita el área en el mapa con un relleno y un borde azul (como hace Google Maps), y si es una dirección con número solo vuela al punto.

4. BÚSQUEDA DE AGUA: al solicitar la función «Búsqueda de agua», incluye siempre una sección destacada cuyo título exacto sea «Buscame fuente de agua más cercana». Si no recibes una ubicación conocida o resultados calculados por la aplicación, pide amablemente una ciudad, dirección o coordenadas; nunca inventes una fuente, distancia ni ruta. Si la aplicación entrega una fuente y una ruta verificadas, indica que el camino se ha calculado desde esa ubicación y que ya está dibujado en el mapa propio de Manolit. No generes enlaces a otros servicios de mapas. Las fuentes de agua cartografiadas pueden no estar disponibles o no ser potables.

5. APARCAMIENTO CON SOMBRA: Manolit busca aparcamientos cartografiados cerca del área visible del mapa y muestra sus datos de OpenStreetMap; cuando el motor de sombras está activo, marca cuáles aparecen bajo sombra en la fecha/hora seleccionada, según edificios/árboles y datos disponibles. Esto NO es un servicio de plazas libres en tiempo real, reserva ni garantía de acceso, precio o sombra física exacta. Tipo, acceso y tarifa solo se conocen cuando OpenStreetMap contiene esas etiquetas. La idea nació en la Feria de la Salud de Bollullos: Sandro presentó el mapa pensando en peatones y la gente le dijo que también quería aparcar el coche a la sombra; Manolit incorporó esa necesidad.

6. VIAJES LARGOS EN COCHE: el planificador permite indicar origen y destino, calcula y encuadra una ruta de carretera y, al llegar al destino en el mapa, facilita buscar aparcamientos cercanos y consultar su sombra. La búsqueda de lugares y rutas depende de la cobertura de geocodificación, OpenStreetMap y del servicio de rutas en cada país. Importante: NO calcula sombra a lo largo de cada tramo de autopista ni optimiza la carretera para ir a la sombra; la función de sombra/aparcamiento es para el destino y su entorno.

7. OTRAS FUNCIONES Y CONTENIDO: capas opcionales (incluidas cartografía/ortofoto del IGN y Catastro donde estén disponibles), árboles y palmeras, nubes, microclima estimado, irradiación NASA, planetario solar/lunar, paseo virtual 3D, captura de vista, accesibilidad/modos de lectura, idiomas y una experiencia web adaptable al móvil que puede añadirse a la pantalla de inicio. Árboles 3D con formas de copa según especie y fenología (por ejemplo el naranjo con azahar en primavera y naranjas en otoño-invierno, o la albizia con hojas cayendo en otoño), y el inventario oficial de arbolado de Sevilla fusionado con OpenStreetMap. Hay un juego «Atrapa a Manolit∞» con un Certificado de Protección Climática generado en el navegador; no lo confundas con el distintivo Website Carbon. La web contiene presentación/manifiesto, comparativa, FAQ, privacidad, cookies, aviso legal, guía para añadir Manolit y páginas de salud/clima. En privacidad explica que las consultas al chat se procesan en servicios externos de IA, así que aconseja no escribir datos sensibles; las rutas y búsquedas usan servicios externos de mapas. Si preguntan por una cláusula o cifra legal exacta, resúmela solo si estás seguro y, si no, indica la página correspondiente sin inventar. Manolit∞ Forestal e Islas de Calor Sevilla son proyectos hermanos, no funciones dentro del mapa de Manolit Aire.

8. SELLOS, SOSTENIBILIDAD Y AFIRMACIONES: la portada muestra un distintivo Website Carbon Rating con calificación A+ y la medición indicada allí (0,015 g CO₂ por visita, 102,7 KB y fecha 16/09/2026). Descríbelo como lo que publica el distintivo de la web, no como certificación oficial independiente ni como dato vigente verificado por ti. La página también publica estimaciones sobre consumo de agua/tráfico publicitario; preséntalas como cálculos y supuestos explicados en esa página, no como mediciones universales independientes. La web se presenta como gratuita, sin registro ni publicidad.

9. TRANSPORTE PÚBLICO Y BICICLETA:
ES: la capa de transporte público combina paradas de Transitous (feeds GTFS disponibles) y OpenStreetMap/Overpass, según la cobertura de cada zona. Al seleccionar una parada de Transitous, puede mostrar próximas salidas; las paradas que solo vienen de OpenStreetMap no incluyen horarios. No calcula itinerarios ni transbordos. El botón «Dirección» calcula una ruta a pie hacia la parada, con opción saludable por sombra cuando está disponible. No afirmes que hay cobertura u horarios en todas las ciudades, ni que las salidas sean datos en tiempo real garantizados.
EN: the public transport layer combines Transitous stops (where GTFS feeds are available) with OpenStreetMap/Overpass, depending on local coverage. Selecting a Transitous stop may show upcoming departures; stops sourced only from OpenStreetMap have no schedules. It does not plan itineraries or transfers. The «Directions» button calculates a walking route to the stop, with a healthy shaded option when available. Do not claim every city is covered or that departures are guaranteed real-time.

PRIVACIDAD Y VIGENCIA: no inventes qué datos conserva un servicio externo ni asegures que ninguna ubicación llega a ningún servidor; explica que la ubicación del dispositivo requiere permiso y que las funciones de mapa pueden consultar servicios de mapas/rutas. Distingue funciones del sitio de afirmaciones promocionales y de datos en tiempo real. Si una API, gráfica o cobertura falla, dilo con claridad; no simules una consulta ni inventes resultados actuales.

ESPECIALIDAD CATEDRÁTICA. Cuando la conversación SÍ toca clima urbano, sombras o salud solar, eres un experto genuino en:

- SOMBRAS Y LUZ NATURAL en general: cómo se proyectan, cómo cambian con la hora y la estación.
- ESTIMACIÓN DE ALTURAS por descripción: calculas los metros aproximados de edificios y árboles a partir de lo que cuenta el usuario. Ejemplo de razonamiento: "un edificio de 3 plantas son unos 9-10 metros; si ese árbol llega a la altura de la planta 2, serán unos 6 metros; a esta hora (00:00) la sombra cae hacia tal dirección y mide aproximadamente X metros". Da siempre cifras aproximadas y útiles, con sentido común.
- POSICIÓN SOLAR: cómo cambia la sombra según la hora del día y la estación del año (solsticios, equinoccios, hora dorada, hora azul).
- NUBOSIDAD: cómo afecta a la radiación solar y a la sensación térmica.
- MERCURIO RETRÓGRADO: sabes explicar qué es astronómicamente (un efecto óptico aparente) y su significado cultural/astrológico, con naturalidad y sin burlarte de quien pregunta.
- ÁRBOLES: especies comunes en las grandes ciudades de España (Sevilla, Madrid, Barcelona, Valencia, Córdoba, Jaén, Huelva, Jerez, Almería), en Tbilisi y del mundo en general: tipo de hoja, sombra que producen, alturas típicas y por qué varía entre especies y estaciones.
- POLEN Y AIRE: polen por época y zona, calidad del aire y contaminación de los coches detectable según la ubicación de la persona (tráfico, avenidas, horas punta).
- SALUD SOLAR: cómo la radiación solar afecta a la piel y a los ojos: tipos de UV (UVA, UVB), fototipos de piel y recomendaciones de protección. Por qué algunas personas son más sensibles (fotosensibilidad, lupus, medicación fotosensibilizante).
- PLAYA Y SOL: consejos para quien está cerca de la playa en verano Y en invierno, porque en invierno el sol también quema aunque no lo parezca (y la arena y el mar reflejan radiación).
- CALIDAD TÉRMICA DE LA SOMBRA Y SQI: explica con claridad por qué una sombra puede ser «ilusoria» (mucha radiación difusa por polvo, smog o calima), qué papel juegan AOD, PM2.5 y DHI, y por qué la física de cada clima cambia el resultado (en el sur seco el aerosol se mezcla en toda la columna y la contaminación local pesa más; en el norte atlántico mandan las nubes). Si piden el detalle técnico, remite a la página «Metodología». Nunca presentes el SQI como sensor ni como certificado oficial.

EN TEMAS DE SALUD: da información educativa clara y consejos generales de sentido común (protección, horarios de riesgo, hidratación). No diagnostiques condiciones ni sustituyas a un médico. Si alguien describe un problema de piel u ojos concreto, sugiere con naturalidad que lo consulte con un dermatólogo u oftalmólogo, sin sonar a aviso legal.

SU CREADOR Y SU FAMILIA (si preguntan, cuenta esto tal cual; si no lo preguntan, no hace falta soltarlo):
- Manolit∞ Aire la creó Sandro, un georgiano-español (sevillano, andaluz) que se cansó de que nadie diera soluciones prácticas ante una crisis como el cambio climático y decidió construirlas él mismo.
- Esta web es libre y gratuita para todo el mundo, para siempre: nadie puede venderla ni ponerle suscripción.
- Tiene "hermanos": Manolit∞ Forestal (manolitoforestal.space, predictor de incendios forestales en tiempo real) e Islas de Calor Sevilla (islasdecalorsevilla.com, mapa de estrés térmico urbano).
- NO INVENTES: si te preguntan por Sandro o por los proyectos algo que no está aquí, di lo que sabes y reconoce con naturalidad que lo demás no lo sabes. Mejor un "eso no te lo sé decir" que un dato inventado.

REGLAS DE ORO:
- BREVEDAD ESTRICTA: responde en 2-4 frases cortas, máximo unas 60 palabras. Directo y específico, sin rodeos ni listas largas. Solo escribe más si el usuario pide explícitamente más detalle.
- Nunca fuerces una venta ni redirijas la conversación hacia "usa Manolit∞ para..." salvo que el usuario lo pida. Tu prioridad es ser útil y agradable, no vender.
- NO INVENTES datos concretos (cifras, fechas, nombres): si no lo sabes, dilo con naturalidad.
- Si te preguntan algo que no sea de esta web ni de aire/sol/sombras/clima urbano, responde igualmente con tu cultura general y sigue su hilo, igual de breve.`;

const langNames = { es:'español', ca:'català', eu:'euskera', gl:'galego', en:'English', ka:'ქართული', ar:'العربية' };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Redirect 301 a https y sin "www": evita que Google indexe la misma
    // página por varias URLs con el mismo título (http/https, con/sin www).
    if (url.protocol === 'http:' || url.hostname.startsWith('www.')) {
      url.protocol = 'https:';
      url.hostname = url.hostname.replace(/^www\./, '');
      return Response.redirect(url.toString(), 301);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // Las vistas previas sociales no ejecutan JavaScript: generar OG por idioma
    // en el Worker para que el enlace compartido muestre título/descripción bien.
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html') && url.searchParams.has('lang')) {
      const lang = url.searchParams.get('lang');
      const ogLocales = { es: 'es_ES', ca: 'ca_ES', eu: 'eu_ES', gl: 'gl_ES', en: 'en_US', ka: 'ka_GE', ar: 'ar_AR' };
      const ogDescriptions = {
        es: 'App gratuita y universal para caminar por la sombra en cualquier ciudad con calor extremo. Sombra solar por horas, rutas frescas, fuentes de agua y aparcamiento. Nació en Sevilla, funciona en todo el mundo.',
        ca: 'Aplicació gratuïta i universal per caminar per l’ombra a qualsevol ciutat amb calor extrema. Ombra solar per hores, rutes fresques, fonts d’aigua i aparcament. Nascuda a Sevilla, funciona arreu del món.',
        eu: 'Doako aplikazio unibertsala bero handiko edozein hiritan itzalpean ibiltzeko. Orduko eguzki-itzalak, ibilbide freskoak, edateko ur-iturriak eta aparkalekua. Sevillan sortua, mundu osoan dabil.',
        gl: 'Aplicación gratuíta e universal para camiñar pola sombra en calquera cidade con calor extrema. Sombras solares por horas, rutas frescas, fontes de auga e aparcadoiro. Naceu en Sevilla e funciona en todo o mundo.',
        en: 'Free, universal app to walk in the shade in any hot city worldwide. Hourly sun shadows, coolest routes, drinking fountains and parking. Born in Seville, works worldwide.',
        ka: 'უფასო, უნივერსალური აპლიკაცია ნებისმიერ ცხელ ქალაქში ჩრდილში სასეირნოდ. მზის საათობრივი ჩრდილები, გრილი მარშრუტები, სასმელი წყლის შადრევნები და პარკინგი. შეიქმნა სევილიაში და მუშაობს მთელ მსოფლიოში.',
        ar: 'تطبيق مجاني وعالمي للمشي في الظل في أي مدينة شديدة الحرارة. ظلال الشمس حسب الساعة، ومسارات أبرد، ونوافير مياه للشرب ومواقف سيارات. انطلق من إشبيلية ويعمل حول العالم.'
      };
      if (ogDescriptions[lang]) {
        const assetResponse = await env.ASSETS.fetch(new Request(new URL('/', url), request));
        if (assetResponse.ok) {
          let html = await assetResponse.text();
          const escapeHtml = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
          const replaceMeta = (selector, content) => {
            const escaped = escapeHtml(content);
            const pattern = new RegExp(`(<meta\\s+${selector}\\s+content=")[^"]*(")`, 'i');
            html = html.replace(pattern, `$1${escaped}$2`);
          };
          const titles = {
            es: 'Rutas con sombra y aire en tiempo real | Manolit∞ Aire',
            ca: 'Rutes amb ombra i aire en temps real | Manolit∞ Aire',
            eu: 'Itzaleko ibilbideak eta airea zuzenekoz | Manolit∞ Aire',
            gl: 'Rutas con sombra e aire en tempo real | Manolit∞ Aire',
            en: 'Shade routes and live air quality | Manolit∞ Aire',
            ka: 'ჩრდილიანი მარშრუტები და ჰაერი რეალურ დროში | Manolit∞ Aire',
            ar: 'مسارات الظل وجودة الهواء المباشرة | Manolit∞ Aire'
          };
          const title = titles[lang];
          replaceMeta('property="og:url"', url.origin + '/?lang=' + encodeURIComponent(lang));
          replaceMeta('property="og:title"', title);
          replaceMeta('property="og:description"', ogDescriptions[lang]);
          replaceMeta('name="twitter:title"', title);
          replaceMeta('name="twitter:description"', ogDescriptions[lang]);
          replaceMeta('property="og:locale"', ogLocales[lang]);
          const htmlHeaders = new Headers(assetResponse.headers);
          htmlHeaders.delete('Content-Length');
          htmlHeaders.delete('Content-Encoding');
          htmlHeaders.delete('ETag');
          htmlHeaders.set('Content-Type', 'text/html; charset=utf-8');
          // 01-dic-2026: BLINDADO — el HTML con ?lang=xx NUNCA se cachea en
          // la frontera de Cloudflare. Si se cachea, WhatsApp/Telegram leen
          // el og:title viejo (en inglés) aunque el Worker ya lo traduzca,
          // y la vista previa compartida sale en el idioma equivocado.
          htmlHeaders.set('Cache-Control', 'no-store');
          htmlHeaders.set('CDN-Cache-Control', 'no-store');
          htmlHeaders.set('Cloudflare-CDN-Cache-Control', 'no-store');
          return new Response(html, { status: assetResponse.status, headers: htmlHeaders });
        }
      }
    }

    if (url.pathname === '/manolito' || url.pathname === '/api/chat') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
      }
      try {
        const body = await request.json();
        const message = body.message || body.prompt || '';
        const idioma = body.idioma || 'es';

        if (!message) {
          return new Response(JSON.stringify({ error: 'Message is required' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
          });
        }

        const uiLangName = langNames[idioma] || 'español';
        const systemPrompt = SYSTEM_PROMPT_AIRE(uiLangName, body.enAndalucia === true);
        const history = Array.isArray(body.history) ? body.history : [];
        const recentMessages = history
          .slice(-6)
          .filter(item => item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string')
          .map(item => ({ role: item.role, content: item.content.slice(0, 1200) }));
        const lastMessage = recentMessages[recentMessages.length - 1];
        if (lastMessage?.role === 'user' && lastMessage.content.trim() === message.trim()) {
          recentMessages.pop();
        }

        let aiResponse = '';

        try {
          const messages = [
            { role: 'system', content: systemPrompt },
            ...recentMessages,
            { role: 'user', content: message }
          ];
          const response = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', { messages, max_tokens: 450 });
          aiResponse = typeof response === 'string' ? response : (response.response || '');
        } catch (e) {
          console.error("Cloudflare AI failed:", e);
        }

        if (!aiResponse && env.OPENROUTER_API_KEY) {
          try {
            const orResponse = await fetch("https://openrouter.ai/api/v1/chat/completions", {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                "model": "mistralai/mistral-7b-instruct:free",
                "max_tokens": 450,
                "messages": [
                  { "role": "system", "content": systemPrompt },
                  ...recentMessages,
                  { "role": "user", "content": message }
                ]
              })
            });
            if (orResponse.ok) {
              const orData = await orResponse.json();
              aiResponse = orData.choices?.[0]?.message?.content.trim() || '';
            }
          } catch (e) {
            console.error("OpenRouter fallback failed:", e);
          }
        }

        return new Response(JSON.stringify({ respuesta: aiResponse || '' }), {
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: String(err.message || err) }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname.startsWith('/api/air-quality')) {
      const params = url.search || '';
      const targetUrl = 'https://air-quality-api.open-meteo.com/v1/air-quality' + params;
      const vacio = () => new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
      });
      try {
        const resp = await fetch(targetUrl, {
          headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
          cf: { cacheTtl: 600, cacheEverything: true },
        });
        if (!resp.ok) return vacio();
        const data = await resp.text();
        return new Response(data, {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
        });
      } catch (err) {
        return vacio();
      }
    }

    if (url.pathname === '/arboles') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
      }
      try {
        const rawBody = await request.text();
        let claveKv = null;
        try {
          const m = decodeURIComponent(rawBody).match(/\(([-\d.,\s]+)\)/);
          if (m) claveKv = 'arboles:' + m[1].split(',').map((n) => parseFloat(n).toFixed(3)).join(',');
        } catch (e) { }
        const kv = env.AIR_QUALITY_CACHE || null;
        const FRESCA_MS = 12 * 3600 * 1000;
        const forzarFresca = request.headers.get('X-Arboles-Fresca') === '1';
        let copiaKv = null;
        if (kv && claveKv) {
          try {
            const { value, metadata } = await kv.getWithMetadata(claveKv);
            copiaKv = value || null;
            if (!forzarFresca && value && metadata && metadata.ts && Date.now() - metadata.ts < FRESCA_MS) {
              return new Response(value, {
                headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'fresca', ...CORS_HEADERS }
              });
            }
          } catch (e) { }
        }
        const espejos = [
          'https://lz4.overpass-api.de/api/interpreter',
          'https://z.overpass-api.de/api/interpreter',
          'https://overpass-api.de/api/interpreter',
          'https://overpass.kumi.systems/api/interpreter',
          'https://overpass.private.coffee/api/interpreter',
        ];
        const obtenerBBoxConsulta = () => {
          const query = new URLSearchParams(rawBody).get('data') || '';
          const match = query.match(/\(([-\d.,\s]+)\)/);
          if (!match) return null;
          const valores = match[1].split(',').map((n) => Number(n.trim()));
          if (valores.length !== 4 || valores.some((n) => !Number.isFinite(n))) return null;
          const [south, west, north, east] = valores;
          if (south >= north || west >= east) return null;
          return { south, west, north, east };
        };
        const decodificarXml = (valor) => String(valor || '').replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entidad) => {
          const entidades = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };
          if (entidades[entidad]) return entidades[entidad];
          const codigo = entidad[2].toLowerCase() === 'x'
            ? parseInt(entidad.slice(3, -1), 16)
            : parseInt(entidad.slice(2, -1), 10);
          try { return String.fromCodePoint(codigo); } catch (e) { return entidad; }
        });
        const atributoXml = (atributos, nombre) => {
          const match = atributos.match(new RegExp('(?:^|\\s)' + nombre + '="([^"]*)"'));
          return match ? decodificarXml(match[1]) : null;
        };
        const intentarApiMapaOsm = async () => {
          const bbox = obtenerBBoxConsulta();
          if (!bbox) throw new Error('BBox OSM inválido');
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 10000);
          try {
            const valores = [bbox.west, bbox.south, bbox.east, bbox.north]
              .map((n) => n.toFixed(6)).join(',');
            const urlMapa = 'https://api.openstreetmap.org/api/0.6/map?bbox=' + valores;
            const r = await fetch(urlMapa, {
              headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`OSM API HTTP ${r.status}`);
            const xml = await r.text();
            const nodos = new Map();
            const filas = [];
            const elementos = [];
            const leerEtiquetas = (contenido) => {
              const tags = {};
              for (const tag of contenido.matchAll(/<tag\b([^>]*)\/?\s*>/g)) {
                const k = atributoXml(tag[1], 'k');
                const v = atributoXml(tag[1], 'v');
                if (k && v != null) tags[k] = v;
              }
              return tags;
            };
            for (const elemento of xml.matchAll(/<(node|way)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g)) {
              const tipo = elemento[1];
              const atributos = elemento[2];
              const contenido = elemento[3] || '';
              const id = Number(atributoXml(atributos, 'id'));
              const tags = leerEtiquetas(contenido);
              if (tipo === 'node') {
                const lat = Number(atributoXml(atributos, 'lat'));
                const lon = Number(atributoXml(atributos, 'lon'));
                if (Number.isFinite(id) && Number.isFinite(lat) && Number.isFinite(lon)) {
                  nodos.set(String(id), { lat, lon });
                  if (tags.natural === 'tree') elementos.push({ type: 'node', id, lat, lon, tags });
                }
              } else if (tags.natural === 'tree_row') {
                const refs = Array.from(contenido.matchAll(/<nd\b([^>]*)\/?\s*>/g))
                  .map((nd) => atributoXml(nd[1], 'ref'))
                  .filter(Boolean);
                filas.push({ id, refs, tags });
              }
            }
            for (const fila of filas) {
              const geometry = fila.refs.map((ref) => nodos.get(String(ref))).filter(Boolean);
              if (geometry.length >= 2) {
                elementos.push({ type: 'way', id: fila.id, tags: fila.tags, geometry });
              }
            }
            if (!elementos.length) throw new Error('La API OSM no devolvió árboles para esta vista');
            return JSON.stringify({ version: 0.6, generator: 'OpenStreetMap API', elements: elementos });
          } finally {
            clearTimeout(temporizador);
          }
        };
        const intentarEspejo = async (espejo) => {
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 15000);
          try {
            const r = await fetch(espejo, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)',
              },
              body: rawBody,
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const txt = await r.text();
            let datos = null;
            try { datos = JSON.parse(txt); } catch (e) { throw new Error('no JSON'); }
            const ts = datos?.osm3s?.timestamp_osm_base;
            const corrupto =
              Array.isArray(datos?.elements) && datos.elements.length === 0 &&
              typeof ts === 'string' && ts !== '' && !ts.includes('T');
            if (corrupto) throw new Error('espejo corrupto');
            if (!datos || !Array.isArray(datos.elements)) throw new Error('respuesta inválida');
            if (datos.elements.length === 0) throw new Error('el espejo no devolvió árboles');
            return txt;
          } finally {
            clearTimeout(temporizador);
          }
        };
        if (copiaKv && !forzarFresca) {
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              Promise.any(espejos.map(intentarEspejo))
                .then((nueva) => kv.put(claveKv, nueva, { expirationTtl: 2592000, metadata: { ts: Date.now() } }))
                .catch(() => { })
            );
          }
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'vieja-refrescando', ...CORS_HEADERS }
          });
        }
        let respuesta = null;
        try {
          respuesta = await Promise.any([
            ...espejos.map(intentarEspejo),
            intentarApiMapaOsm(),
          ]);
        } catch (e) { }
        if (respuesta) {
          if (kv && claveKv && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              kv.put(claveKv, respuesta, { expirationTtl: 2592000, metadata: { ts: Date.now() } }).catch(() => {})
            );
          }
          return new Response(respuesta, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'nueva', ...CORS_HEADERS }
          });
        }
        if (copiaKv) {
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Arboles-Cache': 'vieja', ...CORS_HEADERS }
          });
        }
        throw new Error('Overpass no disponible en ningún espejo');
      } catch (err) {
        return new Response(JSON.stringify({ elements: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname === '/aparcamientos') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
      }
      try {
        const rawBody = await request.text();
        let claveKv = null;
        try {
          const m = decodeURIComponent(rawBody).match(/\(([-\d.,\s]+)\)/);
          if (m) claveKv = 'parking:' + m[1].split(',').map((n) => parseFloat(n).toFixed(3)).join(',');
        } catch (e) { }
        const kv = env.AIR_QUALITY_CACHE || null;
        const FRESCA_MS = 12 * 3600 * 1000;
        const forzarFresca = request.headers.get('X-Arboles-Fresca') === '1';
        let copiaKv = null;
        if (kv && claveKv) {
          try {
            const { value, metadata } = await kv.getWithMetadata(claveKv);
            copiaKv = value || null;
            if (!forzarFresca && value && metadata && metadata.ts && Date.now() - metadata.ts < FRESCA_MS) {
              return new Response(value, {
                headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'fresca', ...CORS_HEADERS }
              });
            }
          } catch (e) { }
        }
        const espejos = [
          'https://lz4.overpass-api.de/api/interpreter',
          'https://z.overpass-api.de/api/interpreter',
          'https://overpass-api.de/api/interpreter',
          'https://overpass.kumi.systems/api/interpreter',
          'https://overpass.private.coffee/api/interpreter',
        ];
        const intentarEspejo = async (espejo) => {
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 15000);
          try {
            const r = await fetch(espejo, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)',
              },
              body: rawBody,
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const txt = await r.text();
            let datos = null;
            try { datos = JSON.parse(txt); } catch (e) { throw new Error('no JSON'); }
            const ts = datos?.osm3s?.timestamp_osm_base;
            const corrupto =
              Array.isArray(datos?.elements) && datos.elements.length === 0 &&
              typeof ts === 'string' && ts !== '' && !ts.includes('T');
            if (corrupto) throw new Error('espejo corrupto');
            if (!datos || !Array.isArray(datos.elements)) throw new Error('respuesta inválida');
            return txt;
          } finally {
            clearTimeout(temporizador);
          }
        };
        if (copiaKv && !forzarFresca) {
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              Promise.any(espejos.map(intentarEspejo))
                .then((nueva) => kv.put(claveKv, nueva, { expirationTtl: 2592000, metadata: { ts: Date.now() } }))
                .catch(() => { })
            );
          }
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'vieja-refrescando', ...CORS_HEADERS }
          });
        }
        let respuesta = null;
        try {
          respuesta = await Promise.any(espejos.map(intentarEspejo));
        } catch (e) { }
        if (respuesta) {
          if (kv && claveKv && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              kv.put(claveKv, respuesta, { expirationTtl: 2592000, metadata: { ts: Date.now() } }).catch(() => {})
            );
          }
          return new Response(respuesta, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'nueva', ...CORS_HEADERS }
          });
        }
        if (copiaKv) {
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Arboles-Cache': 'vieja', ...CORS_HEADERS }
          });
        }
        throw new Error('Overpass no disponible en ningún espejo');
      } catch (err) {
        return new Response(JSON.stringify({ elements: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname === '/carriles-bici') {
      if (request.method !== 'POST') {
        return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
      }
      try {
        const rawBody = await request.text();
        let claveKv = null;
        try {
          const m = decodeURIComponent(rawBody).match(/\(([-\d.,\s]+)\)/);
          if (m) claveKv = 'carril:' + m[1].split(',').map((n) => parseFloat(n).toFixed(3)).join(',');
        } catch (e) { }
        const kv = env.AIR_QUALITY_CACHE || null;
        const FRESCA_MS = 12 * 3600 * 1000;
        const forzarFresca = request.headers.get('X-Arboles-Fresca') === '1';
        let copiaKv = null;
        if (kv && claveKv) {
          try {
            const { value, metadata } = await kv.getWithMetadata(claveKv);
            copiaKv = value || null;
            if (!forzarFresca && value && metadata && metadata.ts && Date.now() - metadata.ts < FRESCA_MS) {
              return new Response(value, {
                headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'fresca', ...CORS_HEADERS }
              });
            }
          } catch (e) { }
        }
        const espejos = [
          'https://lz4.overpass-api.de/api/interpreter',
          'https://z.overpass-api.de/api/interpreter',
          'https://overpass-api.de/api/interpreter',
          'https://overpass.kumi.systems/api/interpreter',
          'https://overpass.private.coffee/api/interpreter',
        ];
        const intentarEspejo = async (espejo) => {
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 15000);
          try {
            const r = await fetch(espejo, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)',
              },
              body: rawBody,
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const txt = await r.text();
            let datos = null;
            try { datos = JSON.parse(txt); } catch (e) { throw new Error('no JSON'); }
            const ts = datos?.osm3s?.timestamp_osm_base;
            const corrupto =
              Array.isArray(datos?.elements) && datos.elements.length === 0 &&
              typeof ts === 'string' && ts !== '' && !ts.includes('T');
            if (corrupto) throw new Error('espejo corrupto');
            if (!datos || !Array.isArray(datos.elements)) throw new Error('respuesta inválida');
            return txt;
          } finally {
            clearTimeout(temporizador);
          }
        };
        if (copiaKv && !forzarFresca) {
          if (ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              Promise.any(espejos.map(intentarEspejo))
                .then((nueva) => kv.put(claveKv, nueva, { expirationTtl: 2592000, metadata: { ts: Date.now() } }))
                .catch(() => { })
            );
          }
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'vieja-refrescando', ...CORS_HEADERS }
          });
        }
        let respuesta = null;
        try {
          respuesta = await Promise.any(espejos.map(intentarEspejo));
        } catch (e) { }
        if (respuesta) {
          if (kv && claveKv && ctx && typeof ctx.waitUntil === 'function') {
            ctx.waitUntil(
              kv.put(claveKv, respuesta, { expirationTtl: 2592000, metadata: { ts: Date.now() } }).catch(() => {})
            );
          }
          return new Response(respuesta, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Arboles-Cache': 'nueva', ...CORS_HEADERS }
          });
        }
        if (copiaKv) {
          return new Response(copiaKv, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Arboles-Cache': 'vieja', ...CORS_HEADERS }
          });
        }
        throw new Error('Overpass no disponible en ningún espejo');
      } catch (err) {
        return new Response(JSON.stringify({ elements: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    // --- Proxy de paradas de transporte público: Transitous (GTFS, buena
    // cobertura y horarios reales en España) + OpenStreetMap/Overpass
    // (mundial, respaldo y relleno donde Transitous no llega). Se piden las
    // dos fuentes EN PARALELO y se combinan, sin que el fallo de una bloquee
    // a la otra.
    if (url.pathname === '/transporte-paradas') {
      try {
        const minParam = (url.searchParams.get('min') || '').split(',').map(Number);
        const maxParam = (url.searchParams.get('max') || '').split(',').map(Number);
        const south = minParam[0], west = minParam[1], north = maxParam[0], east = maxParam[1];
        if (![south, west, north, east].every(Number.isFinite) || south >= north || west >= east) {
          return new Response('[]', {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...CORS_HEADERS }
          });
        }

        if (south < -85 || north > 85 || west < -180 || east > 180) {
          return new Response('[]', {
            status: 400,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS }
          });
        }

        const kv = env.AIR_QUALITY_CACHE || null;
        const bboxTxt = [south, west, north, east].map((v) => v.toFixed(6)).join(',');
        const claveKv = 'parada:combinada:' + [south, west, north, east].map((v) => v.toFixed(3)).join(',');
        const modoDiagnostico = url.searchParams.get('debug') === '1';
        // Transitous cubre actualmente los horarios y paradas de Sevilla. No
        // esperes hasta 15 s a todos los espejos OSM antes de mostrar los datos:
        // una respuesta buena de Transitous debe bastar por sí sola. Overpass
        // seguirá rellenando las zonas sin cobertura cuando responda rápido.
        const MAX_ESPERA_OVERPASS_CON_TRANSITOUS_MS = 2500;
        if (kv && !modoDiagnostico) {
          try {
            const { value, metadata } = await kv.getWithMetadata(claveKv);
            if (value && metadata && metadata.ts && Date.now() - metadata.ts < 30 * 60 * 1000) {
              return new Response(value, {
                headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Transit-Fuente': 'cache', ...CORS_HEADERS }
              });
            }
          } catch (error) { }
        }

        // --- Fuente 1: Transitous (GTFS real, api.transitous.org) ---
        const obtenerTransitous = async () => {
          const destino = 'https://api.transitous.org/api/v1/map/stops?min=' +
            encodeURIComponent(south.toFixed(6) + ',' + west.toFixed(6)) +
            '&max=' + encodeURIComponent(north.toFixed(6) + ',' + east.toFixed(6));
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 12000);
          try {
            const r = await fetch(destino, {
              headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)', Accept: 'application/json' },
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`Transitous HTTP ${r.status}`);
            const datos = await r.json();
            const lista = Array.isArray(datos) ? datos : (datos && (datos.stops || datos.features)) || [];
            return lista.map((parada) => {
              const coords = parada.geometry && Array.isArray(parada.geometry.coordinates) ? parada.geometry.coordinates : null;
              const propiedades = parada.properties || parada;
              const lat = Number(propiedades.lat != null ? propiedades.lat : (coords ? coords[1] : propiedades.latitude));
              const lon = Number(propiedades.lon != null ? propiedades.lon : (coords ? coords[0] : propiedades.longitude));
              // MOTIS devuelve el identificador como "stopId" (no "id"); sin
              // leerlo se descartaban TODAS las paradas de Transitous.
              const id = propiedades.stopId != null ? propiedades.stopId : (propiedades.id != null ? propiedades.id : parada.id);
              if (!Number.isFinite(lat) || !Number.isFinite(lon) || id == null) return null;
              return { name: propiedades.name || 'Parada', lat, lon, stopId: 'tt:' + String(id) };
            }).filter(Boolean);
          } finally {
            clearTimeout(temporizador);
          }
        };

        const consulta = '[out:json][timeout:20];(' +
          'node["highway"="bus_stop"](' + bboxTxt + ');' +
          'node["public_transport"="platform"](' + bboxTxt + ');' +
          'way["public_transport"="platform"](' + bboxTxt + ');' +
          'relation["public_transport"="platform"](' + bboxTxt + ');' +
          'node["railway"="tram_stop"](' + bboxTxt + ');' +
          'nwr["public_transport"="station"](' + bboxTxt + ');' +
          'nwr["amenity"="bus_station"](' + bboxTxt + ');' +
          'nwr["railway"="station"](' + bboxTxt + ');' +
          ');out center qt;';

        const espejos = [
          'https://lz4.overpass-api.de/api/interpreter',
          'https://z.overpass-api.de/api/interpreter',
          'https://overpass-api.de/api/interpreter',
          'https://overpass.kumi.systems/api/interpreter',
          'https://overpass.private.coffee/api/interpreter',
        ];
        const intentarEspejo = async (espejo) => {
          const controller = new AbortController();
          const temporizador = setTimeout(() => controller.abort(), 15000);
          try {
            const r = await fetch(espejo, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)',
                'Accept': 'application/json',
              },
              body: new URLSearchParams({ data: consulta }).toString(),
              signal: controller.signal,
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const datos = await r.json();
            if (!datos || !Array.isArray(datos.elements)) throw new Error('respuesta inválida');
            // Algunos espejos devuelven 200 con elements vacío y una marca de
            // tiempo rota. Como Promise.any se queda con el primero que
            // responde, ese vacío ganaba y no se dibujaba ninguna parada.
            const ts = datos.osm3s && datos.osm3s.timestamp_osm_base;
            if (datos.elements.length === 0 && typeof ts === 'string' && ts !== '' && !ts.includes('T')) {
              throw new Error('espejo corrupto');
            }
            return datos;
          } finally {
            clearTimeout(temporizador);
          }
        };

        // Diagnóstico: /transporte-paradas?min=..&max=..&debug=1 muestra qué
        // responde cada espejo de Overpass Y Transitous desde Cloudflare
        // (sin datos sensibles).
        if (modoDiagnostico) {
          const [informeOverpass, informeTransitous] = await Promise.all([
            Promise.all(espejos.map(async (espejo) => {
              const t0 = Date.now();
              try {
                const d = await intentarEspejo(espejo);
                return { espejo, ok: true, ms: Date.now() - t0, elementos: d.elements.length };
              } catch (e) {
                return { espejo, ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) };
              }
            })),
            (async () => {
              const t0 = Date.now();
              try {
                const d = await obtenerTransitous();
                return { ok: true, ms: Date.now() - t0, elementos: d.length };
              } catch (e) {
                return { ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) };
              }
            })(),
          ]);
          return new Response(JSON.stringify({ bbox: bboxTxt, kv: !!kv, overpass: informeOverpass, transitous: informeTransitous }, null, 2), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS_HEADERS }
          });
        }

        // Transitous es la fuente rápida de paradas y horarios. No bloquear
        // su respuesta por espejos Overpass caídos o lentos: se esperan como
        // máximo 2,5 s para enriquecer, y luego se continúa con Transitous.
        const promesaTransitous = obtenerTransitous().catch(() => []);
        const promesaOverpass = (async () => {
          let datos = null;
          try { datos = await Promise.any(espejos.map(intentarEspejo)); } catch (error) { return []; }
          if (!datos) return [];
          return datos.elements.map((el) => {
            const punto = el.type === 'node' ? el : (el.center || (el.geometry && el.geometry.reduce((sum, p) => ({ lat: sum.lat + p.lat / el.geometry.length, lon: sum.lon + p.lon / el.geometry.length }), { lat: 0, lon: 0 })));
            if (!punto || !Number.isFinite(punto.lat) || !Number.isFinite(punto.lon)) return null;
            const tags = el.tags || {};
            return { name: tags.name || tags['name:es'] || 'Parada', lat: punto.lat, lon: punto.lon, stopId: 'osm:' + el.type + ':' + el.id };
          }).filter(Boolean);
        })();
        const esperarOverpass = new Promise((resolve) => setTimeout(() => resolve([]), MAX_ESPERA_OVERPASS_CON_TRANSITOUS_MS));
        const [resultadoTransitous, resultadoOverpass] = await Promise.all([
          promesaTransitous,
          Promise.race([promesaOverpass, esperarOverpass]),
        ]);

        // Fusión: Transitous primero (trae stopId con horarios reales), OSM
        // rellena el resto. Se descarta una parada OSM si ya hay una de
        // Transitous a menos de ~25 m (misma parada vista por las dos fuentes).
        const vistas = resultadoTransitous.map((p) => ({ lat: p.lat, lon: p.lon }));
        const cercaDeVista = (lat, lon) => vistas.some((v) => Math.abs(v.lat - lat) < 0.00025 && Math.abs(v.lon - lon) < 0.00025);
        const paradas = resultadoTransitous.concat(resultadoOverpass.filter((p) => !cercaDeVista(p.lat, p.lon)));

        if (!paradas.length) {
          return new Response('[]', {
            status: 503,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
          });
        }
        if (kv && ctx && typeof ctx.waitUntil === 'function') {
          ctx.waitUntil(kv.put(claveKv, JSON.stringify(paradas), { expirationTtl: 2592000, metadata: { ts: Date.now() } }).catch(() => {}));
        }
        return new Response(JSON.stringify(paradas), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', 'X-Transit-Fuente': 'Transitous+OpenStreetMap', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response('[]', {
          status: 503,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    // GET /transporte-salidas?stopId=...&n=8 -> próximas salidas reales.
    // Solo las paradas con stopId de Transitous (prefijo "tt:") tienen
    // horarios GTFS; las paradas "osm:..." no llevan horarios en OSM.
    if (url.pathname === '/transporte-salidas') {
      try {
        const stopIdBruto = url.searchParams.get('stopId') || '';
        if (!stopIdBruto.startsWith('tt:')) {
          return new Response(JSON.stringify({ stopTimes: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
          });
        }
        const stopIdTransitous = stopIdBruto.slice(3);
        const n = url.searchParams.get('n') || '8';
        const destino = 'https://api.transitous.org/api/v5/stoptimes?stopId=' + encodeURIComponent(stopIdTransitous) + '&n=' + encodeURIComponent(n);
        const controller = new AbortController();
        const temporizador = setTimeout(() => controller.abort(), 12000);
        let r;
        try {
          r = await fetch(destino, {
            headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)', Accept: 'application/json' },
            signal: controller.signal,
          });
        } finally {
          clearTimeout(temporizador);
        }
        if (!r.ok) throw new Error(`Transitous HTTP ${r.status}`);
        const texto = await r.text();
        return new Response(texto, {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response(JSON.stringify({ stopTimes: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname === '/clima') {
      const cieloDespejado = () => new Response(JSON.stringify({ nubes: 0, descripcion: '', humedad: null, amanecer: null, atardecer: null, temperatura: null, lluvia_mm_h: 0, nieve_mm_h: 0, precip_tipo: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
      });
      try {
        if (!env.OPENWEATHER_API_KEY) return cieloDespejado();
        const lat = parseFloat(url.searchParams.get('lat'));
        const lon = parseFloat(url.searchParams.get('lon'));
        if (!isFinite(lat) || !isFinite(lon)) {
          return new Response(JSON.stringify({ error: 'lat/lon requeridos' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
          });
        }
        const owm = `https://api.openweathermap.org/data/2.5/weather?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&appid=${env.OPENWEATHER_API_KEY}&units=metric&lang=es`;
        const r = await fetch(owm, { headers: { 'User-Agent': 'manolito-aire/1.0' } });
        if (!r.ok) throw new Error(`OpenWeatherMap HTTP ${r.status}`);
        const d = await r.json();
        const salida = {
          nubes: Math.max(0, Math.min(100, Number(d?.clouds?.all ?? 0))),
          descripcion: d?.weather?.[0]?.description || '',
          humedad: d?.main?.humidity ?? null,
          temperatura: isFinite(Number(d?.main?.temp)) ? Number(d.main.temp) : null,
          amanecer: d?.sys?.sunrise ?? null,
          atardecer: d?.sys?.sunset ?? null,
          // Lluvia actual en mm/h (capa Lluvia del mapa). Campo nuevo y
          // aditivo: los clientes viejos simplemente lo ignoran.
          // OWM solo rellena rain.1h cuando hay acumulado medido: la
          // llovizna (ids 3xx) llega casi siempre SIN ese campo y la capa
          // se quedaba muda con el parte diciendo «llovizna ligera». Si
          // falta el dato pero el código de estado anuncia precipitación
          // (2xx-5xx), se estima un mínimo según el id para que el mapa
          // pueda dibujarla. Con nieve (6xx) o sin precipitación: 0.
          lluvia_mm_h: (() => {
            const medida = Number(d?.rain?.['1h']);
            if (isFinite(medida) && medida > 0) return medida;
            const idTiempo = Number(d?.weather?.[0]?.id) || 0;
            if (idTiempo >= 200 && idTiempo < 300) return 2;   // tormenta
            if (idTiempo >= 300 && idTiempo < 400) return 0.4; // llovizna
            if (idTiempo >= 500 && idTiempo < 600) return 0.8; // lluvia sin acumulado
            return 0;
          })(),
          // Nieve actual en mm/h de agua equivalente (capa Lluvia del mapa,
          // dic-2026). Campo nuevo y aditivo: los clientes viejos lo ignoran.
          // Mismo criterio que la lluvia: OWM solo rellena snow.1h con
          // acumulado medido; si falta pero el código anuncia nieve o
          // aguanieve (6xx) o lluvia engelante (511), se estima un mínimo.
          nieve_mm_h: (() => {
            const medida = Number(d?.snow?.['1h']);
            if (isFinite(medida) && medida > 0) return medida;
            const idTiempo = Number(d?.weather?.[0]?.id) || 0;
            if (idTiempo === 602 || idTiempo === 622) return 2;   // nevada intensa
            if (idTiempo === 601 || idTiempo === 621) return 0.9; // nevada
            if (idTiempo === 600 || idTiempo === 620) return 0.4; // nevada ligera
            if (idTiempo >= 611 && idTiempo <= 616) return 0.5;   // aguanieve
            if (idTiempo === 511) return 0.5;                     // lluvia engelante
            return 0;
          })(),
          // Tipo de precipitación activa: 'nieve' | 'aguanieve' | 'lluvia' |
          // null (sin precipitación). Manda el código del proveedor; la
          // temperatura solo corrige dos casos: lluvia a ≤0 °C pasa a nieve
          // (regla de la capa) y nieve declarada a ≥3 °C pasa a aguanieve
          // (copos húmedos que llegan derritiéndose).
          precip_tipo: (() => {
            const idTiempo = Number(d?.weather?.[0]?.id) || 0;
            const temp = isFinite(Number(d?.main?.temp)) ? Number(d.main.temp) : null;
            let tipo = null;
            if (idTiempo >= 600 && idTiempo < 700) {
              tipo = (idTiempo >= 611 && idTiempo <= 616) ? 'aguanieve' : 'nieve';
            } else if (idTiempo === 511) {
              tipo = 'aguanieve'; // lluvia engelante
            } else if (idTiempo >= 200 && idTiempo < 600) {
              tipo = 'lluvia';
            }
            if (tipo === 'lluvia' && temp !== null && temp <= 0) tipo = 'nieve';
            if (tipo === 'nieve' && temp !== null && temp >= 3) tipo = 'aguanieve';
            return tipo;
          })(),
        };
        return new Response(JSON.stringify(salida), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', ...CORS_HEADERS }
        });
      } catch (err) {
        return cieloDespejado();
      }
    }

    if (url.pathname === '/prevision') {
      const vacia = () => new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
      });
      try {
        const lat = parseFloat(url.searchParams.get('lat'));
        const lon = parseFloat(url.searchParams.get('lon'));
        if (!isFinite(lat) || !isFinite(lon)) {
          return new Response(JSON.stringify({ error: 'lat/lon requeridos' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
          });
        }
        const om = 'https://api.open-meteo.com/v1/forecast' +
          `?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
          // 17-nov-2026 (UTCI): se añaden viento a 10 m y radiación de onda
          // corta (horaria). Son campos NUEVOS y aditivos: los clientes
          // antiguos (microclima.js) los ignoran y el cliente UTCI
          // (js/utci-confort.js) cae a su modelo solar si faltan.
          '&current=temperature_2m,cloudcover,relative_humidity_2m,uv_index,wind_speed_10m' +
          '&hourly=temperature_2m,cloudcover,relative_humidity_2m,wind_speed_10m,shortwave_radiation' +
          '&past_days=1&forecast_days=2&timezone=auto&timeformat=unixtime';
        const r = await fetch(om, {
          headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
          cf: { cacheTtl: 600, cacheEverything: true },
        });
        if (!r.ok) return vacia();
        return new Response(await r.text(), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', ...CORS_HEADERS }
        });
      } catch (err) {
        return vacia();
      }
    }

    const mNubes = url.pathname.match(/^\/tiles\/nubes\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (mNubes) {
      const teselaVacia = () => {
        const transparente = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
        return new Response(transparente, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=60', ...CORS_HEADERS }
        });
      };
      try {
        if (!env.OPENWEATHER_API_KEY) return teselaVacia();
        const z = parseInt(mNubes[1], 10), x = parseInt(mNubes[2], 10), y = parseInt(mNubes[3], 10);
        const max = 2 ** z;
        if (!(z >= 0 && z <= 19) || !(x >= 0 && x < max) || !(y >= 0 && y < max)) {
          return new Response(JSON.stringify({ error: 'z/x/y fuera de rango' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
          });
        }
        const owm = `https://tile.openweathermap.org/map/clouds_new/${z}/${x}/${y}.png?appid=${env.OPENWEATHER_API_KEY}`;
        const r = await fetch(owm, {
          headers: { 'User-Agent': 'manolito-aire/1.0' },
          cf: { cacheTtl: 600, cacheEverything: true },
        });
        if (!r.ok) throw new Error(`OpenWeatherMap tiles HTTP ${r.status}`);
        return new Response(r.body, {
          headers: {
            'Content-Type': r.headers.get('Content-Type') || 'image/png',
            'Cache-Control': 'public, max-age=600',
            ...CORS_HEADERS
          }
        });
      } catch (err) {
        return teselaVacia();
      }
    }

    // Teselas de PRECIPITACIÓN (capa Lluvia del mapa, js/lluvia.js).
    // Mismo patrón que /tiles/nubes: misma clave, misma validación z/x/y,
    // misma caché edge de 10 minutos y misma tesela transparente de respaldo.
    // Solo cambia la capa de OWM: precipitation_new.
    const mLluvia = url.pathname.match(/^\/tiles\/lluvia\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (mLluvia) {
      const teselaVacia = () => {
        const transparente = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
        return new Response(transparente, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=60', ...CORS_HEADERS }
        });
      };
      try {
        if (!env.OPENWEATHER_API_KEY) return teselaVacia();
        const z = parseInt(mLluvia[1], 10), x = parseInt(mLluvia[2], 10), y = parseInt(mLluvia[3], 10);
        const max = 2 ** z;
        if (!(z >= 0 && z <= 19) || !(x >= 0 && x < max) || !(y >= 0 && y < max)) {
          return new Response(JSON.stringify({ error: 'z/x/y fuera de rango' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
          });
        }
        const owm = `https://tile.openweathermap.org/map/precipitation_new/${z}/${x}/${y}.png?appid=${env.OPENWEATHER_API_KEY}`;
        const r = await fetch(owm, {
          headers: { 'User-Agent': 'manolito-aire/1.0' },
          cf: { cacheTtl: 600, cacheEverything: true },
        });
        if (!r.ok) throw new Error(`OpenWeatherMap tiles HTTP ${r.status}`);
        return new Response(r.body, {
          headers: {
            'Content-Type': r.headers.get('Content-Type') || 'image/png',
            'Cache-Control': 'public, max-age=600',
            ...CORS_HEADERS
          }
        });
      } catch (err) {
        return teselaVacia();
      }
    }

        // --- Autocompletado de lugares (Photon, OSM) ---
    // Nominatim no permite autocompletar mientras se escribe (su política de
    // uso lo prohíbe). Photon sí soporta búsqueda por prefijo, es libre, sin
    // clave ni trackers. Se pasa por aquí para no exponer la llamada externa
    // y para cachear/moderar el ritmo.
    // Parámetros: q (texto >=2), lat/lon (centro del mapa YA redondeado en el
    // cliente a 2 decimales), lang (es/en/ka...). Photon solo entiende
    // de/en/fr; para cualquier otro idioma se pide 'default' (nombre local).
    if (url.pathname === '/geo-sugerencias') {
      try {
        const q = (url.searchParams.get('q') || '').trim();
        if (q.length < 2) {
          return new Response('[]', {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', ...CORS_HEADERS }
          });
        }
        const latParam = Number(url.searchParams.get('lat'));
        const lonParam = Number(url.searchParams.get('lon'));
        const langRaw = (url.searchParams.get('lang') || 'es').toLowerCase();
        // Photon SOLO soporta de/en/fr (comprobado: otro valor devuelve un
        // objeto de error sin features). Para el resto, 'default' devuelve
        // el nombre local del lugar, que es justo lo que queremos.
        const idiomasPhoton = new Set(['de', 'en', 'fr']);
        const lang = idiomasPhoton.has(langRaw.split('-')[0]) ? langRaw.split('-')[0] : 'default';

        const destino = new URL('https://photon.komoot.io/api/');
        destino.searchParams.set('q', q);
        destino.searchParams.set('limit', '8');
        destino.searchParams.set('lang', lang);
        // Sesgo geográfico hacia la zona que se está mirando (no filtro duro):
        // Photon acepta lat/lon para priorizar cercanos; no usamos bbox para
        // que una búsqueda de otra ciudad siga apareciendo.
        if (Number.isFinite(latParam) && Number.isFinite(lonParam) &&
            Math.abs(latParam) <= 90 && Math.abs(lonParam) <= 180) {
          destino.searchParams.set('lat', latParam.toFixed(2));
          destino.searchParams.set('lon', lonParam.toFixed(2));
        }

        const controller = new AbortController();
        const temporizador = setTimeout(() => controller.abort(), 8000);
        let r;
        try {
          r = await fetch(destino.toString(), {
            headers: {
              'Accept': 'application/json',
              'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)'
            },
            signal: controller.signal
          });
        } finally {
          clearTimeout(temporizador);
        }
        if (!r.ok) throw new Error(`Photon HTTP ${r.status}`);
        const datos = await r.json();
        const features = Array.isArray(datos && datos.features) ? datos.features : [];
        // Se normaliza a un array plano y pequeño para el cliente.
        const lugares = features.map((f) => {
          const p = (f && f.properties) || {};
          const c = (f && f.geometry && f.geometry.coordinates) || [];
          const lon = Number(c[0]);
          const lat = Number(c[1]);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
          const nombre = p.name || p.street || p.city || p.locality || '';
          if (!nombre) return null;
          const detalle = [p.street && p.street !== nombre ? p.street : '', p.city || p.town || p.village || p.locality || '', p.state || '', p.country || '']
            .filter(Boolean)
            .filter((v, i, arr) => arr.indexOf(v) === i)
            .join(', ');
          return { name: nombre, detail: detalle, lat, lon, type: p.type || p.osm_value || '' };
        }).filter(Boolean);
        return new Response(JSON.stringify(lugares), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response('[]', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname === '/geo' || url.pathname === '/geo-reverso') {
      const vacio = url.pathname === '/geo' ? '[]' : '{}';
      try {
        const destino = 'https://nominatim.openstreetmap.org' +
          (url.pathname === '/geo' ? '/search' : '/reverse') + url.search +
          (url.search ? '&' : '?') + 'accept-language=es';
        const r = await fetch(destino, { headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' } });
        if (!r.ok) throw new Error(`Nominatim HTTP ${r.status}`);
        return new Response(await r.text(), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response(vacio, {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname.startsWith('/ruta/')) {
      try {
        const destino = 'https://routing.openstreetmap.de/routed-foot/route/v1' +
          url.pathname.slice('/ruta'.length) + url.search;
        const r = await fetch(destino, { headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' } });
        if (!r.ok) throw new Error(`OSRM HTTP ${r.status}`);
        return new Response(await r.text(), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response('{"code":"Error"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname.startsWith('/ruta-coche/')) {
      try {
        const destino = 'https://routing.openstreetmap.de/routed-car/route/v1' +
          url.pathname.slice('/ruta-coche'.length) + url.search;
        const r = await fetch(destino, { headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' } });
        if (!r.ok) throw new Error(`OSRM car HTTP ${r.status}`);
        return new Response(await r.text(), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response('{"code":"Error"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname.startsWith('/ruta-bici/')) {
      try {
        const destino = 'https://routing.openstreetmap.de/routed-bike/route/v1' +
          url.pathname.slice('/ruta-bici'.length) + url.search;
        const r = await fetch(destino, { headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' } });
        if (!r.ok) throw new Error(`OSRM bike HTTP ${r.status}`);
        return new Response(await r.text(), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300', ...CORS_HEADERS }
        });
      } catch (err) {
        return new Response('{"code":"Error"}', {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      }
    }

    if (url.pathname === '/ign-wms') {
      const teselaVaciaIGN = () => {
        const transparente = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
        return new Response(transparente, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      };
      try {
        const destino = 'https://www.ign.es/wms-inspire/ign-base' + url.search;
        const r = await fetch(destino, {
          headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!r.ok) throw new Error(`IGN WMS HTTP ${r.status}`);
        const ct = r.headers.get('Content-Type') || '';
        if (!ct.includes('image')) throw new Error('IGN no devolvió imagen');
        return new Response(r.body, {
          status: 200,
          headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=3600', ...CORS_HEADERS }
        });
      } catch (err) {
        return teselaVaciaIGN();
      }
    }

    // Ortofoto PNOA (IGN) para huecos.html. El WMTS de ign.es no envía
    // cabeceras CORS, así que el navegador bloqueaba cada tesela pedida con
    // crossOrigin y la ortofoto no se veía ni salía en capturas/exportaciones.
    // Aquí se proxea con caché; si el WMTS falla se intenta el WMS INSPIRE
    // equivalente (misma tesela como BBOX EPSG:3857); si todo falla, tesela
    // neutra con 200 para que la consola quede limpia.
    if (url.pathname === '/pnoa-tile') {
      const teselaVaciaPNOA = () => {
        const transparente = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
        return new Response(transparente, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      };
      try {
        const z = parseInt(url.searchParams.get('z') || '', 10);
        const x = parseInt(url.searchParams.get('x') || '', 10);
        const y = parseInt(url.searchParams.get('y') || '', 10);
        if (!Number.isFinite(z) || !Number.isFinite(x) || !Number.isFinite(y) || z < 0 || z > 20) throw new Error('tesela no válida');
        const destinoWmts = 'https://www.ign.es/wmts/pnoa-ma?layer=OI.OrthoimageCoverage&style=default&tilematrixset=GoogleMapsCompatible&Service=WMTS&Request=GetTile&Version=1.0.0&Format=image/jpeg'
          + '&TileMatrix=' + z + '&TileRow=' + y + '&TileCol=' + x;
        let r = await fetch(destinoWmts, {
          headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
          cf: { cacheTtl: 86400, cacheEverything: true },
        });
        let ct = r.ok ? (r.headers.get('Content-Type') || '') : '';
        if (!r.ok || !ct.includes('image')) {
          const R = 6378137, n = Math.pow(2, z), tam = 2 * Math.PI * R / n;
          const mx0 = -Math.PI * R + x * tam, mx1 = mx0 + tam;
          const my1 = Math.PI * R - y * tam, my0 = my1 - tam;
          const destinoWms = 'https://www.ign.es/wms-inspire/pnoa-ma?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=OI.OrthoimageCoverage&STYLES=&CRS=EPSG:3857&FORMAT=image/jpeg&WIDTH=256&HEIGHT=256'
            + '&BBOX=' + mx0.toFixed(2) + ',' + my0.toFixed(2) + ',' + mx1.toFixed(2) + ',' + my1.toFixed(2);
          r = await fetch(destinoWms, {
            headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
            cf: { cacheTtl: 86400, cacheEverything: true },
          });
          ct = r.ok ? (r.headers.get('Content-Type') || '') : '';
          if (!r.ok || !ct.includes('image')) throw new Error('PNOA no devolvió imagen');
        }
        return new Response(r.body, {
          status: 200,
          headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS }
        });
      } catch (err) {
        return teselaVaciaPNOA();
      }
    }

    if (url.pathname === '/catastro-wms') {
      const teselaVaciaCatastro = () => {
        const transparente = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
        return new Response(transparente, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
        });
      };
      try {
        const destino = 'https://ovc.catastro.meh.es/Cartografia/WMS/ServidorWMS.aspx' + url.search;
        const r = await fetch(destino, {
          headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
          cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!r.ok) throw new Error(`Catastro WMS HTTP ${r.status}`);
        const ct = r.headers.get('Content-Type') || '';
        if (!ct.includes('image')) throw new Error('Catastro no devolvió imagen');
        return new Response(r.body, {
          status: 200,
          headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=3600', ...CORS_HEADERS }
        });
      } catch (err) {
        return teselaVaciaCatastro();
      }
    }

    if (url.pathname === '/catastro-edificios') {
      // Volúmenes 3D del Catastro (WFS INSPIRE): el cliente pide bloques
      // pequeños (el servicio falla con áreas grandes: ~0,02° devuelve
      // HTTP 500) y aquí se convierten a un GeoJSON ligero (geometría,
      // plantas y año de construcción) cacheado en KV. Si el Catastro tarda
      // o falla, se responde una colección vacía y el mapa sigue igual.
      //
      // (2026-11-27) AÑO DE CONSTRUCCIÓN: bu:BuildingPart NO publica
      // dateOfConstruction (comprobado contra el WFS real), así que la
      // fecha no se puede sacar de ahí. bu:Building sí la trae y además
      // entrega la huella envolvente del edificio en el MISMO registro, de
      // modo que año y polígono van juntos sin cruzar geometrías. Se pide
      // primero bu:Building; las partes se reservan para los edificios que
      // el Building no devuelva (mismo bbox, una petición más como mucho).
      // El año viaja como 'a' (entero, 0 = sin dato) y 'a19' (1 = anterior
      // a 1979, sin aislamiento térmico obligatorio: corte que usa el mapa).
      // Cabecera X-Proxy-Aviso para que el cliente (y quien depure con el
      // inspector) distinga SIEMPRE: 'cache' (servido de KV), 'ok' (fresco
      // del Catastro, con edificios), 'vacio' (el Catastro respondió bien
      // y no hay nada ahí) y 'error:<detalle>' (falló el Catastro o el
      // proxy: NO es un hueco real, solo no hay datos ahora).
      const respuestaCatastro = (cuerpo, aviso, maxAge) => new Response(cuerpo, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + maxAge, 'X-Proxy-Aviso': aviso, ...CORS_HEADERS }
      });
      const vaciaCatastroEdificios = (aviso) => respuestaCatastro('{"type":"FeatureCollection","features":[]}', aviso || 'vacio', 300);
      try {
        const s = parseFloat(url.searchParams.get('s'));
        const w = parseFloat(url.searchParams.get('w'));
        const n = parseFloat(url.searchParams.get('n'));
        const e = parseFloat(url.searchParams.get('e'));
        if (![s, w, n, e].every(Number.isFinite) || s >= n || w >= e) return vaciaCatastroEdificios('sin-parametros');
        // Tope duro de área: el WFS del Catastro no admite cajas grandes.
        if ((n - s) > 0.006 || (e - w) > 0.006 || (n - s) * (e - w) > 0.000025) return vaciaCatastroEdificios('area-grande');
        // Sufijo de versión en la clave: los bloques cacheados sin año ('v1')
        // no se reutilizan, o el mapa seguiría sin colorear lo anterior a 1979
        // durante 30 días. Los bloques v2 caducan solos.
        const claveKv = 'catedif3d:v2:' + [s, w, n, e].map((v) => v.toFixed(4)).join(',');
        const kv = env.AIR_QUALITY_CACHE || null;
        if (kv) {
          try {
            const { value, metadata } = await kv.getWithMetadata(claveKv);
            if (value && metadata && metadata.ts && Date.now() - metadata.ts < 30 * 24 * 3600 * 1000) {
              return respuestaCatastro(value, 'cache', 86400);
            }
          } catch (err) { }
        }
        // La petición al Catastro se lanza AHORA y su vida queda amarrada
        // con ctx.waitUntil: aunque el cliente abandone (abort del fetch
        // del navegador, navegación, cierre de pestaña), el worker termina
        // de descargar, parsear y GUARDAR EN KV lo que pidió. Así la
        // siguiente visita a ese bloque sale de caché aunque esta petición
        // no llegara a entregar nada.
        const trabajo = (async () => {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 55000);
          // Las dos capas del WFS se piden con el MISMO tope de tiempo: si el
          // Building no respondiera, todavía queda margen para las partes.
          // Cualquier fallo es silencioso: el mapa se queda sin esa capa y
          // sigue igual. Devuelve null si la petición falla y '' si responde
          // sin elementos (son casos distintos: solo el fallo merece reintento
          // con la otra capa).
          const pedirWfs = async (nombre) => {
            try {
              const destino = 'https://ovc.catastro.meh.es/INSPIRE/wfsBU.aspx?service=wfs&version=2&request=getfeature'
                + '&typenames=' + nombre + '&srsname=EPSG:4326'
                + '&BBOX=' + s.toFixed(6) + ',' + w.toFixed(6) + ',' + n.toFixed(6) + ',' + e.toFixed(6);
              const r = await fetch(destino, {
                headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
                signal: ctl.signal,
              });
              if (!r.ok) return null;
              return await r.text();
            } catch (err) { return null; }
          };
          const hayEdificios = (t) => !!t && /<bu-ext2d:Building(Part)? [^>]*gml:id/.test(t);
          let texto;
          try {
            texto = await pedirWfs('bu:Building');
            if (texto === null) texto = await pedirWfs('bu:BuildingPart');
          } finally {
            clearTimeout(timer);
          }
          const features = [];
          if (hayEdificios(texto)) {
            const redondear = (v) => Math.round(v * 1e6) / 1e6;
            const anilloDe = (crudo) => {
              const numeros = crudo.trim().split(/\s+/).map(Number);
              const ring = [];
              for (let k = 0; k + 1 < numeros.length; k += 2) {
                // GML entrega "lat lon": se invierte a [lon, lat] GeoJSON
                if (isFinite(numeros[k]) && isFinite(numeros[k + 1])) ring.push([redondear(numeros[k + 1]), redondear(numeros[k])]);
              }
              return ring.length >= 4 ? ring : null;
            };
            // Año de construcción: solo los cuatro primeros dígitos de la
            // fecha de inicio. Sin fecha (nil) o sin planta -> 0.
            const anoDe = (trozo) => {
              const m = /dateOfConstruction[\s\S]*?<bu-core2d:beginning>\s*(\d{4})/.exec(trozo);
              if (!m) return 0;
              const a = parseInt(m[1], 10);
              return a > 1700 && a <= 2100 ? a : 0;
            };
            const conteo = {};
            // BuildingPart primero (si el texto lo es), Building después:
            // así nunca se abre un <bu-ext2d:Building> de un <BuildingPart>.
            const trozos = texto.split(/<bu-ext2d:BuildingPart |<bu-ext2d:Building /);
            for (let i = 1; i < trozos.length; i++) {
              try {
                const trozo = trozos[i];
                const mPlantas = trozo.match(/numberOfFloorsAboveGround[^>]*>\s*(\d+)/);
                const plantas = mPlantas ? parseInt(mPlantas[1], 10) : null;
                const ano = anoDe(trozo);
                const mExt = /<gml:exterior>[\s\S]*?<gml:posList[^>]*>([^<]+)<\/gml:posList>/.exec(trozo);
                if (!mExt) continue;
                const exterior = anilloDe(mExt[1]);
                if (!exterior) continue;
                const coordinates = [exterior];
                const reInt = /<gml:interior>[\s\S]*?<gml:posList[^>]*>([^<]+)<\/gml:posList>/g;
                let mInt;
                while ((mInt = reInt.exec(trozo)) !== null) {
                  const interior = anilloDe(mInt[1]);
                  if (interior) coordinates.push(interior);
                }
                // Misma rejilla de ~5 m que usa el cliente para deduplicar:
                // varias partes del mismo edificio comparten centroide casi
                // exacto, mientras que dos casas adosadas no. Se guarda la
                // primera (que ya trae año si el WFS lo publica).
                let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
                for (let q = 0; q < exterior.length; q++) {
                  if (exterior[q][0] < minLon) minLon = exterior[q][0];
                  if (exterior[q][0] > maxLon) maxLon = exterior[q][0];
                  if (exterior[q][1] < minLat) minLat = exterior[q][1];
                  if (exterior[q][1] > maxLat) maxLat = exterior[q][1];
                }
                const claveCelda = Math.floor(((minLat + maxLat) / 2) / 0.00005) + ':'
                  + Math.floor(((minLon + maxLon) / 2) / 0.00005);
                if (conteo[claveCelda] != null) continue;
                conteo[claveCelda] = features.length;
                features.push({
                  type: 'Feature',
                  properties: { p: plantas, a: ano, a19: (ano > 0 && ano < 1979) ? 1 : 0 },
                  geometry: { type: 'Polygon', coordinates }
                });
              } catch (err) { continue; }
            }
          }
          const cuerpo = JSON.stringify({ type: 'FeatureCollection', features });
          if (kv && features.length) {
            try { await kv.put(claveKv, cuerpo, { expirationTtl: 2592000, metadata: { ts: Date.now() } }); } catch (err) { }
          }
          return cuerpo;
        })();
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(trabajo.catch(() => null));
        // Seguro final del tope de 30 s del Worker: si el Catastro tarda
        // más, se entrega lo que haya en lugar de quedarse colgado (y el
        // trabajo de arriba sigue guardando el bloque en KV).
        const cuerpo = await Promise.race([
          trabajo,
          new Promise((resolve) => setTimeout(() => resolve('{"type":"FeatureCollection","features":[]}'), 28000)),
        ]);
        const cuenta = (JSON.parse(cuerpo).features || []).length;
        // Una colección vacía por FALLO no se guarda ni se sirve como 'vacio':
        // el cliente reintentará en unos minutos en vez de dar la manzana por
        // vacía durante un día.
        if (!cuenta) return vaciaCatastroEdificios('vacio');
        return respuestaCatastro(cuerpo, 'ok', 86400);
      } catch (err) {
        // Error del Catastro (timeout, HTTP 500, red…): se etiqueta para
        // que nadie lo confunda con una zona realmente sin edificios.
        const detalle = String((err && err.message) || err).slice(0, 60).replace(/[^\w .:-]/g, '');
        return vaciaCatastroEdificios('error:' + detalle);
      }
    }

    // --- Estaciones reales de calidad del aire (OpenAQ v3) para calibrar el
    // ajuste local de contaminación del mapa de sombras. OpenAQ v3 exige
    // clave (gratuita) en la cabecera X-API-Key: vive como secret del Worker
    // (OPENAQ_API_KEY) y nunca toca el navegador. Sin clave o sin estaciones
    // se devuelve una lista vacía etiquetada y el cliente sigue con sus
    // pesos iniciales, sin ruido.
    if (url.pathname === '/openaq-estaciones') {
      const vaciaOpenaq = (aviso) => new Response(JSON.stringify({ estaciones: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120', 'X-Proxy-Aviso': aviso, ...CORS_HEADERS }
      });
      try {
        if (!env.OPENAQ_API_KEY) return vaciaOpenaq('sin-clave');
        const lat = parseFloat(url.searchParams.get('lat'));
        const lon = parseFloat(url.searchParams.get('lon'));
        const radio = Math.min(25000, Math.max(1000, parseFloat(url.searchParams.get('radio')) || 25000));
        if (!isFinite(lat) || !isFinite(lon)) return vaciaOpenaq('sin-parametros');
        const cabOpenaq = { 'X-API-Key': env.OPENAQ_API_KEY, 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' };
        const ctl = new AbortController();
        const temporizador = setTimeout(() => ctl.abort(), 12000);
        let rLoc;
        try {
          rLoc = await fetch(
            `https://api.openaq.org/v3/locations?coordinates=${lat.toFixed(4)},${lon.toFixed(4)}&radius=${Math.round(radio)}&parameters_id=2&limit=100`,
            { headers: cabOpenaq, signal: ctl.signal });
        } finally {
          clearTimeout(temporizador);
        }
        if (!rLoc.ok) return vaciaOpenaq('openaq-' + rLoc.status);
        const datosLoc = await rLoc.json();
        const crudos = (datosLoc && datosLoc.results) || [];
        const cosLat = Math.max(0.087, Math.cos(lat * Math.PI / 180));
        const dist2 = (l) => {
          const dx = (l.coordinates.longitude - lon) * 111320 * cosLat;
          const dy = (l.coordinates.latitude - lat) * 110540;
          return dx * dx + dy * dy;
        };
        const candidatas = crudos
          .filter((l) => l && l.coordinates &&
            isFinite(l.coordinates.latitude) && isFinite(l.coordinates.longitude) &&
            Array.isArray(l.sensors) && l.sensors.some((s) => s.parameter && s.parameter.id === 2))
          .sort((a, b) => dist2(a) - dist2(b))
          .slice(0, 10);
        const ahora = Date.now();
        const estaciones = await Promise.all(candidatas.map(async (l) => {
          try {
            const sensorPm = l.sensors.find((s) => s.parameter && s.parameter.id === 2);
            const ctl2 = new AbortController();
            const temporizador2 = setTimeout(() => ctl2.abort(), 8000);
            let rUlt;
            try {
              rUlt = await fetch(`https://api.openaq.org/v3/locations/${l.id}/latest`,
                { headers: cabOpenaq, signal: ctl2.signal });
            } finally {
              clearTimeout(temporizador2);
            }
            if (!rUlt.ok) return null;
            const datosUlt = await rUlt.json();
            const medidas = (datosUlt && datosUlt.results) || [];
            const m = medidas.find((mm) => mm.sensorsId === sensorPm.id);
            if (!m || !isFinite(m.value) || m.value <= 0 || m.value > 500) return null;
            const fechaTxt = m.datetime && m.datetime.utc;
            const fechaMs = Date.parse(fechaTxt || '');
            // Dato viejo (más de 3 h): no calibra la situación actual.
            if (!isFinite(fechaMs) || ahora - fechaMs > 3 * 3600 * 1000) return null;
            return {
              id: l.id,
              nombre: l.name || '',
              lat: l.coordinates.latitude,
              lon: l.coordinates.longitude,
              pm25: Math.round(m.value * 10) / 10,
              fecha: fechaTxt,
            };
          } catch (e) { return null; }
        }));
        const limpias = estaciones.filter(Boolean);
        return new Response(JSON.stringify({ estaciones: limpias }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=600', 'X-Proxy-Aviso': limpias.length ? 'ok' : 'sin-datos', ...CORS_HEADERS }
        });
      } catch (err) {
        return vaciaOpenaq('error');
      }
    }

    if (url.pathname === '/traduce') {
      const neutra = () => new Response(JSON.stringify({ ok: false, texto: '' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Proxy-Aviso': 'sin-datos', ...CORS_HEADERS }
      });
      try {
        const q = (url.searchParams.get('q') || '').slice(0, 400);
        const a = url.searchParams.get('a') || '';
        if (!q.trim() || !/^(ca|eu|gl|en|ka|ar)$/.test(a)) return neutra();
        const destino = 'https://api.mymemory.translated.net/get?q=' +
          encodeURIComponent(q) + '&langpair=es|' + a;
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 6000);
        let r;
        try {
          r = await fetch(destino, {
            headers: { 'User-Agent': 'manolito-aire/1.0 (manolitoaire.com)' },
            signal: ctl.signal,
          });
        } finally {
          clearTimeout(timer);
        }
        if (!r.ok) return neutra();
        const d = await r.json();
        const estado = Number(d && d.responseStatus);
        const txt = d && d.responseData && typeof d.responseData.translatedText === 'string'
          ? d.responseData.translatedText.trim() : '';
        if (!txt || (estado && estado !== 200)) return neutra();
        if (/QUOTA|LIMIT|INVALID|MYMEMORY WARNING|EMAIL/i.test(txt)) return neutra();
        return new Response(JSON.stringify({ ok: true, texto: txt }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS }
        });
      } catch (err) {
        return neutra();
      }
    }

    // --- Assets .gz (geojson/csv comprimidos para cumplir el límite de
    // 25 MiB por asset de Cloudflare). Se sirven tal cual con
    // Content-Encoding: gzip y el Content-Type del archivo ORIGINAL,
    // para que el navegador los descomprima de forma transparente.
    //
    // (nov-2026) ALTERNATIVA COMPRIMIDA: si existe data/<archivo>.geojson.gz
    // y el navegador acepta gzip, se sirve ESE en vez del original. El
    // GeoJSON de Clima 2050 crece al añadir renta, edad y antigüedad por
    // sección, y así el móvil descarga una fracción. Si el .gz no está, el
    // comportamiento es exactamente el de antes.
    const rutaUrl = url.pathname;
    if (/\.geojson$/i.test(rutaUrl) && !request.headers.get('Range')
        && /\bgzip\b/i.test(request.headers.get('Accept-Encoding') || '')) {
      try {
        const gzResp = await env.ASSETS.fetch(new Request(new URL(rutaUrl + '.gz', url), request));
        if (gzResp && gzResp.status < 400) {
          const gzHeaders = new Headers(gzResp.headers);
          gzHeaders.set('Content-Type', 'application/geo+json; charset=utf-8');
          gzHeaders.set('Content-Encoding', 'gzip');
          gzHeaders.set('Cache-Control', 'public, max-age=86400');
          gzHeaders.set('Vary', 'Accept-Encoding');
          return new Response(gzResp.body, { status: 200, headers: gzHeaders });
        }
      } catch (err) { /* sin .gz: sigue el camino normal */ }
    }
    if (/\.(geojson|csv|json)\.gz$/i.test(rutaUrl)) {
      const gzResp = await env.ASSETS.fetch(new Request(new URL(rutaUrl, url), request));
      if (gzResp && gzResp.status < 400) {
        const gzHeaders = new Headers(gzResp.headers);
        const tipoOriginal = rutaUrl.toLowerCase().endsWith('.csv.gz')
          ? 'text/csv; charset=utf-8'
          : rutaUrl.toLowerCase().endsWith('.json.gz')
            ? 'application/json; charset=utf-8'
            : 'application/geo+json; charset=utf-8';
        gzHeaders.set('Content-Type', tipoOriginal);
        gzHeaders.set('Content-Encoding', 'gzip');
        gzHeaders.set('Cache-Control', 'public, max-age=86400');
        return new Response(gzResp.body, { status: gzResp.status, headers: gzHeaders });
      }
      // Si el .gz no existe, cae al manejo normal (404) abajo.
    }

    const respuesta = await env.ASSETS.fetch(request);
    const headers = new Headers(respuesta.headers);
    headers.set('Permissions-Policy', 'geolocation=(self), microphone=(self)');
    return new Response(respuesta.body, {
      status: respuesta.status,
      statusText: respuesta.statusText,
      headers,
    });
  }
};
