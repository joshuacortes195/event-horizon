import fragSrc from './blackhole.frag?raw';
import { getView, setView, subscribe, toUrl } from './view';
import { makePost } from './post';
// interaction kit: utility shim first, then the kit's motion css so its layer sits under the utilities
import './ui/utilities.css';
import './ui/motion.css';
import { installInteractions } from './ui';

// turns on press pulses and the other kit effects for the buttons and sliders, the canvas is never a button so it's left alone
installInteractions();

// corners of a quad covering the whole screen, made from the vertex number so no buffers are needed.
// drawn as a triangle strip, 4 vertices make the two triangles
const vertSrc = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

// the pixel test renders one fixed view from the url, the live page gets the panel and the mouse
const params = new URLSearchParams(location.search);
const testMode = params.has('test');
// ?bench times a fixed list of views and sizes instead of showing the live page
const benchMode = params.has('bench');
// one frame at 60 hz, and how long the view has to sit still before it's drawn at full quality again
const FRAME_MS = 16;
const SETTLE_MS = 150;

// grab webgl2, no antialiasing since every pixel is traced exactly once
const canvas = document.getElementById('view') as HTMLCanvasElement;
const gl = canvas.getContext('webgl2', { antialias: false });
if (!gl) throw new Error('webgl2 is not available in this browser');

// compiles one shader stage and throws with the compiler's message if it fails
function compile(type: number, src: string) {
  const shader = gl!.createShader(type)!;
  gl!.shaderSource(shader, src);
  gl!.compileShader(shader);
  if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) throw new Error(gl!.getShaderInfoLog(shader) ?? 'shader compile failed');
  return shader;
}

// links the quad and one build of the black hole shader into a program. the shader is built up to four ways from the same file:
// the smooth disk or the glowing gas look, each with the plain or the spinning hole's ray tracer
function link(gas: boolean, spin: boolean) {
  const built = gl!.createProgram();
  gl!.attachShader(built, compile(gl!.VERTEX_SHADER, vertSrc));
  // the switch goes in right after the version line, which has to stay first
  gl!.attachShader(built, compile(gl!.FRAGMENT_SHADER, fragSrc.replace('\n', `\n#define GAS ${gas ? 1 : 0}\n#define SPIN ${spin ? 1 : 0}\n`)));
  gl!.linkProgram(built);
  if (!gl!.getProgramParameter(built, gl!.LINK_STATUS)) throw new Error(gl!.getProgramInfoLog(built) ?? 'link failed');
  return built;
}

// each build is only made the first time it is needed, so a page that never shows the gas or the spin never pays for compiling it
const programs = new Map<string, WebGLProgram>();
let program: WebGLProgram;
function use(gas: boolean, spin: boolean) {
  const key = `${gas}${spin}`;
  if (!programs.has(key)) programs.set(key, link(gas, spin));
  program = programs.get(key)!;
  gl!.useProgram(program);
}
const u = (name: string) => gl.getUniformLocation(program, name);

// outer horizon of a hole with spin a, 1 + sqrt(1 - a^2)
const horizonR = (a: number) => 1 + Math.sqrt(1 - a * a);

// innermost stable orbit for gas going the same way the hole spins (bardeen, press and teukolsky 1972), 6 at a = 0
function iscoR(a: number) {
  const z1 = 1 + Math.cbrt(1 - a * a) * (Math.cbrt(1 + a) + Math.cbrt(1 - a));
  const z2 = Math.sqrt(3 * a * a + z1 * z1);
  return 3 + z2 - Math.sqrt((3 - z1) * (3 + z1 + 2 * z2));
}

// the glow pass for the cinematic look, made the first time it's needed. null when the gpu can't draw into float textures
let post: ReturnType<typeof makePost> | undefined;

// how long the gas has been orbiting, in seconds. it only advances on the live page, so a test frame is always the same picture
let gasTime = 0;

// sends the whole view to the shader and traces every pixel once
function draw() {
  const v = getView();
  use(v.gas, v.spin > 0);
  // the cinematic look traces into a float texture and gets its glow and film curve afterwards, the smooth one draws straight to the screen
  if (v.gas && post === undefined) post = makePost(gl!);
  const glow = v.gas && post ? post : null;
  if (glow) glow.begin(canvas.width, canvas.height);
  gl!.viewport(0, 0, canvas.width, canvas.height);
  gl!.uniform2f(u('u_resolution'), canvas.width, canvas.height);
  gl!.uniform1f(u('u_r'), v.r);
  gl!.uniform1f(u('u_fov'), (v.fov * Math.PI) / 180);
  gl!.uniform1f(u('u_elev'), (v.elev * Math.PI) / 180);
  gl!.uniform1f(u('u_azim'), (v.azim * Math.PI) / 180);
  // the spin, plus its horizon and inner disk edge so the shader doesn't work them out for every pixel
  gl!.uniform1f(u('u_spin'), v.spin);
  gl!.uniform1f(u('u_horizon'), horizonR(v.spin));
  gl!.uniform1f(u('u_isco'), iscoR(v.spin));
  gl!.uniform1f(u('u_outer'), v.disk ? v.outer : 0);
  gl!.uniform1f(u('u_peak'), v.temp);
  gl!.uniform1i(u('u_gravity'), v.redshift ? 1 : 0);
  gl!.uniform1i(u('u_doppler'), v.beaming ? 1 : 0);
  gl!.uniform1i(u('u_uniform'), v.uniform ? 1 : 0);
  gl!.uniform1i(u('u_stars'), v.stars ? 1 : 0);
  gl!.uniform1i(u('u_steps'), v.steps);
  // exposure is in stops, each one doubles the disk's brightness
  gl!.uniform1f(u('u_exposure'), 2 ** v.exposure);
  // only the gas build has a clock, the smooth one just ignores this
  gl!.uniform1f(u('u_time'), gasTime);
  // tells the cinematic build whether the glow pass will do the film curve afterwards
  gl!.uniform1i(u('u_post'), glow ? 1 : 0);
  gl!.drawArrays(gl!.TRIANGLE_STRIP, 0, 4);
  if (glow) glow.finish(canvas.width, canvas.height);
}

