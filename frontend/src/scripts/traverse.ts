// Shared bits for running link transitions on Back/Forward (history
// traversal), where there's no click: find the link on the current page that
// leads where the browser is going, and know whether the browser already
// animated the navigation itself (a swipe-back gesture), in which case ours
// would play on top of its own.

let uaVisual = false;
if (typeof window !== "undefined") {
    // Capture on window runs before Astro's own popstate listener, which is
    // what starts the navigation (and fires astro:before-preparation).
    window.addEventListener("popstate", (e) => {
        uaVisual = Boolean((e as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition);
    }, {capture: true});
}

/** Did the browser play its own transition for the current Back/Forward? */
export const browserAnimatedLastTraverse = () => uaVisual;

const path = (u: URL) => u.pathname.replace(/\/+$/, "") || "/";

/** The first link matching `selector` on this page that goes to `to`. */
export function linkTo(to: URL, selector: string): HTMLAnchorElement | null {
    for (const a of document.querySelectorAll<HTMLAnchorElement>(selector)) {
        const u = new URL(a.href, location.href);
        if (u.origin === to.origin && path(u) === path(to)) return a;
    }
    return null;
}
