// The curtain's motion, defined once and used twice: to generate the CSS
// keyframes that move and shape the outgoing page (Curtain.astro, at build
// time), and by the WebGPU layer (curtainFx.ts) to know exactly where the
// hem is on any frame, so the light spilling from under it tracks the edge.

export const FLY_DUR = 2.3;          // s
export const FLY_IN_DUR = FLY_DUR;   // s, curtain in (the trip back); kept as a
                                     // separate knob, currently the same as the way out
const SAG_AT = 0.11;                 // fraction of FLY_DUR spent taking the weight
const SAG = 0.6;                     // % of height it drops first
const OUT = -58;                     // % of height the sheet itself rises: with the
                                     // hem's climb, the edge clears the top right at the end
const CONSUME = 45;                  // % of height the hem eats up into the sheet
                                     // on the way (the rest leaves with the lift)
const EASE_SAG: Bez = [0.3, 0, 0.6, 1];
const EASE_LIFT: Bez = [0.55, 0, 0.2, 1];

// The hem: shallow swags across the width whose depth and phase change as the
// curtain moves (it billows as it accelerates, then flattens), riding on a
// baseline that climbs up through the sheet, consuming it from the bottom.
export const SWAGS = 5;
const HEM_POINTS = 41;
const HEM_FRAMES = 18;   // dense enough that linear steps between them read as the eased climb
const WAVE: { at: number; amp: number; phase: number }[] = [
    {at: 0, amp: 0.25, phase: 0},
    {at: 0.11, amp: 0.5, phase: 0.3},
    {at: 0.35, amp: 1.6, phase: 1.4},
    {at: 0.6, amp: 1.2, phase: 2.6},
    {at: 1, amp: 0.7, phase: 3.4},
];

type Bez = [number, number, number, number];
type HemKey = { at: number; amp: number; phase: number; base: number };

/** CSS cubic-bezier timing function. */
function bezier([x1, y1, x2, y2]: Bez, x: number): number {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    let t = x;
    for (let i = 0; i < 8; i++) {   // Newton on x(t) = x
        const xt = ((ax * t + bx) * t + cx) * t - x;
        const d = (3 * ax * t + 2 * bx) * t + cx;
        if (Math.abs(xt) < 1e-6 || Math.abs(d) < 1e-6) break;
        t -= xt / d;
    }
    t = Math.min(Math.max(t, 0), 1);
    return ((ay * t + by) * t + cy) * t;
}

// The stage (destination hero image) settles from a slow push-in.
export const SETTLE_DUR = 3.0;       // s
const SETTLE_FROM = 1.06;            // scale
const SETTLE_DIM = 0.82;             // brightness
const EASE_SETTLE: Bez = [0.2, 0.55, 0.15, 1];
export const SETTLE_ORIGIN = [0.5, 0.4];   // transform-origin, fraction of the frame

/** Scale of the stage image at t seconds after it starts settling. */
export function settleScale(t: number): number {
    const k = bezier(EASE_SETTLE, Math.min(Math.max(t / SETTLE_DUR, 0), 1));
    return SETTLE_FROM + (1 - SETTLE_FROM) * k;
}

/** Vertical offset of the curtain, % of its height, at progress p (0..1). */
export function flyOffset(p: number): number {
    if (p <= 0) return 0;
    if (p >= 1) return OUT;
    if (p < SAG_AT) return SAG * bezier(EASE_SAG, p / SAG_AT);
    return SAG + (OUT - SAG) * bezier(EASE_LIFT, (p - SAG_AT) / (1 - SAG_AT));
}

/** How far the hem has climbed into the sheet, % of height, at progress p. */
function consumed(p: number): number {
    if (p <= SAG_AT) return 0;
    return CONSUME * bezier(EASE_LIFT, Math.min((p - SAG_AT) / (1 - SAG_AT), 1));
}

