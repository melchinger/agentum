### Module: Friendly Captcha

- This optional module vendors `@friendlycaptcha/sdk@1.1.5` locally during the npm lifecycle. Never replace it with a CDN URL and never copy all of `node_modules`.
- Public form configuration uses `provider: friendlycaptcha`, a public `sitekey`, `endpoint: eu|global`, and optional `start_mode: auto|focus|none`. API keys, tokens, passwords, and secrets belong only on the external server.
- Captcha is fail-closed: only SDK state `completed` with a non-sentinel response may enable submission. Loading, missing, expired, reset, error, and missing-script states never send a request.
- `eu` and `global` are rendered as the exact origins `https://eu.frcapi.com` and `https://global.frcapi.com`; keep generated CSP entries exact.
- Run forms through npm scripts so `prebuild`, `prebuild:staging`, and `prevalidate:content` prepare `assets/js/vendor/friendly-captcha.min.js` before the build. Do not commit provider secrets.
