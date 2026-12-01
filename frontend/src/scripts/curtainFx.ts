// WebGPU light layer for the curtain transition (#curtain-fx, see Curtain.astro):
// warm stage light spilling out from under the curtain's hem, from the click
// until the curtain is well clear (and, coming back in, as it descends). The
// hem position comes from the same motion definition that drives the CSS
// (curtainHem.ts), so the light tracks the moving edge exactly.

import {sharedDevice} from "./wipe/core";
import {FLY_DUR, FLY_IN_DUR, SWAGS, flyOffset, hemKeys} from "./curtainHem";

const MAX_DPR = 1.5;      // it's soft light; full 2x density isn't worth the fill
const UNIFORMS = 16;

const log = (...a: unknown[]) => { if (import.meta.env.DEV) console.info("[curtain-fx]", ...a); };

const SHADER = /* wgsl */ `
struct U {
  resX: f32, resY: f32, dpr: f32, glow: f32,
  flyPct: f32, hemF: f32, swags: f32, fade: f32,
  a0: f32, ph0: f32, a1: f32, ph1: f32,
  base0: f32, base1: f32, pad0: f32, pad1: f32,
};
@group(0) @binding(0) var<uniform> u: U;

const TAU = 6.2831853;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

// hem edge in device px at horizontal fraction x (mirrors the CSS clip-path)
fn hemY(x: f32) -> f32 {
  let l0 = u.a0 * (1.0 - cos(TAU * u.swags * x + u.ph0)) * 0.5;
  let l1 = u.a1 * (1.0 - cos(TAU * u.swags * x + u.ph1)) * 0.5;
  return u.resY * (1.0 + u.flyPct / 100.0 - mix(l0 + u.base0, l1 + u.base1, u.hemF) / 100.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = pos.xy;
  let d = (p.y - hemY(p.x / u.resX)) / u.dpr;   // CSS px, positive below the hem
  let stage = smoothstep(-1.0, 1.0, d);         // 1 where the stage is uncovered
  let tint = vec3f(1.0, 0.76, 0.48);
  let seam = exp(-abs(d) / 2.5) * 0.9;                           // light leaking right at the edge
  let fabric = exp(min(d, 0.0) / 45.0) * (1.0 - stage) * 0.4;    // bleeding up the curtain's bottom
  let floor = (exp(-max(d, 0.0) / 90.0) * 0.5 + exp(-max(d, 0.0) / 12.0) * 0.5) * stage;  // onto the stage
  // Valid premultiplied output (rgb <= alpha); the canvas is composited with
  // mix-blend-mode: plus-lighter, which adds it to the page. Writing rgb with
  // alpha 0 instead only works on some compositors (not Metal on macOS).
  let c = clamp(tint * u.glow * (seam + fabric + floor) * u.fade, vec3f(0.0), vec3f(1.0));
  return vec4f(c, max(c.r, max(c.g, c.b)));
}
`;

// ----------------------------------------------------------------------------

type Gpu = { device: any; ctx: any; pipe: any; ubuf: any; bind: any };

let gpu: Promise<Gpu | null> | null = null;
let running = false;
let raf = 0;
let clickT = 0;
let flyT: number | null = null;

const smooth = (a: number, b: number, x: number) => {
    const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
    return t * t * (3 - 2 * t);
};

function canvas() {
    return document.getElementById("curtain-fx") as HTMLCanvasElement | null;
}