function waveAt(p: number) {
    let i = 0;
    while (i < WAVE.length - 2 && p > WAVE[i + 1].at) i++;
    const a = WAVE[i], b = WAVE[i + 1];
    const f = (p - a.at) / (b.at - a.at);
    return {amp: a.amp + (b.amp - a.amp) * f, phase: a.phase + (b.phase - a.phase) * f};
}

/** Hem keyframes. CSS interpolates linearly between them (curtain-hem is
 *  `linear`), and hemKeys() does the same, so the GPU layer matches exactly. */
export const HEM_KEYS: HemKey[] = Array.from({length: HEM_FRAMES}, (_, i) => {
    const at = i / (HEM_FRAMES - 1);
    return {at, ...waveAt(at), base: consumed(at)};
});

/** The two hem keyframes around progress p and the mix between them. */
export function hemKeys(p: number) {
    const c = Math.min(Math.max(p, 0), 1);
    let i = 0;
    while (i < HEM_KEYS.length - 2 && c > HEM_KEYS[i + 1].at) i++;
    const a = HEM_KEYS[i], b = HEM_KEYS[i + 1];
    return {a, b, f: (c - a.at) / (b.at - a.at)};
}

/** Hem lift above the bottom edge, % of height, at x (0..1) for one key. */
export const hemLift = (amp: number, phase: number, x: number) =>
    (amp * (1 - Math.cos(2 * Math.PI * SWAGS * x + phase))) / 2;

const r = (n: number) => +n.toFixed(3);

/** CSS (keyframes + the rules that use them) for the curtain, its hem and the
 *  stage; emitted by Curtain.astro so the timings live only here. */
export function curtainCss(): string {
    const fly = `@keyframes curtain-fly-out {
  0% { transform: translateY(0); animation-timing-function: cubic-bezier(${EASE_SAG}); }
  ${SAG_AT * 100}% { transform: translateY(${SAG}%); animation-timing-function: cubic-bezier(${EASE_LIFT}); }
  100% { transform: translateY(${OUT}%); }
}`;
    const frames = HEM_KEYS.map(({at, amp, phase, base}) => {
        const pts = ["0% -10%", "100% -10%"];
        for (let i = HEM_POINTS - 1; i >= 0; i--) {
            const x = i / (HEM_POINTS - 1);
            pts.push(`${r(x * 100)}% ${r(100 - base - hemLift(amp, phase, x))}%`);
        }
        return `  ${r(at * 100)}% { clip-path: polygon(${pts.join(", ")}); }`;
    }).join("\n");
    const settle = `@keyframes curtain-stage-settle {
  from { transform: scale(${SETTLE_FROM}); filter: brightness(${SETTLE_DIM}); }
  to { transform: scale(1); filter: brightness(1); }
}`;
    const rules = `:root.curtain-out::view-transition-old(root) {
  animation: curtain-fly-out ${FLY_DUR}s both, curtain-hem ${FLY_DUR}s linear both !important;
}
.curtain-settle > img {
  transform-origin: ${SETTLE_ORIGIN[0] * 100}% ${SETTLE_ORIGIN[1] * 100}%;
  animation: curtain-stage-settle ${SETTLE_DUR}s cubic-bezier(${EASE_SETTLE}) both !important;
}
/* curtain in: the same flight played backwards (timing functions mirror
   too), so its sag becomes a small settle as it lands */
:root.curtain-in::view-transition-new(root) {
  animation: curtain-fly-out ${FLY_IN_DUR}s both reverse, curtain-hem ${FLY_IN_DUR}s linear both reverse !important;
}
:root.curtain-in::view-transition-old(root) {
  animation: curtain-stage-dim ${FLY_IN_DUR}s ease-in both !important;
}
@keyframes curtain-stage-dim { to { filter: brightness(0.55); } }`;
    return `${fly}\n@keyframes curtain-hem {\n${frames}\n}\n${settle}\n${rules}`;
}
