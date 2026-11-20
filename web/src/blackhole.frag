#version 300 es
// the whole black hole, run once per pixel. same math as the c++ tracer in core/,
// just in float32 instead of double. units are G = c = 1 and M = 1
precision highp float;
precision highp int;

uniform vec2 u_resolution;  // canvas size in pixels
uniform float u_r;          // camera distance from the hole
uniform float u_fov;        // field of view across the width, radians
uniform float u_elev;       // camera angle above the disk plane, radians
uniform float u_azim;       // camera angle around the spin axis, radians
uniform float u_outer;      // disk outer edge, 0 means no disk
uniform float u_peak;       // hottest ring temperature in kelvin
uniform bool u_gravity;     // gravitational redshift on or off
uniform bool u_doppler;     // doppler beaming on or off
uniform bool u_uniform;     // whole disk one temperature (the interstellar look)
uniform bool u_stars;       // starfield sky instead of the checkerboard
uniform int u_steps;        // most steps a ray gets, the step count slider, never above MAX_STEPS
uniform float u_exposure;   // disk brightness multiplier from the exposure slider, 1 matches the cpu
uniform float u_spin;       // the hole's spin a, 0 to 0.99, only read by the SPIN 1 build
uniform float u_horizon;    // outer horizon radius for that spin, worked out on the cpu
uniform float u_isco;       // inner disk edge for that spin, worked out on the cpu
// this file is compiled up to four ways. GAS 0 is the smooth disk, the exact picture the cpu tracer draws. GAS 1 adds the glowing,
// streaky gas look on top of the same ray paths. SPIN 1 swaps in the spinning hole's ray tracer, SPIN 0 is the old one.
// separate programs, so the smooth, non spinning one carries none of the extra code and runs as fast as ever
#if GAS
uniform float u_time;       // seconds the gas has been orbiting
uniform bool u_post;        // true when the glow pass does the film curve, so this writes plain light into a float texture
#endif

out vec4 outColor;

const float PI = 3.14159265358979;
const float ESCAPE_R = 1000.0;
const float STEP_FRAC = 0.01;
const float MAX_STEP_FRAC = 0.1;
// a ray heading out stops once the bend it has left, (3/4) b^3 / r^4, is under this many radians.
// a pixel at the narrowest field of view on a 1080p screen is about 2e-4
const float BEND_TOL = 1e-4;
// the cpu allows 100000 steps, 4000 is about six laps of the photon sphere,
// so only a hair thin ring at the shadow edge can come out different. it's the top of the step slider
const int MAX_STEPS = 4000;
// how bright the gas is drawn next to the smooth sheet. under 1 so the side coming toward the camera keeps its color instead of burning out
const float GAS_GAIN = 0.45;

// the pull of gravity on light, -3M h^2 x / r^5, h is the ray's angular momentum
vec3 accel(vec3 pos, vec3 vel) {
  vec3 h = cross(pos, vel);
  float r2 = dot(pos, pos);
  return (-3.0 * dot(h, h) / (r2 * r2 * sqrt(r2))) * pos;
}

// one rk4 step: samples the pull four times across the step and blends them
void rk4_step(inout vec3 pos, inout vec3 vel, float dl) {
  vec3 p1 = pos, v1 = vel, a1 = accel(p1, v1);
  vec3 p2 = p1 + 0.5 * dl * v1, v2 = v1 + 0.5 * dl * a1, a2 = accel(p2, v2);
  vec3 p3 = p1 + 0.5 * dl * v2, v3 = v1 + 0.5 * dl * a2, a3 = accel(p3, v3);
  vec3 p4 = p1 + dl * v3, v4 = v1 + dl * a3, a4 = accel(p4, v4);
  pos = p1 + (dl / 6.0) * (v1 + 2.0 * v2 + 2.0 * v3 + v4);
  vel = v1 + (dl / 6.0) * (a1 + 2.0 * a2 + 2.0 * a3 + a4);
}

