const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

class TokenList {
  constructor() { this.values = new Set(); }
  add(...values) { values.forEach((value) => this.values.add(value)); }
  remove(...values) { values.forEach((value) => this.values.delete(value)); }
  toggle(value, force) { if (force) this.values.add(value); else this.values.delete(value); }
}

class Element {
  constructor(props = {}) {
    Object.assign(this, props);
    this.dataset ||= {};
    this.classList ||= new TokenList();
    this.listeners = {};
    this.hidden ||= false;
    this.attributes = new Map();
    this.focusCount = 0;
  }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  async fire(type, event = {}) { for (const listener of this.listeners[type] || []) await listener({ preventDefault() {}, ...event }); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name === "aria-invalid") this.ariaInvalid = String(value); }
  removeAttribute(name) { this.attributes.delete(name); if (name === "aria-invalid") this.ariaInvalid = undefined; }
  focus() { this.focusCount += 1; }
  scrollIntoView() {}
}

function loadClient(file, fixture, extras = {}) {
  const context = {
    console,
    Buffer,
    Uint8Array,
    AbortController,
    setTimeout,
    clearTimeout,
    btoa(value) { return Buffer.from(value, "binary").toString("base64"); },
    document: fixture.document,
    FormData: class {
      constructor(form) { this.values = new Map(Object.entries(form.formValues)); }
      get(name) { return this.values.get(name) ?? null; }
    },
    ...extras
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(file, "utf8"), context, { filename: file });
  return context;
}

function secureFixture({ captcha = true, file = null } = {}) {
  const fieldset = new Element({ disabled: true });
  const status = new Element({ id: "secureFormStatus", hidden: true });
  const thanks = new Element({ id: "secureFormThanks", hidden: true });
  const reset = new Element({ id: "secureFormReset", hidden: true });
  const submit = new Element({ textContent: "Send" });
  const privacy = new Element({ id: "sf-privacy", name: "privacy" });
  const controls = [
    new Element({ id: "sf-name", name: "name" }),
    new Element({ id: "sf-email", name: "email" }),
    new Element({ id: "sf-message", name: "message" })
  ];
  const hiddenSdk = new Element({ id: "frc-hidden", name: "frc-captcha-response", type: "hidden" });
  const errors = [...controls, privacy].map((control) => new Element({ id: `${control.id}-error`, hidden: true }));
  const ids = new Map([[fieldset.id = "secureFormFields", fieldset], [status.id, status], [thanks.id, thanks], [reset.id, reset], [privacy.id, privacy]]);
  errors.forEach((error) => ids.set(error.id, error));

  const rows = [];
  if (file) {
    const input = new Element({ id: "sf-attachment", name: "attachment", files: [file], value: "attachment" });
    const selection = new Element();
    const remove = new Element({ hidden: false });
    const error = new Element({ id: "sf-attachment-error", hidden: true });
    ids.set(input.id, input); ids.set(error.id, error);
    const row = new Element({ dataset: { uploadSlot: "attachment", required: "false", maxBytes: "6291456", extensions: "txt" } });
    row.querySelector = (selector) => selector === 'input[type="file"]' ? input : selector === ".file-selection" ? selection : remove;
    rows.push(row);
  }

  const form = new Element({
    id: "secureForm",
    dataset: {
      action: "/secure-form/submit", maxTotalBytes: "12582912", sending: "Sending", rejected: "Rejected",
      captchaMissing: "Captcha missing", captchaExpired: "Captcha expired", captchaError: "Captcha error",
      fileRequired: "File required", fileEmpty: "File empty", fileLarge: "File large", fileType: "File type",
      totalLarge: "Total large", fieldInvalid: "Field invalid", checkFields: "Check fields", tooLarge: "Too large",
      rateLimited: "Rate limited", storedNotice: "Stored", unknown: "Unknown", ...(captcha ? { captcha: "friendlycaptcha" } : {})
    },
    formValues: { name: "N", email: "a@b.test", message: "M", privacy: "1", "frc-captcha-response": "token" },
    hidden: false
  });
  form.querySelectorAll = (selector) => {
    if (selector === "[data-upload-slot]") return rows;
    if (selector === "[data-secure-field]") return controls;
    if (selector === '[aria-invalid="true"]') return [...controls, privacy, ...rows.map((row) => row.querySelector('input[type="file"]'))].filter((item) => item.ariaInvalid === "true");
    if (selector === '[role="alert"]') return errors.concat(rows.map((row) => ids.get(`${row.querySelector('input[type="file"]').id}-error`)));
    if (selector === ".file-selection") return [];
    if (selector === ".remove-file") return [];
    return [];
  };
  form.querySelector = (selector) => {
    if (selector === 'button[type="submit"]') return submit;
    if (selector === '[aria-invalid="true"]') return form.querySelectorAll(selector)[0] || null;
    if (selector === "[data-secure-field]") return controls[0];
    return null;
  };
  form.checkValidity = () => true;
  form.reportValidity = () => {};
  form.reset = () => {};
  form.setAttribute = Element.prototype.setAttribute.bind(form);
  ids.set(form.id, form);
  const document = { getElementById(id) { return ids.get(id) || null; } };
  return { document, form, thanks, controls, hiddenSdk, rows, ids };
}

