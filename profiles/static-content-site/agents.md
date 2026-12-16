## Profile: Static Content Site

A flat-file website whose content is edited as Markdown. Structured page folders such as
`content/about/index.md` (front matter + Markdown) build to static HTML in `dist/` via
`node build.js` — no framework, no runtime server for the pages themselves. Deploy `dist/`
as static files.

- **Content is the interface.** SCM may edit existing page `index.md` files: use YAML front matter
  and ordinary Markdown only, without raw HTML or task lists. Quote YAML 1.1-like strings
  (`on`, `off`, `yes`, `no`). Form configuration belongs under `form:` in front matter;
  `templates/contact-form.js` owns its markup. New pages and assets remain a Git task.
- **SCM onboarding:** set `contentDir=content`, `buildCommand=npm run build`, and `buildDir=dist`. Configure editorial URLs in SCM administration, not the content schema. SCM versions supporting `stagingBuildCommand` can set it to `npm run build:staging` when onboarding a new website; if omitted, staging uses `buildCommand`. Older SCM versions and existing SSM domains require a manual configuration update in SSM. Staging access protection remains the operator's responsibility; noindex is not access control.
- **Contact/mail is a pluggable strategy** (exactly one, they are mutually exclusive):
  - `static-mail-gateway` — form posts JSON to a central mail-gateway endpoint implementing
    the documented `{ to, subject, body, fromName }` / `{ success: true }` contract. Works on
    static-only hosts. Submissions reach an external service — note it in the privacy page.
  - `phpmailer-endpoint` — self-hosted PHP + SMTP under `/mail/`. Needs a PHP host; no third
    party. Credentials live in `mail/config.inc.php` (git-ignored).
  - `headless-wp-forms` — submits to a Fluent Forms endpoint via `wp-fluent-forms-proxy`.
    Use when a WordPress already exists.
- **Secure enquiries are independent.** `ssm-secure-forms` adds a distinct page and can coexist with any ordinary contact strategy. It requires an external SSM secure-form service; add its page to `content/site.md` navigation manually. `friendly-captcha` is optional and supported only by the JSON SSM-compatible gateway and secure-form clients; PHP and WordPress strategies keep their own handlers.
- **If you pick no ordinary forms module**, add an explicit mailto link or your own contact page if desired. The build removes navigation links whose pages do not exist.
- Branding supports name, logo, accent, and local WOFF/WOFF2 fonts. Optional SCM editor-access allow-lists should be added deliberately, not restricted by default. SCM duplicates collection entries, not whole pages; duplicates start unpublished and share writable media rather than copying it.
- Privacy matters here: external form gateways, captcha, embedded booking widgets and web fonts are third-party data flows. Gate them and document the actual operator and retention in the privacy page. SSM log statistics need no analytics JavaScript. Running SSM setup with `STATS_DOMAIN=off` disables GoAccess, the statistics API, and regular SQLite ingestion. It does not disable Caddy access logging or delete existing SQLite data; because retention runs inside ingestion, that retention also stops while ingestion is disabled.
- The profile includes security, privacy, performance, CI, and static SEO baselines. Keep the
  generated `_headers`, `.htaccess`, and `ssm-headers.json` files, discovery files, and form safeguards intact when publishing. On SSM, `siteHeaders` is an explicit per-domain opt-in and remains pending until a complete successful deploy atomically activates the generated manifest with the matching files.