// thin disk heating, T^4 goes as r^-3 (1 - sqrt(6 / r)) with the isco at 6M
float heating(float r) { return (1.0 - sqrt(6.0 / r)) / (r * r * r); }

// thin disk temperature, scaled so the ring at 49/36 of the isco reads peak kelvin
float disk_temperature(float r, float peak) {
  return peak * pow(max(heating(r), 0.0) / heating(49.0 / 36.0 * 6.0), 0.25);
}

// one bump of the fitted cie color matching curves (wyman, sloan and shirley 2013)
float lobe(float nm, float a, float b, float g, float d) {
  float t = (nm - b) * (nm < b ? g : d);
  return a * exp(-0.5 * t * t);
}

// color of a blackbody at temp kelvin as cie xyz, walking the visible spectrum in 10 nm slices
vec3 blackbody_xyz(float temp) {
  if (temp <= 0.0) return vec3(0.0);
  vec3 xyz = vec3(0.0);
  for (int i = 0; i <= 40; ++i) {
    float nm = 380.0 + 10.0 * float(i);
    // planck's law, wavelength in micrometers
    float um = nm / 1000.0;
    // past e^80 this slice adds nothing, and skipping it keeps exp from overflowing on cold rings
    float e = 14387.77 / (um * temp);
    if (e > 80.0) continue;
    float planck = 1.0 / (um * um * um * um * um * (exp(e) - 1.0));
    // how much of each cie primary this wavelength adds
    float x = lobe(nm, 0.362, 442.0, 0.0624, 0.0374) + lobe(nm, 1.056, 599.8, 0.0264, 0.0323) +
              lobe(nm, -0.065, 501.1, 0.0490, 0.0382);
    float y = lobe(nm, 0.821, 568.8, 0.0213, 0.0247) + lobe(nm, 0.286, 530.9, 0.0613, 0.0322);
    float z = lobe(nm, 1.217, 437.0, 0.0845, 0.0278) + lobe(nm, 0.681, 459.0, 0.0385, 0.0725);
    xyz += planck * vec3(x, y, z);
  }
  return xyz;
}

// ---- spinning hole (kerr). same math as core/kerr.cpp: cartesian kerr-schild, spin axis +y, rays traced around spin -a ----

// the kerr-schild radius r of a point, a bit under the plain distance near the disk plane when the hole spins
float kerr_radius(vec3 pos) {
  float a2 = u_spin * u_spin;
  float k = 0.5 * (dot(pos, pos) - a2);
  return sqrt(k + sqrt(k * k + a2 * pos.y * pos.y));
}

// how space is bent at pos: r, the strength f, the infall direction l, and the slopes of r and f
void kerr_field(vec3 pos, out float r, out float f, out vec3 l, out vec3 dr, out vec3 df) {
  float a2 = u_spin * u_spin, y = pos.y;
  float k = 0.5 * (dot(pos, pos) - a2), d = sqrt(k * k + a2 * y * y);
  float r2 = k + d;
  r = sqrt(r2);
  // how r changes when x, y or z move
  dr = vec3(r * pos.x, y * (r2 + a2) / r, r * pos.z) / (2.0 * d);
  // how strongly space is curved here, 2r / (r^2 + a^2 cos^2 theta)
  float sig = r2 * r2 + a2 * y * y;
  f = 2.0 * r2 * r / sig;
  vec3 dsig = (4.0 * r2 * r) * dr + vec3(0.0, 2.0 * a2 * y, 0.0);
  df = f * ((3.0 / r) * dr - dsig / sig);
  // the direction light falls in along, swirled around the spin axis. traced backward, so the spin is flipped
  float s = -u_spin, q = r2 + a2;
  l = vec3((r * pos.x - s * pos.z) / q, y / r, (r * pos.z + s * pos.x) / q);
}