async function testSecurePayloadAndExpiry(script) {
  let captchaState = "completed";
  let captchaResponse = "token";
  let captchaCallback;
  const helper = {
    isSolved: () => captchaState === "completed" && !!captchaResponse,
    getResponse: () => captchaResponse,
    getState: () => captchaState,
    focus() {}, reset() {}
  };
  const file = { name: "a.txt", size: 3, arrayBuffer: () => new Promise((resolve) => setTimeout(() => resolve(Buffer.from("abc")), 100)) };
  const fixture = secureFixture({ captcha: true, file });
  const posts = [];
  loadClient(script, fixture, {
    AgentumCaptcha: { attach(form, callback) { captchaCallback = callback; return helper; } },
    fetch(url, options) { posts.push(JSON.parse(options.body)); return Promise.resolve({ status: 201, json: async () => ({ ok: true }) }); }
  });
  const pending = fixture.form.fire("submit");
  setTimeout(() => { captchaState = "expired"; captchaResponse = ""; captchaCallback(helper); }, 10);
  await pending;
  assert.equal(posts.length, 0, "expired captcha during file encoding must prevent dispatch");

  captchaState = "completed"; captchaResponse = "token"; captchaCallback(helper);
  const fastFile = { name: "a.txt", size: 3, arrayBuffer: async () => Buffer.from("abc") };
  fixture.form.querySelectorAll("[data-upload-slot]")[0].querySelector('input[type="file"]').files = [fastFile];
  await fixture.form.fire("submit");
  assert.equal(posts.length, 1);
  assert.deepEqual(Object.keys(posts[0].fields).sort(), ["email", "message", "name", "privacy"]);
  assert.equal(posts[0].fields["frc-captcha-response"], undefined);
  assert.deepEqual(posts[0].captcha, { response: "token" });
}

async function testSecureLocalFileError(script) {
  const file = { name: "empty.txt", size: 0, arrayBuffer: async () => Buffer.alloc(0) };
  const fixture = secureFixture({ captcha: false, file });
  loadClient(script, fixture, { fetch: async () => { throw new Error("must not dispatch"); } });
  await fixture.form.fire("submit");
  const input = fixture.rows[0].querySelector('input[type="file"]');
  const error = fixture.ids.get("sf-attachment-error");
  assert.equal(input.ariaInvalid, "true");
  assert.equal(input.focusCount, 1, "first local file error must receive focus");
  await fixture.rows[0].querySelector(".remove-file").fire("click");
  assert.equal(input.ariaInvalid, undefined);
  assert.equal(error.hidden, true, "removing a file must clear stale file errors");
}

async function testSecureSuccessFocus(script) {
  const fixture = secureFixture({ captcha: false });
  loadClient(script, fixture, { fetch: async () => ({ status: 201, json: async () => ({ ok: true }) }) });
  await fixture.form.fire("submit");
  assert.equal(fixture.thanks.hidden, false);
  assert.equal(fixture.thanks.focusCount, 1, "success announcement must receive focus");
}

function contactFixture({ captcha }) {
  const status = new Element({ id: "formStatus", hidden: true });
  const thanks = new Element({ id: "contactThanks", hidden: true });
  const submit = new Element({ textContent: "Send" });
  const form = new Element({
    id: "contactForm", hidden: false,
    dataset: { action: "/mail/send", to: "hello@example.test", sending: "Sending", networkError: "Network", captchaMissing: "Missing", captchaExpired: "Expired", captchaError: "Error", ...(captcha ? { captcha: "friendlycaptcha" } : {}) },
    formValues: { name: "N", email: "a@b.test", subject: "S", message: "M", website: "" }
  });
  form.querySelector = (selector) => selector === 'button[type="submit"]' ? submit : null;
  const ids = new Map([[form.id, form], [status.id, status], [thanks.id, thanks]]);
  return { document: { getElementById(id) { return ids.get(id) || null; } }, form };
}

async function testContactLocks(script, captcha) {
  const fixture = contactFixture({ captcha });
  let release;
  let posts = 0;
  let callback;
  let state = "completed";
  const helper = { isSolved: () => state === "completed", getResponse: () => "token", getState: () => state, focus() {}, reset() {} };
  loadClient(script, fixture, {
    matchMedia: () => ({ matches: true }),
    AgentumCaptcha: captcha ? { attach(form, cb) { callback = cb; return helper; } } : undefined,
    fetch() { posts += 1; return new Promise((resolve) => { release = () => resolve({ ok: true, json: async () => ({ success: true }) }); }); }
  });
  const first = fixture.form.fire("submit");
  if (captcha) {
    state = "expired"; callback(helper);
    state = "completed"; callback(helper);
  }
  await fixture.form.fire("submit");
  assert.equal(posts, 1, "in-flight contact request must reject duplicate submit");
  release();
  await first;
}

async function runStaticFormClientTests(repoRoot) {
  const secure = path.join(repoRoot, "modules/forms/ssm-secure-forms/files/assets/js/secure-form.js.tmpl");
  const contact = path.join(repoRoot, "modules/forms/static-mail-gateway/files/assets/js/contact.js.tmpl");
  await testSecurePayloadAndExpiry(secure);
  await testSecureLocalFileError(secure);
  await testSecureSuccessFocus(secure);
  await testContactLocks(contact, true);
  await testContactLocks(contact, false);
}

module.exports = { runStaticFormClientTests };
