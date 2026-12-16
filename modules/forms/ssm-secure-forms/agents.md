### Module: SSM Secure Forms

- `secure_form:` is distinct from ordinary `form:` configuration. The generated page posts sensitive data only to a validated same-origin root-relative `/secure-form/submit` endpoint served by an external SSM installation; no server code ships in this website.
- The SSM admin profile and fixed server recipient are the trust boundary. Never put a recipient, capability, API token, password, server profile, or other secret in front matter, HTML, or browser JavaScript.
- Attachments use only profile slots (maximum two; allowed extensions `pdf`, `txt`, `jpg`, `jpeg`, `png`, `gif`; at most 6 MiB each and 12 MiB total). This module intentionally does not implement the legacy top-level `pdf` wire variant.
- Exactly HTTP 201 with `{ "ok": true }` is success. HTTP 502 means stored but notification failed and locks the form; 503, timeout, network failure, malformed 201, and unknown statuses are uncertain outcomes and lock the form. Never auto-retry. A deliberate reset is the only recovery.
- Encrypted at rest is not end-to-end encryption. Privileged SSM administrators can decrypt submissions. Replace privacy placeholders with the actual operator and retention period.
- This module owns only its distinct secure-form paths and may coexist with any ordinary contact strategy. Add the secure page to `content/site.md` navigation manually.