// how fast the ray's position and momentum change, hamilton's equations
void kerr_derivs(vec3 x, vec3 p, out vec3 dx, out vec3 dp) {
  float r, f;
  vec3 l, dr, df;
  kerr_field(x, r, f, l, dr, df);
  float s = -u_spin, q = r * r + u_spin * u_spin;
  float w = 1.0 + dot(l, p);
  // slopes of l . p in x, y, z, the swirled part then the y / r part
  float m = x.x * p.x + x.z * p.z, n = x.x * p.z - x.z * p.x, num = r * m + s * n;
  vec3 dnum = m * dr + vec3(r * p.x + s * p.z, 0.0, r * p.z - s * p.x);
  vec3 dlp = dnum / q - (2.0 * r * num / (q * q)) * dr;
  dlp += (p.y / (r * r)) * (vec3(0.0, r, 0.0) - x.y * dr);
  dx = p - (f * w) * l;
  dp = (0.5 * w * w) * df + (f * w) * dlp;
}

// one rk4 step of a ray around the spinning hole, on position and momentum
void kerr_rk4(inout vec3 pos, inout vec3 p, float dl) {
  vec3 x1, p1, x2, p2, x3, p3, x4, p4;
  kerr_derivs(pos, p, x1, p1);
  kerr_derivs(pos + 0.5 * dl * x1, p + 0.5 * dl * p1, x2, p2);
  kerr_derivs(pos + 0.5 * dl * x2, p + 0.5 * dl * p2, x3, p3);
  kerr_derivs(pos + dl * x3, p + dl * p3, x4, p4);
  pos += (dl / 6.0) * (x1 + 2.0 * x2 + 2.0 * x3 + x4);
  p += (dl / 6.0) * (p1 + 2.0 * p2 + 2.0 * p3 + p4);
}

// dot product of two 4-vectors (time in x, space in yzw) in the curved metric at a point with strength f and infall l
float kdot(vec4 A, vec4 B, float f, vec3 l) {
  return -A.x * B.x + dot(A.yzw, B.yzw) + f * (A.x + dot(l, A.yzw)) * (B.x + dot(l, B.yzw));
}

// light leaving a hovering camera at pos in direction dir of its own frame (right, up, forward).
// the frame is built from the seeds in the curved metric, right first, then forward, then up
vec3 kerr_launch(vec3 pos, vec3 right, vec3 up, vec3 fwd, vec3 dir) {
  float r, f;
  vec3 l, dr, df;
  kerr_field(pos, r, f, l, dr, df);
  // the hovering camera's clock ticks along t only
  vec4 u = vec4(1.0 / sqrt(1.0 - f), 0.0, 0.0, 0.0);
  // each seed with the parts along the clock and the earlier seeds taken out, then made length 1
  vec4 er = vec4(0.0, right) + kdot(vec4(0.0, right), u, f, l) * u;
  er /= sqrt(kdot(er, er, f, l));
  vec4 ef = vec4(0.0, fwd) + kdot(vec4(0.0, fwd), u, f, l) * u;
  ef -= kdot(ef, er, f, l) * er;
  ef /= sqrt(kdot(ef, ef, f, l));
  vec4 eu = vec4(0.0, up) + kdot(vec4(0.0, up), u, f, l) * u;
  eu -= kdot(eu, er, f, l) * er;
  eu -= kdot(eu, ef, f, l) * ef;
  eu /= sqrt(kdot(eu, eu, f, l));
  // light moving through the camera's time at speed 1 in direction dir, index lowered, energy scaled to 1
  vec4 k = u + dir.x * er + dir.y * eu + dir.z * ef;
  float lk = k.x + dot(l, k.yzw);
  float pt = -k.x + f * lk;
  return (-1.0 / pt) * (k.yzw + (f * lk) * l);
}

// thin disk temperature with the inner edge at r_in, scaled so the ring at 49/36 of it reads peak kelvin
float disk_temperature_from(float r, float peak, float r_in) {
  float heat = (1.0 - sqrt(r_in / r)) / (r * r * r);
  float rp = 49.0 / 36.0 * r_in;
  return peak * pow(max(heat, 0.0) / ((1.0 - sqrt(r_in / rp)) / (rp * rp * rp)), 0.25);
}

