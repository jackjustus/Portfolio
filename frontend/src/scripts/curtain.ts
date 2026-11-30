// Drives the "curtain out" view transition (styles in components/Curtain.astro).
//
// The styles are scoped to `html.curtain-out`. Astro replaces <html>'s
// attributes with the new page's during the swap, so the class is re-applied
// right after the swap (before the browser captures the new state) and only
// removed once the transition has finished.

import {curtainMoving, stageSettling, startFx, stopFx, warmFx} from "./curtainFx";
import {browserAnimatedLastTraverse, linkTo} from "./traverse";

type Mode = "curtain-out" | "curtain-in";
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
    const root = document.documentElement;

    const activate = (link: HTMLAnchorElement) => {
        preload(link);
        if (active) root.classList.remove(active);
        active = "curtainIn" in link.dataset ? "curtain-in" : "curtain-out";
        root.classList.add(active);
        startFx(link, active === "curtain-in");
    };

    const finish = () => {
        if (active) root.classList.remove(active);
        active = null;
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
        const vt = ev.viewTransition;
        if (vt?.finished) {
            vt.ready?.then(curtainMoving, curtainMoving);
            vt.finished.finally(finish);
        } else {
            curtainMoving();
            setTimeout(finish, 3000);   // fallback router: no native transition
        }
    });

    document.addEventListener("astro:after-swap", () => {
        if (!active) return;
        root.classList.add(active);
        if (active === "curtain-in") return;
        stageSettling();
        // start the stage's push-in now, so it is already moving under the curtain
        const stage = document.querySelector<HTMLElement>("[data-curtain-stage]");
        if (stage) {
            stage.classList.add("curtain-settle");
            stage.addEventListener("animationend", () => stage.classList.remove("curtain-settle"), {once: true});
        }
    });
}
