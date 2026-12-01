// Shared runtime for full-screen WebGPU page transitions.
//
// A link opts in with `data-wipe` (the word to show) and optionally
// `data-wipe-style` (which effect; defaults to "compile"). The overlay canvas
// (#page-wipe) is persisted across Astro ClientRouter swaps so an effect can
// keep animating while the next page is swapped in underneath it.
//
// Each effect runs three beats driven by one uniform block:
//   cover  (phase 0, time 0..coverDur)       take over the screen
//   hold   (phase 0, time coverDur..+hold)   own the screen; nav happens after
//   reveal (phase 1, time 0..revealDur)      uncover the new page

import {navigate} from "astro:transitions/client";
import {browserAnimatedLastTraverse, linkTo} from "../traverse";

/** WGSL uniform block shared by every effect (80 bytes). */
export const U_STRUCT = /* wgsl */ `
struct U {
  res: vec2f,      // canvas size, device px
  origin: vec2f,   // click point, device px (top-left origin)
  cell: vec2f,     // effect-defined (compile: text-cell size)
  grid: vec2f,     // effect-defined (compile: cols, rows)
  focus: vec2f,    // effect-defined point of interest, device px
  time: f32,       // seconds since phase start
  phase: f32,      // 0 = cover/hold, 1 = reveal
  coverDur: f32,
  dt: f32,
  dpr: f32,
  maxR: f32,       // distance from origin to farthest corner
  seed: f32,
  wordOn: f32,
  aux: vec2f,      // effect-defined
};`;
const U_FLOATS = 20;

export interface WipeParams {
    W: number;
    H: number;
    dpr: number;
    ox: number;          // click point, device px
    oy: number;
    maxR: number;
    label: string;       // word to show
    link: HTMLAnchorElement;
}

/** Per-transition resources and the values an effect wants in the uniforms
 *  (read every frame, so they may be getters). */
export interface WipeRun {
    cell?: [number, number];
    grid?: [number, number];
    /** Overrides the click point as the effect's origin (device px). */
    origin?: [number, number];
    focus?: [number, number];
    aux?: [number, number];
    /** Called at the start of cover (0) and of reveal (1), e.g. to clear particles. */
    reset(phase: 0 | 1): void;
    /** Record compute work + draw into the canvas texture. */
    encode(enc: any, view: any): void;
    destroy(): void;
}

export interface Effect {
    coverDur: number;
    holdDur: number;
    revealDur: number;
    prepare(p: WipeParams): WipeRun;
}

export type EffectFactory = (device: any, format: string, ubuf: any) => Promise<Effect>;

// -------------------------------------------------------------- helpers ----

export const gpuConst = () => globalThis as any as {
    GPUBufferUsage: any; GPUTextureUsage: any; GPUShaderStage: any;
};

export function cssFontFamily(variable: string, fallback: string): string {
    const v = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
    return v || fallback;
}

/** Log WGSL compile errors in dev; otherwise they only surface as "invalid pipeline". */
export function checkShader(name: string, mod: any) {
    if (!import.meta.env.DEV) return;
    mod.getCompilationInfo().then((info: any) => {
        for (const m of info.messages) {
            console.warn(`[page-wipe] ${name}:${m.lineNum}:${m.linePos} ${m.type}: ${m.message}`);
        }
    });
}