// the disk's shift with spin: what a zamo loses climbing out to the camera, then the gas orbiting at 1 / (r^1.5 + a)
float kerr_g(float r, float L) {
  float a = u_spin, sn = sin(u_elev);
  float g = 1.0;
  float cam = sqrt(1.0 - 2.0 * u_r / (u_r * u_r + a * a * sn * sn));
  float delta = r * r - 2.0 * r + a * a, big_a = (r * r + a * a) * (r * r + a * a) - a * a * delta;
  float lapse = sqrt(delta * r * r / big_a);
  if (u_gravity) g *= lapse / cam;
  if (u_doppler) {
    float rs = r * sqrt(r), omega = 1.0 / (rs + a);
    float ut = (rs + a) / (pow(r, 0.75) * sqrt(rs - 3.0 * sqrt(r) + 2.0 * a));
    g /= ut * lapse * (1.0 + omega * L);
  }
  return g;
}

// how shifted the disk's light is when it reaches the camera, above 1 bluer and brighter
float disk_g(float r, float L) {
  // a spinning hole has its own formula
  if (SPIN != 0) return kerr_g(r, L);
  float g = 1.0;
  // climbing out of the well from r up to the camera
  if (u_gravity) g *= sqrt(1.0 - 2.0 / r) / sqrt(1.0 - 2.0 / u_r);
  // gas orbiting at angular speed r^-1.5, its clock runs slow and it pushes on the light
  if (u_doppler) g *= sqrt(1.0 - 3.0 / r) / sqrt(1.0 - 2.0 / r) / (1.0 + pow(r, -1.5) * L);
  return g;
}

// one channel of linear light to screen brightness: soft roll off, then the srgb gamma curve
float to_screen(float c) {
  c = 1.0 - exp(-max(c, 0.0));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

// paints the disk's blackbody glow, exposure set so the hottest ring with no shifts reads 1
vec3 disk_color(float temp) {
  // a zero temperature disk is just black, same as the cpu
  if (u_peak <= 0.0) return vec3(0.0);
  vec3 c = u_exposure * blackbody_xyz(temp) / blackbody_xyz(u_peak).y;
  // cie xyz to linear srgb
  return vec3(to_screen(3.2406 * c.x - 1.5372 * c.y - 0.4986 * c.z),
              to_screen(-0.9689 * c.x + 1.8758 * c.y + 0.0415 * c.z),
              to_screen(0.0557 * c.x - 0.2040 * c.y + 1.0570 * c.z));
}

// cheap random numbers from a position, no sin so it acts the same on every gpu
vec3 hash33(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.xxy + p.yxx) * p.zyx);
}

#if GAS
// one over the color of a 10000 K blackbody, green kept at 1
const vec3 WHITE_BALANCE = vec3(1.0 / 0.877, 1.0, 1.0 / 1.436);

// linear light for the disk's blackbody glow, before any screen curve. same scale as disk_color: the hottest ring with no shifts is 1
vec3 disk_light(float temp) {
  if (u_peak <= 0.0) return vec3(0.0);
  vec3 c = u_exposure * blackbody_xyz(temp) / blackbody_xyz(u_peak).y;
  // cie xyz to linear srgb, negatives clipped since a very red glow sits outside what a screen can show
  vec3 rgb = max(vec3(3.2406 * c.x - 1.5372 * c.y - 0.4986 * c.z, -0.9689 * c.x + 1.8758 * c.y + 0.0415 * c.z,
                      0.0557 * c.x - 0.2040 * c.y + 1.0570 * c.z), 0.0);
  // the camera is white balanced for 10000 K light, like film shot for a hotter light, so a 6000 K disk reads gold instead of near white
  return rgb * WHITE_BALANCE;
}

