// A same-origin copy of the lx hero for the curtain transition's WebGPU layer
// (bloom and haze read its pixels). Fetched from the CDN at build time, like
// the LQIP in HeroImg, so the browser never needs CORS: Cloudflare's cache
// doesn't vary on Origin, so R2's CORS header is unreliable on cached copies.
import type {APIRoute} from "astro";
import {cdn} from "../../scripts/cdn";
import {HERO_PATH} from "../../data/lx";

export const GET: APIRoute = async () => {
    const res = await fetch(cdn(HERO_PATH, 960, "format=jpeg,quality=85"));
    if (!res.ok) return new Response(null, {status: 404});
    return new Response(await res.arrayBuffer(), {headers: {"Content-Type": "image/jpeg"}});
};
