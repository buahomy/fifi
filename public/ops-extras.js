/*
 * fifi Fire Ops extras: vision modes (CRT, night vision, FLIR), Google Photorealistic 3D Tiles when
 * tracking a fire, live aircraft (OpenSky) and real-time satellites (CelesTrak + SGP4).
 * Talks to ops.html through window.fifiOps and the fifi:* events; skipped on the landing-page preview.
 */
(() => {
  if (new URLSearchParams(location.search).has('embed')) return;

  const DECK = 'https://cdn.jsdelivr.net/npm/deck.gl@9.1.14/dist.min.js';
  const SATJS = 'https://cdn.jsdelivr.net/npm/satellite.js@5.0.0/dist/satellite.min.js';
  const GOOGLE_3D = 'https://tile.googleapis.com/v1/3dtiles/root.json';
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const scripts = {};
  const loadScript = src => scripts[src] ||= new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => { delete scripts[src]; fail(new Error('load failed')); };
    document.head.appendChild(s);
  });
  const fc = features => ({ type: 'FeatureCollection', features });
  const toRad = d => d * Math.PI / 180, toDeg = r => r * 180 / Math.PI;
  function distKm(lat1, lon1, lat2, lon2) {
    const a = Math.sin(toRad(lat2 - lat1) / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(toRad(lon2 - lon1) / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(a));
  }
  function circle(lon, lat, km, n = 48) {
    const ring = [];
    for (let i = 0; i <= n; i++) {
      const b = toRad(i * 360 / n), d = km / 6371, la = toRad(lat), lo = toRad(lon);
      const la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
      const lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
      ring.push([((toDeg(lo2) + 540) % 360) - 180, toDeg(la2)]);
    }
    return { type: 'Polygon', coordinates: [ring] };
  }

  let ops, map, cfg = {};

  // ================================================================ UI
  const css = document.createElement('style');
  css.textContent = `
    #vision { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; display: none; }
    body.vision-on #wind { visibility: hidden; }
    .x-vhud { position: fixed; z-index: 6; top: 58px; left: 50%; transform: translateX(-50%); pointer-events: none; display: none;
      font-family: var(--sans); font-size: 0.72rem; letter-spacing: 0.16em; text-transform: uppercase; padding: 0.25rem 0.7rem; border-radius: 6px;
      background: rgba(0,0,0,0.55); color: #e8ffe8; border: 1px solid rgba(255,255,255,0.18); }
    body.vision-on .x-vhud { display: block; }
    .x-reticle { position: fixed; z-index: 6; left: 50%; top: 50%; width: 120px; height: 120px; transform: translate(-50%,-50%); pointer-events: none; display: none; }
    body.vision-flir .x-reticle { display: block; }
    .x-reticle::before, .x-reticle::after { content: ""; position: absolute; background: rgba(255,255,255,0.75); }
    .x-reticle::before { left: 50%; top: 0; bottom: 0; width: 1px; box-shadow: 0 0 0 0 transparent; clip-path: polygon(0 0,100% 0,100% 38%,0 38%,0 62%,100% 62%,100% 100%,0 100%); }
    .x-reticle::after { top: 50%; left: 0; right: 0; height: 1px; clip-path: polygon(0 0,38% 0,38% 100%,0 100%,0 0,62% 0,100% 0,100% 100%,62% 100%); }
    .x-ctl { margin: 0.45rem 0; }
    .x-ctl label { display: flex; justify-content: space-between; font-size: 0.74rem; color: var(--muted); margin-bottom: 0.2rem; }
    .x-ctl label b { color: var(--text); font-weight: 600; }
    .x-ctl input[type=range] { width: 100%; accent-color: var(--ember); }
    .x-note { font-size: 0.7rem; color: var(--dim); margin-top: 0.35rem; line-height: 1.4; }
    .x-note.err { color: var(--gold); }
    #x-vision-ctls.off { opacity: 0.45; pointer-events: none; }
    .g3d-credit { position: fixed; z-index: 6; left: 50%; transform: translateX(-50%); bottom: 88px; display: none; max-width: min(720px, 90vw);
      font-family: var(--sans); font-size: 0.68rem; color: #fff; background: rgba(0,0,0,0.6); padding: 0.25rem 0.6rem; border-radius: 6px; text-align: center; pointer-events: none; }
    body.photoreal .g3d-credit { display: block; }
    .g3d-credit b { font-weight: 700; letter-spacing: 0.01em; }
    .x-pass { display: grid; grid-template-columns: 1fr auto; gap: 0.05rem 0.6rem; padding: 0.32rem 0; border-bottom: 1px dashed var(--border-soft); font-size: 0.78rem; }
    .x-pass:last-child { border-bottom: none; }
    .x-pass .s { grid-column: 1 / -1; color: var(--dim); font-size: 0.7rem; }
    .x-pass .t { text-align: right; font-weight: 600; }
  `;
  document.head.appendChild(css);

  function buildPanel() {
    const ground = document.querySelector('[data-layer="terrain"]')?.closest('.sec');
    if (!ground || $('x-photoreal')) return;
    ground.insertAdjacentHTML('beforeend', `
      <label class="lyr"><input type="checkbox" id="x-photoreal" checked><span class="sw" style="background:linear-gradient(90deg,#4a6b3a,#9aa57a)"></span>Photoreal 3D (Google) <kbd>G</kbd><span class="meta" id="x-g3d-meta">…</span></label>
      <p class="x-note" id="x-g3d-note">Loads when you track a fire.</p>`);
    ground.insertAdjacentHTML('afterend', `
      <div class="sec">
        <div class="h">Vision <span>V cycles</span></div>
        <div class="seg" id="x-mode">
          <button type="button" data-v="off" class="on">Normal</button>
          <button type="button" data-v="crt">CRT</button>
          <button type="button" data-v="nv">Night</button>
          <button type="button" data-v="flir">FLIR</button>
        </div>
        <div id="x-vision-ctls" class="off">
          <div class="x-ctl"><label for="x-sens">Sensitivity <b id="x-sens-v">50</b></label><input type="range" id="x-sens" min="0" max="100" value="50"></div>
          <div class="x-ctl"><label for="x-bloom">Bloom <b id="x-bloom-v">40</b></label><input type="range" id="x-bloom" min="0" max="100" value="40"></div>
          <div class="x-ctl"><label for="x-pix">Pixelation <b id="x-pix-v">off</b></label><input type="range" id="x-pix" min="1" max="16" value="1"></div>
          <div class="seg" id="x-pol"><button type="button" data-v="whot" class="on">WHOT</button><button type="button" data-v="bhot">BHOT</button></div>
        </div>
        <p class="x-note">FLIR is a simulated thermal look: brightness and fire colors stand in for heat. WHOT shows hot as white, BHOT as black.</p>
      </div>
      <div class="sec">
        <div class="h">Sky</div>
        <label class="lyr"><input type="checkbox" id="x-air"><span class="sw" style="background:#7fd6ff"></span>Aircraft (OpenSky) <kbd>A</kbd><span class="meta" id="x-air-meta"></span></label>
        <label class="lyr"><input type="checkbox" id="x-sat"><span class="sw" style="background:#ffd166"></span>Satellites (live) <kbd>S</kbd><span class="meta" id="x-sat-meta"></span></label>
        <div class="seg" id="x-satset" style="margin-top:.35rem">
          <button type="button" data-v="sparse" class="on">Fire-detection</button>
          <button type="button" data-v="full">All active</button>
        </div>
        <p class="x-note" id="x-sky-note">Aircraft load when zoomed in (live positions, ~10 s old). Satellites are computed from orbits every second.</p>
      </div>`);
    document.body.insertAdjacentHTML('beforeend', '<div class="x-vhud" id="x-vhud"></div><div class="x-reticle"></div><div class="g3d-credit" id="g3d-credit"></div>');
  }

  // ================================================================ vision modes (post-process the map canvas)
  const vision = (() => {
    const VS = `#version 300 es
      in vec2 p; out vec2 vUv;
      void main() { vUv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;
    const FS = `#version 300 es
      precision highp float;
      in vec2 vUv; out vec4 o;
      uniform sampler2D uMap, uWind;
      uniform vec2 uRes; uniform float uTime, uMode, uGain, uBloom, uPixel, uInvert, uWindOn;
      float hash(vec2 q) { return fract(sin(dot(q, vec2(12.9898, 78.233))) * 43758.5453); }
      vec3 scene(vec2 uv) { vec4 w = texture(uWind, uv) * uWindOn; return mix(texture(uMap, uv).rgb, w.rgb, w.a); }
      float lum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
      // "Heat": brightness, plus a boost for fire colors (reds and oranges) so fires and hotspots read hot.
      float heat(vec3 c) { return clamp(lum(c) * 0.72 + max(0.0, c.r - max(c.g * 0.55, c.b)) * 1.15, 0.0, 1.0); }
      void main() {
        vec2 uv = vUv;
        if (uMode == 1.0) {                                    // CRT: curved glass
          vec2 c = uv * 2.0 - 1.0; c *= 1.0 + 0.045 * dot(c, c); uv = c * 0.5 + 0.5;
          if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
        }
        vec2 px = vec2(max(uPixel, 1.0)) / uRes;
        vec2 suv = uPixel > 1.0 ? (floor(uv / px) + 0.5) * px : uv;
        vec3 col = scene(suv);
        vec3 glow = vec3(0.0);                                 // bloom: bright neighbours bleed light
        float r = 2.0 + uBloom * 12.0;
        for (int i = 0; i < 8; i++) {
          float a = float(i) * 0.7854;
          vec2 off = vec2(cos(a), sin(a)) * r / uRes;
          glow += max(scene(suv + off) - 0.5, 0.0) + 0.6 * max(scene(suv + off * 2.3) - 0.5, 0.0);
        }
        glow /= 12.8;
        float gain = 0.6 + uGain * 2.4;
        float n = hash(uv * uRes + fract(uTime) * 91.7);
        vec3 outc;
        if (uMode == 3.0) {                                    // FLIR
          float h = heat(col) + heat(glow * 2.0) * uBloom * 1.3;
          h = clamp((h - 0.5) * gain + 0.5 + (gain - 1.0) * 0.06, 0.0, 1.0);
          if (uInvert > 0.5) h = 1.0 - h;
          outc = vec3(h + (n - 0.5) * 0.05);
        } else if (uMode == 2.0) {                             // night vision
          float l = clamp((lum(col) + lum(glow) * uBloom * 2.2) * gain * 1.6, 0.0, 1.0);
          if (uInvert > 0.5) l = 1.0 - l;
          l += (n - 0.5) * 0.16;
          outc = vec3(0.12, 1.0, 0.32) * l + vec3(0.0, 0.035, 0.0);
          outc *= smoothstep(0.98, 0.32, length(vUv - 0.5) * 1.25);
        } else {                                               // CRT
          vec2 ca = vec2(1.6, 0.0) / uRes;
          vec3 c3 = vec3(scene(suv + ca).r, col.g, scene(suv - ca).b) + glow * uBloom * 1.6;
          c3 = clamp((c3 - 0.5) * mix(0.8, 1.7, uGain) + 0.5, 0.0, 1.0);
          if (uInvert > 0.5) c3 = 1.0 - c3;
          float scan = 0.8 + 0.2 * sin(uv.y * uRes.y * 3.14159);
          vec3 mask = 0.86 + 0.14 * sin(gl_FragCoord.x * 2.094 + vec3(0.0, 2.094, 4.188));
          outc = c3 * scan * mask * (0.97 + 0.03 * sin(uTime * 110.0));
          outc *= smoothstep(1.15, 0.35, length(vUv - 0.5) * 1.5);
        }
        o = vec4(outc, 1.0);
      }`;
    let cv, gl, prog, texMap, texWind, mode = 'off', raf = 0, ready = false;
    const P = { sens: 50, bloom: 40, pix: 1, inv: false };
    const U = {};
    function init() {
      cv = document.createElement('canvas');
      cv.id = 'vision';
      map.getCanvasContainer().appendChild(cv);
      gl = cv.getContext('webgl2', { premultipliedAlpha: false });
      if (!gl) return false;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(prog);
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      for (const n of ['uMap', 'uWind', 'uRes', 'uTime', 'uMode', 'uGain', 'uBloom', 'uPixel', 'uInvert', 'uWindOn']) U[n] = gl.getUniformLocation(prog, n);
      const mk = unit => { const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, t);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); return t; };
      texMap = mk(0); texWind = mk(1);
      gl.uniform1i(U.uMap, 0); gl.uniform1i(U.uWind, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      // The map's drawing buffer is only readable right after MapLibre draws, so copy it then.
      map.on('render', () => { if (mode === 'off') return; gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texMap);
        try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, map.getCanvas()); } catch { /* ignore one frame */ } });
      ready = true;
      return true;
    }
    function frame(t) {
      raf = requestAnimationFrame(frame);
      const w = Math.round(cv.clientWidth), h = Math.round(cv.clientHeight);   // CSS pixels: plenty for the effect, light on GPUs
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; map.triggerRepaint(); }
      gl.viewport(0, 0, w, h);
      const windCv = $('wind'), windOn = ops.state.layers.wind && windCv && windCv.width > 0;
      if (windOn) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, texWind); try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, windCv); } catch {} }
      gl.uniform2f(U.uRes, w, h); gl.uniform1f(U.uTime, t / 1000);
      gl.uniform1f(U.uMode, { crt: 1, nv: 2, flir: 3 }[mode]);
      gl.uniform1f(U.uGain, P.sens / 100); gl.uniform1f(U.uBloom, P.bloom / 100); gl.uniform1f(U.uPixel, P.pix);
      gl.uniform1f(U.uInvert, P.inv ? 1 : 0); gl.uniform1f(U.uWindOn, windOn ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    function hud() {
      const name = { crt: 'CRT', nv: 'Night vision', flir: 'FLIR' }[mode];
      $('x-vhud').textContent = mode === 'off' ? '' : `${name} · ${P.inv ? 'BHOT' : 'WHOT'} · gain ${(0.6 + P.sens / 100 * 2.4).toFixed(1)}×${P.pix > 1 ? ` · ${P.pix}px` : ''}`;
    }
    function set(m) {
      if (m !== 'off' && !ready && !init()) { ops.toast('Vision modes need WebGL 2, which this browser does not support'); m = 'off'; }
      mode = m;
      document.body.classList.toggle('vision-on', m !== 'off');
      document.body.classList.toggle('vision-flir', m === 'flir');
      if (cv) cv.style.display = m === 'off' ? 'none' : 'block';
      cancelAnimationFrame(raf);
      if (m !== 'off') { map.triggerRepaint(); raf = requestAnimationFrame(frame); }
      document.querySelectorAll('#x-mode button').forEach(b => b.classList.toggle('on', b.dataset.v === m));
      $('x-vision-ctls').classList.toggle('off', m === 'off');
      hud();
    }
    function param(k, v) { P[k] = v; hud(); }
    return { set, param, get mode() { return mode; } };
  })();

  // ================================================================ Google Photorealistic 3D Tiles
  const photoreal = (() => {
    let overlay = null, credits = new Set(), active = false, failed = false;
    const note = (t, err) => { const n = $('x-g3d-note'); if (n) { n.textContent = t; n.classList.toggle('err', !!err); } };
    const meta = t => { const m = $('x-g3d-meta'); if (m) m.textContent = t; };
    function showCredits() {
      $('g3d-credit').innerHTML = `<b>Google Maps</b>${credits.size ? ' · ' + esc([...credits].join('; ')) : ''} &nbsp;|&nbsp; Fire data: NIFC, NASA FIRMS`;
    }
    function fireLayers(f) {
      const c = f.geometry.coordinates, near = (ops.hotspots || []).filter(p => distKm(c[1], c[0], p[1], p[0]) < 40);
      const per = (ops.perimeters?.features || []).filter(x => x.properties.attr_UniqueFireIdentifier === f.properties.UniqueFireIdentifier);
      const paths = [];
      for (const g of per) {
        const polys = g.geometry.type === 'Polygon' ? [g.geometry.coordinates] : g.geometry.coordinates;
        for (const poly of polys) for (const ring of poly) paths.push(ring);
      }
      const noDepth = { depthTest: false, depthCompare: 'always' };
      return [
        new deck.PathLayer({ id: 'g3d-perimeter', data: paths, getPath: d => d, getColor: [255, 122, 61, 230], getWidth: 3, widthUnits: 'pixels', parameters: noDepth }),
        new deck.ScatterplotLayer({ id: 'g3d-hotspots', data: near, getPosition: d => [d[0], d[1]], radiusUnits: 'pixels', getRadius: d => 3 + Math.min(6, Math.sqrt(d[2] || 1)),
          getFillColor: d => d[2] >= 50 ? [255, 220, 120, 235] : d[2] >= 10 ? [255, 120, 40, 230] : [220, 40, 30, 220], stroked: false, parameters: noDepth }),
        new deck.ScatterplotLayer({ id: 'g3d-fire', data: [f], getPosition: d => d.geometry.coordinates, radiusUnits: 'pixels', getRadius: 9, stroked: true, filled: false,
          getLineColor: [255, 201, 60, 255], lineWidthUnits: 'pixels', getLineWidth: 3, parameters: noDepth }),
      ];
    }
    let extra = [];
    function render(f) {
      if (!overlay) return;
      const tiles = new deck.Tile3DLayer({
        id: 'google-3d', data: GOOGLE_3D,
        loadOptions: { fetch: { headers: { 'X-GOOG-API-KEY': cfg.maps3d_key } } },
        onTileLoad: t => { const c = t?.content?.gltf?.asset?.copyright; if (c) { c.split(';').forEach(x => x.trim() && credits.add(x.trim())); showCredits(); } },
        onTileError: () => {},
        onTilesetError: () => { failed = true; disable(); note('Google rejected the 3D Tiles request. Check that the key has the Map Tiles API enabled and allows this site.', true); meta('error'); },
        operation: 'terrain+draw',
      });
      overlay.setProps({ layers: [tiles, ...(f ? fireLayers(f) : []), ...extra] });
    }
    async function enable(f) {
      if (!cfg.maps3d_key || failed || !$('x-photoreal')?.checked) return;
      try { await loadScript(DECK); } catch { note('Could not load the 3D renderer. Check your connection.', true); return; }
      if (!overlay) { overlay = new deck.MapboxOverlay({ interleaved: true, layers: [] }); map.addControl(overlay); }
      active = true; ops.photoreal = true; credits = new Set();
      if (ops.state.layers.terrain) ops.setLayer('terrain', false);   // Google's tiles carry their own terrain
      document.body.classList.add('photoreal');
      showCredits(); render(f); meta('on'); note('Photorealistic 3D around this fire. Press Esc for all fires.');
    }
    function disable() {
      active = false; ops.photoreal = false;
      document.body.classList.remove('photoreal');
      overlay?.setProps({ layers: [] });
      if (!failed) { meta(cfg.maps3d_key ? 'ready' : 'needs key'); note(cfg.maps3d_key ? 'Loads when you track a fire.' : 'Add a Google Maps key (GOOGLE_MAPS_3D_KEY) to turn this on.'); }
    }
    return {
      setup() { if (cfg.maps3d_key) { meta('ready'); note('Loads when you track a fire.'); ops.photoreal = !!$('x-photoreal')?.checked; } else { meta('needs key'); note('Add a Google Maps key (GOOGLE_MAPS_3D_KEY) to turn this on.'); ops.photoreal = false; } },
      enable, disable, render, get active() { return active; },
      setExtra(layers) { extra = layers; if (active) render(ops.tracked); },
    };
  })();

  // ================================================================ aircraft (OpenSky)
  const aircraft = (() => {
    let on = false, timer = 0, planes = [], popup = null, busy = false, source = 'OpenSky Network';
    function icon() {
      const s = 48, c = document.createElement('canvas'); c.width = c.height = s;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.beginPath();
      // simple plane silhouette pointing up (north)
      x.moveTo(24, 3); x.lineTo(28, 18); x.lineTo(45, 27); x.lineTo(45, 31); x.lineTo(28, 27); x.lineTo(27, 38); x.lineTo(33, 43); x.lineTo(33, 46);
      x.lineTo(24, 43); x.lineTo(15, 46); x.lineTo(15, 43); x.lineTo(21, 38); x.lineTo(20, 27); x.lineTo(3, 31); x.lineTo(3, 27); x.lineTo(20, 18); x.closePath(); x.fill();
      return x.getImageData(0, 0, s, s);
    }
    function setup() {
      map.addImage('x-plane', icon(), { sdf: true, pixelRatio: 2 });
      map.addSource('x-aircraft', { type: 'geojson', data: fc([]) });
      map.addLayer({ id: 'x-aircraft', type: 'symbol', source: 'x-aircraft', layout: {
        'icon-image': 'x-plane', 'icon-rotate': ['get', 'track'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 5, 0.45, 10, 0.75, 14, 1.0],
        'text-field': ['step', ['zoom'], '', 9, ['get', 'callsign']], 'text-size': 10, 'text-offset': [0, 1.4], 'text-anchor': 'top', 'text-optional': true,
        'text-font': ['Montserrat Medium', 'Open Sans Regular', 'Noto Sans Regular'], visibility: 'none' },
        paint: { 'icon-color': ['case', ['get', 'low'], '#ffc93c', '#7fd6ff'], 'icon-halo-color': '#05080a', 'icon-halo-width': 1,
          'text-color': '#cfefff', 'text-halo-color': '#05080a', 'text-halo-width': 1 } });
      popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: '240px', className: 'hover-pop' });
      map.on('mousemove', 'x-aircraft', e => {
        const p = e.features[0].properties;
        popup.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="pk">Aircraft</div><div class="pt">${esc(p.callsign || p.icao24)}</div>
          <div class="muted">${p.ground === 'true' || p.ground === true ? 'On the ground' : `${Math.round(p.alt_ft).toLocaleString()} ft · ${Math.round(p.kt)} kt · heading ${Math.round(p.track)}°`}</div>
          <div class="muted">${p.type ? `${esc(p.type)} · ` : ''}${esc(p.country)} · ICAO ${esc(p.icao24)}</div><div class="muted">${esc(source)}</div>`).addTo(map);
      });
      map.on('mouseleave', 'x-aircraft', () => popup.remove());
      map.on('moveend', () => { if (on) { clearTimeout(timer); timer = setTimeout(load, 600); } });
    }
    function meta(t) { $('x-air-meta').textContent = t; }
    async function load() {
      clearTimeout(timer);
      if (!on) return;
      timer = setTimeout(load, 30000);
      if (map.getZoom() < 5) { meta('zoom in'); map.getSource('x-aircraft').setData(fc([])); photoreal.setExtra([]); return; }
      const b = map.getBounds(), q = `lamin=${Math.max(-90, b.getSouth()).toFixed(2)}&lomin=${Math.max(-180, b.getWest()).toFixed(2)}&lamax=${Math.min(90, b.getNorth()).toFixed(2)}&lomax=${Math.min(180, b.getEast()).toFixed(2)}`;
      if (busy) return; busy = true;
      try {
        const r = await fetch(`/api/flights?${q}`, { signal: AbortSignal.timeout(20000) });
        const d = await r.json();
        if (!r.ok) { meta(d.zoom_in ? 'zoom in' : 'unavailable'); if (r.status === 429) $('x-sky-note').textContent = d.error; return; }
        planes = d.planes || [];
        const feats = planes.map(p => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p[0], p[1]] },
          properties: { track: p[2], alt_ft: (p[3] || 0) * 3.281, kt: (p[4] || 0) * 1.944, callsign: p[5], icao24: p[6], country: p[7], ground: p[8], type: p[10] || '', low: !p[8] && (p[3] ?? 99999) < 2500 } }));
        source = d.source || 'OpenSky Network';
        $('x-sky-note').textContent = `Aircraft: ${source}, live positions ~10 s old. Satellites are computed from orbits every second.`;
        map.getSource('x-aircraft').setData(fc(feats));
        meta(`${planes.length}`);
        // In photoreal 3D, also draw them at their real altitude.
        if (photoreal.active && window.deck) photoreal.setExtra([new deck.ScatterplotLayer({ id: 'g3d-planes', data: planes.filter(p => !p[8]),
          getPosition: p => [p[0], p[1], p[3] || 0], radiusUnits: 'pixels', getRadius: 4, getFillColor: p => (p[3] || 0) < 2500 ? [255, 201, 60] : [127, 214, 255], pickable: false })]);
      } catch { meta('unavailable'); }
      finally { busy = false; }
    }
    function set(v) {
      on = v; $('x-air').checked = v;
      map.setLayoutProperty('x-aircraft', 'visibility', v ? 'visible' : 'none');
      if (v) load(); else { clearTimeout(timer); meta(''); photoreal.setExtra([]); popup?.remove(); }
    }
    return { setup, set, get on() { return on; } };
  })();

  // ================================================================ satellites (CelesTrak TLEs, SGP4 in the browser)
  const satellites = (() => {
    let on = false, which = 'sparse', recs = { sparse: null, full: null }, timer = 0, popup = null, trackTimer = 0;
    // Fire-detection satellites (NORAD id: name, sensor, swath km; 0 = geostationary). Mirrors app.py for the fallback.
    const FIRE = { 43013: ['NOAA-20', 'VIIRS', 3060], 54234: ['NOAA-21', 'VIIRS', 3060], 27424: ['Aqua', 'MODIS', 2330],
      39084: ['Landsat 8', 'OLI/TIRS', 185], 49260: ['Landsat 9', 'OLI-2/TIRS-2', 185], 40697: ['Sentinel-2A', 'MSI', 290],
      42063: ['Sentinel-2B', 'MSI', 290], 60989: ['Sentinel-2C', 'MSI', 290], 41335: ['Sentinel-3A', 'SLSTR', 1400],
      43437: ['Sentinel-3B', 'SLSTR', 1400], 51850: ['GOES-18', 'ABI', 0], 60133: ['GOES-19', 'ABI', 0] };
    const GROUPS = { sparse: ['weather', 'resource'], full: ['active'] };
    // Fallback: CelesTrak allows browsers directly; keep a 2-hour copy so we never re-download unchanged data.
    async function celestrakDirect(set) {
      const sats = [], seen = new Set();
      for (const g of GROUPS[set]) {
        const url = `https://celestrak.org/NORAD/elements/gp.php?GROUP=${g}&FORMAT=tle`;
        let text = null, cache = null;
        try { cache = await caches.open('fifi-tle'); const hit = await cache.match(url);
          if (hit && Date.now() - +(hit.headers.get('x-fifi-at') || 0) < 2 * 3600e3) text = await hit.text(); } catch { /* no Cache API */ }
        if (!text) {
          const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
          text = await r.text();
          if (!r.ok || text.startsWith('GP data has not updated')) throw new Error('celestrak');
          try { await cache?.put(url, new Response(text, { headers: { 'x-fifi-at': String(Date.now()) } })); } catch {}
        }
        const L = text.split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean);
        for (let i = 0; i + 2 < L.length; i++) {
          if (!L[i + 1].startsWith('1 ') || !L[i + 2].startsWith('2 ') || /^[12] /.test(L[i])) continue;
          const id = +L[i + 1].slice(2, 7);
          if (seen.has(id) || (set === 'sparse' && !FIRE[id])) continue;
          seen.add(id);
          const f = FIRE[id];
          sats.push(f ? { name: f[0], sensor: f[1], swath_km: f[2], fire: true, l1: L[i + 1], l2: L[i + 2] } : { name: L[i].trim(), l1: L[i + 1], l2: L[i + 2] });
        }
      }
      return sats.sort((a, b) => !a.fire - !b.fire);
    }
    async function fetchSet(set) {
      if (recs[set]) return recs[set];
      await loadScript(SATJS);
      let sats;
      try {
        const r = await fetch(`/api/satellites?set=${set}`, { signal: AbortSignal.timeout(90000) });
        if (!r.ok) throw new Error(r.status);
        sats = (await r.json()).sats;
      } catch { sats = await celestrakDirect(set); }
      recs[set] = sats.map(s => { try { return { ...s, rec: satellite.twoline2satrec(s.l1, s.l2) }; } catch { return null; } }).filter(Boolean);
      return recs[set];
    }
    function where(rec, date) {
      const pv = satellite.propagate(rec, date);
      if (!pv || !pv.position || typeof pv.position === 'boolean') return null;
      const g = satellite.eciToGeodetic(pv.position, satellite.gstime(date));
      const v = pv.velocity ? Math.hypot(pv.velocity.x, pv.velocity.y, pv.velocity.z) : 0;
      return { lon: toDeg(g.longitude), lat: toDeg(g.latitude), altKm: g.height, kms: v };
    }
    function setup() {
      map.addSource('x-sats', { type: 'geojson', data: fc([]) });
      map.addSource('x-swath', { type: 'geojson', data: fc([]) });
      map.addSource('x-orbit', { type: 'geojson', data: fc([]) });
      map.addLayer({ id: 'x-swath', type: 'fill', source: 'x-swath', layout: { visibility: 'none' }, paint: { 'fill-color': '#ffd166', 'fill-opacity': 0.06 } });
      map.addLayer({ id: 'x-orbit', type: 'line', source: 'x-orbit', layout: { visibility: 'none' }, paint: { 'line-color': '#ffd166', 'line-opacity': 0.5, 'line-width': 1.2, 'line-dasharray': [2, 2] } });
      map.addLayer({ id: 'x-sats', type: 'circle', source: 'x-sats', layout: { visibility: 'none' }, paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 2, ['case', ['get', 'fire'], 4.5, 1], 6, ['case', ['get', 'fire'], 6, 1.8]],
        'circle-color': ['case', ['get', 'fire'], '#ffd166', '#c9d6e3'], 'circle-opacity': ['case', ['get', 'fire'], 1, 0.55],
        'circle-stroke-color': '#0b0806', 'circle-stroke-width': ['case', ['get', 'fire'], 1.5, 0] } });
      map.addLayer({ id: 'x-sats-label', type: 'symbol', source: 'x-sats', filter: ['get', 'fire'], layout: { visibility: 'none',
        'text-field': ['get', 'name'], 'text-size': 10, 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-font': ['Montserrat Medium', 'Open Sans Regular', 'Noto Sans Regular'] },
        paint: { 'text-color': '#ffe6a8', 'text-halo-color': '#0b0806', 'text-halo-width': 1 } });
      popup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: '250px', className: 'hover-pop' });
      map.on('mousemove', 'x-sats', e => {
        const p = e.features[0].properties;
        popup.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="pk">${p.fire ? 'Fire-detection satellite' : 'Satellite'}</div><div class="pt">${esc(p.name)}</div>
          <div class="muted">${p.sensor ? `${esc(p.sensor)}${p.swath ? ` · ${p.swath} km swath` : ' · geostationary, full disk'} · ` : ''}${Math.round(p.alt).toLocaleString()} km up · ${(+p.kms).toFixed(1)} km/s</div>`).addTo(map);
      });
      map.on('mouseleave', 'x-sats', () => popup.remove());
    }
    function tick() {
      const list = recs[which]; if (!list) return;
      const now = new Date(), feats = [], swaths = [];
      for (const s of list) {
        const w = where(s.rec, now); if (!w || isNaN(w.lat)) continue;
        feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [w.lon, w.lat] },
          properties: { name: s.name, fire: !!s.fire, sensor: s.sensor || '', swath: s.swath_km || 0, alt: w.altKm, kms: w.kms } });
        if (s.fire && s.swath_km) swaths.push({ type: 'Feature', geometry: circle(w.lon, w.lat, s.swath_km / 2), properties: {} });
      }
      map.getSource('x-sats').setData(fc(feats));
      map.getSource('x-swath').setData(fc(swaths));
      $('x-sat-meta').textContent = feats.length.toLocaleString();
    }
    function orbits() {   // next 100 minutes of ground track for the fire-detection satellites
      const list = (recs[which] || []).filter(s => s.fire && s.swath_km);
      const now = Date.now(), lines = [];
      for (const s of list) {
        let seg = [], prev = null;
        for (let m = 0; m <= 100; m += 1) {
          const w = where(s.rec, new Date(now + m * 60000)); if (!w) continue;
          if (prev !== null && Math.abs(w.lon - prev) > 180) { if (seg.length > 1) lines.push(seg); seg = []; }
          seg.push([w.lon, w.lat]); prev = w.lon;
        }
        if (seg.length > 1) lines.push(seg);
      }
      map.getSource('x-orbit').setData(fc(lines.map(c => ({ type: 'Feature', geometry: { type: 'LineString', coordinates: c }, properties: {} }))));
    }
    async function set(v) {
      on = v; $('x-sat').checked = v;
      for (const id of ['x-sats', 'x-sats-label', 'x-swath', 'x-orbit']) map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
      clearInterval(timer); clearInterval(trackTimer);
      if (!v) { $('x-sat-meta').textContent = ''; popup?.remove(); return; }
      $('x-sat-meta').textContent = 'loading…';
      try { await fetchSet(which); } catch { $('x-sat-meta').textContent = 'unavailable'; return; }
      if (!on) return;
      tick(); orbits();
      timer = setInterval(tick, which === 'full' ? 4000 : 1000);
      trackTimer = setInterval(orbits, 60000);
    }
    function setWhich(w) {
      which = w;
      document.querySelectorAll('#x-satset button').forEach(b => b.classList.toggle('on', b.dataset.v === w));
      if (on) set(true);
    }

    // ---- next passes over the tracked fire
    const passCache = new Map();
    async function passes(f) {
      const id = f.properties.UniqueFireIdentifier, box = $('tk-passes');
      if (!box) return;
      if (passCache.has(id)) { box.innerHTML = passCache.get(id); return; }
      let list;
      try { list = await fetchSet('sparse'); } catch { box.innerHTML = '<p class="muted">Satellite orbits unavailable right now.</p>'; return; }
      const [lon, lat] = f.geometry.coordinates, now = Date.now(), found = [];
      for (const s of list.filter(x => x.swath_km)) {
        let inView = null;
        for (let sec = 0; sec <= 24 * 3600; sec += 30) {
          const t = new Date(now + sec * 1000), w = where(s.rec, t); if (!w) continue;
          const d = distKm(lat, lon, w.lat, w.lon), ok = d <= s.swath_km / 2;
          if (ok && !inView) inView = { t, d };
          else if (ok && d < inView.d) inView = { t, d };
          else if (!ok && inView) { found.push({ s, ...inView }); inView = null; }
        }
        if (inView) found.push({ s, ...inView });
      }
      found.sort((a, b) => a.t - b.t);
      const fmt = t => t.toLocaleTimeString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
      const inMin = t => { const m = Math.round((t - now) / 60000); return m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} h ${m % 60} min`; };
      const geo = list.filter(x => !x.swath_km).map(x => x.name);
      const html = (found.length ? found.slice(0, 6).map(p => `<div class="x-pass"><span>${esc(p.s.name)} <span style="color:var(--dim)">· ${esc(p.s.sensor)}</span></span><span class="t">${fmt(p.t)}</span>
          <span class="s">${inMin(p.t)} · fire ${Math.round(p.d)} km from the ground track${p.s.sensor === 'VIIRS' ? ' · its detections reach the map ~3 h later' : ''}</span></div>`).join('')
        : '<p class="muted">No low-orbit fire satellite passes over this fire in the next 24 h.</p>')
        + (geo.length ? `<p class="note">${esc(geo.join(' and '))} watch continuously from geostationary orbit (new images every 5–10 min).</p>` : '');
      passCache.set(id, html);
      if (ops.tracked === f) box.innerHTML = html;
    }
    return { setup, set, setWhich, passes, get on() { return on; } };
  })();

  // ================================================================ wiring
  function wire() {
    buildPanel();
    document.getElementById('x-mode').addEventListener('click', e => { const b = e.target.closest('button'); if (b) vision.set(b.dataset.v); });
    document.getElementById('x-pol').addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      document.querySelectorAll('#x-pol button').forEach(x => x.classList.toggle('on', x === b));
      vision.param('inv', b.dataset.v === 'bhot');
    });
    for (const [id, key, fmt] of [['x-sens', 'sens', v => v], ['x-bloom', 'bloom', v => v], ['x-pix', 'pix', v => v > 1 ? `${v}px` : 'off']]) {
      $(id).addEventListener('input', e => { const v = +e.target.value; $(`${id}-v`).textContent = fmt(v); vision.param(key, v); });
    }
    $('x-air').addEventListener('change', e => aircraft.set(e.target.checked));
    $('x-sat').addEventListener('change', e => satellites.set(e.target.checked));
    $('x-satset').addEventListener('click', e => { const b = e.target.closest('button'); if (b) satellites.setWhich(b.dataset.v); });
    $('x-photoreal').addEventListener('change', e => {
      ops.photoreal = e.target.checked && !!cfg.maps3d_key;
      if (!e.target.checked) photoreal.disable(); else if (ops.tracked) photoreal.enable(ops.tracked);
    });
    addEventListener('keydown', e => {
      if (e.target.matches('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'v') { const order = ['off', 'crt', 'nv', 'flir']; vision.set(order[(order.indexOf(vision.mode) + 1) % order.length]); }
      else if (k === 'a') aircraft.set(!aircraft.on);
      else if (k === 's') satellites.set(!satellites.on);
      else if (k === 'g') { $('x-photoreal').checked = !$('x-photoreal').checked; $('x-photoreal').dispatchEvent(new Event('change')); }
    });
    addEventListener('fifi:track', e => { photoreal.enable(e.detail); satellites.passes(e.detail); });
    addEventListener('fifi:track-rendered', e => satellites.passes(e.detail));
    addEventListener('fifi:untrack', () => photoreal.disable());
  }

  async function start() {
    ops = window.fifiOps; map = ops.map;
    try { cfg = await fetch('/api/config').then(r => r.json()); } catch { cfg = {}; }
    wire();
    aircraft.setup();
    satellites.setup();
    photoreal.setup();
    if (ops.tracked) { satellites.passes(ops.tracked); photoreal.enable(ops.tracked); }
  }
  if (window.fifiOps) start(); else addEventListener('fifi:map-ready', start, { once: true });
})();