// one cheap random number from a grid corner
float hash13(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

// smooth random values on a 3d grid, blended between the corners of each cell
float value_noise(vec3 p) {
  vec3 cell = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  // the eight corners in a loop, so the shader stays small and quick to compile
  float sum = 0.0;
  for (int i = 0; i < 8; ++i) {
    vec3 corner = vec3(float(i & 1), float((i >> 1) & 1), float(i >> 2));
    vec3 w = mix(1.0 - f, f, corner);
    sum += hash13(cell + corner) * w.x * w.y * w.z;
  }
  return sum;
}

// several layers of that noise, each finer and fainter, for clumps with detail inside them
float fbm(vec3 p) {
  float sum = 0.0, amp = 0.57;
  for (int i = 0; i < 3; ++i) {
    sum += amp * value_noise(p);
    p = p * 2.03 + 17.0;
    amp *= 0.5;
  }
  return sum;
}

// how thick the gas is at one spot on the disk, 0 to about 1.6. streaks run along the orbit because the pattern is
// stretched around the circle and fine across it, and each ring turns at its own orbital speed
float gas_density(vec3 hit, float r, float phase) {
  // how far each ring has turned: orbital speed r^-1.5, so the inside laps the outside
  float turn = phase * 60.0 * pow(r, -1.5);
  float ang = atan(hit.x, hit.z) + turn;
  // the angle goes in as a point on a circle, so there is no seam where it wraps
  vec3 p = vec3(cos(ang) * 2.2, sin(ang) * 2.2, r * 1.15);
  // broad clumps, and thin rings that change fast going out and slowly going around, from the same layered noise in one loop
  float d = 0.0;
  for (int k = 0; k < 2; ++k) {
    d += 0.5 * fbm(k == 0 ? p : vec3(cos(ang) * 1.6, sin(ang) * 1.6, r * 7.5) + 31.0);
  }
  return 1.6 * smoothstep(0.3, 0.74, d);
}

// film style curve: keeps color in the mid tones and rolls the bright side off to white, so hot gas glows instead of going flat
vec3 film(vec3 c) {
  c = max(c, 0.0);
  // a little more color before the curve, pushed away from gray, since the curve itself pulls bright light toward white
  float gray = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(gray), c, 1.35), 0.0);
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = clamp(c, 0.0, 1.0);
  return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// star colors from cool red to hot blue white, most of them in the middle like real stars
vec3 star_tint(float t) {
  return t < 0.25 ? vec3(1.0, 0.62, 0.38) : t < 0.6 ? vec3(1.0, 0.86, 0.68) : t < 0.88 ? vec3(0.95, 0.95, 1.0) : vec3(0.68, 0.8, 1.0);
}

// stars as sharp points. jx and jy are how far across the sky one pixel step reaches, so each star is drawn about a pixel wide
// wherever it lands, and mag (how much the hole magnifies that patch of sky) makes lensed stars brighter instead of bigger
vec3 point_stars(vec3 dir, vec3 jx, vec3 jy, float mag, float band) {
  vec3 col = vec3(0.0);
  // works out the pixel offset of a sky offset by undoing the jx, jy step, set up once for all layers
  float xx = dot(jx, jx), xy = dot(jx, jy), yy = dot(jy, jy);
  float inv = 1.0 / max(xx * yy - xy * xy, 1e-30);
  for (int layer = 0; layer < 3; ++layer) {
    // three layers: lots of faint stars, fewer medium ones, a few bright ones
    float scale = layer == 0 ? 260.0 : layer == 1 ? 110.0 : 40.0;
    vec3 cell = floor(dir * scale);
    vec3 h = hash33(cell + 53.0 * float(layer) + 7.0);
    // the faint layer gets crowded inside the milky band, like the far stars of a galaxy seen edge on
    if (h.x > (layer == 0 ? 0.22 + 0.7 * band : 0.3)) continue;
    vec3 star = normalize((cell + 0.25 + 0.5 * hash33(cell + 13.0 + float(layer))) / scale);
    vec3 off = star - dir;
    float a = (yy * dot(jx, off) - xy * dot(jy, off)) * inv;
    float b = (xx * dot(jy, off) - xy * dot(jx, off)) * inv;
    // brightness spread over a wide range, the few brightest are what the glow pass turns into flares
    float flux = (layer == 0 ? 0.25 : layer == 1 ? 0.8 : 6.0) * pow(h.y, 3.0);
    col += flux * exp(-1.6 * (a * a + b * b)) * star_tint(h.z);
  }
  return col * mag;
}

