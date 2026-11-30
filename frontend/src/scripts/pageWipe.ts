// WebGPU page transition: "meltdown -> compile".
//
// 1. COVER  : a noisy heat shockwave tears out from the click point. Behind
//             the front, the screen is rasterised into VGA-sized text cells
//             that flip in white-hot, cool through amber/orange/red and settle
//             into dark terminal tiles. A compute shader throws sparks and
//             chunks of the old (antiquewhite / black / orange) page off the
//             wavefront.
// 2. HOLD   : the clicked word "types" itself in as giant block letters made of
//             glyph cells while the next page is swapped in underneath.
// 3. REVEAL : every column drains away as a falling stream of digital rain,
//             uncovering the new page.
//
// Everything is drawn into one full-screen canvas that is persisted across
// Astro's ClientRouter swaps so it can keep animating during navigation.

import {navigate} from "astro:transitions/client";

const CELL_CSS = {x: 12, y: 24};   // text-cell size in CSS px (VGA 1:2 aspect)
const COVER_DUR = 0.9;             // s until the shockwave owns the screen
const HOLD_DUR = 0.55;             // s to let the word type in
const REVEAL_DUR = 1.45;           // s for the rain to drain the screen
const PARTICLES = 12288;
const ATLAS_GRID = 8;
const ATLAS_CELL = {x: 32, y: 64};
const GLYPHS = "0123456789ABCDEF<>{}[]()/\\|#$%&*+=-:;!?@~^_.,'\"`XYZKMNRSTW";

// ---------------------------------------------------------------- WGSL ----

const COMMON = /* wgsl */ `
struct U {
  res: vec2f,      // canvas size, device px
  origin: vec2f,   // click point, device px (top-left origin)
  cell: vec2f,     // cell size, device px
  grid: vec2f,     // cols, rows
  time: f32,       // seconds since phase start
  phase: f32,      // 0 = cover/hold, 1 = reveal
  coverDur: f32,
  dt: f32,
  dpr: f32,
  maxR: f32,       // distance from origin to farthest corner
  seed: f32,
  wordOn: f32,
};

const PI = 3.14159265;

fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn h1(x: u32) -> f32 { return f32(pcg(x)) / 4294967295.0; }
fn h2(x: u32, y: u32) -> f32 { return h1(x ^ pcg(y + 0x9e3779b9u)); }
fn h3(x: u32, y: u32, z: u32) -> f32 { return h1(x ^ pcg(y ^ pcg(z + 0x85ebca6bu))); }

fn band(u: U) -> f32 { return 230.0 * u.dpr; }

// radius of the shockwave front at time t
fn radius(u: U, t: f32) -> f32 {
  let rEnd = u.maxR * 1.2 + band(u) * 1.3 + u.cell.y * 2.0;
  let p = t / u.coverDur;
  var k: f32;
  if (p < 1.0) { k = pow(max(p, 0.0), 1.55); } else { k = 1.0 + 1.55 * (p - 1.0); }
  return k * rEnd;
}

// irregular, periodic wobble of the front as a function of angle
fn ringNoise(u: U, a: f32, t: f32) -> f32 {
  let s = u.seed;
  return 0.5
    + 0.22 * sin(5.0 * a + s)
    + 0.14 * sin(11.0 * a + s * 1.7 + t * 3.0)
    + 0.09 * sin(23.0 * a - s * 0.3 - t * 5.0);
}

// white-hot -> amber -> orange -> red -> terminal grey
fn heat(e: f32) -> vec3f {
  let white  = vec3f(1.0, 0.97, 0.86);
  let amber  = vec3f(0.98, 0.741, 0.184);   // #fabd2f
  let orange = vec3f(0.996, 0.502, 0.098);  // #fe8019
  let red    = vec3f(0.80, 0.141, 0.114);   // #cc241d
  let dark   = vec3f(0.157, 0.157, 0.157);  // #282828
  var c = mix(white, amber, smoothstep(0.0, 0.07, e));
  c = mix(c, orange, smoothstep(0.07, 0.22, e));
  c = mix(c, red, smoothstep(0.22, 0.48, e));
  c = mix(c, dark, smoothstep(0.42, 1.0, e));
  return c;
}

// y (device px) of the rain head for a column during reveal
fn rainHead(u: U, col: u32, t: f32) -> f32 {
  let delay = h1(col * 7u + 11u) * 0.38 + h1(col / 6u + 99u) * 0.12;
  let speed = mix(1.25, 2.4, h1(col * 13u + 5u)) * u.res.y;
  return (t - delay) * speed;
}
fn rainTrail(u: U, col: u32) -> f32 {
  return mix(5.0, 15.0, h1(col * 29u + 3u)) * u.cell.y;
}
`;

