/**
 * One quad, one fragment shader: a chunky key, raymarched from a signed distance field and extruded,
 * shaded as dithered static, turning slowly over a faint dot lattice. Raw WebGL, no library.
 *
 * It sits on the lock screen for as long as the app is locked, possibly hours, so it renders at
 * IDLE_FPS, only while the window is focused and visible (or while something is happening), into a
 * canvas no larger than the area around the key.
 */

/** The grain reseeds this many times a second, so it flickers like static. */
const GRAIN_HZ = 12;
/** Twice the grain rate: enough for a turn of 24° a second to read as smooth. */
const IDLE_FPS = 24;
/** One full turn every fifteen seconds. */
const SPIN = (2 * Math.PI) / 15_000;
const POINTER_TILT = 0.12;
const TILT_TAU = 500;
/** The pose held under reduced motion: three-quarters on, so it reads as a solid key. */
const HELD_YAW = 0.5;
const HELD_AT = 1200;

/** Timings inside `OPENING_MS` (lib/opening.ts): turn in the lock, then break up into static. */
const TURN_MS = 260;
const BREAK_FROM = 150;
const BREAK_MS = 280;
const ARRIVE_MS = 620;
const SHAKE_MS = 420;

const VERTEX = `
attribute vec2 aPosition;
void main() { gl_Position = vec4(aPosition, 0.0, 1.0); }
`;

