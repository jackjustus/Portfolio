// Esc goes home. It clicks the page's home link (marked data-home) so the trip
// gets that link's transition; without one it navigates plainly.
import {navigate} from "astro:transitions/client";

export function setupHomeKey() {
    document.addEventListener("keydown", (ev) => {
        if (ev.key !== "Escape" || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
        if (location.pathname === "/") return;
        const t = ev.target as HTMLElement | null;
        if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
        const home = document.querySelector<HTMLAnchorElement>("a[data-home]");
        if (home) home.click();
        else navigate("/");
    });
}