const TILES = /* wgsl */ `
${COMMON}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var word: texture_2d<f32>;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn glyph(id: vec2u, local: vec2f, tick: u32) -> f32 {
  let g = pcg((id.x * 73856093u) ^ (id.y * 19349663u) ^ (tick * 83492791u)) % 64u;
  let l = mix(vec2f(0.06, 0.04), vec2f(0.94, 0.96), clamp(local, vec2f(0.0), vec2f(1.0)));
  let uv = (vec2f(f32(g % 8u), f32(g / 8u)) + l) / 8.0;
  return textureSampleLevel(atlas, samp, uv, 0.0).a;
}

fn isWord(id: vec2u) -> f32 {
  if (u.wordOn < 0.5) { return 0.0; }
  return step(0.35, textureLoad(word, vec2i(id), 0).r);
}

// colour (straight rgb) + alpha of the cover layer for a cell whose front
// passed "l" device px ago
fn shade(l: f32, id: vec2u, local: vec2f, hc: f32) -> vec4f {
  let B = band(u);
  let pre = pow(smoothstep(-B * 0.55, 0.0, l), 3.0) * 0.32;
  if (l <= 0.0) {
    return vec4f(0.996, 0.45, 0.10, pre);   // heat haze ahead of the front
  }
  // split-flap flip: the tile unfolds vertically about its centre
  let f = clamp(l / (u.cell.y * 2.2), 0.0, 1.0);
  let s = 1.0 + 2.2 * pow(f - 1.0, 3.0) + 1.2 * pow(f - 1.0, 2.0);   // ease-out-back
  if (abs(local.y - 0.5) > 0.5 * s) {
    return vec4f(0.996, 0.45, 0.10, pre);
  }
  let e = clamp(l / B, 0.0, 1.0);
  var c = heat(e);

  // hot zone: inverse-video glyphs burnt into the tile
  let rate = mix(8.0, 20.0, hc);
  let tick = u32(u.time * rate + hc * 50.0);
  let gHot = glyph(id, local, tick);
  c = mix(c, c * 0.18, gHot * (1.0 - smoothstep(0.25, 0.6, e)));

  // cooled zone: sparse flickering terminal glyphs
  let slow = u32(u.time * mix(2.0, 7.0, hc) + hc * 20.0);
  let show = step(h3(id.x, id.y, slow), 0.2) * smoothstep(0.6, 1.0, e);
  let gCool = glyph(id, local, slow);
  let tint = mix(vec3f(0.36, 0.33, 0.30), vec3f(0.72, 0.733, 0.149), step(0.8, h2(id.x + slow, id.y)));
  c = mix(c, tint, gCool * show * 0.8);

  // the clicked word, typed in as block letters once the cell has cooled
  let w = isWord(id);
  if (w > 0.5) {
    let typed = smoothstep(B * (1.0 + hc * 1.1), B * (1.1 + hc * 1.1), l);
    let pulse = 0.5 + 0.5 * sin(u.time * 9.0 + f32(id.x) * 0.35 - f32(id.y) * 0.5);
    let tile = mix(vec3f(0.996, 0.502, 0.098), vec3f(0.98, 0.741, 0.184), pulse * 0.6);
    let gW = glyph(id, local, u32(u.time * 12.0 + hc * 9.0));
    let wordCol = mix(tile, vec3f(0.157), gW * 0.85);
    c = mix(c, wordCol, typed);
  }

  // faint cell grid
  let edge = step(1.0 - u.dpr / u.cell.x, local.x) + step(1.0 - u.dpr / u.cell.y, local.y);
  c *= 1.0 - 0.18 * min(edge, 1.0);
  return vec4f(c, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let px = pos.xy;
  let cf = floor(px / u.cell);
  let id = vec2u(cf);
  let local = fract(px / u.cell);
  let center = (cf + 0.5) * u.cell;
  let hc = h2(id.x * 3u + 1u, id.y * 5u + 7u);

  var col: vec3f;
  var a: f32;

  if (u.phase < 0.5) {
    let to = center - u.origin;
    let d = length(to);
    let n = ringNoise(u, atan2(to.y, to.x), u.time);
    let dd = d * (1.0 + 0.3 * (n - 0.5)) + (hc - 0.5) * u.cell.y * 1.6;
    let l = radius(u, u.time) - dd;

    // chromatic split: each channel sees the front at a slightly different place
    let ca = 14.0 * u.dpr * (1.0 - smoothstep(0.0, band(u) * 0.8, l));
    let r = shade(l + ca, id, local, hc);
    let g = shade(l, id, local, hc);
    let b = shade(l - ca, id, local, hc);
    a = max(r.a, max(g.a, b.a));
    col = vec3f(r.r * r.a, g.g * g.a, b.b * b.a) / max(a, 1e-4);
  } else {
    // fully covered state, then drained column by column as digital rain
    let base = shade(1e6, id, local, hc);
    let head = rainHead(u, id.x, u.time);
    let behind = head - center.y;     // > 0: the head has passed this cell
    if (behind < 0.0) {
      col = base.rgb;
      a = 1.0;
      // glow just below the head
      col += vec3f(0.6, 0.65, 0.3) * smoothstep(-u.cell.y * 3.0, 0.0, behind) * 0.25;
    } else {
      let trail = rainTrail(u, id.x);
      let k = behind / trail;
      let tick = u32(u.time * mix(6.0, 14.0, hc));
      let g = glyph(id, local, tick);
      let bg = 1.0 - smoothstep(0.0, u.cell.y * 1.5, behind);
      if (behind < u.cell.y) {
        // leading glyph: near-white
        col = mix(base.rgb, vec3f(0.922, 0.859, 0.698), 0.85);
        col = mix(col, vec3f(1.0), g);
        a = max(bg, g);
      } else {
        let tr = pow(max(1.0 - k, 0.0), 1.6);
        let green = vec3f(0.722, 0.733, 0.149);
        let ga = g * tr * 0.9;
        a = max(bg, ga);
        col = mix(base.rgb, green, ga / max(a, 1e-4));
      }
    }
  }

  // CRT scanlines
  col *= 1.0 - 0.1 * step(0.5, fract(px.y / (3.0 * u.dpr)));
  return vec4f(col * a, a);
}
`;

