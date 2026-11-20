// the glow pass for the cinematic look. the black hole is traced into a float texture first, so the hot gas can be brighter than white,
// then that picture is shrunk and blurred a few times, the blurs are stacked back up, and the glow goes on top with a film style curve.
// this is all art on top of the traced light, a camera lens would do something like it, the black hole doesn't

// shrinks a texture to half size with a 13 tap blur, so bright spots spread out instead of flickering
const downSrc = `#version 300 es
precision highp float;
uniform sampler2D u_src;
uniform vec2 u_texel;  // one pixel of the bigger texture, in uv
in vec2 v_uv;
out vec4 outColor;
vec3 at(float x, float y) { return texture(u_src, v_uv + u_texel * vec2(x, y)).rgb; }
void main() {
  // corners, edges and the middle of a 4 by 4 patch, weighted so the result stays the same brightness
  vec3 c = at(0.0, 0.0) * 0.125;
  c += (at(-2.0, 2.0) + at(2.0, 2.0) + at(-2.0, -2.0) + at(2.0, -2.0)) * 0.03125;
  c += (at(0.0, 2.0) + at(-2.0, 0.0) + at(2.0, 0.0) + at(0.0, -2.0)) * 0.0625;
  c += (at(-1.0, 1.0) + at(1.0, 1.0) + at(-1.0, -1.0) + at(1.0, -1.0)) * 0.125;
  outColor = vec4(c, 1.0);
}`;

// grows the smaller blur back up with a soft 3 by 3 tent and adds this size's own blur, so every size ends up in one glow
const upSrc = `#version 300 es
precision highp float;
uniform sampler2D u_small;  // the stacked glow one size down
uniform sampler2D u_same;   // this size's own blur
uniform vec2 u_texel;       // one pixel of the small texture, in uv
in vec2 v_uv;
out vec4 outColor;
vec3 at(float x, float y) { return texture(u_small, v_uv + u_texel * vec2(x, y)).rgb; }
void main() {
  vec3 c = at(0.0, 0.0) * 4.0;
  c += (at(-1.0, 0.0) + at(1.0, 0.0) + at(0.0, -1.0) + at(0.0, 1.0)) * 2.0;
  c += at(-1.0, -1.0) + at(1.0, -1.0) + at(-1.0, 1.0) + at(1.0, 1.0);
  outColor = vec4(texture(u_same, v_uv).rgb + c / 16.0, 1.0);
}`;

// lays the glow over the sharp picture and turns light into screen colors
const finalSrc = `#version 300 es
precision highp float;
uniform sampler2D u_scene;  // the traced picture, linear light
uniform sampler2D u_glow;   // every blur size stacked, one size down from the screen
uniform vec2 u_texel;       // one pixel of the glow texture, in uv
uniform float u_levels;     // how many blur sizes went into the glow
in vec2 v_uv;
out vec4 outColor;

// film style curve: keeps color in the mid tones and rolls the bright side off to white
vec3 film(vec3 c) {
  c = max(c, 0.0);
  // a little more color before the curve, since the curve itself pulls bright light toward white
  float gray = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(gray), c, 1.2), 0.0);
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = clamp(c, 0.0, 1.0);
  return mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}

// the glow, read with the red pulled a hair outward and the blue a hair inward, like a real lens fringing around bright light
vec3 glow(vec2 uv) {
  vec2 out_dir = (uv - 0.5) * 0.006;
  float r = texture(u_glow, uv + out_dir).r;
  float g = texture(u_glow, uv).g;
  float b = texture(u_glow, uv - out_dir).b;
  return vec3(r, g, b) / u_levels;
}

void main() {
  vec3 scene = texture(u_scene, v_uv).rgb;
  // a soft tent read of the glow so its blocky smallest sizes don't show
  vec3 g = glow(v_uv) * 0.5;
  g += (glow(v_uv + vec2(u_texel.x, 0.0)) + glow(v_uv - vec2(u_texel.x, 0.0)) + glow(v_uv + vec2(0.0, u_texel.y)) + glow(v_uv - vec2(0.0, u_texel.y))) * 0.125;
  // mostly the sharp picture, a bit of the glow around everything bright
  vec3 c = mix(scene, g, 0.22);
  // darker corners, like a camera lens
  vec2 d = v_uv - 0.5;
  c *= 1.0 - 0.35 * dot(d, d);
  outColor = vec4(film(c), 1.0);
}`;

