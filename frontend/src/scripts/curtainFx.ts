// WebGPU light layer for the curtain transition (#curtain-fx, see Curtain.astro).
//
// - Light under the hem: warm stage light spills out from under the curtain's
//   edge, from the click until the curtain is well clear. The hem position
//   comes from the same motion definition that drives the CSS (curtainHem.ts).
// - Eyes adjusting: the revealed photo's highlights bloom, then settle.
// - Haze: slow wisps that only show where the photo's own light would catch
//   them, thinning out over a few seconds.
//
// The last two need the hero's pixels, read from a same-origin copy
// (`data-curtain-fx` on the link). If it can't be read they're skipped and the
// spill uses a plain warm tint.

import {sharedDevice} from "./wipe/core";
import {FLY_DUR, FLY_IN_DUR, SWAGS, SETTLE_ORIGIN, flyOffset, hemKeys, settleScale} from "./curtainHem";

const STAGE_FX_DUR = 6;   // s after the curtain starts moving
const MAX_DPR = 1.5;      // it's soft light; full 2x density isn't worth the fill

const log = (...a: unknown[]) => { if (import.meta.env.DEV) console.info("[curtain-fx]", ...a); };

const SHADER = /* wgsl */ `
struct U {
  resX: f32, resY: f32, dpr: f32, time: f32,
  glow: f32, flyPct: f32, hemF: f32, swags: f32,
  a0: f32, ph0: f32, a1: f32, ph1: f32,
  bloom: f32, haze: f32, aspect: f32, hasPhoto: f32,
  settle: f32, originX: f32, originY: f32, fade: f32,
  base0: f32, base1: f32, pad0: f32, pad1: f32,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var hi: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

const TAU = 6.2831853;

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn hash2(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}
fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let w = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2(i), hash2(i + vec2f(1.0, 0.0)), w.x),
             mix(hash2(i + vec2f(0.0, 1.0)), hash2(i + vec2f(1.0, 1.0)), w.x), w.y);
}
fn fbm(p: vec2f) -> f32 {
  var a = 0.5;
  var s = 0.0;
  var q = p;
  for (var i = 0; i < 4; i++) {
    s += a * vnoise(q);
    q = q * 2.02 + vec2f(11.7, 5.3);
    a *= 0.5;
  }
  return s;
}

// hem edge in device px at horizontal fraction x (mirrors the CSS clip-path)
fn hemY(x: f32) -> f32 {
  let l0 = u.a0 * (1.0 - cos(TAU * u.swags * x + u.ph0)) * 0.5;
  let l1 = u.a1 * (1.0 - cos(TAU * u.swags * x + u.ph1)) * 0.5;
  return u.resY * (1.0 + u.flyPct / 100.0 - mix(l0 + u.base0, l1 + u.base1, u.hemF) / 100.0);
}

// viewport px -> photo uv, matching object-fit: cover and the settle push-in
fn photoUV(p: vec2f) -> vec2f {
  let o = vec2f(u.originX, u.originY);
  var q = o + (p / vec2f(u.resX, u.resY) - o) / u.settle;
  let va = u.resX / u.resY;
  if (va > u.aspect) { q.y = (q.y - 0.5) * u.aspect / va + 0.5; }
  else { q.x = (q.x - 0.5) * va / u.aspect + 0.5; }
  return q;
}
fn lightAt(uv: vec2f, lod: f32) -> vec3f {
  return textureSampleLevel(hi, samp, uv, lod).rgb;
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = pos.xy;
  let hy = hemY(p.x / u.resX);
  let d = (p.y - hy) / u.dpr;            // CSS px, positive below the hem
  let stage = smoothstep(-1.0, 1.0, d);  // 1 where the stage is uncovered
  var col = vec3f(0.0);

  // light spilling from under the hem, tinted by the stage light behind it
  if (u.glow > 0.0) {
    // warm by default; brighter where the stage behind is lit
    var tint = vec3f(1.0, 0.76, 0.48);
    if (u.hasPhoto > 0.5) {
      let behind = lightAt(photoUV(vec2f(p.x, hy + 50.0 * u.dpr)), 4.5);
      tint *= 0.85 + 2.0 * dot(behind, vec3f(0.3, 0.55, 0.15));
    }
    let a = abs(d);
    let seam = exp(-a / 2.5) * 0.9;                              // light leaking right at the edge
    let fabric = exp(min(d, 0.0) / 45.0) * (1.0 - stage) * 0.4;  // bleeding up the curtain's bottom
    let floor = (exp(-max(d, 0.0) / 90.0) * 0.5 + exp(-max(d, 0.0) / 12.0) * 0.5) * stage;  // onto the stage
    col += tint * u.glow * (seam + fabric + floor);
  }

  // on the uncovered photo: bloom that settles, and haze in its light
  if (u.hasPhoto > 0.5 && stage > 0.0 && (u.bloom > 0.001 || u.haze > 0.001)) {
    let uv = photoUV(p);
    if (u.bloom > 0.001) {
      let bloom = lightAt(uv, 1.5) * 0.5 + lightAt(uv, 3.0) * 0.8;
      col += bloom * u.bloom * stage;
    }
    if (u.haze > 0.001) {   // the noise is the expensive part: skip it when there's no haze
      let L = lightAt(uv, 5.0) * 1.2 + lightAt(uv, 3.5) * 0.4;
      let n = fbm(p / (u.dpr * 240.0) + vec2f(u.time * 0.035, -u.time * 0.05)) * 0.65
            + fbm(p / (u.dpr * 95.0) - vec2f(u.time * 0.06, u.time * 0.015)) * 0.45;
      let wisp = smoothstep(0.38, 0.9, n);
      col += L * wisp * u.haze * stage * 1.8;
    }
  }

  // Valid premultiplied output (rgb <= alpha); the canvas is composited with
  // mix-blend-mode: plus-lighter, which adds it to the page. Writing rgb with
  // alpha 0 instead only works on some compositors (not Metal on macOS).
  let c = clamp(col * u.fade, vec3f(0.0), vec3f(1.0));
  return vec4f(c, max(c.r, max(c.g, c.b)));
}
`;

