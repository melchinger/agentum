### Module: Static-Site Mail Gateway

Contact form for static-only hosting (CDN, object storage, GitHub Pages). The form posts
JSON to a central mail-gateway service that turns it into email. No backend code and no PHP
ship in this repo. This mirrors the cardcoaching/landing lead flow.

- **Gateway contract:** `POST <endpoint>` with `Content-Type: application/json` and body
  `{ to, subject, body, fromName }` and, when configured, `captcha: { response }`; success is HTTP 2xx with `{ "success": true }`. A
  same-origin `/mail/send` or a shared service both work.
- **Configure** `form.endpoint` and `form.recipient` in the YAML front matter of
  `content/kontakt/index.md`; `templates/contact-form.js` safely renders the required
  `data-action` and `data-to` attributes. Keep raw HTML out of SCM-managed Markdown.
  Credentials live in the gateway, never in this repo.
- **`assets/js/contact.js`** builds the message body from the fields, honours the `website`
  honeypot, and shows the thank-you block on success. This flow is JSON-only, so it needs
  JavaScript — if you must support no-JS, fall back to a `mailto:` link.
- **Privacy:** submissions leave the browser for the gateway service. Say so in the form
  hint and the privacy page; prefer an EU-hosted gateway if that matters.
- **Server trust boundary:** `to`, `subject`, `fromName`, and every field are attacker-controlled
  because the site is public JavaScript. The gateway must ignore or allow-list the recipient,
  validate lengths and e-mail syntax, strip CR/LF from header-bound values, rate-limit requests, enforce allowed origins, and apply the honeypot server-side. The recipient needs a server allow-list even when browser JavaScript points to an attacker-controlled value. Never expose a secret or
  turn this endpoint into an open mail relay.
- The generated form uses `POST` for its no-JavaScript fallback and includes a `mailto:` fallback;
  never change it back to a GET form because names, addresses, and messages would enter URLs/logs.
- Optional Friendly Captcha uses public front matter `provider: friendlycaptcha`, `sitekey`, `endpoint: eu|global`, and optional `start_mode`. It is supported only by this JSON client and `ssm-secure-forms`; PHP and WordPress strategies retain their own captcha handlers. The client sends nothing unless the widget is completed, and never uses a CDN.
- If your host runs PHP and you'd rather not depend on an external service, use `phpmailer-endpoint` instead.