const PARTICLE_SHADER = /* wgsl */ `
${COMMON}
struct P { pos: vec2f, vel: vec2f, age: f32, life: f32, kind: f32, spin: f32 };

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read_write> ps: array<P>;

@compute @workgroup_size(64)
fn sim(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  if (i >= arrayLength(&ps)) { return; }
  var p = ps[i];
  let salt = u32(u.seed * 1000.0);

  if (p.life == 0.0) {
    // not born yet
    var tb: f32;
    if (u.phase < 0.5) { tb = sqrt(h2(i, salt)) * u.coverDur * 1.05; }
    else               { tb = h2(i, salt + 17u) * 1.15; }
    if (u.time < tb) { return; }

    let r0 = h2(i, salt + 1u);
    let r1 = h2(i, salt + 2u);
    let r2 = h2(i, salt + 3u);
    let r3 = h2(i, salt + 4u);
    p.age = 0.0;
    p.spin = (r3 - 0.5) * 30.0;

    if (u.phase < 0.5) {
      let a = r0 * 2.0 * PI;
      let dir = vec2f(cos(a), sin(a));
      let R = radius(u, tb) * (1.0 + 0.3 * (ringNoise(u, a, tb) - 0.5));
      p.pos = u.origin + dir * R;
      let perp = vec2f(-dir.y, dir.x);
      p.vel = (dir * mix(120.0, 1300.0, r1 * r1) + perp * (r2 - 0.5) * 500.0 + vec2f(0.0, -260.0)) * u.dpr;
      if (r3 < 0.6)       { p.kind = 0.0; }   // spark
      else if (r3 < 0.82) { p.kind = 1.0; }   // antiquewhite page chunk
      else if (r3 < 0.93) { p.kind = 2.0; }   // black block chunk
      else                { p.kind = 3.0; }   // orange shadow chunk
      p.life = mix(0.45, 1.3, r2);
    } else {
      let col = u32(r0 * u.grid.x);
      let y = rainHead(u, col, tb);
      p.pos = vec2f((f32(col) + 0.5) * u.cell.x + (r1 - 0.5) * u.cell.x, y);
      p.vel = vec2f((r2 - 0.5) * 140.0, -r1 * 260.0) * u.dpr;
      p.kind = 4.0;                           // green rain spark
      p.life = mix(0.25, 0.7, r2);
    }
    let m = 40.0 * u.dpr;
    if (p.pos.x < -m || p.pos.y < -m || p.pos.x > u.res.x + m || p.pos.y > u.res.y + m) {
      p.life = 1e-6;                          // off screen: retire immediately
      p.age = 1.0;
    }
  }

  if (p.age < p.life) {
    let g = select(1900.0, 380.0, p.kind == 4.0) * u.dpr;
    p.vel.y += g * u.dt;
    p.vel *= pow(select(0.35, 0.6, p.kind > 0.5 && p.kind < 3.5), u.dt);
    p.pos += p.vel * u.dt;
    p.age += u.dt;
  }
  ps[i] = p;
}

struct VO {
  @builtin(position) pos: vec4f,
  @location(0) color: vec4f,
  @location(1) uv: vec2f,
};

@group(0) @binding(2) var<storage, read> rps: array<P>;

@vertex
fn pvs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VO {
  var o: VO;
  let p = rps[ii];
  if (p.life == 0.0 || p.age >= p.life) {
    o.pos = vec4f(2.0, 2.0, 2.0, 1.0);
    return o;
  }
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0));
  let c = corners[vi];
  let t = p.age / p.life;
  let rnd = h1(ii * 7u + 3u);

  var axisX: vec2f;
  var axisY: vec2f;
  var color: vec4f;

  if (p.kind == 0.0 || p.kind == 4.0) {
    // streak stretched along velocity
    let sp = length(p.vel);
    let dir = select(vec2f(1.0, 0.0), p.vel / sp, sp > 1e-3);
    let len = max(2.0 * u.dpr, sp * 0.018);
    let w = mix(1.0, 2.2, rnd) * u.dpr;
    axisX = dir * len;
    axisY = vec2f(-dir.y, dir.x) * w;
    var rgb: vec3f;
    if (p.kind == 0.0) { rgb = heat(t * 0.55) * 1.4; }
    else               { rgb = mix(vec3f(0.92, 0.86, 0.7), vec3f(0.72, 0.733, 0.149), t); }
    let a = 1.0 - t;
    color = vec4f(rgb * a, a * 0.25);   // mostly additive
  } else {
    // tumbling square chunk of the old page
    let size = mix(3.0, 10.0, rnd * rnd) * u.dpr * (1.0 - 0.5 * t);
    let ang = p.spin * p.age;
    let cs = vec2f(cos(ang), sin(ang));
    axisX = cs * size;
    axisY = vec2f(-cs.y, cs.x) * size * mix(0.4, 1.0, abs(sin(p.age * p.spin * 0.7)));
    var rgb = vec3f(0.98, 0.922, 0.843);                    // antiquewhite
    if (p.kind == 2.0) { rgb = vec3f(0.02); }               // black
    if (p.kind == 3.0) { rgb = vec3f(1.0, 0.647, 0.0); }    // orange
    let a = 1.0 - smoothstep(0.6, 1.0, t);
    color = vec4f(rgb * a, a);
  }

  let px = p.pos + axisX * c.x + axisY * c.y;
  o.pos = vec4f(px.x / u.res.x * 2.0 - 1.0, 1.0 - px.y / u.res.y * 2.0, 0.0, 1.0);
  o.color = color;
  o.uv = c;
  return o;
}

@fragment
fn pfs(i: VO) -> @location(0) vec4f {
  return i.color;
}
`;