// how deep into the milky band a sky direction is, 1 in the middle. the band is a great circle tilted against the disk,
// passing behind the hole as seen from the opening view
float band_weight(vec3 dir) {
  float across = dot(dir, normalize(vec3(0.42, 0.9, 0.12)));
  return exp(-across * across / 0.02);
}

// a faint band of milky light across the sky, with darker dust lanes. it's spread out, so the hole visibly bends it
vec3 milky_band(vec3 dir, float band) {
  if (band < 0.01) return vec3(0.0);
  // clumpy glow and dust from the same noise used for the gas, one layer each since the sky covers most of the screen
  float clumps = 1.15 * value_noise(dir * 5.0 + 3.0);
  float dust = smoothstep(0.42, 0.75, 0.6 * value_noise(dir * 9.0 + 9.0) + 0.4 * value_noise(dir * 23.0));
  return band * (0.2 + clumps) * (1.0 - 0.85 * dust) * vec3(0.03, 0.03, 0.033);
}

#endif

// debug sky: checkerboard on a huge sphere, 18 squares around and 9 top to bottom
vec3 checker_sky(vec3 dir) {
  float lon = atan(dir.x, -dir.z);  // 0 is straight behind the hole
  float lat = acos(clamp(dir.y, -1.0, 1.0));
  int square = int(floor(lon / (PI / 9.0)) + floor(lat / (PI / 9.0)));
  return (square & 1) == 0 ? vec3(225.0) / 255.0 : vec3(40.0, 80.0, 160.0) / 255.0;
}

// starfield: chops the sky into little cells, a few of them get a star at a random spot.
// two layers, lots of faint stars and a handful of bright ones
vec3 star_sky(vec3 dir) {
  vec3 col = vec3(0.0);
  for (int layer = 0; layer < 2; ++layer) {
    float scale = layer == 0 ? 150.0 : 50.0;
    vec3 cell = floor(dir * scale);
    vec3 h = hash33(cell + 71.0 * float(layer));
    // most cells stay empty
    if (h.x > 0.12) continue;
    // where the star sits, pushed onto the sky sphere, and how far this pixel is from it
    vec3 star = normalize(cell + 0.25 + 0.5 * hash33(cell + 13.0)) * scale;
    float d = length(dir * scale - star);
    // brightness falls off fast from the center, color goes from orange to blue white
    // a tight point with a faint halo, so stars read as pin pricks and not blobs
    float glow = (exp(-d * d * 260.0) + 0.12 * exp(-d * d * 30.0)) * (0.4 + 3.4 * h.y * h.y) * (layer == 0 ? 0.7 : 1.7);
    col += glow * mix(vec3(1.0, 0.75, 0.5), vec3(0.75, 0.85, 1.0), h.z);
  }
  return col;
}

