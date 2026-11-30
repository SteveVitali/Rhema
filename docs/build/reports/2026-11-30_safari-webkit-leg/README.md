# 2026-11-30 — D-EDIT.1-2 Safari/WebKit walk of the N8 typing leg (prod)

Carrier: `stevenvitali/347-records-tail` records sweep. Runner: real Safari via
`safaridriver` (17.4, `/System/Cryptexes/App/usr/bin/safaridriver`) over the W3C
WebDriver REST endpoint — the operator enabled Safari → Develop → Allow Remote
Automation 2026-11-30, lifting the environment-level block recorded on the row.

## Walk (all on prod, https://rhema.tools, deployed `eda1b7d8`)

1. `/signup` — real form POST (`method=magic_link`) for `test+jrn-safari1@rhema.tools`
   driven in-page → 200 "link sent" surface.
2. Magic link pulled from the `test@rhema.tools` mailbox via the committed gmail
   reader → `/auth/magic-link` interstitial → `[data-magic-link-confirm]` → `/app`.
3. `/p/safari-walk-fixture/v/working` (draft minted by `mint-draft.mjs` via the real
   convert arm) — `[data-page-root]` + `[data-page-view]` mounted, one
   `[data-sync-pill]`.
4. Typed marker ` safari-walk-mark-1129` into `[data-pm-host] .ProseMirror`
   (WebDriver sendKeys) → marker visible in document.
5. Sync pill reached `data-sync-state="synced"` ("synced ✓") inside the 90 s window —
   the lazy fork + `wss://` collab connect under WebKit's CSP engine.
6. Reload of `/v/working` → marker persisted; `li[data-version-chip][data-state="working"]`
   present.
7. `securitypolicyviolation` / `error` / `unhandledrejection` collectors installed
   before typing: **zero captures**.

## Result

PASS — `safari-working.png` is the post-walk screenshot (test identity; contains no
real-account material). Driver script: `packages/journeys/.safari-leg.mjs` (local
scratch; not part of the committed harness — the committed harness remains
Chromium-only and N8's `expected:"red"` row is unchanged by this run).
