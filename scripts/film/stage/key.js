// The lock screen's key (src/renderer/src/components/key-scene.ts): the same signed distance field, pose,
// light and dither, exposed brighter, but evaluated once per grain cell, at the cell's centre, into a texture
// with one texel per cell. Drawn back with nearest sampling it is the key; read back it is where each grain sits, which is
// what lets the particles take over from the shader, and give back to it, without a visible seam.
/** The shader's own lens (an eye 6 units out, rays spread 0.92/5) draws the key's middle this much smaller. */
export const KEY_LENS = (6 * 0.92) / 5;

export const KEY_FRAGMENT = `#version 300 es
precision highp float;
uniform vec2 uFrame;
uniform float uCell;
uniform float uRows;
uniform vec2 uCenter;
uniform float uScale;
uniform float uTime;
uniform float uGrain;
uniform vec3 uPose;
uniform float uLight;
uniform float uExposure;
out vec4 outColor;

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
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y);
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
  vec2 u = p / uFrame.y;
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
  // One texel per grain cell, counted from the frame's top-left.
  vec2 cellId = vec2(floor(gl_FragCoord.x), uRows - 1.0 - floor(gl_FragCoord.y));
  vec2 p = (cellId + 0.5) * uCell;
  vec2 at = (p - uCenter) / uScale;
  outColor = vec4(0.0);
  if (length(at) > 2.9) return;
  mat3 rot = rotation(uPose.xy);
  float cr = cos(uPose.z);
  float sr = sin(uPose.z);
  mat2 roll = mat2(cr, sr, -sr, cr);
  vec3 ro = vec3(0.0, 0.0, 6.0);
  vec3 rd = normalize(vec3(at * vec2(1.0, -1.0) * 0.92, -5.0));
  float t = 3.0;
  float hit = -1.0;
  for (int i = 0; i < 90; i++) {
    float d = map(ro + rd * t, rot, roll);
    if (d < 0.002) { hit = t; break; }
    t += d * 0.9;
    if (t > 9.0) break;
  }
  if (hit < 0.0) return;
  vec3 pos = ro + rd * hit;
  vec3 n = normalAt(pos, rot, roll);
  vec3 key = normalize(vec3(-0.45, 0.85, 0.7));
  vec3 fill = normalize(vec3(0.8, -0.2, 0.5));
  float light = sheet(p) * uLight;
  float shade = 0.05 + 0.7 * max(dot(n, key), 0.0) + 0.12 * max(dot(n, fill), 0.0)
    + 0.25 * pow(1.0 - max(dot(n, -rd), 0.0), 3.0);
  shade = pow(clamp(shade * (0.85 + 0.5 * light), 0.0, 1.0), 1.7);
  // Exposed up from the lock screen's, so the key holds its own next to the white print.
  shade = clamp(shade * uExposure, 0.0, 1.0);
  // Never every cell lit, so a face square to the light keeps its grain, as the grain's own key does.
  float grain = step(hash(cellId + uGrain * 7.31), min(shade, 0.7));
  float value = mix(0.05, 1.0, grain) * (0.5 + 0.5 * shade);
  outColor = vec4(value, pos.z, shade, 1.0);
}
`;