void main() {
  // pixel center to screen coords from -1 to 1 across, scaled up and down so pixels stay square
  vec2 s = (2.0 * gl_FragCoord.xy / u_resolution - 1.0) * vec2(1.0, u_resolution.y / u_resolution.x);

  // pinhole direction in the camera's own frame, looking down -z at the hole
  float t = tan(u_fov / 2.0);
  vec3 d = normalize(vec3(s * t, -1.0));
  // the hovering camera's blueshift only stretches the sideways part, keeps the ray's energy at 1
  float f = sqrt(1.0 - 2.0 / u_r);
  vec3 v = vec3(d.x / f, d.y / f, d.z);

  // tilt the camera up by its elevation, then swing it around the spin axis by its azimuth
  float ce = cos(u_elev), se = sin(u_elev), ca = cos(u_azim), sa = sin(u_azim);
  vec3 pos = vec3(0.0, u_r * se, u_r * ce);
  vec3 vel = vec3(v.x, v.y * ce + v.z * se, v.z * ce - v.y * se);
  // a spinning hole: the camera sits at boyer-lindquist radius r, and vel holds the ray's momentum instead of its velocity.
  // right goes around the spin axis, forward straight down the radius, which leans in a little with spin, up is what's left
  const bool kerr = SPIN != 0;
  if (kerr) {
    float ra = sqrt(u_r * u_r + u_spin * u_spin);
    pos = vec3(0.0, u_r * se, ra * ce);
    vel = kerr_launch(pos, vec3(1.0, 0.0, 0.0), vec3(0.0, ce, -se), vec3(0.0, -se, -ce * u_r / ra), vec3(d.x, d.y, -d.z));
  }
  pos = vec3(pos.x * ca + pos.z * sa, pos.y, pos.z * ca - pos.x * sa);
  vel = vec3(vel.x * ca + vel.z * sa, vel.y, vel.z * ca - vel.x * sa);
  // angular momentum about the spin axis never changes, so the disk's doppler shift can use it. same formula for the spinning hole's momentum
  float L = cross(pos, vel).y;
  // where the disk starts, the isco
  float r_in = kerr ? u_isco : 6.0;
  // the whole angular momentum never changes either, and with energy 1 it's the impact parameter b
  float b = length(cross(pos, vel));
  float leftover_bend = 0.75 * b * b * b;

  // follow the ray until it falls in, escapes or hits the disk. running out of steps counts as falling in
  vec3 color = vec3(0.0);
#if GAS
  // gas look: light gathered so far in linear units, and how much of what lies behind still gets through
  vec3 light = vec3(0.0);
  float through = 1.0;
  // the gas pattern is wound up by the spinning, so two copies half a cycle apart are cross faded and it never tangles
  float cycle = u_time / 24.0;
  float phase_a = fract(cycle), phase_b = fract(cycle + 0.5);
  float blend_b = abs(2.0 * phase_a - 1.0);
  // where an escaping ray points, zero if it never escaped, and how much of the sky gets through the gas in front of it
  vec3 sky_dir = vec3(0.0);
  float sky_through = 0.0;
#endif
  for (int i = 0; i < MAX_STEPS; ++i) {
    // out of steps from the slider, counts as falling in
    if (i >= u_steps) break;
    float r = kerr ? kerr_radius(pos) : length(pos);
    // inside the horizon, the ray is gone and the pixel stays black
    if (r < (kerr ? u_horizon : 2.0)) break;
    // heading out and far away, or past the disk with almost no bend left, so paint the sky it points at.
    // the spinning hole's ray moves along its velocity, not its momentum, so that's worked out only when it's nearly done
    float r2 = r * r;
    // with spin the heading still swings by about (b + a) / r^2 on the way out, the frame dragging and the curved
    // coordinates fading off slower than the plain bend, so those rays go out farther first. it's a rough bound: with it the
    // spinning pixel test views match the cpu as well as with no early exit at all
    float left = kerr ? 4.0 * (b + u_spin) * r2 : leftover_bend;
    bool done = r > ESCAPE_R || (r > u_outer && left < BEND_TOL * r2 * r2);
    vec3 heading = vel;
    if (kerr && done) {
      vec3 dp;
      kerr_derivs(pos, vel, heading, dp);
    }
    if (dot(pos, heading) > 0.0 && done) {
      vec3 dir = normalize(heading);
#if !GAS
      color = u_stars ? star_sky(dir) : checker_sky(dir);
#else
      // the sky is painted after the loop, where the gpu can compare neighbor pixels to size the stars. keep where it points and how much gets through
      sky_dir = dir;
      sky_through = through;
#endif
      break;
    }
    vec3 prev = pos;
    // 1% of r steps, bigger once the ray is past b and nearly straight, never over 10% of r.
    // with spin, close in the step follows the gap to the horizon instead, with a floor so falling rays still cross it
    float grow = min(STEP_FRAC * max(1.0, r / max(b, 1e-3)), MAX_STEP_FRAC);
    if (kerr) kerr_rk4(pos, vel, max(grow * min(r, 3.0 * (r - u_horizon)), 1e-4));
    else rk4_step(pos, vel, grow * r);
    // crossed the disk plane this step, find where and check it's on the disk.
    // a ray starting right on the plane is leaving it, not hitting it
    if (u_outer > 0.0 && prev.y != 0.0 && (prev.y > 0.0) != (pos.y > 0.0)) {
      vec3 hit = mix(prev, pos, prev.y / (prev.y - pos.y));
      float hit_r = kerr ? kerr_radius(hit) : length(hit);
      if (hit_r >= r_in && hit_r <= u_outer) {
        float temp = u_uniform ? u_peak : kerr ? disk_temperature_from(hit_r, u_peak, r_in) : disk_temperature(hit_r, u_peak);
#if !GAS
        color = disk_color(disk_g(hit_r, L) * temp);
        break;
#else
        // gas: clumpy, soft at both edges, and partly see through, so the ray carries on to whatever is behind
        // only one copy of the pattern is worked out when the other would be faded all the way out, which is always the case for a still picture
        float density = 0.0;
        for (int k = 0; k < 2; ++k) {
          float weight = k == 0 ? 1.0 - blend_b : blend_b;
          if (weight > 0.005) density += weight * gas_density(hit, hit_r, k == 0 ? phase_a : phase_b);
        }
        float edges = smoothstep(r_in, r_in + 0.9, hit_r) * (1.0 - smoothstep(0.72 * u_outer, u_outer, hit_r));
        float cover = clamp(0.92 * density * edges, 0.0, 0.97);
        // thicker gas shines more, with a floor so the thin parts still glow
        light += through * cover * GAS_GAIN * (0.35 + 0.9 * density) * disk_light(disk_g(hit_r, L) * temp);
        through *= 1.0 - cover;
        if (through < 0.02) break;
#endif
      }
    }
#if GAS
    // gas: a faint haze hugging the disk plane, brightest near the hot inner rings. it softens the hard line where the sheet ends
    if (u_outer > 0.0 && u_peak > 0.0 && abs(pos.y) < 1.6) {
      float hr = length(pos);
      if (hr > r_in && hr < u_outer) {
        // the heating at this radius next to the hottest ring's, the temperature curve to the fourth
        float warmth = pow(disk_temperature_from(hr, 1.0, r_in), 4.0);
        float step_len = length(pos - prev);
        light += through * u_exposure * 0.035 * step_len * exp(-2.4 * abs(pos.y)) * warmth * (1.0 - smoothstep(0.72 * u_outer, u_outer, hr)) * vec3(1.0, 0.62, 0.3);
      }
    }
#endif
  }
#if GAS
  // the sky this ray landed on. every pixel gets here, so the neighbor differences below are well defined
  float escaped = sky_through > 0.0 ? 1.0 : 0.0;
  vec3 jx = dFdx(sky_dir), jy = dFdy(sky_dir);
  float mixed = fwidth(escaped);
  if (escaped > 0.0) {
    if (u_stars) {
      // sky covered by one pixel with no hole in the way, and with it. stars only go where the neighbors escaped too, so the step is a real one
      float px = 2.0 * tan(u_fov / 2.0) / u_resolution.x;
      float area = length(cross(jx, jy));
      bool clean = mixed == 0.0 && max(length(jx), length(jy)) < 0.2 && area > 0.0;
      float mag = clean ? min(px * px / area, 40.0) : 0.0;
      float band = band_weight(sky_dir);
      light += sky_through * (milky_band(sky_dir, band) + (clean ? point_stars(sky_dir, jx, jy, mag, band) : vec3(0.0)));
    } else {
      light += sky_through * checker_sky(sky_dir);
    }
  }
  // the float texture has an upper limit, and nothing needs to be brighter than this
  light = min(light, vec3(200.0));
  outColor = vec4(u_post ? light : film(light), 1.0);
#else
  outColor = vec4(color, 1.0);
#endif
}