// full screen triangle strip, with uv from 0 to 1 for reading textures
const vertSrc = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

type Target = { tex: WebGLTexture; fbo: WebGLFramebuffer; w: number; h: number };

// sets the glow pass up, or hands back null when the gpu can't draw into float textures, then the shader does its own curve
export function makePost(gl: WebGL2RenderingContext) {
  if (!gl.getExtension('EXT_color_buffer_float')) return null;

  // compiles and links one pass, throws with the compiler's message if it fails
  const program = (src: string) => {
    const p = gl.createProgram()!;
    for (const [type, s] of [[gl.VERTEX_SHADER, vertSrc], [gl.FRAGMENT_SHADER, src]] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, s);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? 'shader compile failed');
      gl.attachShader(p, sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link failed');
    return p;
  };
  const down = program(downSrc), up = program(upSrc), final = program(finalSrc);

  // one half float texture with a framebuffer to draw into it, smooth sampling and clamped edges
  const target = (w: number, h: number): Target => {
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
  };
  const free = (t: Target) => {
    gl.deleteTexture(t.tex);
    gl.deleteFramebuffer(t.fbo);
  };

  // some gpus list the extension but still can't draw into a half float texture, so try a tiny one first.
  // if it doesn't work, clean up and fall back to the shader's own curve instead of drawing a black page
  const probe = target(1, 1);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  free(probe);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!ok) {
    [down, up, final].forEach((p) => gl.deleteProgram(p));
    return null;
  }

  // the traced picture at screen size, then each blur size going down (blurs) and the stacked glow coming back up (stacks)
  let scene: Target | null = null;
  let blurs: Target[] = [];
  let stacks: Target[] = [];

  // makes the textures again only when the canvas changed size
  const resize = (w: number, h: number) => {
    if (scene && scene.w === w && scene.h === h) return;
    [scene, ...blurs, ...stacks].forEach((t) => t && free(t));
    scene = target(w, h);
    blurs = [];
    stacks = [];
    // halves until the picture is a few pixels tall (always at least once), at most 7 sizes, so the widest glow spans a good part of the screen
    for (let s = 2; blurs.length < 7 && (blurs.length === 0 || Math.min(w, h) / s >= 4); s *= 2) blurs.push(target(Math.ceil(w / s), Math.ceil(h / s)));
    stacks = blurs.slice(0, -1).map((b) => target(b.w, b.h));
  };

  // draws one pass into a target with its textures and texel size
  const pass = (p: WebGLProgram, to: Target | null, w: number, h: number, textures: [string, WebGLTexture][], texel: [number, number]) => {
    gl.useProgram(p);
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.fbo : null);
    gl.viewport(0, 0, w, h);
    textures.forEach(([name, tex], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(p, name), i);
    });
    gl.uniform2f(gl.getUniformLocation(p, 'u_texel'), texel[0], texel[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };

  return {
    // points drawing at the float texture, call this before tracing
    begin(w: number, h: number) {
      resize(w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene!.fbo);
    },
    // blurs, stacks and puts the finished picture on the canvas
    finish(w: number, h: number) {
      // shrink: screen to half, half to quarter and so on
      let from = scene!;
      for (const b of blurs) {
        pass(down, b, b.w, b.h, [['u_src', from.tex]], [1 / from.w, 1 / from.h]);
        from = b;
      }
      // grow back: the smallest blur goes into the stack one size up, and so on up to half size
      let small = blurs[blurs.length - 1];
      for (let i = stacks.length - 1; i >= 0; i--) {
        pass(up, stacks[i], stacks[i].w, stacks[i].h, [['u_small', small.tex], ['u_same', blurs[i].tex]], [1 / small.w, 1 / small.h]);
        small = stacks[i];
      }
      // the sharp picture plus the glow, onto the canvas
      gl.useProgram(final);
      gl.uniform1f(gl.getUniformLocation(final, 'u_levels'), blurs.length);
      pass(final, null, w, h, [['u_scene', scene!.tex], ['u_glow', small.tex]], [1 / small.w, 1 / small.h]);
      // leave texture unit 0 free and the canvas bound, like it was before
      gl.activeTexture(gl.TEXTURE0);
    },
  };
}
