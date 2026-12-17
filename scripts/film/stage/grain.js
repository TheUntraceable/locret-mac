import { smooth, span } from './camera.js';
import {
  buildField,
  buildRise,
  FIGURE,
  grainSeed,
  keyPlacement,
  keyTiles,
  keyTime,
  PAGE_LINES,
  PRINT_LIGHT,
  prepareAppParticles,
  STRIDE,
  writeApp,
  writeField,
  writeKey,
  writeRise,
} from './choreo.js';
import { fingerprint } from './fingerprint.js';
import { grainCamera, lineOf } from './flight.js';
import { ATLAS, glyphAtlas, pageAtlas } from './glyphs.js';
import { KEY_FRAGMENT, KEY_LENS } from './key.js';
import { KEY_AIM, keyCloud, SKELETON_GLSL } from './keycloud.js';
import { RISE, T } from './shots.js';

const INK = [252 / 255, 252 / 255, 252 / 255];
// Half a frame: the streaks of a 180° shutter; through the key and back out, a sixteenth, so its
// characters stay characters at the speed they pass.
const SHUTTER = 0.5 / 60;
const MAX_PARTICLES = 400_000;
const TILE = 8;

const FULLSCREEN = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const BLIT = `#version 300 es
precision highp float;
uniform sampler2D uCells;
uniform float uCell;
uniform float uRows;
uniform float uScale;
uniform float uHeight;
uniform vec3 uInk;
uniform float uWeight;
out vec4 outColor;
void main() {
  vec2 css = vec2(gl_FragCoord.x, uHeight - gl_FragCoord.y) / uScale;
  ivec2 cell = ivec2(floor(css / uCell));
  float value = texelFetch(uCells, ivec2(cell.x, int(uRows) - 1 - cell.y), 0).r;
  outColor = vec4(uInk * value * uWeight, 1.0);
}`;

// The lock screen's dot lattice, on a plane behind the key so the camera's moves give it depth.
const LATTICE = `#version 300 es
precision highp float;
uniform vec3 uEye;
uniform mat3 uRot;
uniform float uFocal;
uniform vec2 uFrame;
uniform vec2 uShift;
uniform float uScale;
uniform float uPlane;
uniform float uSpacing;
uniform float uRadius;
uniform vec2 uFocus;
uniform float uStrength;
uniform float uWeight;
uniform vec3 uInk;
out vec4 outColor;
void main() {
  vec2 css = vec2(gl_FragCoord.x, uFrame.y * uScale - gl_FragCoord.y) / uScale - uShift;
  vec3 dir = uRot * vec3((css - uFrame * 0.5) / uFocal, -1.0);
  float t = (uPlane - uEye.z) / dir.z;
  if (t <= 0.0) { outColor = vec4(0.0); return; }
  vec3 hit = uEye + dir * t;
  vec2 local = (fract(hit.xy / uSpacing) - 0.5) * uSpacing;
  float pixel = t / (uFocal * uScale);
  float speck = 1.0 - smoothstep(1.1 - pixel, 1.1 + pixel, length(local));
  float from = length(hit.xy - uFocus) / uRadius;
  float mask = 1.0 - smoothstep(0.3, 1.0, from);
  float near = 1.0 - smoothstep(0.15, 0.55, from);
  outColor = vec4(uInk * speck * mask * (0.07 + 0.06 * near) * uStrength * uWeight, 1.0);
}`;