const PREP = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

struct VO { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VO {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var o: VO;
  o.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  o.uv = vec2f(p.x, 1.0 - p.y);
  return o;
}

// keep only the bright parts of the photo (its lights), in their own colour
@fragment
fn extract(i: VO) -> @location(0) vec4f {
  let c = textureSampleLevel(src, samp, i.uv, 0.0).rgb;
  let lum = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  return vec4f(c * smoothstep(0.5, 0.92, lum), 1.0);
}

// one step down the mip chain
@fragment
fn down(i: VO) -> @location(0) vec4f {
  return textureSampleLevel(src, samp, i.uv, 0.0);
}
`;

// ----------------------------------------------------------------------------

type Gpu = { device: any; ctx: any; pipe: any; prep: { extract: any; down: any }; ubuf: any; sampler: any; blank: any };

let gpu: Promise<Gpu | null> | null = null;
const photos = new Map<string, Promise<{ view: any; aspect: number } | null>>();

let running = false;
let raf = 0;
let clickT = 0;
let flyT: number | null = null;
let settleT: number | null = null;
let heroAt: number | null = null;   // when the page's real hero image is showing (not its blurred placeholder)
const BLUR_FADE_MS = 500;           // HeroImg's placeholder blur fades out over this once the image decodes
let bind: any = null;
let photo: { view: any; aspect: number } | null = null;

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
        const {GPUBufferUsage, GPUTextureUsage} = globalThis as any;

        const mod = device.createShaderModule({code: SHADER});
        const prepMod = device.createShaderModule({code: PREP});
        if (import.meta.env.DEV) {
            for (const [n, m] of [["curtain-fx", mod], ["curtain-fx/prep", prepMod]] as const) {
                m.getCompilationInfo().then((info: any) => info.messages.forEach((x: any) =>
                    console.warn(`[curtain-fx] ${n}:${x.lineNum}:${x.linePos} ${x.type}: ${x.message}`)));
            }
        }
        const additive = {
            color: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
            alpha: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
        };
        const pipe = await device.createRenderPipelineAsync({
            layout: "auto",
            vertex: {module: mod, entryPoint: "vs"},
            fragment: {module: mod, entryPoint: "fs", targets: [{format, blend: additive}]},
            primitive: {topology: "triangle-list"},
        });
        const prepPipe = (entryPoint: string) => device.createRenderPipelineAsync({
            layout: "auto",
            vertex: {module: prepMod, entryPoint: "vs"},
            fragment: {module: prepMod, entryPoint, targets: [{format: "rgba8unorm"}]},
            primitive: {topology: "triangle-list"},
        });
        const ubuf = device.createBuffer({size: 24 * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
        const sampler = device.createSampler({magFilter: "linear", minFilter: "linear", mipmapFilter: "linear"});
        const blank = device.createTexture({size: [1, 1], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING});
        device.lost.then((info: any) => { log("device lost:", info?.message); gpu = null; photos.clear(); });
        if (import.meta.env.DEV) {
            device.addEventListener?.("uncapturederror", (e: any) => console.warn("[curtain-fx] GPU error:", e.error?.message));
        }
        return {device, ctx, pipe, prep: {extract: await prepPipe("extract"), down: await prepPipe("down")}, ubuf, sampler, blank};
    })().catch((err) => { console.warn("[curtain-fx] WebGPU unavailable:", err); return null; });
    return gpu;
}

/** Fetch the hero and build a mip chain of its highlights. */
function loadPhoto(url: string) {
    let p = photos.get(url);
    if (!p) {
        p = (async () => {
            const g = await initGpu();
            if (!g) return null;
            const res = await fetch(url, {mode: "cors", credentials: "omit"});
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const bmp = await createImageBitmap(await res.blob());
            const {GPUTextureUsage} = globalThis as any;
            const {device} = g;

            const src = device.createTexture({
                size: [bmp.width, bmp.height], format: "rgba8unorm",
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            device.queue.copyExternalImageToTexture({source: bmp}, {texture: src}, [bmp.width, bmp.height]);

            const w = 512, h = Math.max(1, Math.round(512 * bmp.height / bmp.width));
            const levels = Math.floor(Math.log2(Math.max(w, h))) + 1;
            const hiTex = device.createTexture({
                size: [w, h], format: "rgba8unorm", mipLevelCount: levels,
                usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const enc = device.createCommandEncoder();
            for (let lvl = 0; lvl < levels; lvl++) {
                const pipe = lvl === 0 ? g.prep.extract : g.prep.down;
                const from = lvl === 0 ? src.createView() : hiTex.createView({baseMipLevel: lvl - 1, mipLevelCount: 1});
                const bg = device.createBindGroup({
                    layout: pipe.getBindGroupLayout(0),
                    entries: [{binding: 0, resource: from}, {binding: 1, resource: g.sampler}],
                });
                const rp = enc.beginRenderPass({colorAttachments: [{
                    view: hiTex.createView({baseMipLevel: lvl, mipLevelCount: 1}),
                    loadOp: "clear", storeOp: "store", clearValue: {r: 0, g: 0, b: 0, a: 1},
                }]});
                rp.setPipeline(pipe);
                rp.setBindGroup(0, bg);
                rp.draw(3);
                rp.end();
            }
            device.queue.submit([enc.finish()]);
            src.destroy();
            bmp.close();
            return {view: hiTex.createView(), aspect: w / h};
        })().catch((err) => {
            console.info("[curtain-fx] hero not readable; bloom and haze skipped.", err?.message ?? err);
            return null;
        });
        photos.set(url, p);
    }
    return p;
}

/** Hover/focus on a curtain link: get the GPU and the photo ready. */
export function warmFx(link: HTMLAnchorElement) {
    initGpu();
    if (link.dataset.curtainFx) loadPhoto(link.dataset.curtainFx);
}

/** Click: start the light layer (the spill under the hem begins now).
 *  reverse: the curtain is coming in, so play its flight backwards. */
export async function startFx(link: HTMLAnchorElement, reverse = false) {
    stopFx();
    clickT = performance.now();
    flyT = settleT = heroAt = null;
    running = true;
    const g = await initGpu();
    const c = canvas();
    log("start", {webgpu: !!g, canvas: !!c, still: running});
    if (!g || !c || !running) return;
    photo = !reverse && link.dataset.curtainFx ? await Promise.race([
        loadPhoto(link.dataset.curtainFx),
        new Promise<null>((r) => setTimeout(() => r(null), 250)),   // don't hold the spill for it
    ]) : null;
    if (!running) return;
    const rebind = (view: any) => g.device.createBindGroup({
        layout: g.pipe.getBindGroupLayout(0),
        entries: [{binding: 0, resource: {buffer: g.ubuf}}, {binding: 1, resource: view}, {binding: 2, resource: g.sampler}],
    });
    log("photo", photo ? "ready" : "not ready yet", link.dataset.curtainFx);
    bind = rebind(photo?.view ?? g.blank.createView());
    if (!reverse && !photo && link.dataset.curtainFx) {
        // arrived late: switch it in for the reveal
        loadPhoto(link.dataset.curtainFx).then((ph) => { if (ph && running) { photo = ph; bind = rebind(ph.view); } });
    }

    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    c.style.display = "block";
    const size = () => {
        c.width = Math.floor(window.innerWidth * dpr);
        c.height = Math.floor(window.innerHeight * dpr);
    };
    size();
    const uni = new Float32Array(24);

    const frame = (nowMs: number) => {
        if (!running) return;
        const now = nowMs;
        if (c.width !== Math.floor(window.innerWidth * dpr)) size();

        const dur = reverse ? FLY_IN_DUR : FLY_DUR;
        const t = flyT === null ? 0 : (now - flyT) / 1000 / dur;
        // curtain in: same motion backwards; it waits off the top until it starts
        const p = reverse ? (flyT === null ? 1 : 1 - Math.min(t, 1)) : t;
        const stageAge = reverse || flyT === null ? -1 : (now - flyT) / 1000;
        // bloom and haze light the photo, so they wait for the real image: on a
        // slow load they'd otherwise glow over the blurred placeholder
        const photoAge = stageAge < 0 || heroAt === null ? -1 : (now - Math.max(flyT!, heroAt)) / 1000;
        const clickAge = (now - clickT) / 1000;
        const landed = reverse && flyT !== null ? (now - flyT) / 1000 - dur : -1;
        const {a, b, f} = hemKeys(p);

        // the seam rides the hem up the screen, fading as it nears the top;
        // coming in, it brightens as the hem descends and dies once it lands
        const glow = reverse
            ? (flyT === null ? 0 : smooth(0.05, 0.4, t)) * (1 - smooth(0, 0.6, landed))
            : smooth(0, 0.3, clickAge) * (1 - smooth(0.6, 0.95, p));
        const bloom = photoAge < 0 ? 0 : 1 - smooth(0, 1.8, photoAge);
        const haze = photoAge < 0 ? 0 : 0.8 * smooth(0.2, 1.0, photoAge) * (1 - smooth(2.8, STAGE_FX_DUR, photoAge));
        const settle = settleT === null ? settleScale(0) : settleScale((now - settleT) / 1000);
        const fade = 1 - smooth(0, window.innerHeight * 0.4, window.scrollY);

        uni.set([
            c.width, c.height, dpr, now / 1000,
            glow, flyOffset(p), f, SWAGS,
            a.amp, a.phase, b.amp, b.phase,
            bloom, haze, photo?.aspect ?? 1, photo ? 1 : 0,
            settle, SETTLE_ORIGIN[0], SETTLE_ORIGIN[1], fade,
            a.base, b.base, 0, 0,
        ]);
        g.device.queue.writeBuffer(g.ubuf, 0, uni);
        const enc = g.device.createCommandEncoder();
        const rp = enc.beginRenderPass({colorAttachments: [{
            view: g.ctx.getCurrentTexture().createView(),
            loadOp: "clear", storeOp: "store", clearValue: {r: 0, g: 0, b: 0, a: 0},
        }]});
        rp.setPipeline(g.pipe);
        rp.setBindGroup(0, bind);
        rp.draw(3);
        rp.end();
        g.device.queue.submit([enc.finish()]);

        // once the curtain is gone, stop as soon as nothing is visible (faded,
        // or scrolled away) rather than running the full haze time
        const flown = flyT !== null && (reverse ? landed > 0 : t >= 1);
        const waitingForHero = !reverse && !!photo && (heroAt === null || now < heroAt);
        const invisible = !waitingForHero && fade * Math.max(glow, bloom, haze) < 0.003;
        const done = (reverse ? landed > 0.7 : (photo && heroAt !== null ? photoAge > STAGE_FX_DUR : stageAge > FLY_DUR + 8))   // everything has faded
            || (flown && invisible)
            || (flyT === null && clickAge > 6);                                               // the transition never started
        if (done) { log("done", {curtainMoved: flyT !== null, photo: !!photo}); stopFx(); return; }
        raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
}

/** The view transition's animations have started: the curtain is moving. */
export function curtainMoving() {
    log("curtain moving", {running});
    if (running) flyT = performance.now();
}

/** The new page is in and its hero has started settling. */
export function stageSettling(stage?: HTMLElement | null) {
    if (!running) return;
    settleT = performance.now();
    // note when the real hero is on screen (decoded, placeholder blur faded)
    const img = stage?.querySelector("img");
    if (!img) { heroAt = performance.now(); return; }
    const shown = () => { if (running) heroAt = performance.now() + BLUR_FADE_MS; };
    if (img.complete && img.naturalWidth) shown();
    else img.decode().then(shown, shown);
}

export function stopFx() {
    running = false;
    cancelAnimationFrame(raf);
    const c = canvas();
    if (!c) return;
    c.style.display = "none";
    c.width = c.height = 1;   // release the full-screen backing store
}