// ----------------------------------------------------------- runtime ----

type Gpu = {
    device: any;
    ctx: any;
    format: string;
    tilePipe: any;
    simPipe: any;
    partPipe: any;
    ubuf: any;
    pbuf: any;
    atlasView: any;
    sampler: any;
    simBG: any;
    partBG: any;
};

let gpu: Gpu | null = null;
let gpuInit: Promise<Gpu | null> | null = null;
let busy = false;

function canvasEl(): HTMLCanvasElement | null {
    return document.getElementById("page-wipe") as HTMLCanvasElement | null;
}

function vgaFamily(): string {
    const v = getComputedStyle(document.documentElement).getPropertyValue("--font-vga").trim();
    return v || "monospace";
}

async function buildAtlas(): Promise<HTMLCanvasElement> {
    const family = vgaFamily();
    try {
        await document.fonts.load(`${ATLAS_CELL.y}px ${family}`);
    } catch { /* fall back to whatever is available */ }
    const c = document.createElement("canvas");
    c.width = ATLAS_GRID * ATLAS_CELL.x;
    c.height = ATLAS_GRID * ATLAS_CELL.y;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.font = `${ATLAS_CELL.y * 0.86}px ${family}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < ATLAS_GRID * ATLAS_GRID; i++) {
        const x = (i % ATLAS_GRID) * ATLAS_CELL.x + ATLAS_CELL.x / 2;
        const y = Math.floor(i / ATLAS_GRID) * ATLAS_CELL.y + ATLAS_CELL.y / 2;
        ctx.fillText(GLYPHS[i % GLYPHS.length], x, y);
    }
    return c;
}

function buildWordMask(text: string, cols: number, rows: number): HTMLCanvasElement {
    const c = document.createElement("canvas");
    c.width = cols;
    c.height = rows;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, cols, rows);
    const family = vgaFamily();

    // Each mask pixel is one 1:2 text cell, so draw at 2x height and squash
    // vertically; VGA glyphs are 9x16 at 16px, which keeps the scale crisp.
    const candidates = [text, text.slice(0, 3)];
    for (const word of candidates) {
        // Squashing only stays legible at >=32px (an exact 2:1 downsample of
        // the pixel-doubled font). Below that, draw unsquashed: tall,
        // condensed, but every VGA pixel maps to exactly one cell.
        const fitW = (0.92 * cols) / (9 * word.length);
        let k = Math.floor(Math.min(fitW, (0.55 * rows) / 8));
        let squash = 0.5;
        if (k < 2) {
            k = Math.min(fitW, (0.62 * rows) / 16);
            if (k >= 1) k = Math.floor(k);
            squash = 1;
        }
        if (k < 0.75) continue;
        ctx.save();
        ctx.font = `${16 * k}px ${family}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = "#fff";
        ctx.translate(cols / 2, rows * 0.47);
        ctx.scale(1, squash);
        ctx.fillText(word, 0, 0);
        ctx.restore();
        break;
    }
    return c;
}