const PARTICLE_VERTEX = `#version 300 es
layout(location = 0) in vec3 aCenter;
layout(location = 1) in vec3 aAxisU;
layout(location = 2) in vec3 aAxisV;
layout(location = 3) in vec4 aParams;
layout(location = 4) in float aMix;
layout(location = 5) in vec4 aRect;
uniform vec3 uEye;
uniform mat3 uView;
uniform vec3 uEyeNext;
uniform mat3 uViewNext;
uniform float uFocal;
uniform vec2 uFrame;
uniform vec2 uShift;
out vec2 vUv;
flat out vec4 vParams;
flat out float vMix;
flat out vec4 vRect;
flat out vec2 vSize;
void main() {
  vec2 corner = vec2((gl_VertexID & 1) == 0 ? -1.0 : 1.0, (gl_VertexID & 2) == 0 ? -1.0 : 1.0);
  vec3 world = aCenter + corner.x * aAxisU + corner.y * aAxisV;
  // Each particle sees the camera at its own moment between this shutter sample and the next, so the
  // samples smear into one streak instead of stacking up as copies.
  float h = fract(sin(float(gl_InstanceID) * 12.9898) * 43758.5453);
  vec3 view = (uView + (uViewNext - uView) * h) * (world - mix(uEye, uEyeNext, h));
  float depth = -view.z;
  vec2 screen = uFrame * 0.5 + view.xy * uFocal / depth + uShift;
  vec2 ndc = vec2(screen.x / uFrame.x * 2.0 - 1.0, 1.0 - screen.y / uFrame.y * 2.0);
  gl_Position = vec4(ndc * depth, 0.0, depth);
  vUv = corner * 0.5 + 0.5;
  vParams = aParams;
  vMix = aMix;
  vRect = aRect;
  vSize = vec2(length(aAxisU), length(aAxisV)) * 2.0;
}`;

const PARTICLE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
flat in vec4 vParams;
flat in float vMix;
flat in vec4 vRect;
flat in vec2 vSize;
uniform sampler2D uAtlas;
uniform sampler2D uDiff;
uniform sampler2D uUnder;
uniform vec3 uInk;
uniform float uWeight;
uniform float uTime;
out vec4 outColor;

const float CELL_ASPECT = ${(ATLAS.cellWidth / ATLAS.cellHeight).toFixed(4)};

float hash(float a, float b) {
  return fract(sin(a * 12.9898 + b * 78.233) * 43758.5453);
}

// bias: how far out of focus, as a mip level, so a near character is soft rather than sharp. The level
// comes from the gradient of an unbroken coordinate (dx, dy), since where a row of characters wraps from
// one cell to the next its uv jumps, and the jump would pick the smallest level: a box round each one.
float glyphAt(float index, vec2 uv, vec2 dx, vec2 dy, float bias) {
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0;
  vec2 cell = vec2(mod(index, 8.0), floor(index / 8.0));
  float k = exp2(bias) / 8.0;
  return textureGrad(uAtlas, (cell + uv) / 8.0, dx * k, dy * k).a;
}