const FRAGMENT = `
precision highp float;
uniform vec2 uSize;
uniform vec2 uCell;
uniform vec2 uCenter;
uniform float uScale;
uniform float uTime;
uniform float uGrain;
uniform vec3 uPose;
uniform float uShift;
uniform float uBreak;
uniform float uField;
uniform float uPulse;
uniform vec3 uInk;
uniform float uDpr;

// The key is drawn diagonally; this turns the scene into the key's own frame, shaft along x.
const mat2 SET = mat2(0.8525, -0.5227, 0.5227, 0.8525);

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
    f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = p * 2.03 + 17.0;
    a *= 0.5;
  }
  return v;
}

float sheet(vec2 p) {
  vec2 u = p / uSize.y;
  float along = u.x * 0.82 + u.y * 0.57;
  float drift = 0.5 + 0.9 * sin(uTime * 0.08);
  float fold = fbm(vec2(along * 2.2 - uTime * 0.04, (u.y * 0.9 - u.x * 0.3) * 1.4 + uTime * 0.02));
  float band = exp(-pow((along - drift + (fold - 0.5) * 0.5) / 0.55, 2.0));
  return band * (0.35 + 0.65 * fold);
}

float sdBox2(vec2 p, vec2 b) {
  vec2 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}

// A ring for the bow, a long shaft, two teeth hanging off its end.
float glyph(vec2 q) {
  float bow = abs(length(q - vec2(-1.1, 0.0)) - 0.66) - 0.25;
  float shaft = sdBox2(q - vec2(0.65, 0.0), vec2(0.86, 0.2));
  float tooth1 = sdBox2(q - vec2(1.06, -0.36), vec2(0.1, 0.24));
  float tooth2 = sdBox2(q - vec2(1.4, -0.42), vec2(0.11, 0.3));
  return min(min(bow, shaft), min(tooth1, tooth2));
}

mat3 rotation(vec2 tilt) {
  float cy = cos(tilt.x);
  float sy = sin(tilt.x);
  float cx = cos(tilt.y);
  float sx = sin(tilt.y);
  mat3 yaw = mat3(cy, 0.0, -sy, 0.0, 1.0, 0.0, sy, 0.0, cy);
  mat3 pitch = mat3(1.0, 0.0, 0.0, 0.0, cx, sx, 0.0, -sx, cx);
  return pitch * yaw;
}

float map(vec3 p, mat3 rot, mat2 roll) {
  p = rot * p;
  vec3 q = vec3(SET * p.xy + vec2(0.26, 0.0), p.z);
  q.yz = roll * q.yz;
  vec2 w = vec2(glyph(q.xy), abs(q.z) - 0.3);
  return min(max(w.x, w.y), 0.0) + length(max(w, 0.0)) - 0.04;
}

vec3 normalAt(vec3 p, mat3 rot, mat2 roll) {
  vec2 e = vec2(0.004, 0.0);
  return normalize(vec3(
    map(p + e.xyy, rot, roll) - map(p - e.xyy, rot, roll),
    map(p + e.yxy, rot, roll) - map(p - e.yxy, rot, roll),
    map(p + e.yyx, rot, roll) - map(p - e.yyx, rot, roll)));
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y);
  vec2 fromMark = (p - uCenter) / uScale;
  float r = length(fromMark);
  float light = sheet(p);

  // The field fades out well inside the canvas, so the canvas never shows an edge.
  vec2 e = (p - uSize * 0.5) / (uSize * 0.5);
  float mask = (1.0 - smoothstep(0.25, 1.0, length(e))) * uField;
  vec2 local = fract(p / uCell);
  float speck = 1.0 - smoothstep(0.8 * uDpr, 1.6 * uDpr, length((local - 0.5) * uCell));
  float near = 1.0 - smoothstep(1.2, 3.2, r);
  // While Touch ID is asked for, a slow ring travels out through the lattice.
  float wave = uPulse * exp(-pow((r - 1.4 - mod(uTime, 2.8) * 1.2) / 0.5, 2.0));
  float lattice = ((0.03 + 0.035 * near) * (1.0 + 3.0 * light) + 0.32 * wave) * mask;
  vec3 rgb = uInk * speck * lattice;

  // Breaking up: each grain cell looks at the key from a scattered point, and fewer cells survive.
  vec2 cellId = floor(p / (1.6 * uDpr));
  vec2 scatter = vec2(hash(cellId + 3.1), hash(cellId + 9.7)) - 0.5;
  vec2 at = (p - uCenter - vec2(uShift, 0.0)) / uScale + scatter * uBreak * 2.4;
  if (hash(cellId + 5.3) >= uBreak && length(at) < 2.7) {
    mat3 rot = rotation(uPose.xy);
    float cr = cos(uPose.z);
    float sr = sin(uPose.z);
    mat2 roll = mat2(cr, sr, -sr, cr);
    vec3 ro = vec3(0.0, 0.0, 6.0);
    vec3 rd = normalize(vec3(at * vec2(1.0, -1.0) * 0.92, -5.0));
    float t = 3.0;
    float hit = -1.0;
    for (int i = 0; i < 72; i++) {
      float d = map(ro + rd * t, rot, roll);
      if (d < 0.002) { hit = t; break; }
      t += d * 0.9;
      if (t > 9.0) break;
    }
    if (hit > 0.0) {
      vec3 pos = ro + rd * hit;
      vec3 n = normalAt(pos, rot, roll);
      vec3 key = normalize(vec3(-0.45, 0.85, 0.7));
      vec3 fill = normalize(vec3(0.8, -0.2, 0.5));
      float shade = 0.05
        + 0.7 * max(dot(n, key), 0.0)
        + 0.12 * max(dot(n, fill), 0.0)
        + 0.25 * pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
      shade = pow(clamp(shade * (0.85 + 0.5 * light), 0.0, 1.0), 1.7);
      shade = mix(shade, 1.0, uBreak * 0.6);
      // Dither: the shade is a probability per grain cell, resampled by uGrain.
      float grain = step(hash(cellId + uGrain * 7.31), shade);
      rgb = uInk * mix(0.05, 1.0, grain) * (0.22 + 0.78 * shade);
    }
  }

  gl_FragColor = vec4(rgb, max(rgb.r, max(rgb.g, rgb.b)));
}
`;

export type Arrival = 'fade' | 'assemble';

export interface KeyScene {
  /** Touch ID is being asked for: the key settles face on and a ring travels through the lattice. */
  setWaiting(waiting: boolean): void;
  /** A failed attempt: the key jiggles as if it would not turn. */
  shake(): void;
  /** The vault is open: the key turns in the lock and breaks up into static. */
  open(): void;
  dispose(): void;
}