if (testMode) {
  // pixel test: render once at exactly the asked size, read it back top row first like the cpu png
  canvas.width = Number(params.get('w') ?? 320);
  canvas.height = Number(params.get('h') ?? 180);
  draw();
  const w = canvas.width, h = canvas.height;
  const raw = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) pixels.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  // which gpu actually ran it, for the results write up
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  Object.assign(window, { pixels, glRenderer: gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER) });
} else if (benchMode) {
  // benchmark page, loaded on its own so the live page doesn't carry it
  import('./bench').then(({ runBench }) => runBench(canvas, gl, draw));
} else {
  // live page: only redraw when the view or the window changed, nothing moves on its own
  let dirty = true;
  // shows the name and how to move in the corner, and where the frame time goes
  document.querySelector<HTMLElement>('.intro')!.hidden = false;
  const stats = document.getElementById('stats')!;
  // when the view last changed, and how long the last full quality frame took on the gpu
  let changedAt = -Infinity, fullMs = 0;
  subscribe(() => {
    dirty = true;
    changedAt = performance.now();
  });
  // a full frame has to take less than this for the gas to be animated, and when it last moved
  const FLOW_MS = 28;
  let lastFlow = 0;
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  // one pixel read back, it makes the browser wait for the gpu to finish
  const pixel = new Uint8Array(4);
  const waitForGpu = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
  const frame = () => {
    // while moving, drop the resolution if a full frame takes over 16 ms. time goes with pixel count, so scale by sqrt(16 / ms)
    const moving = performance.now() - changedAt < SETTLE_MS;
    const drop = moving && fullMs > FRAME_MS ? Math.max(0.25, Math.sqrt(FRAME_MS / fullMs)) : 1;
    // match the canvas to its size on screen, times the quality slider. the browser scales it back up
    const q = getView().quality * drop;
    const w = Math.max(1, Math.round(canvas.clientWidth * q)), h = Math.max(1, Math.round(canvas.clientHeight * q));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
      dirty = true;
    }
    // the gas keeps orbiting while nothing else changes, but only on a gpu quick enough to redraw every frame without stutter,
    // only while the tab is showing, and never for someone who asked for less motion
    const view = getView();
    const flowing = view.gas && view.motion && view.disk && !moving && fullMs > 0 && fullMs < FLOW_MS && !document.hidden && !calm.matches;
    if (flowing && !dirty) {
      const now = performance.now();
      gasTime += Math.min(0.1, (now - (lastFlow || now)) / 1000);
      lastFlow = now;
      draw();
      requestAnimationFrame(frame);
      return;
    }
    lastFlow = 0;
    if (dirty && !moving) {
      // times full quality frames once the view sits still, never mid drag
      if (fullMs === 0) {
        // the very first draw also pays for shader setup, so do one untimed
        draw();
      }
      // finish whatever's still queued so only this frame gets timed
      waitForGpu();
      const t0 = performance.now();
      draw();
      waitForGpu();
      fullMs = performance.now() - t0;
      // puts that frame's time and size in the corner
      stats.textContent = `${fullMs.toFixed(1)} ms for the last frame at ${w} × ${h}`;
    } else if (dirty) {
      draw();
    }
    dirty = false;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // keeps the address bar in step with the view so a link opens the same picture.
  // it writes once things settle for a quarter second, not on every pixel of a drag
  let urlTimer = 0;
  subscribe(() => {
    clearTimeout(urlTimer);
    urlTimer = window.setTimeout(() => history.replaceState(null, '', toUrl(getView())), 250);
  });

  // every finger or mouse button that's down, so two fingers can pinch
  const pointers = new Map<number, { x: number; y: number }>();
  const pinchGap = () => {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  let gap = 0;

  canvas.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    canvas.setPointerCapture(e.pointerId);
    if (pointers.size === 2) gap = pinchGap();
  });

  // one finger or the mouse orbits: sideways swings around the hole, up and down tilts over the disk.
  // two fingers pinch to move closer or farther
  canvas.addEventListener('pointermove', (e) => {
    const last = pointers.get(e.pointerId);
    if (!last) return;
    const dx = e.clientX - last.x, dy = e.clientY - last.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const v = getView();
    if (pointers.size === 1) {
      setView({ azim: v.azim - dx * 0.3, elev: v.elev + dy * 0.3 });
    } else if (pointers.size === 2) {
      const now = pinchGap();
      if (gap > 0 && now > 0) setView({ r: (v.r * gap) / now });
      gap = now;
    }
  });

  // finger lifted or the browser took the touch away
  const up = (e: PointerEvent) => {
    pointers.delete(e.pointerId);
    gap = pointers.size === 2 ? pinchGap() : 0;
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);

  // scroll to zoom in and out, the store keeps it between 6M and 200M
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      setView({ r: getView().r * Math.exp(e.deltaY * 0.001) });
    },
    { passive: false },
  );

  // the control panel is react, loaded on its own so the black hole draws before the panel is ready
  import('./panel').then(({ mountPanel }) => mountPanel(document.getElementById('panel')!));
}