void main() {
  float value = vParams.x;
  float mode = vParams.y;
  float glyph = vParams.z;
  float flip = vParams.w;
  vec3 color;
  vec2 dx = dFdx(vUv);
  vec2 dy = dFdy(vUv);
  float cells = max(1.0, floor(vSize.x / (vSize.y * CELL_ASPECT * 0.72)));
  float aspect = (vSize.x / cells) / vSize.y;
  float h = 0.78;
  vec2 row = vec2(cells * aspect / (CELL_ASPECT * h), 1.0 / h);
  if (mode < 0.5) {
    vec2 scale = vec2(1.0 / CELL_ASPECT, 1.0);
    float g = glyphAt(glyph, vec2((vUv.x - 0.5) / CELL_ASPECT + 0.5, vUv.y), dx * scale, dy * scale, 0.0);
    color = uInk * value * mix(1.0, g, vMix);
  } else if (mode < 1.5) {
    color = uInk * value * glyphAt(glyph, vUv, dx, dy, vMix);
  } else if (mode < 2.5) {
    // Ciphertext in cells of the mono face's own shape, filling the line's height whatever its text, so a
    // line reads as solid as the plaintext it turns into.
    float k = floor(vUv.x * cells);
    float front = flip * (cells + 2.0) - 1.0;
    if (k < front - 0.5) {
      color = texture(uDiff, mix(vRect.xy, vRect.zw, vUv), vMix).rgb * value;
    } else {
      vec2 local = vec2((fract(vUv.x * cells) - 0.5) * aspect / (CELL_ASPECT * h) + 0.5, (vUv.y - 0.5) / h + 0.5);
      float churn = k < front + 1.5 && flip > 0.0 ? floor(uTime * 30.0) : 0.0;
      float index = floor(hash(glyph + k * 7.0, churn) * 64.0);
      color = uInk * 0.85 * value * glyphAt(index, local, dx * row, dy * row, vMix);
    }
  } else {
    vec3 plain = texture(uUnder, mix(vRect.xy, vRect.zw, vUv)).rgb;
    float lit = hash(glyph, 0.0) < clamp(vMix * 6.0, 0.0, 1.0) ? 0.5 : 0.02;
    color = mix(uInk * lit, plain, flip) * value;
  }
  outColor = vec4(color * uWeight, 1.0);
}`;

// The print as terrain, flown over low: each pixel's ray, turned into the print's own frame (it lies tilted
// to the camera's line), is marched to the ridges' height field (the grown field, smoothed by a cubic
// B-spline so ridges stay round however close), and where it lands it takes the grain of the cell there. Cells are square in print units and about two CSS px at that distance, a
// level at a time, and a cell between two levels picks one by its hash, so the grain dissolves finer as the
// drone closes in instead of swimming. A cell's tone is worked out at its centre (the same sums as
// terrainTone in choreo.js) and dithered in four steps, as the key's grain is.
const TERRAIN = `#version 300 es
precision highp float;
precision highp int;
uniform vec3 uEye;
uniform mat3 uRot;
uniform float uFocal;
uniform vec2 uFrame;
uniform vec2 uShift;
uniform float uScale;
uniform sampler2D uSurface;
uniform sampler2D uLit;
uniform vec2 uGrid;
uniform float uSpacing;
uniform vec4 uPlace;
uniform float uGround;
uniform float uRelief;
uniform vec3 uLight;
uniform vec2 uCore;
uniform float uTime;
uniform float uGrainPx;
uniform float uPool;
uniform float uDarkAt;
uniform float uDark;
uniform vec2 uAim;
uniform float uUnit;
uniform float uPeriod;
uniform vec2 uFigure;
uniform float uGlow;
uniform float uHandover;
uniform vec4 uCaption;
uniform float uWeight;
uniform vec3 uInk;
out vec4 outColor;

const float FAR = 2000.0;
${SKELETON_GLSL}

uint mixBits(uint h) {
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  return h;
}

float cellHash(ivec2 c, int salt) {
  uint h = uint(c.x + 32768) * 73856093u ^ uint(c.y + 32768) * 19349663u ^ uint(salt + 64) * 83492791u;
  return float(mixBits(h) >> 8u) / 16777216.0;
}

vec4 cubic(float v) {
  vec4 n = vec4(1.0, 2.0, 3.0, 4.0) - v;
  vec4 s = n * n * n;
  float x = s.x;
  float y = s.y - 4.0 * s.x;
  float z = s.z - 4.0 * s.y + 6.0 * s.x;
  return vec4(x, y, z, 6.0 - x - y - z) / 6.0;
}

// Beyond the grown square the print goes on in its mirror image, far enough off that no seam is made out.
vec2 fold(vec2 q) {
  float h = 0.5 * uGrid.x * uSpacing - 2.0;
  return h - abs(mod(q + h, 4.0 * h) - 2.0 * h);
}

// The surface maps at a print point, through a cubic B-spline in four bilinear taps.
vec4 surfaceAt(vec2 q) {
  vec2 texel = fold(q) / uSpacing + uGrid * 0.5 - 0.5;
  vec2 f = fract(texel);
  texel -= f;
  vec4 xc = cubic(f.x);
  vec4 yc = cubic(f.y);
  vec4 c = texel.xxyy + vec2(-0.5, 1.5).xyxy;
  vec4 s = vec4(xc.xz + xc.yw, yc.xz + yc.yw);
  vec4 o = (c + vec4(xc.yw, yc.yw) / s) / uGrid.xxyy;
  vec4 a = texture(uSurface, o.xz);
  vec4 b = texture(uSurface, o.yz);
  vec4 d = texture(uSurface, o.xw);
  vec4 e = texture(uSurface, o.yw);
  float sx = s.x / (s.x + s.y);
  float sy = s.z / (s.z + s.w);
  return mix(mix(e, d, sx), mix(b, a, sx), sy);
}

