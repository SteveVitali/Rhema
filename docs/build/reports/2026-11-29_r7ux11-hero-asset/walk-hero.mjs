// D-R7UX.11-1 hero-asset arm — prod probe at the deployed tip: the hero-recording slot must
// render the COMMITTED asset arm (data-hero-video + data-hero-src), never the placeholder,
// and the declared clip/poster URLs must serve 200 with real bytes. Anonymous, $0.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const require = createRequire("/private/tmp/rhema-deploy-eda/packages/journeys/package.json");
const { chromium } = require("playwright");

const BASE = process.argv[2];
const OUT = process.argv[3];
if (!BASE || !OUT) throw new Error("usage: node walk-hero.mjs <origin> <outDir>");
mkdirSync(OUT, { recursive: true });

const facts = { base: BASE, ts: new Date().toISOString(), legs: {} };
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1440, height: 1000 } })).newPage();
const resp = await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
facts.legs.get = { status: resp?.status() ?? null };
await page.waitForTimeout(1200);

facts.legs.slot = await page.evaluate(() => {
  const slot = document.querySelector("[data-hero-slot]");
  const video = slot?.querySelector("[data-hero-video]");
  const src = slot?.querySelector("[data-hero-src]");
  const poster = slot?.querySelector("[data-hero-placeholder]");
  const box = slot?.getBoundingClientRect();
  return {
    hasSlot: !!slot,
    hasVideo: !!video,
    hasPlaceholder: !!poster,
    heroSrc: src?.getAttribute("data-hero-src") ?? null,
    heroSrcArmed: src ? src.hasAttribute("src") : null,
    posterAttr: video?.getAttribute("poster") ?? null,
    muted: video?.hasAttribute("muted") ?? null,
    loop: video?.hasAttribute("loop") ?? null,
    playsInline: video?.hasAttribute("playsinline") ?? null,
    ariaLabel: video?.getAttribute("aria-label") ?? null,
    boxPx: box ? { w: Math.round(box.width), h: Math.round(box.height) } : null,
    aspect: slot ? getComputedStyle(slot).aspectRatio : null,
  };
});

// the declared asset endpoints serve real bytes
for (const [key, path] of [["clip", "/assets/media/hero-tour.mp4"], ["poster", "/assets/media/hero-tour-poster.jpg"]]) {
  const r = await page.context().request.get(`${BASE}${path}`);
  const body = await r.body();
  facts.legs[key] = { url: path, status: r.status(), contentType: r.headers()["content-type"] ?? null, bytes: body.length };
}

// a screenshot of the hero section in the video state
const hero = page.locator('[data-section="hero"]');
await hero.scrollIntoViewIfNeeded();
await page.waitForTimeout(800);
await hero.screenshot({ path: `${OUT}/hero-video-state.png` });

// the SSR document ships the source LAZY (data-hero-src, never src) — the island arms it on approach
const html = await (await page.context().request.get(`${BASE}/`)).text();
const m = html.match(/<source[^>]*data-hero-src[^>]*>/);
facts.legs.ssrLazy = m ? !/\ssrc=/.test(m[0].replace("data-hero-src","")) : null;

facts.verdict =
  facts.legs.get.status === 200 &&
  facts.legs.slot.hasSlot && facts.legs.slot.hasVideo && !facts.legs.slot.hasPlaceholder &&
  facts.legs.slot.heroSrc === "/assets/media/hero-tour.mp4" &&
  facts.legs.ssrLazy === true &&
  facts.legs.clip.status === 200 && facts.legs.clip.bytes > 100000 &&
  facts.legs.poster.status === 200 && facts.legs.poster.bytes > 1000
    ? "PASS" : "REVIEW";

writeFileSync(`${OUT}/walk-facts.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
await browser.close();