const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1);
const easeOut = (x: number) => 1 - (1 - x) ** 3;
const easeInOut = (x: number) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);
const nearestFace = (yaw: number) => Math.round(yaw / Math.PI) * Math.PI;

/** A CSS colour as sRGB in 0..1, resolved by a 2D canvas so any colour syntax works. */
function cssColor(value: string): [number, number, number] {
  const probe = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!probe) return [1, 1, 1];
  probe.fillStyle = value;
  probe.fillRect(0, 0, 1, 1);
  const [r = 255, g = 255, b = 255] = probe.getImageData(0, 0, 1, 1).data;
  return [r / 255, g / 255, b / 255];
}

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

/**
 * Draws into a canvas filling `host`, with the key centred in it and `markHeight` tall. Returns null
 * when WebGL or the shader is unavailable; `onLost` is called if the context goes later.
 */
export function mountKeyScene(
  host: HTMLElement,
  {
    markHeight,
    arrival,
    reduced,
    onLost,
  }: { markHeight: () => number; arrival: Arrival; reduced: boolean; onLost: () => void },
): KeyScene | null {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('webgl', {
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    powerPreference: 'low-power',
  });
  if (!context) return null;
  const gl: WebGLRenderingContext = context;
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vertex || !fragment || !program) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  // biome-ignore lint/correctness/useHookAtTopLevel: WebGL's useProgram, not a React hook.
  gl.useProgram(program);

  canvas.className = 'block size-full';
  host.append(canvas);

  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'aPosition');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const u = {
    size: uniform('uSize'),
    cell: uniform('uCell'),
    center: uniform('uCenter'),
    scale: uniform('uScale'),
    time: uniform('uTime'),
    grain: uniform('uGrain'),
    pose: uniform('uPose'),
    shift: uniform('uShift'),
    breakUp: uniform('uBreak'),
    field: uniform('uField'),
    pulse: uniform('uPulse'),
    ink: uniform('uInk'),
    dpr: uniform('uDpr'),
  };
  gl.uniform3fv(u.ink, cssColor(getComputedStyle(document.documentElement).getPropertyValue('--color-fg')));
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);

  let dpr = 1;
  function resize(): void {
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (width === 0 || height === 0) return;
    // The grain is a device-pixel texture, but past 2x nobody can see the difference and it costs.
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(u.size, canvas.width, canvas.height);
    gl.uniform2f(u.cell, Math.round(9 * dpr), Math.round(9 * dpr));
    gl.uniform2f(u.center, canvas.width / 2, canvas.height / 2);
    // The key's silhouette is about 2.6 units tall face on; the rest is room for the turn to swing into.
    gl.uniform1f(u.scale, (markHeight() / 2.8) * dpr);
    gl.uniform1f(u.dpr, dpr);
  }

  function draw(): void {
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  let clock = HELD_AT;
  let frames = 0;
  let yaw = HELD_YAW;
  let pulse = 0;
  let tiltX = 0;
  let tiltY = 0;
  let wantX = 0;
  let wantY = 0;
  let waiting = false;
  let shakeAt = Number.NEGATIVE_INFINITY;
  let openAt: number | null = null;
  let yawAtOpen = 0;
  const arriveAt = arrival === 'assemble' && !reduced ? performance.now() : Number.NEGATIVE_INFINITY;

  function pose(clockMs: number, roll: number, shift: number, breakUp: number, field: number): void {
    const pitch = 0.18 * Math.sin(clockMs / 6100 + 1.2) + tiltY;
    gl.uniform3f(u.pose, yaw + tiltX, pitch, roll);
    gl.uniform1f(u.shift, shift * dpr);
    gl.uniform1f(u.breakUp, breakUp);
    gl.uniform1f(u.field, field);
    gl.uniform1f(u.pulse, pulse);
    gl.uniform1f(u.time, clockMs / 1000);
    // Static churns every frame while the key is coming apart or together.
    gl.uniform1f(u.grain, breakUp > 0 ? frames : Math.floor((clockMs / 1000) * GRAIN_HZ));
  }

  function animating(now: number): boolean {
    return openAt !== null || now - shakeAt < SHAKE_MS || now - arriveAt < ARRIVE_MS;
  }

  let last = 0;
  function advance(now: number): void {
    const delta = last === 0 ? 16 : Math.min(now - last, 64);
    last = now;
    clock += delta;
    frames++;
    const settle = 1 - Math.exp(-delta / TILT_TAU);
    tiltX += (wantX - tiltX) * settle;
    tiltY += (wantY - tiltY) * settle;
    pulse += ((waiting ? 1 : 0) - pulse) * (1 - Math.exp(-delta / 400));

    if (openAt !== null) {
      const t = now - openAt;
      yaw = yawAtOpen + (nearestFace(yawAtOpen) - yawAtOpen) * easeOut(clamp01(t / TURN_MS));
      const breakUp = easeInOut(clamp01((t - BREAK_FROM) / BREAK_MS));
      pose(clock, (Math.PI / 2) * easeInOut(clamp01(t / TURN_MS)), 0, breakUp, 1 - easeOut(clamp01(t / 300)));
      return;
    }
    // Waiting: the turn eases to a stop face on (or face away), ready to go into the lock.
    if (waiting) yaw += (nearestFace(yaw) - yaw) * (1 - Math.exp(-delta / 600));
    else yaw += delta * SPIN;
    const s = clamp01((now - shakeAt) / SHAKE_MS);
    const jiggle = s < 1 ? Math.sin(s * 3 * 2 * Math.PI) * (1 - s) ** 2 : 0;
    const assembled = easeOut(clamp01((now - arriveAt) / ARRIVE_MS));
    pose(clock, 0.28 * jiggle, 9 * jiggle, 1 - assembled, assembled);
  }

  let frame = 0;
  let timer = 0;
  let lost = false;
  function shouldRun(now: number): boolean {
    // Touch ID's sheet takes focus from the window, but the person is looking at it.
    return !lost && !document.hidden && (document.hasFocus() || waiting || pulse > 0.01 || animating(now));
  }

  function tick(now: number): void {
    frame = 0;
    advance(now);
    draw();
    schedule();
  }

  function schedule(): void {
    if (reduced || frame !== 0 || timer !== 0) return;
    const now = performance.now();
    if (!shouldRun(now)) {
      last = 0;
      return;
    }
    if (animating(now)) {
      frame = requestAnimationFrame(tick);
      return;
    }
    timer = window.setTimeout(
      () => {
        timer = 0;
        frame = requestAnimationFrame(tick);
      },
      Math.max(0, 1000 / IDLE_FPS - (now - last)),
    );
  }

  function stop(): void {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = 0;
    timer = 0;
  }

  function onPointerMove(event: PointerEvent): void {
    wantX = (event.clientX / window.innerWidth - 0.5) * 2 * POINTER_TILT;
    wantY = (event.clientY / window.innerHeight - 0.5) * 2 * POINTER_TILT;
  }

  function onContextLost(): void {
    lost = true;
    stop();
    onLost();
  }

  const sizeObserver = new ResizeObserver(() => {
    resize();
    draw();
  });
  sizeObserver.observe(host);
  resize();
  if (reduced) {
    pose(HELD_AT, 0, 0, 0, 1);
    draw();
  } else {
    advance(performance.now());
    draw();
    schedule();
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
  }
  canvas.addEventListener('webglcontextlost', onContextLost);

  return {
    setWaiting(next) {
      waiting = next;
      schedule();
    },
    shake() {
      shakeAt = performance.now();
      schedule();
    },
    open() {
      openAt = performance.now();
      yawAtOpen = yaw;
      schedule();
    },
    dispose() {
      stop();
      sizeObserver.disconnect();
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      gl.deleteBuffer(quad);
      gl.deleteProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      canvas.remove();
    },
  };
}