function initGpu(): Promise<Gpu | null> {
    gpu ??= (async () => {
        const nav = navigator as any;
        const c = canvas();
        if (!nav.gpu || !c) return null;
        const device = await sharedDevice();   // one device for every effect on the site
        if (!device) return null;
        const ctx = c.getContext("webgpu") as any;
        const format = nav.gpu.getPreferredCanvasFormat();
        ctx.configure({device, format, alphaMode: "premultiplied"});
        const {GPUBufferUsage} = globalThis as any;

        const mod = device.createShaderModule({code: SHADER});
        if (import.meta.env.DEV) {
            mod.getCompilationInfo().then((info: any) => info.messages.forEach((x: any) =>
                console.warn(`[curtain-fx] ${x.lineNum}:${x.linePos} ${x.type}: ${x.message}`)));
            device.addEventListener?.("uncapturederror", (e: any) => console.warn("[curtain-fx] GPU error:", e.error?.message));
        }
        const pipe = await device.createRenderPipelineAsync({
            layout: "auto",
            vertex: {module: mod, entryPoint: "vs"},
            fragment: {
                module: mod, entryPoint: "fs",
                targets: [{format, blend: {
                    color: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
                    alpha: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
                }}],
            },
            primitive: {topology: "triangle-list"},
        });
        const ubuf = device.createBuffer({size: UNIFORMS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
        const bind = device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [{binding: 0, resource: {buffer: ubuf}}],
        });
        device.lost.then((info: any) => { log("device lost:", info?.message); gpu = null; });
        return {device, ctx, pipe, ubuf, bind};
    })().catch((err) => { console.warn("[curtain-fx] WebGPU unavailable:", err); return null; });
    return gpu;
}

/** Hover/focus on a curtain link: get the GPU ready. */
export function warmFx() {
    initGpu();
}

/** Click: start the light layer (the spill under the hem begins now).
 *  reverse: the curtain is coming in, so play its flight backwards. */
export async function startFx(reverse = false) {
    stopFx();
    clickT = performance.now();
    flyT = null;
    running = true;
    const g = await initGpu();
    const c = canvas();
    log("start", {webgpu: !!g, canvas: !!c, still: running});
    if (!g || !c || !running) return;

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    c.style.display = "block";
    const size = () => {
        c.width = Math.floor(window.innerWidth * dpr);
        c.height = Math.floor(window.innerHeight * dpr);
    };
    size();
    const uni = new Float32Array(UNIFORMS);

    const frame = (now: number) => {
        if (!running) return;
        if (c.width !== Math.floor(window.innerWidth * dpr)) size();

        const dur = reverse ? FLY_IN_DUR : FLY_DUR;
        const t = flyT === null ? 0 : (now - flyT) / 1000 / dur;
        // curtain in: same motion backwards; it waits off the top until it starts
        const p = reverse ? (flyT === null ? 1 : 1 - Math.min(t, 1)) : t;
        const clickAge = (now - clickT) / 1000;
        const landed = reverse && flyT !== null ? (now - flyT) / 1000 - dur : -1;
        const {a, b, f} = hemKeys(p);

        // the seam rides the hem up the screen, fading as it nears the top;
        // coming in, it brightens as the hem descends and dies once it lands
        const glow = reverse
            ? (flyT === null ? 0 : smooth(0.05, 0.4, t)) * (1 - smooth(0, 0.6, landed))
            : smooth(0, 0.3, clickAge) * (1 - smooth(0.6, 0.95, p));
        const fade = 1 - smooth(0, window.innerHeight * 0.4, window.scrollY);

        uni.set([
            c.width, c.height, dpr, glow,
            flyOffset(p), f, SWAGS, fade,
            a.amp, a.phase, b.amp, b.phase,
            a.base, b.base, 0, 0,
        ]);
        g.device.queue.writeBuffer(g.ubuf, 0, uni);
        const enc = g.device.createCommandEncoder();
        const rp = enc.beginRenderPass({colorAttachments: [{
            view: g.ctx.getCurrentTexture().createView(),
            loadOp: "clear", storeOp: "store", clearValue: {r: 0, g: 0, b: 0, a: 0},
        }]});
        rp.setPipeline(g.pipe);
        rp.setBindGroup(0, g.bind);
        rp.draw(3);
        rp.end();
        g.device.queue.submit([enc.finish()]);

        const flown = flyT !== null && (reverse ? landed > 0 : t >= 1);
        const done = (flown && fade * glow < 0.003)      // the light has died away
            || (flyT === null && clickAge > 6);           // the transition never started
        if (done) { log("done", {curtainMoved: flyT !== null}); stopFx(); return; }
        raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
}

/** The view transition's animations have started: the curtain is moving. */
export function curtainMoving() {
    log("curtain moving", {running});
    if (running) flyT = performance.now();
}

export function stopFx() {
    running = false;
    cancelAnimationFrame(raf);
    const c = canvas();
    if (!c) return;
    c.style.display = "none";
    c.width = c.height = 1;   // release the full-screen backing store
}
