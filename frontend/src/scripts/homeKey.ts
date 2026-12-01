// Esc goes home. It clicks the page's home link (marked data-home) so the trip
// gets that link's transition; without one it navigates plainly.
//
// Esc is also a reflexive "dismiss" key, so it only navigates on a deliberate
// press: not held down (auto-repeat), not while text is selected (Esc clears
// a selection), and not while a transition is already running.
import {navigate} from "astro:transitions/client";
import {curtainBusy} from "./curtain";
import {wipeBusy} from "./wipe/core";

export function setupHomeKey() {
    document.addEventListener("keydown", (ev) => {
        if (ev.key !== "Escape" || ev.repeat || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
        if (location.pathname === "/" || wipeBusy() || curtainBusy()) return;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        const t = ev.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        const home = document.querySelector<HTMLAnchorElement>("a[data-home]");
        if (home) home.click();
        else navigate("/");
    });
}