async function initGpu(): Promise<Gpu | null> {
    const nav = navigator as any;
    if (!nav.gpu) return null;
    const {GPUShaderStage, GPUBufferUsage} = globalThis as any;
    const canvas = canvasEl();
    if (!canvas) return null;
    const adapter = await nav.gpu.requestAdapter({powerPreference: "high-performance"});
    if (!adapter) return null;
    const device = await adapter.requestDevice();
    const ctx = canvas.getContext("webgpu") as any;
    if (!ctx) return null;
    const format = nav.gpu.getPreferredCanvasFormat();
    ctx.configure({device, format, alphaMode: "premultiplied"});

    const tileMod = device.createShaderModule({code: TILES});
    const partMod = device.createShaderModule({code: PARTICLE_SHADER});
    if (import.meta.env.DEV) {
        for (const [name, mod] of [["tiles", tileMod], ["particles", partMod]] as const) {
            mod.getCompilationInfo().then((info: any) => {
                for (const m of info.messages) {
                    console.warn(`[page-wipe] ${name}:${m.lineNum}:${m.linePos} ${m.type}: ${m.message}`);
                }
            });
        }
    }
    const blend = {
        color: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
        alpha: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
    };

    const tilePipe = device.createRenderPipeline({
        layout: "auto",
        vertex: {module: tileMod, entryPoint: "vs"},
        fragment: {module: tileMod, entryPoint: "fs", targets: [{format}]},
        primitive: {topology: "triangle-list"},
    });

    // compute and particle render share one explicit layout so that a
    // single uniform/storage binding set works for both
    const simLayout = device.createBindGroupLayout({
        entries: [
            {binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {type: "uniform"}},
            {binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: {type: "storage"}},
        ],
    });
    const drawLayout = device.createBindGroupLayout({
        entries: [
            {binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {type: "uniform"}},
            {binding: 2, visibility: GPUShaderStage.VERTEX, buffer: {type: "read-only-storage"}},
        ],
    });
    const simPipe = device.createComputePipeline({
        layout: device.createPipelineLayout({bindGroupLayouts: [simLayout]}),
        compute: {module: partMod, entryPoint: "sim"},
    });
    const partPipe = device.createRenderPipeline({
        layout: device.createPipelineLayout({bindGroupLayouts: [drawLayout]}),
        vertex: {module: partMod, entryPoint: "pvs"},
        fragment: {module: partMod, entryPoint: "pfs", targets: [{format, blend}]},
        primitive: {topology: "triangle-list"},
    });

    const ubuf = device.createBuffer({size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    const pbuf = device.createBuffer({
        size: PARTICLES * 32,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });

    const {GPUTextureUsage} = globalThis as any;
    const atlasCanvas = await buildAtlas();
    const atlasTex = device.createTexture({
        size: [atlasCanvas.width, atlasCanvas.height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture(
        {source: atlasCanvas}, {texture: atlasTex}, [atlasCanvas.width, atlasCanvas.height]);
    const sampler = device.createSampler({magFilter: "linear", minFilter: "linear"});

    const simBG = device.createBindGroup({
        layout: simLayout,
        entries: [{binding: 0, resource: {buffer: ubuf}}, {binding: 1, resource: {buffer: pbuf}}],
    });
    const partBG = device.createBindGroup({
        layout: drawLayout,
        entries: [{binding: 0, resource: {buffer: ubuf}}, {binding: 2, resource: {buffer: pbuf}}],
    });

    device.lost.then(() => { gpu = null; gpuInit = null; });

    return {
        device, ctx, format, tilePipe, simPipe, partPipe, ubuf, pbuf,
        atlasView: atlasTex.createView(), sampler, simBG, partBG,
    };
}

function ensureGpu(): Promise<Gpu | null> {
    if (!gpuInit) {
        gpuInit = initGpu().then(g => (gpu = g)).catch(err => {
            console.warn("[page-wipe] WebGPU unavailable:", err);
            return null;
        });
    }
    return gpuInit;
}

function waitFor(eventName: string, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const t = setTimeout(() => resolve(false), timeoutMs);
        document.addEventListener(eventName, () => { clearTimeout(t); resolve(true); }, {once: true});
    });
}

async function play(link: HTMLAnchorElement, clientX: number, clientY: number) {
    const g = gpu;
    const canvas = canvasEl();
    if (!g || !canvas) { location.href = link.href; return; }
    busy = true;
    const href = link.href;
    fetch(href).catch(() => {});   // warm the cache while the wave runs

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.style.display = "block";
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    const W = canvas.width, H = canvas.height;
    const cell = {x: Math.round(CELL_CSS.x * dpr), y: Math.round(CELL_CSS.y * dpr)};
    const cols = Math.ceil(W / cell.x), rows = Math.ceil(H / cell.y);
    const ox = clientX * dpr, oy = clientY * dpr;
    const maxR = Math.max(
        Math.hypot(ox, oy), Math.hypot(W - ox, oy), Math.hypot(ox, H - oy), Math.hypot(W - ox, H - oy));

    const label = (link.dataset.wipe || link.textContent || "")
        .replace(/[^a-z0-9 ]/gi, "").trim().toUpperCase() || "GO";
    const {GPUTextureUsage} = globalThis as any;
    const wordCanvas = buildWordMask(label, cols, rows);
    const wordTex = g.device.createTexture({
        size: [cols, rows],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    g.device.queue.copyExternalImageToTexture({source: wordCanvas}, {texture: wordTex}, [cols, rows]);
    const tileBG = g.device.createBindGroup({
        layout: g.tilePipe.getBindGroupLayout(0),
        entries: [
            {binding: 0, resource: {buffer: g.ubuf}},
            {binding: 1, resource: g.atlasView},
            {binding: 2, resource: g.sampler},
            {binding: 3, resource: wordTex.createView()},
        ],
    });

    const seed = Math.random() * 6.28;
    let phase = 0;
    let t0 = performance.now();
    let last = t0;
    let running = true;
    const uni = new Float32Array(16);
    const zeros = new Uint8Array(PARTICLES * 32);
    g.device.queue.writeBuffer(g.pbuf, 0, zeros);

    const frame = (now: number) => {
        if (!running) return;
        const dt = Math.min((now - last) / 1000, 1 / 30);
        last = now;
        uni.set([W, H, ox, oy, cell.x, cell.y, cols, rows,
            (now - t0) / 1000, phase, COVER_DUR, dt, dpr, maxR, seed, 1]);
        g.device.queue.writeBuffer(g.ubuf, 0, uni);

        const enc = g.device.createCommandEncoder();
        const cp = enc.beginComputePass();
        cp.setPipeline(g.simPipe);
        cp.setBindGroup(0, g.simBG);
        cp.dispatchWorkgroups(Math.ceil(PARTICLES / 64));
        cp.end();

        const rp = enc.beginRenderPass({
            colorAttachments: [{
                view: g.ctx.getCurrentTexture().createView(),
                clearValue: {r: 0, g: 0, b: 0, a: 0},
                loadOp: "clear",
                storeOp: "store",
            }],
        });
        rp.setPipeline(g.tilePipe);
        rp.setBindGroup(0, tileBG);
        rp.draw(3);
        rp.setPipeline(g.partPipe);
        rp.setBindGroup(0, g.partBG);
        rp.draw(6, PARTICLES);
        rp.end();
        g.device.queue.submit([enc.finish()]);
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    try {
        await sleep((COVER_DUR + HOLD_DUR) * 1000);

        const loaded = waitFor("astro:page-load", 10000);
        // The overlay already hides the page, so skip the browser's view
        // transition: its animated page snapshot paints above our canvas
        // (Astro's body "slide"), which flashes the new page mid-wipe.
        document.addEventListener("astro:before-swap", (e: any) => {
            const vt = e.viewTransition;
            vt?.ready?.catch(() => {});      // skipping rejects these; that's expected
            vt?.finished?.catch(() => {});
            vt?.skipTransition();
        }, {once: true});
        await navigate(href);
        if (!(await loaded)) throw new Error("navigation timed out");

        phase = 1;
        t0 = last = performance.now();
        g.device.queue.writeBuffer(g.pbuf, 0, zeros);
        await sleep(REVEAL_DUR * 1000);
    } catch (err) {
        console.warn("[page-wipe]", err);
        if (location.href !== href) location.href = href;
    } finally {
        running = false;
        canvas.style.display = "none";
        wordTex.destroy();
        busy = false;
    }
}

export function setupPageWipe() {
    if (!(navigator as any).gpu) return;

    // warm up as soon as the page is idle so the first click is instant
    const idle = (window as any).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 200));
    idle(() => ensureGpu());

    // capture phase so we run before Astro's ClientRouter link handler
    window.addEventListener("click", (ev) => {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        const link = (ev.target as Element | null)?.closest?.("a[data-wipe]") as HTMLAnchorElement | null;
        if (!link) return;
        if (busy) { ev.preventDefault(); ev.stopPropagation(); return; }
        if (!gpu) return;   // not ready (or unsupported): plain navigation

        ev.preventDefault();
        ev.stopPropagation();
        let x = ev.clientX, y = ev.clientY;
        if (x === 0 && y === 0) {   // keyboard activation: start from the link itself
            const r = link.getBoundingClientRect();
            x = r.left + r.width / 2;
            y = r.top + r.height / 2;
        }
        play(link, x, y);
    }, {capture: true});
}
