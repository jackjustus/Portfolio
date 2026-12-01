// Drives the "curtain out" view transition (styles in components/Curtain.astro).
//
// The styles are scoped to `html.curtain-out`. Astro replaces <html>'s
// attributes with the new page's during the swap, so the class is re-applied
// right after the swap (before the browser captures the new state) and only
// removed once the transition has finished.

import {curtainMoving, stageSettling, startFx, stopFx, warmFx} from "./curtainFx";
import {browserAnimatedLastTraverse, linkTo} from "./traverse";
import {wipeBusy} from "./wipe/core";

type Mode = "curtain-out" | "curtain-in";

let inFlight = false;
/** Is a curtain transition running right now? */
export const curtainBusy = () => inFlight;
const LINKS = "a[data-curtain], a[data-curtain-in]";

function preload(link: HTMLAnchorElement) {
    const srcset = link.dataset.curtain;
    if (!srcset || link.dataset.curtainPreloaded) return;
    link.dataset.curtainPreloaded = "1";
    const img = new Image();
    img.decoding = "async";
    img.sizes = "100vw";
    img.srcset = srcset;
}

export function setupCurtain() {
    let active: Mode | null = null;
    let run = 0;           // which curtain run the class/cleanup belongs to
    let swapped = false;   // has this run's navigation reached the swap?
    const root = document.documentElement;

    const finish = (which: number) => {
        if (which !== run) return;   // a stale run (e.g. a skipped transition) mustn't end the current one
        if (active) root.classList.remove(active);
        active = null;
        inFlight = false;
    };

    const activate = (link: HTMLAnchorElement) => {
        preload(link);
        active = "curtainIn" in link.dataset ? "curtain-in" : "curtain-out";
        root.classList.add(active);
        inFlight = true;
        swapped = false;
        const mine = ++run;
        startFx(link, active === "curtain-in");
        // if the navigation never gets as far as the swap, don't leave the class on
        setTimeout(() => { if (run === mine && !swapped) { finish(mine); stopFx(); } }, 8000);
    };

    // warm the destination's hero image as soon as the link is a likely click
    for (const type of ["pointerover", "focusin", "touchstart"]) {
        document.addEventListener(type, (ev) => {
            const link = (ev.target as Element | null)?.closest?.(LINKS) as HTMLAnchorElement | null;
            if (link) { preload(link); warmFx(link); }
        }, {passive: true});
    }

    // capture phase: runs before Astro's ClientRouter starts the navigation
    window.addEventListener("click", (ev) => {
        if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
        const link = (ev.target as Element | null)?.closest?.(LINKS) as HTMLAnchorElement | null;
        if (!link) return;
        if (active || wipeBusy()) {
            // already on the way somewhere: a second click would restart the
            // curtain and race the first navigation
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }
        if (import.meta.env.DEV) console.info("[curtain] click", {viewTransitions: "startViewTransition" in document, webgpu: "gpu" in navigator});
        activate(link);
    }, {capture: true});

    document.addEventListener("astro:before-preparation", (e: any) => {
        // Back/Forward: play what the link to that page would have, unless the
        // browser already animated it (swipe gestures; Astro then skips the
        // view transition the curtain runs on anyway)
        if (!active && e.navigationType === "traverse" && !browserAnimatedLastTraverse()) {
            const link = linkTo(e.to, LINKS);
            if (link) { activate(link); return; }
        }
        if (!active) stopFx();   // any other navigation ends the light layer
    });

    document.addEventListener("astro:before-swap", (ev: any) => {
        if (!active) return;
        swapped = true;
        const mine = run;
        const vt = ev.viewTransition;
        if (vt?.finished) {
            vt.ready?.then(curtainMoving, curtainMoving);
            vt.finished.finally(() => finish(mine));
        } else {
            curtainMoving();
            setTimeout(() => finish(mine), 3000);   // fallback router: no native transition
        }
    });

    document.addEventListener("astro:after-swap", () => {
        if (!active) return;
        root.classList.add(active);
        if (active === "curtain-in") return;
        // start the stage's push-in now, so it is already moving under the curtain
        const stage = document.querySelector<HTMLElement>("[data-curtain-stage]");
        stageSettling(stage);
        if (stage) {
            stage.classList.add("curtain-settle");
            stage.addEventListener("animationend", () => stage.classList.remove("curtain-settle"), {once: true});
        }
    });
}
