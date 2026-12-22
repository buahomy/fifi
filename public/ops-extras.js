/*
 * fifi Fire Ops extras: vision modes (CRT, night vision, FLIR), Google Photorealistic 3D Tiles when
 * tracking a fire, live aircraft (OpenSky) and real-time satellites (CelesTrak + SGP4).
 * Talks to ops.html through window.fifiOps and the fifi:* events; skipped on the landing-page preview.
 */
(() => {
  if (new URLSearchParams(location.search).has('embed')) return;

  const DECK = 'https://cdn.jsdelivr.net/npm/deck.gl@9.1.14/dist.min.js';
  const SATJS = 'https://cdn.jsdelivr.net/npm/satellite.js@5.0.0/dist/satellite.min.js';
  const HLSJS = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';
  const GOOGLE_3D = '/v1/3dtiles/root.json';   // relayed by the server, which holds the key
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
    .x-g3d-here { margin-top: 0.4rem; width: 100%; font: inherit; font-size: 0.64rem; letter-spacing: 0.12em; text-transform: uppercase; padding: 0.38rem; border-radius: 5px; cursor: pointer; background: rgba(154,165,122,0.12); border: 1px solid #7d8a5c; color: #dfe6c8; }
    .x-g3d-here:hover, .x-g3d-here.on { background: rgba(154,165,122,0.28); }
    #x-vision-ctls.off { opacity: 0.45; pointer-events: none; }
    .g3d-credit { position: fixed; z-index: 6; left: 50%; transform: translateX(-50%); bottom: 88px; display: none; max-width: min(720px, 90vw);
      font-family: var(--sans); font-size: 0.68rem; color: #fff; background: rgba(0,0,0,0.6); padding: 0.25rem 0.6rem; border-radius: 6px; text-align: center; pointer-events: none; }
    body.photoreal .g3d-credit { display: block; }
    .g3d-credit b { font-weight: 700; letter-spacing: 0.01em; }
    .x-pass { display: grid; grid-template-columns: 1fr auto; gap: 0.05rem 0.6rem; padding: 0.32rem 0; border-bottom: 1px dashed var(--border-soft); font-size: 0.78rem; }
    .x-pass:last-child { border-bottom: none; }
    .x-pass .s { grid-column: 1 / -1; color: var(--dim); font-size: 0.7rem; }
    .x-pass .t { text-align: right; font-weight: 600; }
    .x-cc { position: fixed; z-index: 9; left: 294px; bottom: 92px; width: 318px; max-height: calc(100vh - 160px); overflow-y: auto; scrollbar-width: thin;
      background: rgba(3,12,7,0.9); border: 1px solid rgba(57,255,136,0.35); border-radius: 10px; padding: 0.55rem 0.6rem; color: #c9ffd9;
      font-family: var(--sans); font-size: 0.72rem; box-shadow: 0 12px 40px rgba(0,0,0,0.5); backdrop-filter: blur(8px); }
    .x-cc-h { display: flex; align-items: baseline; gap: 0.5rem; margin-bottom: 0.4rem; }
    .x-cc-h b { letter-spacing: 0.2em; text-transform: uppercase; color: #39ff88; font-size: 0.74rem; }
    .x-cc-h span { color: rgba(201,255,217,0.6); font-size: 0.66rem; flex: 1; }
    .x-cc-h button { background: none; border: 0; color: #c9ffd9; font-size: 1.1rem; cursor: pointer; line-height: 1; }
    .x-cc-row { display: flex; gap: 0.3rem; margin: 0.35rem 0; flex-wrap: wrap; }
    .x-cc-row button { flex: 1; font: inherit; font-size: 0.64rem; letter-spacing: 0.1em; text-transform: uppercase; padding: 0.32rem 0.3rem; border-radius: 5px; cursor: pointer;
      background: rgba(57,255,136,0.06); color: #c9ffd9; border: 1px solid rgba(57,255,136,0.3); }
    .x-cc-row button:hover { background: rgba(57,255,136,0.15); }
    .x-cc-row button.on { background: rgba(57,255,136,0.22); border-color: #39ff88; color: #eafff0; }
    .x-cc select { width: 100%; font: inherit; font-size: 0.72rem; background: #04140a; color: #eafff0; border: 1px solid rgba(57,255,136,0.35); border-radius: 5px; padding: 0.3rem; }
    .x-cc-frame { position: relative; margin-top: 0.4rem; aspect-ratio: 16 / 9; background: #020804; border: 1px solid rgba(57,255,136,0.25); border-radius: 6px; overflow: hidden; }
    .x-cc-frame img, .x-cc-frame video { width: 100%; height: 100%; object-fit: cover; display: block; filter: saturate(0.85) contrast(1.05); }
    .x-cc-frame [hidden] { display: none; }
    .x-cc-scan { position: absolute; inset: 0; pointer-events: none; background: repeating-linear-gradient(0deg, rgba(0,0,0,0.22) 0 1px, transparent 1px 3px); mix-blend-mode: multiply; }
    .x-cc-stat { position: absolute; left: 6px; bottom: 5px; font-size: 0.6rem; letter-spacing: 0.14em; text-transform: uppercase; background: rgba(0,0,0,0.6); padding: 0.1rem 0.4rem; border-radius: 4px; color: #39ff88; }
    .x-cc-stat.bad { color: var(--gold); }
    .x-cc-cal { margin-top: 0.45rem; }
    .x-cc-cal summary { cursor: pointer; letter-spacing: 0.12em; text-transform: uppercase; font-size: 0.64rem; color: #39ff88; }
    .x-cc-cal summary span { text-transform: none; letter-spacing: 0; color: rgba(201,255,217,0.6); }
    .x-cc-sl { display: grid; grid-template-columns: 52px 1fr 34px 14px; align-items: center; gap: 0.35rem; margin: 0.2rem 0; }
    .x-cc-sl label { color: rgba(201,255,217,0.75); }
    .x-cc-sl input { width: 100%; accent-color: #39ff88; }
    .x-cc-sl b { text-align: right; font-weight: 600; } .x-cc-sl i { font-style: normal; color: rgba(201,255,217,0.55); }
    .x-cc-foot { margin-top: 0.45rem; padding-top: 0.35rem; border-top: 1px dashed rgba(57,255,136,0.25); font-size: 0.62rem; letter-spacing: 0.12em; text-transform: uppercase; color: rgba(201,255,217,0.8); }
    @media (max-width: 900px) { .x-cc { left: 12px; right: 12px; width: auto; } }
  `;
  document.head.appendChild(css);

  function buildPanel() {
    const ground = document.querySelector('[data-layer="terrain"]')?.closest('.sec');
    if (!ground || $('x-photoreal')) return;
    ground.insertAdjacentHTML('beforeend', `
      <label class="lyr"><input type="checkbox" id="x-photoreal" checked><span class="sw" style="background:linear-gradient(90deg,#4a6b3a,#9aa57a)"></span>Photoreal 3D (Google) <kbd>G</kbd><span class="meta" id="x-g3d-meta">…</span></label>
      <p class="x-note" id="x-g3d-note">Loads when you track a fire.</p>
      <button type="button" class="x-g3d-here" id="x-g3d-here" hidden>View this spot in 3D</button>`);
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
      </div>
      <div class="sec">
        <div class="h">Live feeds <span>1 frame / min</span></div>
        <label class="lyr"><input type="checkbox" id="x-mil"><span class="sw" style="background:#ff4d5e"></span>Military aircraft <kbd>M</kbd><span class="meta" id="x-mil-meta"></span></label>
        <label class="lyr"><input type="checkbox" id="x-quake"><span class="sw" style="background:transparent;border:1.5px solid #a58cff;border-radius:50%"></span>Earthquakes (24 h) <kbd>Q</kbd><span class="meta" id="x-quake-meta"></span></label>
        <label class="lyr"><input type="checkbox" id="x-traffic"><span class="sw" style="background:linear-gradient(90deg,#34d07a,#ffc93c,#ff3b30)"></span>Traffic / roads <kbd>K</kbd><span class="meta" id="x-traffic-meta"></span></label>
        <label class="lyr"><input type="checkbox" id="x-cctv"><span class="sw" style="background:#39ff88"></span>Traffic cameras (CCTV) <kbd>C</kbd><span class="meta" id="x-cctv-meta"></span></label>
        <p class="x-note" id="x-traffic-note">Military: adsb.lol. Quakes: USGS. Cameras: Caltrans, WSDOT, Oregon TripCheck, NYC DOT, Illinois DOT (Chicago) and the City of Austin, projected onto the ground; most California cameras play live video. Other feeds refresh once a minute.</p>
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
    let passUntil = 0, owner = false, tick = null, ended = false;
    const accessCode = () => { try { return localStorage.getItem('ics204_access_code') || ''; } catch { return ''; } };
    const idle = () => cfg.maps3d ? (ended ? 'Your 1-minute 3D preview is used up. Try again later, or open the private access link.' : `Track a fire for a ${cfg.maps3d_preview_s || 60}-second photoreal 3D preview.`) : '3D tiles are not set up on this site.';
    async function getPass() {
      if (passUntil > Date.now()) return true;
      const code = accessCode();
      try {
        const r = await fetch('/api/3d/session', { method: 'POST', headers: code ? { 'X-Access-Code': code } : {} });
        const j = await r.json().catch(() => ({}));
        if (r.status === 429) { ended = true; note(`3D preview used. Available again in about ${Math.ceil((j.retry_s || 3600) / 60)} min.`); meta('wait'); return false; }
        if (!r.ok) { note(j.error || 'Could not start 3D.', true); return false; }
        owner = !!j.owner; passUntil = Date.now() + j.seconds * 1000; return true;
      } catch { note('Could not start 3D. Check your connection.', true); return false; }
    }
    function countdown() {
      clearInterval(tick);
      if (owner) { meta('on'); return; }
      const step = () => {
        const left = Math.max(0, Math.round((passUntil - Date.now()) / 1000));
        meta(`0:${String(left).padStart(2, '0')}`);
        note(`Photoreal 3D preview: ${left}s left. Press Esc for all fires.`);
        if (!left) { clearInterval(tick); ended = true; disable(); }
      };
      step(); tick = setInterval(step, 1000);
    }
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
    const extras = {};
    function render(f) {
      if (!overlay) return;
      const tiles = new deck.Tile3DLayer({
        id: 'google-3d', data: GOOGLE_3D,
        loadOptions: { fetch: { credentials: 'same-origin' } },
        onTileLoad: t => { const c = t?.content?.gltf?.asset?.copyright; if (c) { c.split(';').forEach(x => x.trim() && credits.add(x.trim())); showCredits(); } },
        onTileError: () => {},
        onTilesetError: () => { failed = true; disable(); note('Google rejected the 3D Tiles request. Check that the server key has the Map Tiles API enabled.', true); meta('error'); },
      });
      overlay.setProps({ layers: [tiles, ...(f ? fireLayers(f) : []), ...Object.values(extras).flat()] });
    }
    async function enable(f) {
      if (!cfg.maps3d || failed || !$('x-photoreal')?.checked) return;
      if (!(await getPass())) { ops.photoreal = false; if (ops.tracked && !ops.state.layers.terrain) ops.setLayer('terrain', true); return; }
      if (f && !ops.tracked) return;   // untracked while waiting
      try { await loadScript(DECK); } catch { note('Could not load the 3D renderer. Check your connection.', true); return; }
      // Drawn as its own canvas over the map: interleaved + terrain mode left most tiles blank.
      if (!overlay) { overlay = new deck.MapboxOverlay({ interleaved: false, layers: [] }); map.addControl(overlay); }
      active = true; ops.photoreal = true; credits = new Set();
      if (ops.state.layers.terrain) ops.setLayer('terrain', false);   // Google's tiles carry their own terrain
      document.body.classList.add('photoreal');
      showCredits(); render(f); note(f ? 'Photorealistic 3D around this fire. Press Esc for all fires.' : 'Photorealistic 3D of this spot. Press the button again to leave.'); hereBtn(); countdown();
    }
    function hereBtn() { const b = $('x-g3d-here'); if (!b) return; b.hidden = !cfg.maps3d || !!ops.tracked; b.classList.toggle('on', active); b.textContent = active ? 'Leave 3D' : 'View this spot in 3D'; }
    function disable() {
      active = false; ops.photoreal = false; clearInterval(tick);
      document.body.classList.remove('photoreal');
      overlay?.setProps({ layers: [] });
      if (ended && !owner && ops.tracked && !ops.state.layers.terrain) ops.setLayer('terrain', true);   // back to the normal 3D terrain
      if (!failed) { meta(cfg.maps3d ? (ended ? 'used' : 'ready') : 'off'); note(idle()); }
      hereBtn();
    }
    return {
      setup() {
        meta(cfg.maps3d ? 'ready' : 'off'); note(idle()); ops.photoreal = !!cfg.maps3d && !!$('x-photoreal')?.checked; hereBtn();
        // Photoreal 3D of wherever the map is looking, not only a tracked fire.
        $('x-g3d-here')?.addEventListener('click', () => {
          if (active) { disable(); return; }
          if (map.getZoom() < 9) { ops.toast?.('Zoom in closer first (a town or a valley), then view it in 3D'); return; }
          const box = $('x-photoreal'); if (box && !box.checked) box.checked = true;
          enable(null).then(() => { if (active && map.getPitch() < 45) map.easeTo({ pitch: 60, duration: 1600 }); });
        });
      },
      enable, disable, render, get active() { return active; },
      setExtra(key, layers) { extras[key] = layers; if (active) render(ops.tracked); },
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
      if (map.getZoom() < 5) { meta('zoom in'); map.getSource('x-aircraft').setData(fc([])); photoreal.setExtra('planes', []); return; }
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
        if (photoreal.active && window.deck) photoreal.setExtra('planes', [new deck.ScatterplotLayer({ id: 'g3d-planes', data: planes.filter(p => !p[8]),
          getPosition: p => [p[0], p[1], p[3] || 0], radiusUnits: 'pixels', getRadius: 4, getFillColor: p => (p[3] || 0) < 2500 ? [255, 201, 60] : [127, 214, 255], pickable: false })]);
      } catch { meta('unavailable'); }
      finally { busy = false; }
    }
    function set(v) {
      on = v; $('x-air').checked = v;
      map.setLayoutProperty('x-aircraft', 'visibility', v ? 'visible' : 'none');
      if (v) load(); else { clearTimeout(timer); meta(''); photoreal.setExtra('planes', []); popup?.remove(); }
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

  // ================================================================ shared: once-a-minute clock
  // Everything live below (military aircraft, quakes, traffic tiles, camera frames) refreshes on this one
  // 60-second beat, so the page advances "one frame per minute" together.
  const minute = (() => {
    const subs = new Set();
    setInterval(() => subs.forEach(fn => { try { fn(); } catch {} }), 60000);
    return { on: fn => subs.add(fn), off: fn => subs.delete(fn) };
  })();
  const hhmm = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function hoverPopup() { return new maplibregl.Popup({ closeButton: false, closeOnClick: false, maxWidth: '260px', className: 'hover-pop' }); }
  // Move a point by metres (fine for the few hundred metres a camera sees).
  function offset(lon, lat, east, north) {
    return [lon + east / (111320 * Math.cos(toRad(lat))), lat + north / 110540];
  }

  // ================================================================ military aircraft (adsb.lol /v2/mil)
  const military = (() => {
    let on = false, popup = null, planes = [];
    function setup() {
      map.addSource('x-mil', { type: 'geojson', data: fc([]) });
      map.addLayer({ id: 'x-mil', type: 'symbol', source: 'x-mil', layout: {
        'icon-image': 'x-plane', 'icon-rotate': ['get', 'track'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true,
        'icon-size': ['interpolate', ['linear'], ['zoom'], 2, 0.42, 8, 0.7, 14, 1.0],
        'text-field': ['step', ['zoom'], '', 6, ['get', 'callsign']], 'text-size': 10, 'text-offset': [0, 1.4], 'text-anchor': 'top', 'text-optional': true,
        'text-font': ['Montserrat Medium', 'Open Sans Regular', 'Noto Sans Regular'], visibility: 'none' },
        paint: { 'icon-color': '#ff4d5e', 'icon-halo-color': '#05080a', 'icon-halo-width': 1.2, 'text-color': '#ffc2c8', 'text-halo-color': '#05080a', 'text-halo-width': 1 } });
      popup = hoverPopup();
      map.on('mousemove', 'x-mil', e => {
        const p = e.features[0].properties;
        popup.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="pk">Military aircraft</div><div class="pt">${esc(p.callsign || p.reg || p.icao24)}</div>
          <div class="muted">${p.ground === true || p.ground === 'true' ? 'On the ground' : `${p.alt ? Math.round(p.alt).toLocaleString() + ' ft · ' : ''}${Math.round(p.kt)} kt · heading ${Math.round(p.track)}°`}</div>
          <div class="muted">${esc([p.type, p.desc].filter(Boolean).join(' · '))}${p.reg ? ` · ${esc(p.reg)}` : ''}</div><div class="muted">adsb.lol military feed · updates each minute</div>`).addTo(map);
      });
      map.on('mouseleave', 'x-mil', () => popup.remove());
    }
    const meta = t => { $('x-mil-meta').textContent = t; };
    async function load() {
      if (!on) return;
      try {
        const d = await fetch('/api/military', { signal: AbortSignal.timeout(25000) }).then(r => r.ok ? r.json() : Promise.reject());
        planes = d.planes || [];
        map.getSource('x-mil').setData(fc(planes.map(p => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p[0], p[1]] },
          properties: { track: p[2], alt: p[3], kt: p[4], callsign: p[5], icao24: p[6], reg: p[7], type: p[8], desc: p[9], ground: p[10] } }))));
        meta(`${planes.length} · ${hhmm(d.fetched * 1000)}`);
        if (photoreal.active && window.deck) photoreal.setExtra('mil', [new deck.ScatterplotLayer({ id: 'g3d-mil', data: planes.filter(p => !p[10]),
          getPosition: p => [p[0], p[1], (p[3] || 0) / 3.281], radiusUnits: 'pixels', getRadius: 4, getFillColor: [255, 77, 94], parameters: { depthTest: false } })]);
      } catch { meta('unavailable'); }
    }
    function set(v) {
      on = v; $('x-mil').checked = v;
      map.setLayoutProperty('x-mil', 'visibility', v ? 'visible' : 'none');
      if (v) { meta('loading…'); load(); minute.on(load); } else { minute.off(load); meta(''); popup?.remove(); photoreal.setExtra('mil', []); }
    }
    return { setup, set, get on() { return on; } };
  })();

  // ================================================================ earthquakes (USGS, past 24 h)
  const quakes = (() => {
    const FEED = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/all_day.geojson';
    let on = false, popup = null, ripple = 0, phase = 0;
    function setup() {
      map.addSource('x-quakes', { type: 'geojson', data: fc([]) });
      const radius = ['interpolate', ['linear'], ['get', 'mag'], 0, 2, 2, 3.5, 4, 7, 6, 14, 8, 24];
      map.addLayer({ id: 'x-quakes-ripple', type: 'circle', source: 'x-quakes', filter: ['<', ['get', 'ageH'], 1],
        layout: { visibility: 'none' }, paint: { 'circle-radius': radius, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': '#e08bff', 'circle-stroke-width': 1.5, 'circle-stroke-opacity': 0.8 } });
      map.addLayer({ id: 'x-quakes', type: 'circle', source: 'x-quakes', layout: { visibility: 'none' }, paint: {
        'circle-radius': radius,
        'circle-color': ['step', ['get', 'ageH'], '#c13bff', 1, '#8f6bff', 6, '#5fa8ff'],
        'circle-opacity': 0.14, 'circle-stroke-color': ['step', ['get', 'ageH'], '#d36bff', 1, '#a58cff', 6, '#7fbaff'], 'circle-stroke-width': 1.4 } });
      popup = hoverPopup();
      map.on('mousemove', 'x-quakes', e => {
        const p = e.features[0].properties, c = e.features[0].geometry.coordinates;
        popup.setLngLat(c).setHTML(`<div class="pk">Earthquake</div><div class="pt">M ${(+p.mag).toFixed(1)} · ${esc(p.place)}</div>
          <div class="muted">${new Date(+p.time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} · ${(+p.ageH).toFixed(1)} h ago · ${(+p.depth).toFixed(0)} km deep</div>
          <div class="muted">USGS${p.tsunami ? ' · tsunami flag' : ''}</div>`).addTo(map);
      });
      map.on('mouseleave', 'x-quakes', () => popup.remove());
    }
    const meta = t => { $('x-quake-meta').textContent = t; };
    async function load() {
      if (!on) return;
      try {
        const d = await fetch(FEED, { signal: AbortSignal.timeout(20000), cache: 'no-cache' }).then(r => r.ok ? r.json() : Promise.reject());
        const now = Date.now();
        const feats = (d.features || []).filter(f => f.properties.mag != null).map(f => ({ type: 'Feature', geometry: { type: 'Point', coordinates: f.geometry.coordinates.slice(0, 2) },
          properties: { mag: f.properties.mag, place: f.properties.place || '', time: f.properties.time, ageH: (now - f.properties.time) / 3.6e6, depth: f.geometry.coordinates[2] || 0, tsunami: f.properties.tsunami } }))
          .sort((a, b) => a.properties.mag - b.properties.mag);
        map.getSource('x-quakes').setData(fc(feats));
        const top = feats.length ? feats[feats.length - 1].properties.mag : 0;
        meta(`${feats.length} · max M${top.toFixed(1)}`);
        animate(feats.some(f => f.properties.ageH < 1));
      } catch { meta('unavailable'); }
    }
    // A slow ripple on quakes from the past hour.
    function animate(any) {
      clearInterval(ripple); ripple = 0;
      if (!any || !on) return;
      ripple = setInterval(() => {
        phase = (phase + 0.04) % 1;
        map.setPaintProperty('x-quakes-ripple', 'circle-radius', ['+', ['interpolate', ['linear'], ['get', 'mag'], 0, 2, 2, 3.5, 4, 7, 6, 14, 8, 24], phase * 22]);
        map.setPaintProperty('x-quakes-ripple', 'circle-stroke-opacity', 0.85 * (1 - phase));
      }, 80);
    }
    function set(v) {
      on = v; $('x-quake').checked = v;
      for (const id of ['x-quakes', 'x-quakes-ripple']) map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
      if (v) { meta('loading…'); load(); minute.on(load); } else { minute.off(load); animate(false); meta(''); popup?.remove(); }
    }
    return { setup, set, get on() { return on; } };
  })();

  // ================================================================ traffic: TomTom live flow if keyed; OSM road network otherwise
  const traffic = (() => {
    let on = false;
    const tomtom = () => `https://api.tomtom.com/traffic/map/4/tile/flow/relative0/{z}/{x}/{y}.png?tileSize=256&key=${encodeURIComponent(cfg.tomtom_key)}&t=${Math.floor(Date.now() / 60000)}`;
    function setup() {
      const before = map.getLayer('x-aircraft') ? 'x-aircraft' : undefined;
      if (cfg.tomtom_key) {
        map.addSource('x-traffic', { type: 'raster', tiles: [tomtom()], tileSize: 256, attribution: '© TomTom traffic' });
        map.addLayer({ id: 'x-traffic', type: 'raster', source: 'x-traffic', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.9 } }, before);
      }
      // Major roads straight from the basemap's OpenStreetMap vector tiles (always available, every zoom).
      const vsrc = Object.entries(map.getStyle().sources).find(([, v]) => v.type === 'vector')?.[0];
      if (vsrc) map.addLayer({ id: 'x-roads', type: 'line', source: vsrc, 'source-layer': 'roads',
        filter: ['in', ['get', 'kind_detail'], ['literal', ['motorway', 'trunk', 'primary', 'motorway_link', 'trunk_link', 'primary_link']]],
        layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' }, paint: {
        'line-color': ['match', ['get', 'kind_detail'], ['motorway', 'motorway_link'], '#c9d6ff', ['trunk', 'trunk_link'], '#9fb3e6', '#74809e'],
        'line-width': ['interpolate', ['linear'], ['zoom'], 5, ['match', ['get', 'kind_detail'], 'motorway', 0.8, 0.4], 10, ['match', ['get', 'kind_detail'], 'motorway', 2, 1], 15, ['match', ['get', 'kind_detail'], 'motorway', 6, 3]],
        'line-opacity': 0.85, 'line-dasharray': [3, 1.5] } }, before);
    }
    const meta = t => { $('x-traffic-meta').textContent = t; };
    function tick() { if (on && cfg.tomtom_key) { map.getSource('x-traffic').setTiles([tomtom()]); meta(`live · ${hhmm(Date.now())}`); } }
    function set(v) {
      on = v; $('x-traffic').checked = v;
      if (map.getLayer('x-traffic')) map.setLayoutProperty('x-traffic', 'visibility', v ? 'visible' : 'none');
      if (map.getLayer('x-roads')) map.setLayoutProperty('x-roads', 'visibility', v && !cfg.tomtom_key ? 'visible' : 'none');
      $('x-traffic-note').textContent = cfg.tomtom_key
        ? 'Live traffic flow from TomTom, refreshed every minute. Green is free-flowing, red is slow.'
        : 'Road network from OpenStreetMap (major roads, dashed). OSM has no live speeds; add a free TomTom key (TOMTOM_API_KEY) for live flow.';
      if (v) { if (cfg.tomtom_key) tick(); else meta(map.getLayer('x-roads') ? 'OSM roads · not live' : 'unavailable'); minute.on(tick); } else { minute.off(tick); meta(''); }
    }
    return { setup, set, get on() { return on; } };
  })();

  // ================================================================ CCTV mesh: public traffic cameras projected onto the ground
  const cctv = (() => {
    const CAL_KEY = 'fifi-cctv-cal';
    let on = false, cams = [], list = [], cur = null, pose = null, popup = null, frameImg = null, frameAt = 0, hopTick = 0;
    let coverage = true, projection = true, autohop = false, live = true, skips = 0;
    let hls = null, videoOn = false, videoLoop = 0, lut = null, drapeTimer = 0, drapeAt = 0;
    const saved = () => { try { return JSON.parse(localStorage.getItem(CAL_KEY) || '{}'); } catch { return {}; } };
    // Starting pose guesses (same priors God's Eye View uses): a listed direction means a road-facing camera.
    function prior(c) {
      return c.hdg != null ? { hdg: c.hdg, pitch: -24, fov: 56, range: 210, h: 10, n: 0, e: 0, guess: false }
                           : { hdg: 0, pitch: -18, fov: 44, range: 145, h: 8, n: 0, e: 0, guess: true };
    }
    const frameUrl = c => {
      const t = Math.floor(Date.now() / 60000);
      return c.cors ? `${c.url}${c.url.includes('?') ? '&' : '?'}t=${t}` : `/api/cctv/frame?u=${encodeURIComponent(c.url)}&t=${t}`;
    };

    // ---- geometry
    function camPos(c, p) { return offset(c.lon, c.lat, p.e, p.n); }
    function cone(c, p, n = 14) {
      const [lon, lat] = camPos(c, p), pts = [[lon, lat]];
      for (let i = 0; i <= n; i++) {
        const b = toRad(p.hdg - p.fov / 2 + p.fov * i / n);
        pts.push(offset(lon, lat, Math.sin(b) * p.range, Math.cos(b) * p.range));
      }
      pts.push([lon, lat]);
      return pts;
    }
    // Ground footprint of the camera's view: near and far edges where the lowest and highest rays meet the ground.
    function footprint(c, p, aspect) {
      const vfov = p.fov * aspect, dn = -p.pitch + vfov / 2, df = -p.pitch - vfov / 2;
      const near = dn >= 89 ? 0 : p.h / Math.tan(toRad(Math.min(89, dn)));
      const far = df <= 0.5 ? p.range : Math.min(p.range, p.h / Math.tan(toRad(df)));
      const half = d => Math.hypot(d, p.h) * Math.tan(toRad(p.fov / 2));
      const [lon, lat] = camPos(c, p), hd = toRad(p.hdg);
      const pt = (fwd, side) => offset(lon, lat, Math.sin(hd) * fwd + Math.cos(hd) * side, Math.cos(hd) * fwd - Math.sin(hd) * side);
      return { near, far, quad: [pt(far, -half(far)), pt(far, half(far)), pt(near, half(near)), pt(near, -half(near))] };
    }
    // Drape: for every ground pixel, trace back through a pinhole camera to the frame pixel that saw it.
    // (A plain 4-corner image stretch would bend along its diagonal; this keeps straight road lines straight.)
    // The pixel mapping only changes with the pose, so it is computed once and reused for every video frame.
    function drape(c, p, el) {
      const W = el.naturalWidth || el.videoWidth, H = el.naturalHeight || el.videoHeight, aspect = H / W;
      const key = `${c.id}|${p.hdg}|${p.pitch}|${p.fov}|${p.range}|${p.h}|${p.n}|${p.e}|${W}x${H}`;
      if (!lut || lut.key !== key) {
        const fp = footprint(c, p, aspect);
        const xs = fp.quad.map(q => q[0]), ys = fp.quad.map(q => q[1]);
        const [lon, lat] = camPos(c, p);
        const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
        const mx = 111320 * Math.cos(toRad(lat)), my = 110540;
        const wM = (maxX - minX) * mx, hM = (maxY - minY) * my;
        const S = 384, ow = Math.max(8, Math.round(wM >= hM ? S : S * wM / hM)), oh = Math.max(8, Math.round(hM >= wM ? S : S * hM / wM));
        const th = toRad(p.hdg), ph = toRad(p.pitch), tx = Math.tan(toRad(p.fov / 2)), ty = Math.tan(toRad(p.fov * aspect / 2));
        const F = [Math.sin(th) * Math.cos(ph), Math.cos(th) * Math.cos(ph), Math.sin(ph)];
        const R = [Math.cos(th), -Math.sin(th), 0];
        const U = [-Math.sin(th) * Math.sin(ph), -Math.cos(th) * Math.sin(ph), Math.cos(ph)];
        const src = new Int32Array(ow * oh).fill(-1), alpha = new Uint8Array(ow * oh);
        for (let j = 0; j < oh; j++) {
          const north = (maxY - (j + 0.5) / oh * (maxY - minY) - lat) * my;
          for (let i = 0; i < ow; i++) {
            const east = (minX + (i + 0.5) / ow * (maxX - minX) - lon) * mx;
            const dist = Math.hypot(east, north);
            if (dist > p.range) continue;
            const vx = east, vy = north, vz = -p.h;
            const cz = vx * F[0] + vy * F[1] + vz * F[2];
            if (cz <= 0.1) continue;
            const u = 0.5 + (vx * R[0] + vy * R[1]) / (cz * 2 * tx);
            const v = 0.5 - (vx * U[0] + vy * U[1] + vz * U[2]) / (cz * 2 * ty);
            if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
            src[j * ow + i] = ((v * H | 0) * W + (u * W | 0)) * 4;
            alpha[j * ow + i] = 235 * Math.min(1, (1 - dist / p.range) * 4);   // fade out at the range limit
          }
        }
        lut = { key, ow, oh, src, alpha, fp, coords: [[minX, maxY], [maxX, maxY], [maxX, minY], [minX, minY]],
                sc: Object.assign(document.createElement('canvas'), { width: W, height: H }), out: Object.assign(document.createElement('canvas'), { width: ow, height: oh }) };
      }
      const sx = lut.sc.getContext('2d', { willReadFrequently: true }); sx.drawImage(el, 0, 0, W, H);
      const sd = sx.getImageData(0, 0, W, H).data;
      const ox = lut.out.getContext('2d'), od = ox.createImageData(lut.ow, lut.oh), o = od.data;
      for (let k = 0, n = lut.src.length; k < n; k++) {
        const si = lut.src[k]; if (si < 0) continue;
        const oi = k * 4; o[oi] = sd[si]; o[oi + 1] = sd[si + 1]; o[oi + 2] = sd[si + 2]; o[oi + 3] = lut.alpha[k];
      }
      ox.putImageData(od, 0, 0);
      return { canvas: lut.out, coords: lut.coords, fp: lut.fp };
    }

    // ---- map layers
    function setup() {
      map.addSource('x-cctv', { type: 'geojson', data: fc([]) });
      map.addSource('x-cctv-cov', { type: 'geojson', data: fc([]) });
      map.addLayer({ id: 'x-cctv-cov', type: 'fill', source: 'x-cctv-cov', layout: { visibility: 'none' }, paint: {
        'fill-color': ['case', ['get', 'sel'], '#39ff88', '#5fd3ff'], 'fill-opacity': ['case', ['get', 'sel'], 0.16, 0.07] } });
      map.addLayer({ id: 'x-cctv-cov-line', type: 'line', source: 'x-cctv-cov', layout: { visibility: 'none' }, paint: {
        'line-color': ['case', ['get', 'sel'], '#39ff88', '#5fd3ff'], 'line-width': ['case', ['get', 'sel'], 1.6, 0.6], 'line-opacity': 0.8 } });
      map.addLayer({ id: 'x-cctv', type: 'circle', source: 'x-cctv', layout: { visibility: 'none' }, paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 1.6, 10, 3.5, 15, 6],
        'circle-color': ['case', ['get', 'sel'], '#39ff88', ['==', ['get', 'p'], 'WSDOT'], '#a0e7ff', '#5fd3ff'],
        'circle-stroke-color': '#031208', 'circle-stroke-width': 1 } });
      popup = hoverPopup();
      map.on('mousemove', 'x-cctv', e => {
        const p = e.features[0].properties;
        popup.setLngLat(e.features[0].geometry.coordinates).setHTML(`<div class="pk">Traffic camera</div><div class="pt">${esc(p.name)}</div>
          <div class="muted">${esc(p.p)} · ${p.hdg === '' || p.hdg == null ? 'direction not listed' : `faces ~${p.hdg}°`}${p.live ? ' · live video' : ''} · click to open</div>`).addTo(map);
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'x-cctv', () => { popup.remove(); map.getCanvas().style.cursor = ''; });
      map.on('click', 'x-cctv', e => { const c = cams.find(x => x.id === e.features[0].properties.id); if (c) select(c, true); });
      map.on('moveend', () => { if (on) { relist(); drawPoints(); } });
    }
    function drawPoints() {
      map.getSource('x-cctv').setData(fc(cams.map(c => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { id: c.id, name: c.name, p: c.p, hdg: c.hdg ?? '', live: !!c.stream, sel: c === cur } }))));
      const feats = [];
      if (coverage) for (const c of list.slice(0, 40)) {
        const p = c === cur ? pose : (saved()[c.url] || prior(c));
        if (c.hdg == null && c !== cur && !saved()[c.url]) continue;   // no direction: no cone until calibrated
        feats.push({ type: 'Feature', properties: { sel: c === cur }, geometry: { type: 'Polygon', coordinates: [cone(c, p)] } });
      }
      map.getSource('x-cctv-cov').setData(fc(feats));
    }
    function center() { const f = ops.tracked; if (f) { const c = f.geometry.coordinates; return [c[0], c[1]]; } const m = map.getCenter(); return [m.lng, m.lat]; }
    function relist(fresh) {
      const [lon, lat] = center();
      for (const c of cams) c.d = distKm(lat, lon, c.lat, c.lon);
      list = cams.slice().sort((a, b) => a.d - b.d).slice(0, 80);
      if (cur && !fresh && !list.includes(cur)) list.unshift(cur);   // Nearest (fresh) ignores the camera you're on
      $('x-cc-sel').innerHTML = list.map(c => `<option value="${esc(c.id)}"${c === cur ? ' selected' : ''}>${esc(c.name)} · ${c.d < 10 ? c.d.toFixed(1) : Math.round(c.d)} km</option>`).join('');
    }

    // ---- panel
    const SLIDERS = [['hdg', 'Heading', 0, 359, 1, '°'], ['pitch', 'Pitch', -70, -3, 1, '°'], ['fov', 'FOV', 15, 100, 1, '°'], ['range', 'Range', 40, 800, 5, 'm'],
                     ['h', 'Height', 3, 60, 1, 'm'], ['n', 'North', -60, 60, 1, 'm'], ['e', 'East', -60, 60, 1, 'm']];
    function buildPanel() {
      document.body.insertAdjacentHTML('beforeend', `
      <div class="x-cc" id="x-cc" hidden>
        <div class="x-cc-h"><b>CCTV mesh</b><span id="x-cc-count"></span><button type="button" id="x-cc-x" aria-label="Close camera panel">×</button></div>
        <div class="x-cc-row">
          <button type="button" data-a="nearest">Nearest</button><button type="button" data-a="prev">◀ Prev</button><button type="button" data-a="next">Next ▶</button><button type="button" data-a="focus">Focus</button>
        </div>
        <select id="x-cc-sel" aria-label="Camera"></select>
        <div class="x-cc-row">
          <button type="button" data-t="coverage" class="on">Coverage</button><button type="button" data-t="projection" class="on">Projection</button><button type="button" data-t="autohop">Auto hop</button><button type="button" data-t="live" class="on">Live video</button>
        </div>
        <div class="x-cc-frame"><img id="x-cc-img" alt="Latest camera frame"><video id="x-cc-vid" muted playsinline crossorigin="anonymous" hidden></video><span class="x-cc-scan"></span><span class="x-cc-stat" id="x-cc-stat">Snapshot · …</span></div>
        <details class="x-cc-cal"><summary>Calibration <span id="x-cc-guess"></span></summary>
          ${SLIDERS.map(([k, l, a, b, st, u]) => `<div class="x-cc-sl"><label for="x-cc-${k}">${l}</label><input type="range" id="x-cc-${k}" data-k="${k}" min="${a}" max="${b}" step="${st}"><b id="x-cc-${k}-v"></b><i>${u}</i></div>`).join('')}
          <div class="x-cc-row"><button type="button" data-a="save">Save cal</button><button type="button" data-a="reset">Reset cal</button></div>
          <p class="x-note">Turn heading until roads in the frame line up with the map. Saved on this device.</p>
        </details>
        <div class="x-cc-foot" id="x-cc-foot"></div>
      </div>`);
      $('x-cc-x').onclick = () => set(false);
      $('x-cc').addEventListener('click', e => {
        const b = e.target.closest('button'); if (!b) return;
        const a = b.dataset.a, t = b.dataset.t, i = list.indexOf(cur);
        if (a === 'nearest') { relist(true); skips = 8; select(list[0], false, true); }
        else if (a === 'prev') select(list[(i - 1 + list.length) % list.length], false);
        else if (a === 'next') select(list[(i + 1) % list.length], false);
        else if (a === 'focus') focus();
        else if (a === 'save') { const s = saved(); s[cur.url] = { ...pose, guess: false }; localStorage.setItem(CAL_KEY, JSON.stringify(s)); ops.toast?.('Calibration saved for this camera'); updateUi(); }
        else if (a === 'reset') { const s = saved(); delete s[cur.url]; localStorage.setItem(CAL_KEY, JSON.stringify(s)); pose = prior(cur); updateUi(); drawPoints(); render(); }
        else if (t) {
          if (t === 'coverage') coverage = !coverage; else if (t === 'projection') projection = !projection; else if (t === 'live') live = !live; else autohop = !autohop;
          b.classList.toggle('on', t === 'coverage' ? coverage : t === 'projection' ? projection : t === 'live' ? live : autohop);
          if (t === 'live') { if (live) startVideo(cur); else { stopVideo(); loadFrame(); } }
          for (const id of ['x-cctv-cov', 'x-cctv-cov-line']) map.setLayoutProperty(id, 'visibility', on && coverage ? 'visible' : 'none');
          drawPoints(); render();
        }
      });
      $('x-cc-sel').addEventListener('change', e => select(cams.find(c => c.id === e.target.value), false));
      $('x-cc').addEventListener('input', e => {
        const k = e.target.dataset.k; if (!k) return;
        pose[k] = +e.target.value; updateUi(); drawPoints(); render();
      });
    }
    function updateUi() {
      for (const [k] of SLIDERS) { $(`x-cc-${k}`).value = pose[k]; $(`x-cc-${k}-v`).textContent = pose[k]; }
      $('x-cc-guess').textContent = saved()[cur.url] ? '· saved' : pose.guess ? '· direction not listed, set heading' : '· starting guess';
      $('x-cc-foot').textContent = `${cur.p} · HDG ${Math.round(pose.hdg)}° · FOV ${pose.fov}° · RANGE ${pose.range}m${projection ? ' · DRAPE' : ''}${videoOn ? ' · LIVE' : ''}`;
    }
    function focus() {
      if (!cur) return;
      const [lon, lat] = camPos(cur, pose), ahead = offset(lon, lat, Math.sin(toRad(pose.hdg)) * pose.range * 0.45, Math.cos(toRad(pose.hdg)) * pose.range * 0.45);
      map.flyTo({ center: ahead, zoom: 16.6, pitch: 62, bearing: pose.hdg, duration: 2200, essential: true });
    }
    function select(c, fly, keepSkips) {
      if (!c) return;
      if (!keepSkips) skips = 0;
      cur = c; pose = { ...prior(c), ...(saved()[c.url] || {}) };
      relist(); updateUi(); drawPoints();
      frameImg = null; lut = null; stopVideo();
      if (!(live && c.stream && startVideo(c))) loadFrame();
      if (fly) focus();
    }

    // ---- frame (one per minute) + projection
    // Offline Caltrans cameras keep serving a white "Temporarily Unavailable" card; don't drape that.
    function isPlaceholder(img) {
      const c = document.createElement('canvas'); c.width = 32; c.height = 18;
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0, 32, 18);
      const d = x.getImageData(0, 0, 32, 18).data; let white = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 225 && d[i + 1] > 225 && d[i + 2] > 225) white++;
      return white / (d.length / 4) > 0.55;
    }
    function loadFrame() {
      if (!cur || !on) return;
      const c = cur, url = frameUrl(c), img = new Image();
      img.crossOrigin = 'anonymous';
      $('x-cc-stat').textContent = 'Snapshot · loading…';
      img.onload = () => {
        if (c !== cur) return;
        if (isPlaceholder(img)) {
          $('x-cc-img').src = img.src; $('x-cc-stat').textContent = 'Snapshot · camera offline'; $('x-cc-stat').classList.add('bad'); frameImg = null; clearDrape();
          if (skips-- > 0) { const i = list.indexOf(cur); select(list[(i + 1) % list.length], false, true); }
          return;
        }
        skips = 0; frameImg = img; frameAt = Date.now();
        $('x-cc-img').src = img.src;
        $('x-cc-stat').textContent = `Snapshot · OK · ${hhmm(frameAt)}`;
        $('x-cc-stat').classList.remove('bad');
        render();
      };
      img.onerror = () => { if (c !== cur) return; $('x-cc-stat').textContent = 'Snapshot · camera offline'; $('x-cc-stat').classList.add('bad'); clearDrape(); };
      img.src = url;
    }
    // ---- live video (Caltrans HLS streams). The ground projection re-drapes from the video once a second.
    function stopVideo() {
      clearInterval(videoLoop); videoLoop = 0; videoOn = false;
      if (hls) { hls.destroy(); hls = null; }
      const v = $('x-cc-vid'); if (v) { v.pause(); v.removeAttribute('src'); v.load(); v.hidden = true; }
      const im = $('x-cc-img'); if (im) im.hidden = false;
    }
    function startVideo(c) {
      if (!c?.stream || !live || !on) return false;
      const v = $('x-cc-vid'); v.crossOrigin = 'anonymous';   // lets the projection read video pixels (streams allow any site)
      $('x-cc-stat').textContent = 'Live · connecting…'; $('x-cc-stat').classList.remove('bad');
      const fail = () => { if (c !== cur) return; stopVideo(); $('x-cc-stat').textContent = 'Live video unavailable · snapshot'; loadFrame(); };
      v.onplaying = () => {
        if (c !== cur) return;
        videoOn = true; v.hidden = false; $('x-cc-img').hidden = true; frameImg = v;
        $('x-cc-stat').textContent = '● Live · video'; updateUi(); render();
        clearInterval(videoLoop); videoLoop = setInterval(() => { if (videoOn && c === cur && !v.paused) render(); }, 1000);
      };
      v.onerror = fail;
      if (v.canPlayType('application/vnd.apple.mpegurl')) { v.src = c.stream; v.play().catch(fail); }   // Safari plays HLS natively
      else loadScript(HLSJS).then(() => {
        if (c !== cur || !window.Hls?.isSupported()) return fail();
        hls = new Hls({ lowLatencyMode: true, maxBufferLength: 6 });
        hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) fail(); });
        hls.loadSource(c.stream); hls.attachMedia(v); v.play().catch(() => {});
      }).catch(fail);
      return true;
    }
    function clearDrape() {
      clearTimeout(drapeTimer);
      if (map.getLayer('x-cctv-drape')) map.removeLayer('x-cctv-drape');
      if (map.getSource('x-cctv-drape')) map.removeSource('x-cctv-drape');
      photoreal.setExtra('cctv', []);
    }
    function render() {
      if (!on || !cur || !frameImg || !projection) { clearDrape(); return; }
      let d;
      try { d = drape(cur, pose, frameImg); } catch (err) { console.warn('cctv drape', err?.message); clearDrape(); $('x-cc-stat').textContent = `${videoOn ? 'Live' : 'Snapshot'} · OK (projection blocked)`; return; }
      const url = d.canvas.toDataURL('image/png');
      const src = map.getSource('x-cctv-drape');
      if (src) {
        // MapLibre cancels (and logs) an image load still in flight, so space updates out and keep only the newest.
        clearTimeout(drapeTimer);
        drapeTimer = setTimeout(() => { drapeAt = Date.now(); map.getSource('x-cctv-drape')?.updateImage({ url, coordinates: d.coords }); }, Math.max(0, 350 - (Date.now() - drapeAt)));
      } else {
        map.addSource('x-cctv-drape', { type: 'image', url, coordinates: d.coords });
        map.addLayer({ id: 'x-cctv-drape', type: 'raster', source: 'x-cctv-drape', paint: { 'raster-opacity': 0.92, 'raster-fade-duration': 0 } }, map.getLayer('x-cctv') ? 'x-cctv' : undefined);
      }
      // Photoreal 3D: frustum lines from the camera (at mount height) to the footprint corners, plus the draped frame.
      if (photoreal.active && window.deck) {
        const z0 = cur.elev || 0, [lon, lat] = camPos(cur, pose), top = [lon, lat, z0 + pose.h];
        const nd = { depthTest: false, depthCompare: 'always' };
        photoreal.setExtra('cctv', [
          new deck.BitmapLayer({ id: 'g3d-cctv-drape', image: d.canvas, bounds: d.coords.map(q => [q[0], q[1], z0]), parameters: nd, opacity: 0.9 }),
          new deck.LineLayer({ id: 'g3d-cctv-frustum', data: d.fp.quad.map(q => [top, [q[0], q[1], z0]]).concat(d.fp.quad.map((q, i, a) => [[q[0], q[1], z0], [a[(i + 1) % 4][0], a[(i + 1) % 4][1], z0]])),
            getSourcePosition: s => s[0], getTargetPosition: s => s[1], getColor: [57, 255, 136, 230], getWidth: 1.5, widthUnits: 'pixels', parameters: nd }),
        ]);
      }
    }
    function tick() {
      if (!on) return;
      if (autohop && list.length) { const i = list.indexOf(cur); select(list[(i + 1) % list.length], true); return; }
      if (!videoOn) loadFrame();
    }

    async function set(v) {
      on = v; $('x-cctv').checked = v; $('x-cc').hidden = !v;
      for (const id of ['x-cctv']) map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none');
      for (const id of ['x-cctv-cov', 'x-cctv-cov-line']) map.setLayoutProperty(id, 'visibility', v && coverage ? 'visible' : 'none');
      if (!v) { minute.off(tick); stopVideo(); clearDrape(); popup?.remove(); $('x-cctv-meta').textContent = ''; return; }
      minute.on(tick);
      if (!cams.length) {
        $('x-cctv-meta').textContent = 'loading…';
        try {
          const d = await fetch('/api/cctv', { signal: AbortSignal.timeout(60000) }).then(r => r.ok ? r.json() : Promise.reject());
          cams = d.cams.map(r => ({ id: r[0], name: r[1], lat: r[2], lon: r[3], hdg: r[4], p: r[5], url: r[6], cors: !!r[7], elev: r[8], stream: r[9] || null }));
        } catch { $('x-cctv-meta').textContent = 'unavailable'; $('x-cc-stat').textContent = 'Camera list unavailable'; return; }
      }
      $('x-cctv-meta').textContent = cams.length.toLocaleString();
      const REGION = { Caltrans: 'CA', WSDOT: 'WA', ODOT: 'OR', 'NYC DOT': 'NYC', IDOT: 'IL', Austin: 'Austin' };
      $('x-cc-count').textContent = `${cams.length.toLocaleString()} cams · ${[...new Set(cams.map(c => REGION[c.p] || c.p))].join(' · ')}`;
      relist();
      if (!on) return;
      if (!cur) { skips = 8; select(list[0], false, true); } else { drawPoints(); if (!(live && cur.stream && startVideo(cur))) loadFrame(); }
    }
    return { setup, set, buildPanel, get on() { return on; }, refresh: () => { if (on) { relist(); drawPoints(); } } };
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
    $('x-mil').addEventListener('change', e => military.set(e.target.checked));
    $('x-quake').addEventListener('change', e => quakes.set(e.target.checked));
    $('x-traffic').addEventListener('change', e => traffic.set(e.target.checked));
    $('x-cctv').addEventListener('change', e => cctv.set(e.target.checked));
    cctv.buildPanel();
    $('x-satset').addEventListener('click', e => { const b = e.target.closest('button'); if (b) satellites.setWhich(b.dataset.v); });
    $('x-photoreal').addEventListener('change', e => {
      ops.photoreal = e.target.checked && !!cfg.maps3d;
      if (!e.target.checked) photoreal.disable(); else if (ops.tracked) photoreal.enable(ops.tracked);
    });
    addEventListener('keydown', e => {
      if (e.target.matches('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'v') { const order = ['off', 'crt', 'nv', 'flir']; vision.set(order[(order.indexOf(vision.mode) + 1) % order.length]); }
      else if (k === 'a') aircraft.set(!aircraft.on);
      else if (k === 's') satellites.set(!satellites.on);
      else if (k === 'm') military.set(!military.on);
      else if (k === 'q') quakes.set(!quakes.on);
      else if (k === 'k') traffic.set(!traffic.on);
      else if (k === 'c') cctv.set(!cctv.on);
      else if (k === 'g') { $('x-photoreal').checked = !$('x-photoreal').checked; $('x-photoreal').dispatchEvent(new Event('change')); }
    });
    addEventListener('fifi:track', e => { photoreal.enable(e.detail); satellites.passes(e.detail); cctv.refresh(); });
    addEventListener('fifi:track-rendered', e => satellites.passes(e.detail));
    addEventListener('fifi:untrack', () => photoreal.disable());
  }

  async function start() {
    ops = window.fifiOps; map = ops.map;
    try { cfg = await fetch('/api/config').then(r => r.json()); } catch { cfg = {}; }
    wire();
    aircraft.setup();
    satellites.setup();
    military.setup();
    quakes.setup();
    traffic.setup();
    cctv.setup();
    photoreal.setup();
    if (ops.tracked) { satellites.passes(ops.tracked); photoreal.enable(ops.tracked); }
  }
  if (window.fifiOps) start(); else addEventListener('fifi:map-ready', start, { once: true });
})();