export function canvasTexture(device: any, source: HTMLCanvasElement) {
    const {GPUTextureUsage} = gpuConst();
    const tex = device.createTexture({
        size: [source.width, source.height],
        format: "rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    device.queue.copyExternalImageToTexture({source}, {texture: tex}, [source.width, source.height]);
    return tex;
}

/** Premultiplied "over" blending; output alpha 0 to add light. */
export const BLEND = {
    color: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
    alpha: {srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add"},
};

// -------------------------------------------------------------- runtime ----

const factories = new Map<string, EffectFactory>();
const effects = new Map<string, Promise<Effect | null>>();

let gpu: { device: any; ctx: any; format: string; ubuf: any } | null = null;
let gpuInit: Promise<typeof gpu> | null = null;
let busy = false;

function canvasEl(): HTMLCanvasElement | null {
    return document.getElementById("page-wipe") as HTMLCanvasElement | null;
}

let deviceInit: Promise<any | null> | null = null;

/** The one GPUDevice every WebGPU effect on the site shares (default power
 *  preference: asking for "high-performance" keeps a laptop's discrete GPU
 *  awake for the life of the tab). */
export function sharedDevice(): Promise<any | null> {
    deviceInit ??= (async () => {
        const nav = navigator as any;
        if (!nav.gpu) return null;
        const adapter = await nav.gpu.requestAdapter();
        if (!adapter) return null;
        const device = await adapter.requestDevice();
        device.lost.then(() => { deviceInit = null; });
        return device;
    })().catch((err) => { console.warn("[page-wipe] WebGPU unavailable:", err); return null; });
    return deviceInit;
}

async function initGpu() {
    const nav = navigator as any;
    if (!nav.gpu) return null;
    const canvas = canvasEl();
    if (!canvas) return null;
    const device = await sharedDevice();
    if (!device) return null;
    const ctx = canvas.getContext("webgpu") as any;
    if (!ctx) return null;
    const format = nav.gpu.getPreferredCanvasFormat();
    ctx.configure({device, format, alphaMode: "premultiplied"});
    const {GPUBufferUsage} = gpuConst();
    const ubuf = device.createBuffer({size: U_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    device.lost.then(() => { gpu = null; gpuInit = null; effects.clear(); ready.clear(); });
    return {device, ctx, format, ubuf};
}

function ensureGpu() {
    if (!gpuInit) {
        gpuInit = initGpu().then(g => (gpu = g)).catch(err => {
            console.warn("[page-wipe] WebGPU unavailable:", err);
            return null;
        });
    }
    return gpuInit;
}

function ensureEffect(name: string): Promise<Effect | null> {
    let p = effects.get(name);
    if (!p) {
        const factory = factories.get(name);
        p = ensureGpu().then(g => (g && factory ? factory(g.device, g.format, g.ubuf) : null))
            .catch(err => { console.warn(`[page-wipe] effect "${name}" failed:`, err); return null; });
        effects.set(name, p);
    }
    return p;
}

// effects that finished building, for a synchronous check in the click handler
const ready = new Map<string, Effect>();

function waitFor(eventName: string, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const done = () => { clearTimeout(t); resolve(true); };
        const t = setTimeout(() => { document.removeEventListener(eventName, done); resolve(false); }, timeoutMs);
        document.addEventListener(eventName, done, {once: true});
    });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function skipViewTransition(e: any) {
    const vt = e.viewTransition;
    vt?.ready?.catch(() => {});      // skipping rejects these; that's expected
    vt?.finished?.catch(() => {});
    vt?.skipTransition();
}

/** Is a WebGPU transition on screen right now? */
export const wipeBusy = () => busy;

let reveal: { at: number; style: string } | null = null;
/** When the latest transition started uncovering its destination (performance.now()
 *  ms) and which effect it was; lets the destination continue its animation. */
export const lastReveal = () => reveal;

/** A running transition, waiting to be told which navigation it belongs to. */
interface Wipe {
    /** Resolves once the screen is covered: the swap may happen from then on. */
    covered: Promise<void>;
    /** The navigation's abort signal, so an interrupted navigation uncovers. */
    attach(signal: AbortSignal): void;
}

// A transition started by a click, waiting for its navigation to begin.
let pendingWipe: Wipe | null = null;

/** Size the canvas to the viewport and present one empty frame, so a click
 *  doesn't pay for allocating the full-screen swap chain. */
function primeCanvas() {
    const g = gpu;
    const canvas = canvasEl();
    if (!g || !canvas || busy) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.floor(window.innerWidth * dpr), h = Math.floor(window.innerHeight * dpr);
    if (canvas.width === w && canvas.height === h) return;
    canvas.width = w;
    canvas.height = h;
    const enc = g.device.createCommandEncoder();
    enc.beginRenderPass({colorAttachments: [{
        view: g.ctx.getCurrentTexture().createView(),
        loadOp: "clear", storeOp: "store", clearValue: {r: 0, g: 0, b: 0, a: 0},
    }]}).end();
    g.device.queue.submit([enc.finish()]);
}

/**
 * Play an effect around a navigation to `link`. It only animates: the
 * navigation is started by whoever calls it (a click calls navigate() at
 * once; Back/Forward is already navigating), and the astro:before-preparation
 * hook makes Astro's loader wait for both the page and the cover, so the next
 * page loads while the cover plays and is swapped in underneath it.
 */
function play(effect: Effect, link: HTMLAnchorElement, clientX: number, clientY: number): Wipe {
    const g = gpu!;
    const canvas = canvasEl()!;
    busy = true;
    // the covered page can't be seen, so it mustn't take clicks or focus either
    // (a second click on a hidden link would start a competing navigation)
    const hiddenPage = [...document.body.children].filter(
        (el): el is HTMLElement => el instanceof HTMLElement && el !== canvas && !el.contains(canvas));
    for (const el of hiddenPage) el.inert = true;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.style.display = "block";
    const cw = Math.floor(window.innerWidth * dpr), ch = Math.floor(window.innerHeight * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }   // usually primed already
    const W = canvas.width, H = canvas.height;
    const ox = clientX * dpr, oy = clientY * dpr;
    const maxR = Math.max(
        Math.hypot(ox, oy), Math.hypot(W - ox, oy), Math.hypot(ox, H - oy), Math.hypot(W - ox, H - oy));
    const label = (link.dataset.wipe || link.textContent || "").replace(/[^a-z0-9 ]/gi, "").trim() || "GO";

    const run = effect.prepare({W, H, dpr, ox, oy, maxR, label, link});
    const seed = Math.random() * 6.28;
    let phase = 0;
    let t0 = performance.now();
    let last = t0;
    let running = true;
    const uni = new Float32Array(U_FLOATS);
    run.reset(0);

    const frame = (now: number) => {
        if (!running) return;
        const dt = Math.min((now - last) / 1000, 1 / 30);
        last = now;
        const o = run.origin ?? [ox, oy];
        const r = run.origin ? Math.max(
            Math.hypot(o[0], o[1]), Math.hypot(W - o[0], o[1]),
            Math.hypot(o[0], H - o[1]), Math.hypot(W - o[0], H - o[1])) : maxR;
        uni.set([
            W, H, o[0], o[1],
            ...(run.cell ?? [0, 0]), ...(run.grid ?? [0, 0]), ...(run.focus ?? [W / 2, H / 2]),
            (now - t0) / 1000, phase, effect.coverDur, dt, dpr, r, seed, 1,
            ...(run.aux ?? [0, 0]),
        ]);
        g.device.queue.writeBuffer(g.ubuf, 0, uni);
        const enc = g.device.createCommandEncoder();
        run.encode(enc, g.ctx.getCurrentTexture().createView());
        g.device.queue.submit([enc.finish()]);
        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);

    let markCovered = () => {};
    const covered = new Promise<void>((r) => (markCovered = r));
    let signal: AbortSignal | null = null;
    let interrupt = (_: boolean) => {};
    const interrupted = new Promise<boolean>((r) => (interrupt = r));
    // listen now: the new page can't load before the cover is done (the loader
    // waits for it), but the listener must be in place when it does
    const loaded = waitFor("astro:page-load", 10000 + (effect.coverDur + effect.holdDur) * 1000);

    (async () => {
        try {
            await sleep((effect.coverDur + effect.holdDur) * 1000);
            // The overlay already hides the page, so skip the browser's view
            // transition: its animated page snapshot paints above our canvas
            // (Astro's body "slide"), which flashes the new page mid-wipe.
            // Removed in `finally` so an interrupted run can't skip the next,
            // unrelated navigation's transition.
            document.addEventListener("astro:before-swap", skipViewTransition, {once: true});
            markCovered();

            // another navigation can cut in; don't sit covered until the timeout
            const ok = await Promise.race([loaded, interrupted]);
            if (!ok) throw new Error(signal?.aborted ? "navigation interrupted" : "navigation timed out");

            phase = 1;
            t0 = last = performance.now();
            reveal = {at: t0, style: link.dataset.wipeStyle || "compile"};
            run.reset(1);
            await sleep(effect.revealDur * 1000);
        } catch (err) {
            console.warn("[page-wipe]", err);
        } finally {
            markCovered();
            document.removeEventListener("astro:before-swap", skipViewTransition);
            for (const el of hiddenPage) el.inert = false;   // only matters if we never left the page
            running = false;
            canvas.style.display = "none";
            canvas.width = canvas.height = 1;              // release the full-screen backing store
            run.destroy();
            busy = false;
        }
    })();

    return {
        covered,
        attach(s) {
            signal = s;
            if (s.aborted) interrupt(false);
            else s.addEventListener("abort", () => interrupt(false), {once: true});
        },
    };
}

export function registerEffect(name: string, factory: EffectFactory) {
    factories.set(name, factory);
}

export function setupPageWipe() {
    if (!(navigator as any).gpu) {
        console.info("[page-wipe] WebGPU not available in this browser; links navigate normally");
        return;
    }

    // Build only the effects the current page's links use: at idle (so Esc and
    // Back/Forward find them ready too) and on any sign of intent. Pages
    // without such links never create a GPU device for this.
    const warm = (name: string) => {
        if (!factories.has(name) || ready.has(name)) return;
        ensureEffect(name).then(e => { if (e) ready.set(name, e); });
    };
    const styleOf = (a: HTMLAnchorElement) => a.dataset.wipeStyle || "compile";
    const idle = (window as any).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 200));
    const warmPage = () => idle(() => document.querySelectorAll<HTMLAnchorElement>("a[data-wipe]").forEach(a => warm(styleOf(a))));
    warmPage();
    document.addEventListener("astro:page-load", warmPage);
    for (const type of ["pointerover", "focusin", "touchstart"]) {
        document.addEventListener(type, (ev) => {
            const link = (ev.target as Element | null)?.closest?.("a[data-wipe]") as HTMLAnchorElement | null;
            if (!link) return;
            warm(styleOf(link));
            primeCanvas();   // a click is likely: have the full-screen canvas ready
        }, {passive: true});
    }

    // Start the transition and the navigation together; the hook below makes
    // the swap wait for the cover.
    const begin = (effect: Effect, link: HTMLAnchorElement, x: number, y: number) => {
        const wipe = play(effect, link, x, y);
        pendingWipe = wipe;
        navigate(link.href)
            .then(() => {
                // Astro never got as far as preparing (e.g. it fell back to a
                // full page load): don't sit covered waiting for a swap
                if (pendingWipe === wipe) { pendingWipe = null; wipe.attach(AbortSignal.abort()); }
            })
            .catch(() => { location.href = link.href; });
    };

    // capture phase so we run before Astro's ClientRouter link handler
    window.addEventListener("click", (ev) => {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        const link = (ev.target as Element | null)?.closest?.("a[data-wipe]") as HTMLAnchorElement | null;
        if (!link) return;
        // already transitioning (this, or a curtain): don't start a competing navigation
        const curtain = /\bcurtain-(out|in)\b/.test(document.documentElement.className);
        if (busy || curtain) { ev.preventDefault(); ev.stopPropagation(); return; }
        const name = link.dataset.wipeStyle || "compile";
        if (!factories.has(name)) {
            console.warn(`[page-wipe] no effect named "${name}"; navigating normally`);
            return;
        }

        ev.preventDefault();
        ev.stopPropagation();
        let x = ev.clientX, y = ev.clientY;
        if (x === 0 && y === 0) {   // keyboard activation: start from the link itself
            const r = link.getBoundingClientRect();
            x = r.left + r.width / 2;
            y = r.top + r.height / 2;
        }
        const effect = ready.get(name);
        if (gpu && effect && canvasEl()) { begin(effect, link, x, y); return; }

        // Still building (very fast click after load) or unavailable: give it a
        // moment, then play or fall back to a plain navigation rather than
        // leave the click hanging with no feedback.
        busy = true;
        const timeout = sleep(300).then(() => null);
        Promise.race([ensureEffect(name), timeout]).then(e => {
            busy = false;
            if (e && gpu && canvasEl()) { ready.set(name, e); begin(e, link, x, y); return; }
            console.warn(`[page-wipe] effect "${name}" ${e === null ? "unavailable or still building" : "failed"}; navigating normally`);
            navigate(link.href);
        });
    }, {capture: true});

    document.addEventListener("astro:before-preparation", (e: any) => {
        let wipe = pendingWipe;   // a click's transition, already playing
        pendingWipe = null;
        if (!wipe) {
            // Back/Forward: play whatever the link to that page would have
            // played, unless the browser already animated it (swipe gestures)
            if (e.navigationType !== "traverse" || busy || !gpu || !canvasEl() || browserAnimatedLastTraverse()) return;
            const link = linkTo(e.to, "a[data-wipe]");
            const effect = link && ready.get(link.dataset.wipeStyle || "compile");
            if (!link || !effect) return;
            const r = link.getBoundingClientRect();
            wipe = play(effect, link, r.left + r.width / 2, r.top + r.height / 2);
        }
        wipe.attach(e.signal);
        // fetch the page while the cover plays; swap once both are done
        const load = e.loader;
        const covered = wipe.covered;
        e.loader = () => Promise.all([load(), covered]).then(() => {});
    });
}
