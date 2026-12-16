### Module: Markdown Static Site

This site is a flat-file static site. There is no framework and no server runtime.

- **Content is data.** Every new page uses `content/<page>/index.md`: YAML front matter
  (title, slug, hero fields, description) plus a Markdown body. Legacy root-level page files
  remain buildable. Markdown without both `slug` and `title` is treated as supporting content,
  not a page. `content/site.md` is special —
  it holds site-wide settings (nav, footer, contact) and is not rendered as a page.
  `content-schema.json` is the machine-readable, SCM-facing contract for these fields.
  Known fields are type-checked; unknown fields remain allowed for backward-compatible
  extensions and optional modules.
- **`slug` decides the URL.** `slug: about` → `/about/`; `slug: ""` → `/`. A new page is
  a new folder with `index.md`; nothing else to register.
- **SCM-safe content only.** Keep page Markdown compatible with the SCM editor: YAML
  front matter plus ordinary Markdown, without raw HTML or task lists. Quote YAML 1.1-like
  string values such as `on`, `off`, `yes`, and `no` so an editor cannot change their type.
  `npm run build` remains compatibility-first and warns about contract violations;
  `npm run validate:content` enables strict validation and fails on them. This lets
  existing repositories migrate without making their first normal build fail.
- **Build-time visibility is centralized.** Markdown blocks in `content/<page>/blocks/`
  (the legacy-compatible alias `bloecke/` is also supported) and entries in declared
  `x-agentum.collections` may set the Boolean frontmatter field `sichtbar: false`.
  Missing or `true` means visible. Production builds omit hidden blocks and collection
  entries before sections, rendering, and search indexing; `node build.js --staging`
  (or `--preview`) includes them and passes `staging: true` explicitly to the page
  renderer. Page front matter still accepts the Boolean for compatibility, but SCM does not expose it in `pages.fields` and pages are not suppressed. For existing repositories, delete unsupported `x-agentum.standardFields` from `content-schema.json`; inline the visibility field in collection declarations instead.
  A string such as `sichtbar: "false"` only warns during the compatibility build and
  fails `npm run validate:content`. The SCM-side partner contract is
  `scm/docs/implementation-order-visibility.md`; keep UI/workflow behavior there.
- **Templates are plain JS.** `templates/layout.js` and `templates/page.js` own structure.
  Form modules add `templates/contact-form.js`; a page opts in with a `form:` mapping in front matter. Secure form modules use the separate optional `templates/secure-form.js` / `secure_form:` hook. Optional `extra_css` accepts only root-relative local `.css` paths. Never put form HTML in Markdown.
- **Raster header focus is centralized.** `kopfbild.bild` renders as a separate
  `<figure class="header-image">` before the unchanged text hero. Optional
  `kopfbild.fokus` has `desktop`, `tablet`, and `mobil` stages; each optional `x`/`y`
  must be an integer from 0 through 100. Resolve each axis independently
  (mobile <- tablet <- desktop <- 50), preserve explicit 0/100, and never interpolate
  raw frontmatter into CSS. Keep validation, fallback resolution, and the exact six-variable
  style builder in the exported pure helpers in `templates/page.js`; the build and CSP hash
  generation must reuse them. Invalid present data warns in compatibility builds, fails
  strict validation, and is never repaired in source. Focus without an image and focus on
  obvious `.svg`/`data:image/svg+xml` sources are diagnostics; SVG/video/poster/other hero
  media must not receive focus styles. Without `fokus`, emit no style attribute; without
  `kopfbild`, preserve prior markup. Breakpoints are exactly desktop `>1024px`, tablet
  `>600px` through `<=1024px`, and mobile `<=600px`, implemented with ordered max-width
  queries so fractional viewport widths have no gaps. Header images are above-fold and use
  eager loading plus async decoding. `alt` remains optional (`alt=""` is allowed for a
  deliberate decorative image), but recommend descriptive text.
- **Focus rollout is at Phase C for newly generated repositories.** SCM exposes optional plain-string `kopfbild.bild` and `kopfbild.alt` controls plus six dotted integer controls `kopfbild.fokus.{desktop,tablet,mobil}.{x,y}` with bounds 0–100. Empty focus controls inherit; never add a default 50 that would force explicit values. Existing repositories opt in by updating their contract; nothing is retrofitted automatically. Do not claim a dedicated visual focus picker exists.
- **Build:** `npm run build` (or `node build.js`) renders `content/` into `dist/` and copies `assets/` verbatim. Use
  `npm run validate:content` in CI when the repository has migrated to the strict content contract.
  `node --watch --watch-path=content --watch-path=assets --watch-path=templates build.js`
  rebuilds after content, asset, or template changes. Serve `dist/` as static files. `dist/` is
  generated — never edit it and never commit it. The build also generates `robots.txt`,
  `sitemap.xml`, `.well-known/security.txt` (when a valid contact e-mail exists), and the
  deployment header files `_headers`, `.htaccess`, and the strict SSM contract
  `ssm-headers.json`, plus deterministic `search-index.json`; keep these in deployed `dist/`. The
  starter `content/datenschutz/index.md` is generated as a legal placeholder; replace it before launch.
- SCM onboarding uses `contentDir=content`, `buildCommand=npm run build`, and
  `buildDir=dist`. The contract exposes editable page fields and writable `assets/images` and
  `assets/downloads`; keep technical files locked. See `docs/inhalte-pflegen.md`.
- The build removes nav links to pages that do not exist and adds a Contact link when a
  `kontakt` page is present, so the default scaffold does not publish a 404 navigation link.
- If you add `content/kontakt/index.md` via a forms module, it lines up with the `Contact` nav entry
  in `content/site.md`. If no forms module is installed, no Contact link is emitted.
- The generated privacy page is a legal starter, not a finished legal notice. Replace its
  placeholders and describe the actual host, mail gateway, retention, and third-party services
  before publishing.
- Set a real `meta.base_url`, `meta.site_title`, and description before publishing. The layout
  emits canonical, robots, Open Graph, Twitter-card, WebSite/WebPage JSON-LD, and accessible
  focus styles by default. Use `noindex: true` or `sitemap: false` for non-public pages.
- Markdown images receive lazy-loading and async decoding automatically. Provide meaningful alt
  text and prefer local, responsive WebP/AVIF assets; do not add third-party image/font URLs.
- Static hosts must serve the generated security headers. `_headers` covers Netlify/Cloudflare
  Pages; `.htaccess` covers Apache. SSM consumes `ssm-headers.json` only after explicit per-domain
  `siteHeaders` opt-in and a complete successful deploy; activation remains pending until then.
  Other Caddy/nginx/CDN deployments must copy the same values into their server configuration.
  Focus styles are authorized only by conditional, sorted,
  deduplicated CSP3 `style-src-attr 'unsafe-hashes'` SHA-256 values computed from the exact
  emitted validated strings; never replace this with a broad inline-style allowance. Older
  browsers safely fall back to the stylesheet's 50%/50% object position.
- `build.js` uses CommonJS-compatible entry points for `marked` and `yaml`. Keep the
  front-matter parser on `yaml` rather than reintroducing legacy parsers with stale
  transitive dependencies.