vec2 toPrint(vec2 xz) {
  vec2 d = xz - uPlace.zw;
  return vec2(uPlace.x * d.x + uPlace.y * d.y, -uPlace.y * d.x + uPlace.x * d.y);
}

// A ridge's cross-section: a broad flat crest, steep sides and a narrow valley.
float shape(float f) {
  return clamp(1.2 * (f + 0.2), -1.0, 1.0);
}

float heightOf(vec2 q) {
  return uRelief * (0.5 + 0.5 * shape(surfaceAt(q).r));
}

float heightAt(vec2 xz) {
  return heightOf(toPrint(xz));
}

// How much of the low sun reaches a point of ridge at height h: none where a ridge between stands above
// the line to it, softly at the edge.
float sunAt(vec2 q, float h) {
  vec2 toward = vec2(uPlace.x * uLight.x + uPlace.y * uLight.z, -uPlace.y * uLight.x + uPlace.x * uLight.z);
  float across = length(toward);
  float rise = -uLight.y / across;
  toward /= across;
  float sun = 1.0;
  for (int i = 1; i <= 14; i++) {
    float d = 2.0 * float(i);
    float above = h + 0.05 + d * rise - heightOf(q + toward * d);
    sun = min(sun, clamp(6.0 * above / d + 0.5, 0.0, 1.0));
  }
  return sun;
}

float tone(vec2 q) {
  vec4 m = surfaceAt(q);
  float f = m.r;
  float ink = smoothstep(m.g - 0.2, m.g + 0.2, f) * m.b;
  float hu = (heightOf(q + vec2(0.6, 0.0)) - heightOf(q - vec2(0.6, 0.0))) / 1.2;
  float hv = (heightOf(q + vec2(0.0, 0.6)) - heightOf(q - vec2(0.0, 0.6))) / 1.2;
  vec3 n = normalize(vec3(-(uPlace.x * hu - uPlace.y * hv), -1.0, -(uPlace.y * hu + uPlace.x * hv)));
  float crest = smoothstep(0.2, 0.95, f);
  float sun = sunAt(q, uRelief * (0.5 + 0.5 * shape(f)));
  float value = ink * (0.03 + (1.0 * max(dot(n, uLight), 0.0) + 0.15 * crest) * sun);
  vec2 scan = texture(uLit, (fold(q) / uSpacing + uGrid * 0.5) / uGrid).rg;
  float reached = scan.x;
  value *= mix(scan.y, 1.0, smoothstep(reached - 0.04, reached + 0.12, uTime));
  value *= 1.0 + 0.2 * smoothstep(reached, reached + 0.3, uTime);
  float since = uTime - reached;
  float current = 2.2 * exp(-pow(since / 0.03, 2.0)) + (since > 0.0 ? 0.6 * exp(-since / 0.22) : 0.0);
  value += current * ink * (0.3 + crest);
  return value;
}

