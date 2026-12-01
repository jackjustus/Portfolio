// WebGPU "digital rain" behind the eng page (#matrix-rain, MatrixRain.astro).
//
// It is drawn in the compile transition's language (same VGA glyph atlas,
// text grid and colours), and its first streams *are* that transition's: the
// shader uses the same stream maths (RAIN_WGSL) and glyph lookup, timed from
// the moment the transition started draining (core's lastReveal()). So when
// the overlay lifts, the falling streams simply carry on behind the page, and
// the ambient rain fades in underneath them.

import {lastReveal, sharedDevice} from "./wipe/core";
import {GLYPH_WGSL, RAIN_WGSL, buildAtlas, rainCellCss} from "./wipe/compile";

const MAX_FPS = 30;        // ambient rain moves a cell at a time; more frames buy nothing
const MAX_DPR = 1.5;       // faint background glyphs: full 2x isn't worth the fill
const CONTINUE_FOR = 4;    // s after a transition's reveal that its streams can still be on screen
// Kept faint so the page's text stays easy to read over it.
const HEAD_ALPHA = 0.18;
const TRAIL_ALPHA = 0.1;

const SHADER = /* wgsl */ `
struct U {
  resX: f32, resY: f32, cellX: f32, cellY: f32,
  time: f32,   // s, ambient clock
  since: f32,  // s since the compile transition began draining; < 0 if none
  gain: f32,   // ambient rain level (fades in after a transition)
  pad: f32,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var atlas: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

${RAIN_WGSL}
${GLYPH_WGSL}

const GREEN = vec3f(0.722, 0.733, 0.149);   // #b8bb26
const CREAM = vec3f(0.922, 0.859, 0.698);   // #ebdbb2
const HEAD_ALPHA = ${HEAD_ALPHA};
const TRAIL_ALPHA = ${TRAIL_ALPHA};

// The continued streams start at the overlay's brightness (so nothing pops
// when it lifts at 1.45s), then settle to the ambient level.
fn settleLevel() -> f32 {
  return mix(1.0, TRAIL_ALPHA / 0.9, smoothstep(1.45, 2.0, u.since));
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn over(top: vec4f, under: vec4f) -> vec4f { return top + under * (1.0 - top.a); }

// The transition's drain streams, continued: identical head, trail and glyphs.
fn continuation(id: vec2u, local: vec2f, center: vec2f) -> vec4f {
  if (u.since < 0.0) { return vec4f(0.0); }
  let behind = rainHeadAt(id.x, u.since, u.resY) - center.y;
  if (behind < 0.0) { return vec4f(0.0); }
  let hc = h2(id.x * 3u + 1u, id.y * 5u + 7u);
  let g = glyph(id, local, u32(u.since * mix(6.0, 14.0, hc)));
  if (behind < u.cellY) {
    let a = g * settleLevel();
    return vec4f(mix(CREAM, vec3f(1.0), g) * a, a);     // leading glyph
  }
  let k = behind / rainTrailAt(id.x, u.cellY);
  let a = g * pow(max(1.0 - k, 0.0), 1.6) * 0.9 * settleLevel();
  return vec4f(GREEN * a, a);
}

// Ambient rain: endless streams of varied speed and length per column.
fn ambient(id: vec2u, local: vec2f, seed: u32) -> vec4f {
  let rows = ceil(u.resY / u.cellY);
  let speed = mix(5.0, 16.0, h1(id.x * 17u + seed));          // rows / second
  let len = mix(6.0, 28.0, h1(id.x * 31u + seed + 3u));       // trail, rows
  let cycle = rows + len + mix(0.0, rows, h1(id.x * 47u + seed + 5u));
  let head = (u.time * speed + h1(id.x * 53u + seed + 7u) * cycle) % cycle;
  let d = head - f32(id.y);
  if (d < 0.0 || d > len) { return vec4f(0.0); }
  let rate = mix(0.5, 4.0, h2(id.x + seed, id.y));
  let tick = u32(floor(u.time * rate + h2(id.x * 3u + seed, id.y * 7u) * 10.0));
  let g = glyph(id, local, tick);
  if (d < 1.0) {
    let a = g * HEAD_ALPHA;
    return vec4f(CREAM * a, a);
  }
  let b = 1.0 - d / len;
  let a = g * b * b * TRAIL_ALPHA;
  return vec4f(GREEN * a, a);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let cell = vec2f(u.cellX, u.cellY);
  let cf = floor(pos.xy / cell);
  let id = vec2u(cf);
  let local = fract(pos.xy / cell);
  let center = (cf + 0.5) * cell;
  var amb = vec4f(0.0);
  if (u.gain > 0.001) {
    amb = over(ambient(id, local, 0u), ambient(id, local, 41u)) * u.gain;
  }
  return over(continuation(id, local, center), amb);   // premultiplied
}
`;

