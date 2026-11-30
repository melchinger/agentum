## Profile: Static Content Site

A flat-file website whose content is edited as Markdown. Structured page folders such as
`content/about/index.md` (front matter + Markdown) build to static HTML in `dist/` via
`node build.js` — no framework, no runtime server for the pages themselves. Deploy `dist/`
as static files.

- **Content is the interface.** SCM may edit existing page `index.md` files: use YAML front matter
  and ordinary Markdown only, without raw HTML or task lists. Quote YAML 1.1-like strings
  (`on`, `off`, `yes`, `no`). Form configuration belongs under `form:` in front matter;
  `templates/contact-form.js` owns its markup. New pages and assets remain a Git task.
- **SCM onboarding:** set `contentDir=content`, `buildCommand=npm run build`, and
  `buildDir=dist`.
- **Contact/mail is a pluggable strategy** (exactly one, they are mutually exclusive):
  - `static-mail-gateway` — form posts JSON to a central mail-gateway endpoint implementing
    the documented `{ to, subject, body, fromName }` / `{ success: true }` contract. Works on
    static-only hosts. Submissions reach an external service — note it in the privacy page.
  - `phpmailer-endpoint` — self-hosted PHP + SMTP under `/mail/`. Needs a PHP host; no third
    party. Credentials live in `mail/config.inc.php` (git-ignored).
  - `headless-wp-forms` — submits to a Fluent Forms endpoint via `wp-fluent-forms-proxy`.
    Use when a WordPress already exists.
- **If you pick no forms module**, replace the `Contact` nav entry in `content/site.md`
  with a `mailto:` link, or add your own `content/kontakt/index.md`, so it does not 404.
- Privacy matters here: external form gateways, embedded booking widgets and web fonts are
  all third-party data flows. Gate them and document them in the privacy page.
- The profile includes security, privacy, performance, CI, and static SEO baselines. Keep the
  generated deployment headers, discovery files, and form safeguards intact when publishing.