void main() {
  vec2 css = vec2(gl_FragCoord.x, uFrame.y * uScale - gl_FragCoord.y) / uScale - uShift;
  vec3 dir = normalize(uRot * vec3((css - uFrame * 0.5) / uFocal, -1.0));
  outColor = vec4(0.0, 0.0, 0.0, 1.0);
  if (dir.y <= 1e-4) return;
  float t = 0.0;
  float floor_ = (uGround - uEye.y) / dir.y;
  if (t > FAR) return;
  float across = length(dir.xz);
  float before = t;
  bool landed = false;
  for (int i = 0; i < 480; i++) {
    if (t >= floor_) { t = floor_; landed = true; break; }
    vec3 p = uEye + dir * t;
    float gap = (uGround - heightAt(p.xz)) - p.y;
    if (gap < 0.0) { landed = true; break; }
    before = t;
    t += max(gap / (dir.y + 3.6 * across), 0.08);
    if (t > FAR) return;
  }
  if (!landed) return;
  for (int i = 0; i < 8; i++) {
    float mid = 0.5 * (before + t);
    vec3 p = uEye + dir * mid;
    if ((uGround - heightAt(p.xz)) - p.y < 0.0) t = mid; else before = mid;
  }
  vec3 hit = uEye + dir * t;
  vec2 q = toPrint(hit.xz);
  float distance = t;
  // Seen at a grazing angle a cell is foreshortened; made a little finer for it, so it reaches less far
  // over a crest's silhouette, but not so fine that the grain is lost.
  float level = log2(uGrainPx * distance / uFocal * pow(max(dir.y, 0.12), 0.35) / 0.5);
  float low = floor(level);
  float coarse = 0.5 * exp2(low + 1.0);
  float pick = cellHash(ivec2(floor(q / coarse)), int(low) + 1) < level - low ? low + 1.0 : low;
  float size = 0.5 * exp2(pick);
  ivec2 cell = ivec2(floor(q / size));
  vec2 centre = (vec2(cell) + 0.5) * size;
  // The key's own lines (FIGURE in choreo.js, which takes over these same cells as grains when it stands
  // up): lit with the rest until the light reaches them, then glowing on their own as the rest goes dark.
  float key = skeleton(glyphOf(uAim + vec2(centre.x - uCore.x, uCore.y - centre.y) / uUnit)) * uUnit;
  bool line = key < uFigure.x * uPeriod;
  if (line && uTime >= uHandover) return;
  // The ground behind the caption is dimmed while it stands there.
  float pool = mix(1.0, 0.04, uPool * (1.0 - smoothstep(0.55, 1.0, length((css - uCaption.xy) / uCaption.zw))));
  float dark = 1.0 - smoothstep(0.0, 0.25, uTime - uDarkAt - min(length(centre - uCore), 600.0) / uDark);
  float shade = tone(centre) * (1.0 - smoothstep(900.0, FAR, distance)) * pool * dark;
  if (line) {
    float reached = texture(uLit, (centre / uSpacing + uGrid * 0.5) / uGrid).r;
    float glow = uGlow * smoothstep(uFigure.x * uPeriod, uFigure.y * uPeriod, key);
    shade = mix(shade, glow, smoothstep(reached - 0.02, reached + 0.15, uTime));
  }
  // Bright light runs to a ceiling short of white, so the grain still shows in it.
  shade = shade < 0.7 ? shade : 0.7 + 0.18 * (1.0 - exp(-(shade - 0.7) / 0.18));
  float value = floor(shade * 4.0 + cellHash(cell, int(pick) + 32)) / 4.0;
  outColor = vec4(uInk * value * uWeight, 1.0);
}`;

// uBand clears the strip a caption sits in, softly, so nothing moves behind its words.
const RESOLVE = `#version 300 es
precision highp float;
uniform sampler2D uAccum;
uniform float uBand;
uniform vec2 uBandRange;
uniform float uScale;
uniform float uHeight;
out vec4 outColor;
void main() {
  float y = (uHeight - gl_FragCoord.y) / uScale;
  float clear = 1.0 - 0.97 * uBand * smoothstep(uBandRange.x, uBandRange.y, y);
  outColor = vec4(clamp(texelFetch(uAccum, ivec2(gl_FragCoord.xy), 0).rgb, 0.0, 1.0) * clear, 1.0);
}`;

export class Grain {
  constructor(host, format, scale) {
    this.format = format;
    this.scale = scale;
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'grain';
    this.canvas.width = Math.round(format.width * scale);
    this.canvas.height = Math.round(format.height * scale);
    host.append(this.canvas);
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw new Error('film: no WebGL2');
    if (!gl.getExtension('EXT_color_buffer_float') || !gl.getExtension('OES_texture_float_linear')) {
      throw new Error('film: float render targets are needed');
    }
    this.gl = gl;
    this.apps = new Map();
    this.instances = new Float32Array(MAX_PARTICLES * STRIDE);
    this.ready = this.setup();
  }

  async setup() {
    const { gl, format } = this;
    this.programs = {
      key: this.program(FULLSCREEN, KEY_FRAGMENT),
      blit: this.program(FULLSCREEN, BLIT),
      lattice: this.program(FULLSCREEN, LATTICE),
      particle: this.program(PARTICLE_VERTEX, PARTICLE_FRAGMENT),
      terrain: this.program(FULLSCREEN, TERRAIN),
      resolve: this.program(FULLSCREEN, RESOLVE),
    };
    this.columns = Math.round(format.width / format.grain);
    this.rows = Math.round(format.height / format.grain);
    this.cells = this.target(this.columns, this.rows, gl.RGBA32F, gl.NEAREST);
    this.accum = this.target(this.canvas.width, this.canvas.height, gl.RGBA16F, gl.NEAREST);

    this.buffer = gl.createBuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instances.byteLength, gl.DYNAMIC_DRAW);
    const layout = [
      [0, 3, 0],
      [1, 3, 3],
      [2, 3, 6],
      [3, 4, 9],
      [4, 1, 13],
      [5, 4, 14],
    ];
    for (const [location, size, offset] of layout) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, STRIDE * 4, offset * 4);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);

    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    this.atlas = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, await glyphAtlas());
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.empty = this.floatTexture(1, 1, new Float32Array(4));
    const pages = await pageAtlas(PAGE_LINES);
    this.pageTexture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.pageTexture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pages.canvas);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.print = fingerprint(format);
    this.surface = this.floatTexture(this.print.columns, this.print.rows, this.print.surface);
    this.lit = this.floatTexture(this.print.columns, this.print.rows, this.print.lit);
    this.cloud = keyCloud(format);
    this.rise = buildRise(format, this.cloud);
    this.tiles = keyTiles(this.cloud);
    this.field = buildField(format, pages.rows);
    console.log(
      `film: ${this.rise.pairs.length} grains stand up out of the print, ${this.cloud.grains.length} key grains, ${this.field.length} lines in the field`,
    );
  }

  program(vertexSource, fragmentSource) {
    const { gl } = this;
    const compile = (type, source) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      return shader;
    };
    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    const uniforms = new Map();
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < count; i++) {
      const { name } = gl.getActiveUniform(program, i);
      uniforms.set(name, gl.getUniformLocation(program, name));
    }
    return { program, uniforms };
  }

  bind(name, values) {
    const { gl } = this;
    const { program, uniforms } = this.programs[name];
    // biome-ignore lint/correctness/useHookAtTopLevel: WebGL's useProgram, not a React hook.
    gl.useProgram(program);
    let unit = 0;
    for (const [key, value] of Object.entries(values)) {
      const location = uniforms.get(key);
      if (location === undefined) continue;
      if (value instanceof WebGLTexture) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, value);
        gl.uniform1i(location, unit++);
      } else if (typeof value === 'number') gl.uniform1f(location, value);
      else if (value.length === 9) gl.uniformMatrix3fv(location, false, value);
      else if (value.length === 4) gl.uniform4fv(location, value);
      else if (value.length === 3) gl.uniform3fv(location, value);
      else gl.uniform2fv(location, value);
    }
  }

  target(width, height, format, filter) {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    const framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { texture, framebuffer, width, height };
  }

  floatTexture(width, height, data) {
    const { gl } = this;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /** Renders the key's cells for film time t into this.cells. */
  renderKey(t, frame = t) {
    const { gl, format } = this;
    const placement = keyPlacement(format, grainCamera(format, t), lineOf(format).endKey);
    const k = keyTime(t);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.cells.framebuffer);
    gl.viewport(0, 0, this.columns, this.rows);
    gl.disable(gl.BLEND);
    this.bind('key', {
      uFrame: [format.width, format.height],
      uCell: format.grain,
      uRows: this.rows,
      uCenter: placement.center,
      // Sized as the grain's key is at the same camera, so the one takes over from the other unseen.
      uScale: placement.scale * KEY_LENS,
      uTime: k,
      uGrain: grainSeed(frame),
      uPose: [0, 0, 0],
      uLight: 1,
      uExposure: 2.5,
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  hasApp(name) {
    return this.apps.has(name);
  }

  /**
   * Builds the app's particles from two captures of the same frame, with and without its text. Words
   * carry what the text adds; tiles carry the rest, minus anything the words already add, so when every
   * piece is home the sum is the capture to the last bit, and the live app can take over unseen.
   */
  async loadApp(name, words) {
    const { gl, format, scale } = this;
    const [full, bare] = await Promise.all([`${name}-full`, `${name}-bare`].map(pixelsOf));
    const width = full.width;
    const height = full.height;
    const size = width * height * 4;
    const diff = new Float32Array(size);
    const under = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      diff[i] = (full.data[i] - bare.data[i]) / 255;
      under[i] = full.data[i] / 255;
    }
    const pieces = [];
    for (const word of words) {
      const x0 = Math.max(0, Math.floor(word.x * scale));
      const y0 = Math.max(0, Math.floor(word.y * scale));
      const x1 = Math.min(width, Math.ceil((word.x + word.width) * scale));
      const y1 = Math.min(height, Math.ceil((word.y + word.height) * scale));
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      let ink = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const at = (y * width + x) * 4;
          for (let c = 0; c < 3; c++) {
            under[at + c] -= diff[at + c];
            ink += Math.abs(diff[at + c]);
          }
        }
      }
      if (ink === 0) {
        for (let y = y0; y < y1; y++)
          for (let x = x0; x < x1; x++)
            for (let c = 0; c < 3; c++) under[(y * width + x) * 4 + c] += diff[(y * width + x) * 4 + c];
        continue;
      }
      pieces.push(piece('word', x0, y0, x1, y1));
    }
    const tile = Math.round(TILE * scale);
    for (let y0 = 0; y0 < height; y0 += tile) {
      for (let x0 = 0; x0 < width; x0 += tile) {
        const x1 = Math.min(width, x0 + tile);
        const y1 = Math.min(height, y0 + tile);
        let sum = 0;
        let lit = false;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const at = (y * width + x) * 4;
            const level = (under[at] + under[at + 1] + under[at + 2]) / 3;
            sum += level;
            if (Math.abs(under[at]) + Math.abs(under[at + 1]) + Math.abs(under[at + 2]) > 0.5 / 255) lit = true;
          }
        }
        if (lit) pieces.push(piece('tile', x0, y0, x1, y1, { mean: sum / ((x1 - x0) * (y1 - y0)) }));
      }
    }
    function piece(kind, x0, y0, x1, y1, extra) {
      return {
        kind,
        x: x0 / scale,
        y: y0 / scale,
        width: (x1 - x0) / scale,
        height: (y1 - y0) / scale,
        rect: [x0 / width, y0 / height, x1 / width, y1 / height],
        ...extra,
      };
    }
    this.apps.set(name, {
      diff: this.floatTexture(width, height, diff),
      under: this.floatTexture(width, height, under),
      app: prepareAppParticles(format, pieces),
    });
    gl.bindTexture(gl.TEXTURE_2D, null);
    console.log(`film: ${name}: ${pieces.length} pieces from ${words.length} words`);
  }

  hide() {
    this.canvas.style.visibility = 'hidden';
  }

  draw(t, phase, band) {
    if (phase.app) {
      this.hide();
      return;
    }
    this.canvas.style.visibility = 'visible';
    const { gl } = this;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum.framebuffer);
    gl.viewport(0, 0, this.accum.width, this.accum.height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const samples = samplesAt(phase);
    const step = (phase.name === 'dive' || phase.name === 'implode' ? SHUTTER / 8 : SHUTTER) / samples;
    for (let i = 0; i < samples; i++) this.drawAt(t - step * i, 1 / samples, t, t - step * (i + 1));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.BLEND);
    this.bind('resolve', {
      uAccum: this.accum.texture,
      uBand: band.strength,
      uBandRange: band.range,
      uScale: this.scale,
      uHeight: this.canvas.height,
    });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /** One shutter sample at t; the grain's dither follows the frame, or blur would average it to grey. */
  drawAt(t, weight, frame, next) {
    const { gl, format, scale } = this;
    const camera = grainCamera(format, t);
    const following = grainCamera(format, next);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum.framebuffer);
    gl.viewport(0, 0, this.accum.width, this.accum.height);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const view = {
      uEye: camera.pos,
      uFocal: camera.focal,
      uFrame: [format.width, format.height],
      uShift: camera.shift,
      uScale: scale,
      uInk: INK,
      uWeight: weight,
    };
    const line = lineOf(format);
    const lattice = latticeStrength(t);
    if (lattice > 0) {
      const { unit } = format.key;
      this.bind('lattice', {
        ...view,
        uRot: transpose(camera.rot),
        uPlane: line.endKey[2] + format.lattice.depth * unit,
        uSpacing: format.lattice.cell * unit,
        uRadius: format.lattice.radius * unit,
        uFocus: line.endKey,
        uStrength: lattice,
      });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    if (t >= T.implode[1]) {
      gl.disable(gl.BLEND);
      this.renderKey(t, frame);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.accum.framebuffer);
      gl.viewport(0, 0, this.accum.width, this.accum.height);
      gl.enable(gl.BLEND);
      this.bind('blit', {
        uCells: this.cells.texture,
        uCell: format.grain,
        uRows: this.rows,
        uScale: scale,
        uHeight: this.accum.height,
        uInk: INK,
        uWeight: weight,
      });
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }
    const particles = {
      ...view,
      uView: camera.rot,
      uEyeNext: following.pos,
      uViewNext: following.rot,
      uAtlas: this.atlas,
      uDiff: this.empty,
      uUnder: this.empty,
      uTime: t,
    };
    if (t < T.turn) {
      this.drawTerrain(t, camera, view);
      if (t >= RISE[0]) this.drawParticles(writeRise(format, t, this.rise, this.instances), particles);
      return;
    }
    const ending = t >= T.drop;
    const center = ending ? line.endKey : line.diveKey;
    this.drawParticles(writeKey(format, camera, center, this.cloud, this.tiles, this.instances, 0), particles);
    this.drawParticles(writeField(format, t, this.field, this.instances), { ...particles, uDiff: this.pageTexture });
    const scene = this.apps.get(ending ? 'depart' : 'arrive');
    if (scene) {
      this.drawParticles(writeApp(format, t, scene.app, this.instances), {
        ...particles,
        uDiff: scene.diff,
        uUnder: scene.under,
      });
    }
  }

  drawTerrain(t, camera, view) {
    const { format, print } = this;
    const line = lineOf(format);
    const { core, relief, pattern } = format.print;
    this.bind('terrain', {
      ...view,
      uEye: line.toGround(camera.pos),
      uRot: transpose(line.groundRotation),
      uSurface: this.surface,
      uLit: this.lit,
      uGrid: [print.columns, print.rows],
      uSpacing: print.spacing,
      uPlace: [1, 0, -core[0], -core[1]],
      uGround: line.ground,
      uRelief: relief,
      uLight: PRINT_LIGHT,
      uCore: core,
      uTime: t,
      uGrainPx: format.print.grain,
      uPool: 1 - smooth(span(t, RISE[0] - 0.2, RISE[0])),
      uDarkAt: T.accepted,
      uDark: format.print.dark,
      uAim: KEY_AIM,
      uUnit: format.key.unit,
      uPeriod: pattern.period,
      uFigure: [FIGURE.outer, FIGURE.inner],
      uGlow: FIGURE.glow,
      uHandover: RISE[0],
      uCaption: format.print.quiet,
    });
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3);
  }

  drawParticles(count, uniforms) {
    const { gl } = this;
    if (count === 0) return;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.instances, 0, count * STRIDE);
    this.bind('particle', uniforms);
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);
  }
}

/** Shutter samples a frame: more where things sweep past the lens. */
function samplesAt(phase) {
  if (phase.name === 'implode') return 10;
  if (phase.name === 'dive') return 6;
  if (phase.name === 'print' || phase.name === 'rise') return 4;
  return 1;
}

/** The lock screen's lattice comes up behind the key as it comes to rest at the end. */
function latticeStrength(t) {
  return smooth(span(t, T.implode[1] - 0.5, T.implode[1])) * (1 - span(t, T.fade[0], T.fade[1]));
}

function transpose(r) {
  return [r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]];
}

async function pixelsOf(name) {
  const image = new Image();
  image.src = `/__film/work/${name}.png?${Date.now()}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height, { colorSpace: 'srgb' });
}
