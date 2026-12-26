# site-motion

An alternative landing page for Theodore, to look at next to `site/`
(theodore.cloud, which it does not touch). Vite + React + TypeScript +
Tailwind v4, one page, no router, no prerender (it is a preview, `noindex`).

```sh
pnpm -C site-motion install
pnpm -C site-motion dev            # http://localhost:4180 (?hero=a default, ?hero=b)
pnpm -C site-motion typecheck && pnpm -C site-motion lint && pnpm -C site-motion format:check
pnpm -C site-motion build          # site-motion/dist
pnpm -C site-motion shoot          # screenshots/ (needs Chrome and the dev server)
```

- Built with the MotionSites web-builder skill: a spec first, then its
  techniques (below), then a screenshot review. Nothing of the skill's media or
  examples is in this repo.
- Facts only from `README.md`, `docs/plans.md`, `docs/fleet.md`, `site/` copy.
  No prices or limits (they live in `cloud/src/plans/contract.ts`; the page
  links `theodore.cloud/pricing`). Download links: the latest GitHub release.
- The mark is `Mark.tsx`, copied from `ui/src/ui/Logo.tsx` in the production
  colours. The three product shots in `public/shots/` are from
  `docs/screenshots/`.
- Not deployed: no CI workflow, no Pages project. To preview it, make a
  separate Pages project and a workflow that never targets `theodore-site`.

## Techniques

| Where | Technique |
| --- | --- |
| Hero A (default, `?hero=a`) | staggered blur-rise entrance, serif-italic accent words, a pince-nez whose lenses magnify the product under them: pointer-driven on desktop, a slow scripted path on phones, still with reduced motion |
| Hero B (`?hero=b`) | in-page product UI mockup: the app and the phone, a looped sequence (an agent writes, a sub-space appears, the phone asks, the answer goes back); plays only on screen, rests on its last frame with reduced motion |
| Hero → app | the app tilted back, straightening with scroll (scroll-linked CSS variable) |
| Band | seamless infinite marquee of giant type |
| Why | scroll-linked word opacity reveal |
| Spaces / Review / Phone | sticky cinematic stage, chapters crossfaded by CSS-variable choreography; stacked sections below 1024 px and under reduced motion |
| Rest, Plans | viewport-triggered staggered reveal; one glass material; grain |
| Close | giant wordmark as architecture |

Reduced motion: no entrance, marquee, drift, parallax or pinning; everything
is in its final state. Scroll effects write CSS variables from a passive,
rAF-throttled listener (no React re-render).