type Res = { pipe: any; atlasView: any; sampler: any; format: string };
const resources = new WeakMap<object, Promise<Res>>();

function build(device: any, format: string): Promise<Res> {
    let r = resources.get(device);
    if (!r) {
        r = (async () => {
            const {GPUTextureUsage} = globalThis as any;
            const mod = device.createShaderModule({code: SHADER});
            if (import.meta.env.DEV) {
                mod.getCompilationInfo().then((info: any) => info.messages.forEach((m: any) =>
                    console.warn(`[matrix-rain] ${m.lineNum}:${m.linePos} ${m.type}: ${m.message}`)));
            }
            const pipe = await device.createRenderPipelineAsync({
                layout: "auto",
                vertex: {module: mod, entryPoint: "vs"},
                fragment: {module: mod, entryPoint: "fs", targets: [{format}]},
                primitive: {topology: "triangle-list"},
            });
            const atlas = await buildAtlas();
            const tex = device.createTexture({
                size: [atlas.width, atlas.height], format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            device.queue.copyExternalImageToTexture({source: atlas}, {texture: tex}, [atlas.width, atlas.height]);
            const sampler = device.createSampler({magFilter: "linear", minFilter: "linear"});
            return {pipe, atlasView: tex.createView(), sampler, format};
        })();
        resources.set(device, r);
    }
    return r;
}

const smooth = (a: number, b: number, x: number) => {
    const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
    return t * t * (3 - 2 * t);
};

/** Start the rain on `canvas`. Resolves to a stop function, or null if WebGPU
 *  isn't usable (the caller then falls back to the WebGL2 rain). */
export async function startGpuRain(canvas: HTMLCanvasElement): Promise<(() => void) | null> {
    const device = await sharedDevice();
    if (!device) return null;
    const ctx = canvas.getContext("webgpu") as any;
    if (!ctx) return null;
    const format = (navigator as any).gpu.getPreferredCanvasFormat();
    ctx.configure({device, format, alphaMode: "premultiplied"});
    const {pipe, atlasView, sampler} = await build(device, format);
    const {GPUBufferUsage} = globalThis as any;
    const ubuf = device.createBuffer({size: 8 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    const bind = device.createBindGroup({
        layout: pipe.getBindGroupLayout(0),
        entries: [{binding: 0, resource: {buffer: ubuf}}, {binding: 1, resource: atlasView}, {binding: 2, resource: sampler}],
    });

    let stopped = false;
    let raf = 0;
    let lastDraw = -Infinity;
    const uni = new Float32Array(8);
    device.lost.then(() => { stopped = true; });

    const frame = (now: number) => {
        if (stopped) return;
        raf = requestAnimationFrame(frame);

        const r = lastReveal();
        let since = r && r.style === "compile" ? (now - r.at) / 1000 : -1;
        if (since > CONTINUE_FOR) since = -1;
        // full rate while the transition's streams are falling (so they stay in
        // lockstep with the overlay's), then throttled
        if (since < 0 && now - lastDraw < 1000 / MAX_FPS - 1) return;
        lastDraw = now;

        const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
        const w = Math.max(1, Math.floor(canvas.clientWidth * dpr));
        const h = Math.max(1, Math.floor(canvas.clientHeight * dpr));
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
        const cell = rainCellCss();   // the overlay's exact grid, in CSS px

        // ambient rain comes up right behind the drain streams, so the rain
        // never thins out between the transition's streams and its own
        uni.set([w, h, cell.x * dpr, cell.y * dpr, now / 1000, since, since < 0 ? 1 : smooth(0.2, 1.3, since), 0]);
        device.queue.writeBuffer(ubuf, 0, uni);
        const enc = device.createCommandEncoder();
        const rp = enc.beginRenderPass({colorAttachments: [{
            view: ctx.getCurrentTexture().createView(),
            loadOp: "clear", storeOp: "store", clearValue: {r: 0, g: 0, b: 0, a: 0},
        }]});
        rp.setPipeline(pipe);
        rp.setBindGroup(0, bind);
        rp.draw(3);
        rp.end();
        device.queue.submit([enc.finish()]);
    };
    raf = requestAnimationFrame(frame);

    return () => {
        stopped = true;
        cancelAnimationFrame(raf);
        ubuf.destroy();
        ctx.unconfigure?.();
    };
}
