// D-R7UX.1-1 — prod Stage-B re-walk of /app at the deployed tip (eda1b7d8).
// .app-shell-column ~850px centered inside .app-shell-content; topbar + footer outside the column.
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
const require = createRequire("/private/tmp/rhema-deploy-eda/packages/journeys/package.json");
const { chromium } = require("playwright");
const { JourneySessions, freshIdentity } = await import(
  "/private/tmp/rhema-deploy-eda/packages/journeys/dist/session.js"
);
const { createGmailClient, TEST_MAILBOX } = await import(
  "/private/tmp/rhema-deploy-eda/packages/journeys/dist/mailbox.js"
);
const BASE = process.argv[2];
const OUT = process.argv[3];
if (!BASE || !OUT) throw new Error("usage: node walk.mjs <webOrigin> <outDir>");
mkdirSync(OUT, { recursive: true });

const facts = { base: BASE, ts: new Date().toISOString(), legs: {} };
const browser = await chromium.launch();
const mailbox = createGmailClient(TEST_MAILBOX);
const sessions = new JourneySessions({
  browser, mailbox, webBaseUrl: BASE,
  stateDir: `${OUT}/.state`,
  viewport: { width: 1440, height: 960 },
});
const email = freshIdentity("r7ux1", "app");
const signed = await sessions.signIn(email, { useCache: true });
const { page } = signed;
facts.signinVia = signed.via;
facts.email = email;

await page.goto(`${BASE}/app`, { waitUntil: "domcontentloaded" });
await page.locator(".app-shell-column").first().waitFor({ state: "visible", timeout: 60_000 });

const dom = await page.evaluate(() => {
  const box = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
  const col = document.querySelector(".app-shell-column");
  const topbar = document.querySelector("[data-shell-topbar]") ?? document.querySelector("header");
  const footer = [...document.querySelectorAll("footer")].pop() ?? null;
  return {
    viewport: innerWidth,
    column: box(col),
    content: box(col?.parentElement),
    columnParentClass: col?.parentElement?.className ?? null,
    topbar: box(topbar),
    topbarTag: topbar?.tagName ?? null,
    topbarInColumn: topbar ? col.contains(topbar) : null,
    footer: box(footer),
    footerTag: footer?.tagName ?? null,
    footerText: footer?.textContent?.trim().slice(0, 60) ?? null,
    footerPrevClass: footer?.previousElementSibling?.className ?? null,
    footerInColumn: footer ? col.contains(footer) : null,
    main: box(document.querySelector("main")),
  };
});
facts.dom = dom;

const checks = {
  columnPresent: !!dom.column,
  columnApprox850: dom.column && Math.abs(dom.column.width - 850) <= 40,
  // centered inside .app-shell-content: (content.left + content.right)/2 == column midline
  columnCentered:
    dom.column &&
    dom.content &&
    Math.abs((dom.content.left + dom.content.right) / 2 - (dom.column.left + dom.column.right) / 2) < 40,
  columnInContent: (dom.columnParentClass ?? "").includes("app-shell-content"),
  topbarOutside: dom.topbarInColumn === false,
  footerOutside: dom.footerInColumn === false,
  footerFullWidth: dom.footer && dom.footer.width > dom.column.width + 100,
};
facts.checks = checks;
facts.verdict = Object.values(checks).every(Boolean) ? "PASS" : "FAIL";
await page.screenshot({ path: `${OUT}/app-1440.png` });
await page.setViewportSize({ width: 1024, height: 900 });
await page.screenshot({ path: `${OUT}/app-1024.png` });
writeFileSync(`${OUT}/walk-facts.json`, JSON.stringify(facts, null, 1));
await browser.close();
console.log(`walk verdict: ${facts.verdict}`);
console.log(JSON.stringify(checks, null, 1));
process.exit(facts.verdict === "PASS" ? 0 : 1);
