const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const {
  applyOperations,
  collectOperations,
  doctor,
  listStacks,
  listVariants
} = require("../scripts/lib/repo-generator");
const {
  collectCompositionOperations,
  compositionDoctor,
  listModules,
  listPolicies,
  listProfiles,
  listRuntimes,
  resolveComposition
} = require("../scripts/lib/composition-catalog");
const {
  applyRetrofitPlan,
  buildRefactorPlan,
  buildRetrofitPlan,
  scanRepository,
  writeRefactorPlan,
  writeRetrofitPlan
} = require("../scripts/lib/retrofit-engine");
const { run: runCli } = require("../scripts/init-repo");
const { validateManifestCollection } = require("../scripts/validate-manifests");
const { mergeCargoDependencies, renderCargoDependencies } = require("../scripts/lib/cargo-dependencies");
const { applyNpmDependencies, mergeNpmDependencies } = require("../scripts/lib/npm-dependencies");
const { buildCatalog, catalogPath } = require("../scripts/generate-catalog");
const { runStaticFormClientTests } = require("./static-form-clients");

const repoRoot = path.resolve(__dirname, "..");
const pendingAsyncTests = [];

function withTempDir(callback) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agentum-"));
  const cleanup = () => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };

  try {
    const result = callback(tempDir);
    if (result && typeof result.then === "function") {
      return result.finally(cleanup);
    }
    cleanup();
    return result;
  } catch (error) {
    cleanup();
    throw error;
  }
}

// Copies the catalog into a temp dir so a test can corrupt a manifest without
// touching the real repository.
function copyCatalog(sourceRoot, targetRoot) {
  for (const dir of ["schemas", "modules", "profiles", "policies", "runtimes", "stacks"]) {
    fs.cpSync(path.join(sourceRoot, dir), path.join(targetRoot, dir), { recursive: true });
  }
}

function runTest(name, callback) {
  try {
    callback();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    console.error(error.stack);
    process.exitCode = 1;
  }
}

function runAsyncTest(name, callback) {
  const promise = (async () => {
    try {
      await callback();
      console.log(`PASS ${name}`);
    } catch (error) {
      console.error(`FAIL ${name}`);
      console.error(error.stack);
      process.exitCode = 1;
    }
  })();
  pendingAsyncTests.push(promise);
}

function createIoCapture() {
  let buffer = "";
  return {
    stdin: { isTTY: false },
    stdout: {
      write(chunk) {
        buffer += String(chunk);
      }
    },
    read() {
      return buffer;
    }
  };
}

function createInteractiveIoCapture(answers) {
  let buffer = "";
  return {
    stdin: { isTTY: true },
    stdout: {
      write(chunk) {
        buffer += String(chunk);
      }
    },
    promptAnswers: answers,
    read() {
      return buffer;
    }
  };
}

runTest("lists all supported variants", () => {
  const variants = listVariants(repoRoot).map((entry) => entry.name);
  assert.deepEqual(variants, ["nextjs", "node", "php", "python", "react", "wordpress-plugin"]);
});

runTest("validates manifest collections", () => {
  const errors = validateManifestCollection(repoRoot);
  assert.deepEqual(errors, []);
});

runTest("docs/catalog.md matches the catalog", () => {
  // Compare content, not line endings: git checks the file out with CRLF where
  // core.autocrlf is on, while the generator always writes LF.
  const normalize = (text) => text.replace(/\r\n/g, "\n");
  assert.equal(
    normalize(fs.readFileSync(catalogPath(repoRoot), "utf8")),
    normalize(buildCatalog(repoRoot)),
    "docs/catalog.md is stale. Run `npm run docs:catalog`."
  );
});

runTest("rejects manifest keys that no schema declares", () => {
  withTempDir((tempDir) => {
    copyCatalog(repoRoot, tempDir);
    const target = path.join(tempDir, "modules", "storage", "sqlite", "module.json");
    const manifest = JSON.parse(fs.readFileSync(target, "utf8"));
    manifest.dependencies = ["rusqlite"];
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2), "utf8");

    const errors = validateManifestCollection(tempDir);
    assert.ok(
      errors.some((entry) => entry.includes('unknown key "dependencies"')),
      `expected an unknown-key error, got: ${JSON.stringify(errors)}`
    );
  });
});

runTest("rejects manifests missing a schema-required key", () => {
  withTempDir((tempDir) => {
    copyCatalog(repoRoot, tempDir);
    const target = path.join(tempDir, "modules", "storage", "sqlite", "module.json");
    const manifest = JSON.parse(fs.readFileSync(target, "utf8"));
    delete manifest.compatibleRuntimes;
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2), "utf8");

    const errors = validateManifestCollection(tempDir);
    assert.ok(
      errors.some((entry) => entry.includes('missing required key "compatibleRuntimes"')),
      `expected a missing-key error, got: ${JSON.stringify(errors)}`
    );
  });
});

runTest("rejects profiles naming a runtime that does not exist", () => {
  withTempDir((tempDir) => {
    copyCatalog(repoRoot, tempDir);
    const target = path.join(tempDir, "profiles", "fullstack-monorepo", "profile.json");
    const manifest = JSON.parse(fs.readFileSync(target, "utf8"));
    manifest.runtimes = ["node", "cobol"];
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2), "utf8");

    const errors = validateManifestCollection(tempDir);
    assert.ok(
      errors.some((entry) => entry.includes('runtime "cobol" does not exist')),
      `expected a runtime cross-reference error, got: ${JSON.stringify(errors)}`
    );
  });
});

runTest("merges cargo dependencies from runtime and modules", () => {
  const { dependencies, errors } = mergeCargoDependencies([
    { label: "module:axum", cargoDependencies: { axum: "0.8", serde: { version: "1", features: ["derive"] } } },
    { label: "module:subscription-center-rust", cargoDependencies: { axum: "0.8", serde: { version: "1", features: ["rc"] } } }
  ]);

  assert.deepEqual(errors, []);
  // The same crate requested twice collapses into one entry with unioned features.
  assert.deepEqual(dependencies.get("serde").features, ["derive", "rc"]);
  assert.equal(renderCargoDependencies(dependencies).split("\n").length, 2);
});

runTest("reports conflicting cargo version requirements", () => {
  const { errors } = mergeCargoDependencies([
    { label: "module:axum", cargoDependencies: { axum: "0.8" } },
    { label: "module:legacy", cargoDependencies: { axum: "0.7" } }
  ]);

  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("axum"));
  assert.ok(errors[0].includes("module:legacy"));
});

runTest("renders cargo dependencies as valid toml", () => {
  const { dependencies } = mergeCargoDependencies([
    {
      label: "module:axum",
      cargoDependencies: {
        anyhow: "1",
        sqlx: { version: "0.8", "default-features": false, features: ["postgres"] }
      }
    }
  ]);

  assert.equal(
    renderCargoDependencies(dependencies),
    'anyhow = "1"\nsqlx = { version = "0.8", default-features = false, features = ["postgres"] }'
  );
});

runTest("merges npm dependencies into the package.json a module targets", () => {
  const { byTarget, errors } = mergeNpmDependencies([
    { label: "module:a", npmDependencies: { dependencies: { express: "^4.19.2" } } },
    {
      label: "module:b",
      npmDependencies: { target: "apps/web/package.json", dependencies: { jose: "^5.9.6" } }
    }
  ]);

  assert.deepEqual(errors, []);
  // Contributions stay in their own manifest instead of piling up at the root.
  assert.deepEqual(byTarget.get("package.json"), { dependencies: { express: "^4.19.2" } });
  assert.deepEqual(byTarget.get("apps/web/package.json"), { dependencies: { jose: "^5.9.6" } });
});

runTest("merges npm scripts and reports conflicting commands", () => {
  const merged = mergeNpmDependencies([
    { label: "module:a", npmScripts: { build: "node build.js" } },
    { label: "module:b", npmScripts: { build: "node build.js", lint: "eslint ." } }
  ]);
  assert.deepEqual(merged.errors, []);
  assert.deepEqual(merged.byTarget.get("package.json").scripts, {
    build: "node build.js",
    lint: "eslint ."
  });

  const mixedTarget = mergeNpmDependencies([
    {
      label: "module:web",
      npmDependencies: {
        target: "apps/web/package.json",
        dependencies: { vite: "^7.0.0" }
      },
      npmScripts: { build: "npm --prefix apps/web run build" }
    }
  ]);
  assert.deepEqual(mixedTarget.errors, []);
  assert.deepEqual(mixedTarget.byTarget.get("apps/web/package.json"), {
    dependencies: { vite: "^7.0.0" }
  });
  assert.deepEqual(mixedTarget.byTarget.get("package.json"), {
    scripts: { build: "npm --prefix apps/web run build" }
  });

  const conflict = mergeNpmDependencies([
    { label: "module:a", npmScripts: { build: "node build.js" } },
    { label: "module:b", npmScripts: { build: "vite build" } }
  ]);
  assert.equal(conflict.errors.length, 1);
  assert.match(conflict.errors[0], /npm script `build`/);
});

runTest("reports conflicting npm version ranges", () => {
  const { errors } = mergeNpmDependencies([
    { label: "module:a", npmDependencies: { dependencies: { "openid-client": "^5.7.0" } } },
    { label: "module:b", npmDependencies: { dependencies: { "openid-client": "^6.0.0" } } }
  ]);

  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes("openid-client"));
});

runTest("npm merge source uses textual collision-safe keys", () => {
  const source = fs.readFileSync(path.join(repoRoot, "scripts", "lib", "npm-dependencies.js"));
  assert.equal(source.includes(0), false);
  assert.match(source.toString("utf8"), /JSON\.stringify\(\[target, field, name\]\)/);
  assert.match(source.toString("utf8"), /JSON\.stringify\(\[scriptTarget, "scripts", name\]\)/);
});

runTest("npm merge preserves the fields the target already declares", () => {
  const merged = applyNpmDependencies(
    JSON.stringify({ name: "app", scripts: { test: "node --test" }, dependencies: { zod: "^3.0.0" } }),
    { dependencies: { express: "^4.19.2" } }
  );
  const manifest = JSON.parse(merged);

  assert.deepEqual(manifest.scripts, { test: "node --test" });
  assert.deepEqual(Object.keys(manifest.dependencies), ["express", "zod"]);
});

runTest("composes an axum service with merged cargo dependencies", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "api");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Tour API",
      runtime: "rust",
      modules: ["axum", "subscription-center-rust"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    const cargoToml = fs.readFileSync(path.join(targetDir, "Cargo.toml"), "utf8");
    // Both modules contribute to the one Cargo.toml the rust runtime owns.
    assert.ok(cargoToml.includes('axum = "0.8"'), cargoToml);
    assert.ok(cargoToml.includes("sqlx = {"), cargoToml);
    assert.ok(cargoToml.includes('jsonwebtoken = { version = "11", default-features = false, features = ["aws_lc_rs"] }'), cargoToml);
    // The runtime's placeholder must not survive into the generated manifest.
    assert.ok(!cargoToml.includes("{{"), cargoToml);
    // axum is declared by both modules and must appear exactly once.
    assert.equal(cargoToml.split("\n").filter((line) => line.startsWith("axum = ")).length, 1);
  });
});

runTest("subscription-center-rust requires a backend to mount on", () => {
  const composition = resolveComposition(repoRoot, {
    runtime: "rust",
    modules: ["subscription-center-rust"]
  });

  assert.ok(
    composition.errors.some((entry) => entry.includes("requires module `axum`")),
    JSON.stringify(composition.errors)
  );
});

runTest("composes a rust+node monorepo across both runtimes", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "mono");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "TourForge",
      profile: "rust-node-monorepo",
      modules: ["ts-library"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // Both runtimes contribute their own manifest without clobbering each other.
    assert.equal(fs.existsSync(path.join(targetDir, "Cargo.toml")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "package.json")), true);
    // Backend, frontend app and shared library each land in their own tree.
    assert.equal(fs.existsSync(path.join(targetDir, "src", "main.rs")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "apps", "web", "package.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "packages", "lib", "vite.config.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "migrations", "README.md")), true);
  });
});

runTest("warns when the backend authenticates but the frontend cannot", () => {
  const composition = resolveComposition(repoRoot, {
    profile: "rust-node-monorepo",
    modules: ["subscription-center-rust"]
  });

  assert.deepEqual(composition.errors, []);
  assert.ok(
    composition.warnings.some((entry) => entry.includes("subscription-center-sveltekit")),
    JSON.stringify(composition.warnings)
  );
});

runTest("routes npm dependencies to the workspace that needs them", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "mono");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "TourForge",
      profile: "rust-node-monorepo",
      modules: ["subscription-center-sveltekit"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // The auth layer belongs to the frontend workspace, not the repository root.
    const web = JSON.parse(fs.readFileSync(path.join(targetDir, "apps", "web", "package.json"), "utf8"));
    assert.equal(web.dependencies["openid-client"], "^6.8.9");
    assert.equal(web.dependencies.jose, "^6.2.15");
    // sveltekit's own devDependencies must survive the merge.
    assert.ok(web.devDependencies["@sveltejs/kit"], JSON.stringify(web.devDependencies));

    const root = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.equal(root.dependencies, undefined, JSON.stringify(root));
  });
});

runTest("composes a static content site with a chosen mail strategy", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "My Site",
      profile: "static-content-site",
      modules: ["phpmailer-endpoint"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // The generator, its content and templates land at the repo root.
    assert.equal(fs.existsSync(path.join(targetDir, "build.js")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "site.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "startseite", "index.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "datenschutz", "index.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "index.md")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "privacy.md")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "content-schema.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "templates", "layout.js")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "assets", "_headers")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "assets", ".htaccess")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "static-deployment.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "inhalte-pflegen.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "assets", "images", ".gitkeep")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "assets", "downloads", ".gitkeep")), true);
    // The forms module owns the one contact page and its PHP backend.
    assert.equal(fs.existsSync(path.join(targetDir, "content", "kontakt", "index.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "content", "kontakt.md")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "mail", "send.php")), true);
    // Secrets are protected without a real config file shipping.
    assert.equal(fs.existsSync(path.join(targetDir, "mail", "config.inc.php")), false);
    assert.ok(
      fs.readFileSync(path.join(targetDir, "mail", ".gitignore"), "utf8").includes("config.inc.php")
    );

    // The runtime owns package.json; the module contributes its deps by merge.
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.equal(pkg.dependencies.marked, "^18.1.3");
    assert.equal(pkg.dependencies.yaml, "^2.9.1");
    assert.equal(pkg.scripts.build, "node build.js");
    assert.equal(pkg.scripts["build:staging"], "node build.js --staging");
    assert.equal(pkg.scripts["validate:content"], "node build.js --strict-content");
    assert.equal(pkg.scripts.test, "node --test");

    const buildScript = fs.readFileSync(path.join(targetDir, "build.js"), "utf8");
    assert.match(buildScript, /Unclosed YAML front matter/);
    assert.match(buildScript, /expected a mapping\/object/);
    assert.match(buildScript, /writeDiscoveryFiles/);
    assert.match(buildScript, /sitemap\.xml/);
    assert.match(buildScript, /security\.txt/);
    assert.match(buildScript, /markdownRenderer\.image/);
    assert.match(buildScript, /availableSlugs/);
    assert.match(buildScript, /writeSecurityHeaders/);
    assert.match(buildScript, /--strict-content/);
    assert.match(buildScript, /content-schema\.json/);
    assert.match(buildScript, /duplicate slug/);
    assert.match(buildScript, /path\.isAbsolute\(slug\)/);
    assert.doesNotMatch(buildScript, /path\.isAbsolute\(raw\)/);
    assert.equal(buildScript.includes("source.match(/^---\\r?\\n"), true);
    assert.doesNotMatch(buildScript, /source\.match\([^\n]*\/m\)/);

    const contract = JSON.parse(fs.readFileSync(path.join(targetDir, "content-schema.json"), "utf8"));
    assert.equal(contract["x-agentum"].contractVersion, 1);
    assert.deepEqual(contract["x-agentum"].languages, ["en"]);
    assert.deepEqual(contract["x-agentum"].pages.locked, ["site.md"]);
    assert.deepEqual(contract["x-agentum"].assets.writable, ["assets/images", "assets/downloads"]);
    const focusAxis = contract.$defs.page.properties.kopfbild.properties.fokus.properties.desktop.properties.x;
    assert.deepEqual(focusAxis, { type: "integer", minimum: 0, maximum: 100 });
    assert.equal(Object.prototype.hasOwnProperty.call(contract["x-agentum"], "standardFields"), false);
    assert.deepEqual(
      contract["x-agentum"].pages.fields.map((field) => [field.name, field.type]),
      [
        ["title", "string"], ["description", "text"], ["eyebrow", "string"],
        ["hero_title", "string"], ["hero_sub", "text"], ["og_image", "string"],
        ["noindex", "boolean"], ["sitemap", "boolean"], ["kopfbild.bild", "string"],
        ["kopfbild.alt", "string"], ["kopfbild.fokus.desktop.x", "integer"],
        ["kopfbild.fokus.desktop.y", "integer"], ["kopfbild.fokus.tablet.x", "integer"],
        ["kopfbild.fokus.tablet.y", "integer"], ["kopfbild.fokus.mobil.x", "integer"],
        ["kopfbild.fokus.mobil.y", "integer"], ["body", "markdown"]
      ]
    );
    assert.ok(contract["x-agentum"].pages.fields.length < 30);
    for (const field of contract["x-agentum"].pages.fields.filter((entry) => entry.name.startsWith("kopfbild.fokus."))) {
      assert.equal(field.type, "integer");
      assert.equal(field.min, 0);
      assert.equal(field.max, 100);
      assert.equal(Object.prototype.hasOwnProperty.call(field, "default"), false);
    }
  });
});

runTest("markdown-static builds page folders and skips editorial non-pages", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Structured Site",
      profile: "static-content-site",
      modules: [],
      policies: []
    });
    applyOperations(targetDir, result.operations);

    const jsonDocument = (frontmatter, body = "") => `---\n${JSON.stringify(frontmatter)}\n---\n\n${body}\n`;
    fs.writeFileSync(path.join(targetDir, "content", "site.md"), jsonDocument({
      meta: { site_name: "Structured Site", site_title: "Structured Site", lang: "en", base_url: "https://example.test/" },
      nav: [],
      contact: {},
      footer: {}
    }));
    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({ slug: "", title: "Home" }, "Home body"));
    fs.writeFileSync(path.join(targetDir, "content", "datenschutz", "index.md"), jsonDocument({ slug: "privacy", title: "Privacy" }, "Privacy body"));
    fs.mkdirSync(path.join(targetDir, "content", "about", "entries"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "content", "about", "index.md"), jsonDocument({ slug: "about", title: "About" }, "About body"));
    fs.writeFileSync(path.join(targetDir, "content", "about", "entries", "item.md"), jsonDocument({ label: "Editorial entry" }, "Must not become a page"));

    const markedDir = path.join(targetDir, "node_modules", "marked");
    const yamlDir = path.join(targetDir, "node_modules", "yaml");
    fs.mkdirSync(markedDir, { recursive: true });
    fs.mkdirSync(yamlDir, { recursive: true });
    fs.writeFileSync(path.join(markedDir, "index.js"), `class Renderer {}\nconst marked = { Renderer, setOptions() {}, parse(value) { return '<p>' + value + '</p>'; }, lexer() { return []; } };\nmodule.exports = { marked };\n`);
    fs.writeFileSync(path.join(yamlDir, "index.js"), `module.exports = { parse: JSON.parse };\n`);

    const output = childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8" });
    assert.match(output, /3 page\(s\) built/);
    assert.equal(fs.existsSync(path.join(targetDir, "dist", "about", "index.html")), true);
    assert.match(fs.readFileSync(path.join(targetDir, "dist", "about", "index.html"), "utf8"), /About body/);
    assert.doesNotMatch(fs.readFileSync(path.join(targetDir, "dist", "index.html"), "utf8"), /Must not become a page/);
  });
});

runTest("markdown-static resolves, renders, validates, and hashes raster header focus", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Focus Site",
      profile: "static-content-site",
      modules: [],
      policies: []
    });
    applyOperations(targetDir, result.operations);

    const template = require(path.join(targetDir, "templates", "page.js"));
    assert.deepEqual(
      template.resolveFocus({ bild: "/images/header.jpg", fokus: { desktop: { x: 0, y: 100 }, tablet: { x: 25 }, mobil: { y: 75 } } }).values,
      {
        desktop: { x: 0, y: 100 },
        tablet: { x: 25, y: 100 },
        mobil: { x: 25, y: 75 }
      }
    );
    assert.deepEqual(
      template.resolveFocus({ bild: "/images/header.jpg", fokus: { mobil: { x: 10 } } }).values,
      {
        desktop: { x: 50, y: 50 },
        tablet: { x: 50, y: 50 },
        mobil: { x: 10, y: 50 }
      }
    );
    assert.equal(template.focusStyle({ bild: "/images/header.jpg" }), "");
    assert.equal(template.focusStyle({ bild: "/images/header.svg", fokus: {} }), "");
    assert.match(template.resolveFocus({ bild: "/images/header.svg", fokus: {} }).issues.join(" "), /raster images/);
    assert.match(template.resolveFocus({ fokus: {} }).issues.join(" "), /requires frontmatter\.kopfbild\.bild/);
    assert.deepEqual(
      template.resolveFocus({ bild: "/images/header.jpg", fokus: null }).values.desktop,
      { x: 50, y: 50 }
    );
    const emptyFocus = template.resolveFocus({ bild: "/images/header.jpg", fokus: {} });
    assert.deepEqual(emptyFocus.values, {
      desktop: { x: 50, y: 50 }, tablet: { x: 50, y: 50 }, mobil: { x: 50, y: 50 }
    });
    assert.deepEqual(emptyFocus.issues, []);
    for (const invalidFocus of [null, [], "50", true]) {
      assert.match(template.resolveFocus({ bild: "/images/header.jpg", fokus: invalidFocus }).issues.join(" "), /must be object/);
    }
    for (const invalidAxis of [null, [], "30", true, 30.5, -1, 101]) {
      const source = { bild: "/images/header.jpg", fokus: { desktop: { x: invalidAxis } } };
      const snapshot = JSON.stringify(source);
      assert.ok(template.resolveFocus(source).issues.length > 0);
      assert.equal(JSON.stringify(source), snapshot, "focus resolution must not mutate source content");
    }
    assert.equal(template.focusStyle({ bild: "data:image/svg+xml,%3Csvg/%3E", fokus: {} }), "");

    const unsafe = template.resolveFocus({
      bild: "/images/header.jpg",
      fokus: {
        desktop: { x: "50%;background:url(javascript:alert(1))", y: 50.5, z: 1 },
        tablet: null,
        mobil: { x: -1, y: 101 },
        druck: { x: 10 }
      }
    });
    assert.match(unsafe.issues.join("\n"), /unknown stage/);
    assert.match(unsafe.issues.join("\n"), /unknown axis/);
    assert.match(unsafe.issues.join("\n"), /must be integer/);
    assert.match(unsafe.issues.join("\n"), /between 0 and 100/);
    assert.equal(template.focusStyle({ bild: "/images/header.jpg", fokus: { desktop: { x: "50%;color:red" } } }).includes("color"), false);
    assert.equal(
      template.focusStyle({ bild: "/images/header.jpg", fokus: { desktop: { x: "50%;color:red" } } }),
      "--kx:50%;--ky:50%;--kx-t:50%;--ky-t:50%;--kx-m:50%;--ky-m:50%"
    );

    const oldHero = `<article class="page">\n<section class="hero">\n  <div class="container">\n    \n    <h1>Home</h1>\n    \n  </div>\n</section>\n</article>`;
    assert.equal(template({}, { title: "Home" }), oldHero);
    const escaped = template({}, {
      title: "Home",
      kopfbild: { bild: '/images/a&b.jpg', alt: '<Header "image">', fokus: { desktop: { x: 0 }, tablet: { y: 100 } } }
    });
    assert.match(escaped, /^<article class="page">\n<figure class="header-image"><img src="\/images\/a&amp;b\.jpg" alt="&lt;Header &quot;image&quot;&gt;" loading="eager" decoding="async" style="--kx:0%;--ky:50%;--kx-t:0%;--ky-t:100%;--kx-m:0%;--ky-m:100%"><\/figure>\n\n<section class="hero">/);
    assert.doesNotMatch(template.headerImageHtml({ kopfbild: { bild: "/images/header.jpg", alt: "" } }), / style=/);

    const css = fs.readFileSync(path.join(targetDir, "assets", "styles.css"), "utf8");
    assert.match(css, /height: clamp\(180px, 40vw, 420px\)/);
    assert.match(css, /@media \(max-width: 1024px\)/);
    assert.match(css, /@media \(max-width: 600px\)/);
    assert.doesNotMatch(css, /min-width: 601px/);

    const jsonDocument = (frontmatter, body = "") => `---\n${JSON.stringify(frontmatter)}\n---\n\n${body}\n`;
    fs.writeFileSync(path.join(targetDir, "content", "site.md"), jsonDocument({
      meta: { site_name: "Focus Site", site_title: "Focus Site", lang: "en", base_url: "https://example.test/" },
      nav: [], contact: {}, footer: {}
    }));
    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({
      slug: "", title: "Home", hero_title: "Text hero",
      kopfbild: { bild: "/images/header.jpg", alt: "Header", fokus: { desktop: { x: 0, y: 100 }, tablet: { x: 25 }, mobil: { y: 75 } } }
    }));
    fs.writeFileSync(path.join(targetDir, "content", "datenschutz", "index.md"), jsonDocument({
      slug: "privacy", title: "Privacy", kopfbild: { bild: "/images/plain.jpg", alt: "Plain" }
    }));
    fs.mkdirSync(path.join(targetDir, "content", "duplicate"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "content", "duplicate", "index.md"), jsonDocument({
      slug: "duplicate", title: "Duplicate", kopfbild: { bild: "/images/duplicate.jpg", fokus: { desktop: { x: 0, y: 100 }, tablet: { x: 25 }, mobil: { y: 75 } } }
    }));
    fs.mkdirSync(path.join(targetDir, "content", "other"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "content", "other", "index.md"), jsonDocument({
      slug: "other", title: "Other", kopfbild: { bild: "/images/other.jpg", fokus: {} }
    }));

    const markedDir = path.join(targetDir, "node_modules", "marked");
    const yamlDir = path.join(targetDir, "node_modules", "yaml");
    fs.mkdirSync(markedDir, { recursive: true });
    fs.mkdirSync(yamlDir, { recursive: true });
    fs.writeFileSync(path.join(markedDir, "index.js"), `class Renderer {}\nconst marked = { Renderer, setOptions() {}, parse(value) { return value ? '<p>' + value + '</p>' : ''; }, lexer() { return []; } };\nmodule.exports = { marked };\n`);
    fs.writeFileSync(path.join(yamlDir, "index.js"), `module.exports = { parse: JSON.parse };\n`);

    childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8" });
    const home = fs.readFileSync(path.join(targetDir, "dist", "index.html"), "utf8");
    const privacy = fs.readFileSync(path.join(targetDir, "dist", "privacy", "index.html"), "utf8");
    const style = "--kx:0%;--ky:100%;--kx-t:25%;--ky-t:100%;--kx-m:25%;--ky-m:75%";
    assert.match(home, new RegExp(`style="${style}"`));
    assert.ok(home.indexOf("header-image") < home.indexOf("<section class=\"hero\">"));
    assert.doesNotMatch(privacy, /<img[^>]+style=/);
    const expectedHash = `'sha256-${crypto.createHash("sha256").update(style, "utf8").digest("base64")}'`;
    const headers = fs.readFileSync(path.join(targetDir, "dist", "_headers"), "utf8");
    const htaccess = fs.readFileSync(path.join(targetDir, "dist", ".htaccess"), "utf8");
    const ssmHeaders = JSON.parse(fs.readFileSync(path.join(targetDir, "dist", "ssm-headers.json"), "utf8"));
    assert.equal(ssmHeaders.version, 1);
    assert.deepEqual(ssmHeaders.cache, { extensions: ["css", "js", "woff2", "webp", "avif", "jpg", "jpeg", "png", "svg"], maxAgeSeconds: 604800 });
    assert.equal(ssmHeaders.headers["Content-Security-Policy"], headers.match(/Content-Security-Policy: (.+)/)[1]);
    assert.match(headers, /style-src 'self'; style-src-attr 'unsafe-hashes'/);
    assert.ok(headers.includes(expectedHash));
    assert.ok(htaccess.includes(expectedHash));
    assert.ok(ssmHeaders.headers["Content-Security-Policy"].includes(expectedHash));
    assert.equal(headers.split(expectedHash).length - 1, 1, "duplicate focus styles must produce one CSP hash");
    const emittedHashes = headers.match(/'sha256-[A-Za-z0-9+/=]+'/g);
    assert.deepEqual(emittedHashes, [...emittedHashes].sort(), "focus CSP hashes must be sorted");

    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({
      slug: "", title: "Home", kopfbild: { bild: "/images/header.jpg", fokus: { desktop: { x: [20] }, tablet: null, mystery: {} } }
    }));
    const compatible = childProcess.spawnSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8" });
    assert.equal(compatible.status, 0, compatible.stderr);
    assert.match(compatible.stderr, /WARN .*must be integer/);
    assert.match(compatible.stderr, /unknown stage/);
    const invalidHtml = fs.readFileSync(path.join(targetDir, "dist", "index.html"), "utf8");
    assert.match(invalidHtml, /style="--kx:50%;--ky:50%;--kx-t:50%;--ky-t:50%;--kx-m:50%;--ky-m:50%"/);
    const strict = childProcess.spawnSync(process.execPath, ["build.js", "--strict-content"], { cwd: targetDir, encoding: "utf8" });
    assert.notEqual(strict.status, 0);
    assert.match(`${strict.stdout}\n${strict.stderr}`, /must be integer/);

    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({ slug: "", title: "Home" }));
    fs.rmSync(path.join(targetDir, "content", "duplicate"), { recursive: true, force: true });
    fs.rmSync(path.join(targetDir, "content", "other"), { recursive: true, force: true });
    childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8" });
    assert.doesNotMatch(fs.readFileSync(path.join(targetDir, "dist", "_headers"), "utf8"), /style-src-attr/);

    const schemaBefore = fs.readFileSync(path.join(targetDir, "content-schema.json"), "utf8");
    applyOperations(targetDir, result.operations);
    assert.equal(fs.readFileSync(path.join(targetDir, "content-schema.json"), "utf8"), schemaBefore);
  });
});

runTest("markdown-static applies block and collection visibility before rendering and search", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Visibility Site",
      profile: "static-content-site",
      modules: [],
      policies: []
    });
    applyOperations(targetDir, result.operations);

    const jsonDocument = (frontmatter, body = "") => `---\n${JSON.stringify(frontmatter)}\n---\n\n${body}\n`;
    fs.writeFileSync(path.join(targetDir, "content", "site.md"), jsonDocument({
      meta: { site_name: "Visibility Site", site_title: "Visibility Site", lang: "en", base_url: "https://example.test/" },
      nav: [], contact: {}, footer: {}
    }));
    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({ slug: "", title: "Home" }, "Unchanged page body"));
    fs.writeFileSync(path.join(targetDir, "content", "datenschutz", "index.md"), jsonDocument({
      slug: "privacy", title: "Privacy", sichtbar: false, collections: ["updates"]
    }));

    const blockDir = path.join(targetDir, "content", "datenschutz", "blocks");
    fs.mkdirSync(blockDir, { recursive: true });
    fs.writeFileSync(path.join(blockDir, "01-hidden.md"), jsonDocument({ title: "Hidden block", sichtbar: false }, "Hidden block text"));

    const collectionDir = path.join(targetDir, "content", "updates");
    fs.mkdirSync(collectionDir, { recursive: true });
    fs.writeFileSync(path.join(collectionDir, "01-visible.md"), jsonDocument({ title: "Visible entry" }, "Visible collection text"));
    fs.writeFileSync(path.join(collectionDir, "02-hidden.md"), jsonDocument({ title: "Hidden entry", sichtbar: false }, "Hidden collection text"));
    fs.mkdirSync(path.join(targetDir, "content", "_support"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "content", "_support", "index.md"), jsonDocument({ slug: "accidental", title: "Technical" }, "Must not render"));
    fs.mkdirSync(path.join(targetDir, "content", "diagram"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "content", "diagram", "index.md"), jsonDocument({ slug: "diagram", title: "Diagram" }, "Must not render"));

    const schemaPath = path.join(targetDir, "content-schema.json");
    const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
    schema["x-agentum"].collections.updates = {
      label: "Updates",
      path: "updates",
      titleField: "title",
      fields: [
        { name: "title", type: "string", label: "Title", required: true },
        { name: "sichtbar", type: "boolean", label: "Öffentlich sichtbar", default: true },
        { name: "body", type: "markdown", label: "Content" }
      ]
    };
    fs.writeFileSync(schemaPath, `${JSON.stringify(schema, null, 2)}\n`);

    const markedDir = path.join(targetDir, "node_modules", "marked");
    const yamlDir = path.join(targetDir, "node_modules", "yaml");
    fs.mkdirSync(markedDir, { recursive: true });
    fs.mkdirSync(yamlDir, { recursive: true });
    fs.writeFileSync(path.join(markedDir, "index.js"), `class Renderer {}\nconst marked = { Renderer, setOptions() {}, parse(value) { return value ? '<p>' + value + '</p>' : ''; }, lexer() { return []; } };\nmodule.exports = { marked };\n`);
    fs.writeFileSync(path.join(yamlDir, "index.js"), `module.exports = { parse: JSON.parse };\n`);

    childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8" });
    const home = fs.readFileSync(path.join(targetDir, "dist", "index.html"), "utf8");
    const privacy = fs.readFileSync(path.join(targetDir, "dist", "privacy", "index.html"), "utf8");
    const productionSearch = fs.readFileSync(path.join(targetDir, "dist", "search-index.json"), "utf8");
    assert.match(home, /Unchanged page body/);
    assert.match(privacy, /Visible entry/);
    assert.match(privacy, /Visible collection text/);
    assert.doesNotMatch(privacy, /Hidden block|Hidden collection/);
    assert.doesNotMatch(productionSearch, /Hidden block|Hidden collection/);
    assert.match(productionSearch, /Visible collection text/);
    assert.doesNotMatch(privacy, /<section class="section">/, "hidden-only blocks must not emit an empty generic section");
    assert.equal(fs.existsSync(path.join(targetDir, "dist", "accidental", "index.html")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "dist", "diagram", "index.html")), false);

    childProcess.execFileSync(process.execPath, ["build.js", "--staging"], { cwd: targetDir, encoding: "utf8" });
    const staging = fs.readFileSync(path.join(targetDir, "dist", "privacy", "index.html"), "utf8");
    const stagingSearch = fs.readFileSync(path.join(targetDir, "dist", "search-index.json"), "utf8");
    assert.match(staging, /data-build-mode="staging"/);
    assert.match(fs.readFileSync(path.join(targetDir, "dist", "robots.txt"), "utf8"), /Disallow: \/\n/);
    assert.match(staging, /Hidden block text/);
    assert.match(staging, /Hidden collection text/);
    assert.match(stagingSearch, /Hidden block text/);
    assert.match(stagingSearch, /Hidden collection text/);

    fs.writeFileSync(path.join(blockDir, "01-hidden.md"), jsonDocument({ title: "Hidden block", sichtbar: "false" }, "Wrong type"));
    assert.doesNotThrow(() => childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir, encoding: "utf8", stdio: "pipe" }));
    assert.throws(
      () => childProcess.execFileSync(process.execPath, ["build.js", "--strict-content"], { cwd: targetDir, encoding: "utf8", stdio: "pipe" }),
      /Command failed/
    );
  });
});

runTest("static content forms are SCM-safe and render from front matter", () => {
  for (const moduleName of [null, "static-mail-gateway", "phpmailer-endpoint", "headless-wp-forms"]) {
    withTempDir((tempDir) => {
      const targetDir = path.join(tempDir, "site");
      const result = collectCompositionOperations(repoRoot, {
        targetDir,
        projectName: "Example Site",
        profile: "static-content-site",
        modules: moduleName ? [moduleName] : [],
        policies: []
      });
      applyOperations(targetDir, result.operations);

      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
      assert.equal(pkg.scripts.build, "node build.js");
      const contactPath = path.join(targetDir, "content", "kontakt", "index.md");
      const rendererPath = path.join(targetDir, "templates", "contact-form-renderer.js");
      const formPath = path.join(targetDir, "templates", "contact-form.js");
      assert.equal(fs.existsSync(rendererPath), true);
      if (!moduleName) {
        assert.equal(fs.existsSync(contactPath), false);
        assert.equal(fs.existsSync(formPath), false);
        const renderPage = require(path.join(targetDir, "templates", "page.js"));
        assert.throws(
          () => renderPage({}, { title: "Contact", body_html: "", form: { endpoint: "/send" } }),
          /declares `form` front matter.*templates\/contact-form\.js is missing/
        );
        assert.doesNotThrow(() => renderPage({}, { title: "No form", body_html: "" }));
        return;
      }

      const contact = fs.readFileSync(contactPath, "utf8");
      const body = contact.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      assert.doesNotMatch(body, /<\/?[a-z][^>]*>/i, `${moduleName} contact body contains raw HTML`);
      assert.match(contact, /\nform:\r?\n/);

      const wrapperSource = fs.readFileSync(formPath, "utf8");
      assert.match(wrapperSource, /module\.exports = require\("\.\/contact-form-renderer\.js"\);/);
      const renderForm = require(formPath);
      assert.equal(renderForm, require(rendererPath));
      const config = moduleName === "phpmailer-endpoint"
        ? { transport: "formdata", endpoint: "/mail/send.php", fields: [{ name: "email", type: "email", label: "Email" }] }
        : { transport: "json", endpoint: "https://forms.example.test/send", fields: [{ name: "email", type: "email", label: "Email" }] };
      const html = renderForm(config);
      assert.match(html, /<form id="contactForm"/);
      const renderPage = require(path.join(targetDir, "templates", "page.js"));
      assert.match(renderPage({}, { title: "Contact", body_html: "", form: config }), /<form id="contactForm"/);
      assert.match(html, /<input[^>]+name="email"/);
      const validNames = renderForm({
        endpoint: "/send",
        fields: ["first-name", "field_1", "A9"].map((name) => ({ name }))
      });
      for (const name of ["first-name", "field_1", "A9"]) {
        assert.match(validNames, new RegExp(`name="${name}"`));
      }
      for (const invalidField of [
        undefined,
        null,
        "email",
        {},
        { name: "" },
        { name: "two words" },
        { name: "email.address" },
        { name: "<email>" },
        { name: 42 }
      ]) {
        assert.throws(
          () => renderForm({ endpoint: "/send", fields: [invalidField] }),
          /form\.fields\[0\](?: must be an object|\.name must be a non-empty string|\.name must contain only)/
        );
      }
      if (moduleName === "phpmailer-endpoint") assert.match(html, /action="\/mail\/send\.php" method="post"/);
      else {
        assert.match(html, /action="" method="post" data-action="https:\/\/forms\.example\.test\/send"/);
        assert.match(html, /<noscript>/);
      }

      // Every renderer fails the build on absent or unsafe configuration rather
      // than silently emitting a non-functional or dangerous form action.
      for (const invalidEndpoint of [
        undefined,
        "",
        " \t ",
        "javascript:alert(1)",
        "//evil.example/send",
        "..\\\\send",
        "/send\nnow",
        "\n/send",
        "/send\r"
      ]) {
        assert.throws(
          () => renderForm({ endpoint: invalidEndpoint }),
          /form\.endpoint (?:is required|must be a (?:safe|valid) HTTP\(S\) or relative URL)/
        );
      }
      for (const invalidPrivacyUrl of ["data:text/html,unsafe", "\n/privacy", "/privacy\t"]) {
        assert.throws(
          () => renderForm({ endpoint: "/send", privacy_url: invalidPrivacyUrl }),
          /form\.privacy_url must be a (?:safe|valid) HTTP\(S\) or relative URL/
        );
      }
      assert.doesNotMatch(renderForm({ endpoint: "/send", privacy_url: " \t " }), /href=/);
      assert.match(renderForm({ endpoint: "/send", recipient: "hello@example.com" }), /mailto:hello@example\.com/);
      assert.match(renderForm({ endpoint: "/send" }), /action="" method="post"/);
      assert.doesNotMatch(renderForm({ endpoint: "/send" }), /method="get"/);

      const escaped = renderForm({
        endpoint: '/send?next="contact"&tag=<lead>',
        privacy_url: '/privacy?source="contact"&kind=<form>'
      });
      assert.match(escaped, /data-action="\/send\?next=&quot;contact&quot;&amp;tag=&lt;lead&gt;"/);
      assert.match(escaped, /href="\/privacy\?source=&quot;contact&quot;&amp;kind=&lt;form&gt;"/);
      assert.doesNotMatch(escaped, /data-action="\/send\?next="contact"/);
      assert.doesNotMatch(escaped, /href="\/privacy\?source="contact"/);
    });
  }
});

runTest("generates a static content site with npm CI defaults", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Example Site",
      profile: "static-content-site"
    });

    applyOperations(targetDir, result.operations);

    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    const ci = fs.readFileSync(
      path.join(targetDir, ".github", "workflows", "ci.yml"),
      "utf8"
    );

    assert.equal(result.packageManager, "npm");
    assert.equal(pkg.scripts.test, "node --test");
    assert.match(ci, /actions\/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5/);
    assert.match(ci, /actions\/setup-node@a0853c24544627f65ddf259abe73b1d18a591444 # v5/);
    assert.match(ci, /permissions:\s+contents: read/);
    assert.match(ci, /node-version: 24/);
    assert.match(ci, /npm ci/);
    assert.match(ci, /npm test/);
    assert.match(ci, /npm run build/);
    assert.match(ci, /npm run validate:content/);
    assert.doesNotMatch(ci, /pnpm/);
  });
});

runTest("rejects picking more than one mail strategy", () => {
  const composition = resolveComposition(repoRoot, {
    profile: "static-content-site",
    modules: ["phpmailer-endpoint", "headless-wp-forms"]
  });

  assert.ok(
    composition.errors.some((entry) => entry.includes("conflicts with")),
    JSON.stringify(composition.errors)
  );
});

runTest("rejects npm dependencies aimed at a manifest nobody provides", () => {
  withTempDir((tempDir) => {
    copyCatalog(repoRoot, tempDir);
    const target = path.join(tempDir, "modules", "integration", "subscription-center-node", "module.json");
    const manifest = JSON.parse(fs.readFileSync(target, "utf8"));
    manifest.npmDependencies.target = "apps/nowhere/package.json";
    fs.writeFileSync(target, JSON.stringify(manifest, null, 2), "utf8");
    fs.cpSync(path.join(repoRoot, "templates"), path.join(tempDir, "templates"), { recursive: true });

    assert.throws(
      () => collectCompositionOperations(tempDir, {
        targetDir: path.join(tempDir, "out"),
        projectName: "SC",
        runtime: "node",
        modules: ["subscription-center-node"],
        policies: []
      }),
      /no runtime or module provides that file/
    );
  });
});

runTest("lists composition catalog entries", () => {
  assert.ok(listProfiles(repoRoot).some((entry) => entry.name === "saas-web-app"));
  assert.ok(listRuntimes(repoRoot).some((entry) => entry.name === "python"));
  assert.ok(listModules(repoRoot, { runtime: "rust" }).some((entry) => entry.name === "tauri"));
  assert.ok(listPolicies(repoRoot).some((entry) => entry.name === "security-baseline"));
});

runTest("resolves composition defaults and rules", () => {
  const composition = resolveComposition(repoRoot, {
    profile: "desktop-app"
  });

  assert.equal(composition.runtime.manifest.name, "rust");
  assert.deepEqual(
    composition.modules.map((entry) => entry.manifest.name),
    ["tauri", "react", "sqlite"]
  );
  assert.ok(composition.errors.length === 0);
});

runTest("lists stack modules for the python variant", () => {
  const stacks = listStacks(repoRoot, "python").map((entry) => entry.name);
  assert.deepEqual(stacks, [
    "fastapi",
    "single-container",
    "playwright-pdf",
    "htmx",
    "mcp-python",
    "alembic",
    "liquibase",
    "postgres",
    "sqlite"
  ]);
});

runTest("generates a react repository with agents metadata mirrors and ci", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "react-app");
    const result = collectOperations(repoRoot, {
      targetDir,
      variant: "react",
      projectName: "React App",
      withCi: true,
      withMirrorFiles: true,
      packageManager: "pnpm"
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "AGENTS.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "CLAUDE.md")), true);
    assert.equal(
      fs.existsSync(path.join(targetDir, ".github", "copilot-instructions.md")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, ".github", "workflows", "ci.yml")),
      true
    );

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Repository type: `react`/);
    assert.match(agents, /React Overlay/);
    assert.match(agents, /`dev`: `pnpm run dev`/);
    const ci = fs.readFileSync(
      path.join(targetDir, ".github", "workflows", "ci.yml"),
      "utf8"
    );
    assert.match(ci, /corepack enable && pnpm install/);
    assert.match(ci, /pnpm run test/);

    const doctorResult = doctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
  });
});

runTest("keeps fullstack container context secret-safe and PostgreSQL 18 compatible", () => {
  const moduleDir = path.join(repoRoot, "modules", "deploy", "single-container-fullstack");
  const dockerignore = fs.readFileSync(path.join(moduleDir, "files", ".dockerignore.tmpl"), "utf8");
  assert.match(dockerignore, /\*\*\/\.env/);
  assert.match(dockerignore, /!\*\*\/\.env\.example/);
  assert.match(dockerignore, /\*\*\/\*\.pem/);
  assert.match(dockerignore, /\*\*\/secrets\/\*\*/);

  const compose = fs.readFileSync(path.join(moduleDir, "files", "docker-compose.yml.tmpl"), "utf8");
  assert.match(compose, /postgres_data:\/var\/lib\/postgresql(?:\r?\n|$)/);
  assert.doesNotMatch(compose, /\/var\/lib\/postgresql\/data/);
  assert.doesNotMatch(compose, /ports:\s*\r?\n\s*- ["']?5432/);

  const manifest = JSON.parse(fs.readFileSync(path.join(moduleDir, "module.json"), "utf8"));
  assert.ok(manifest.rules.some((rule) => rule.message.includes("migrate PostgreSQL 16 data")));
});

runTest("generates a Next.js flat ESLint configuration", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "next-app");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Next App",
      runtime: "node",
      modules: ["nextjs"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    const webPackage = JSON.parse(fs.readFileSync(path.join(targetDir, "apps", "web", "package.json"), "utf8"));
    assert.equal(webPackage.scripts.lint, "eslint .");
    assert.equal(webPackage.devDependencies.eslint, "^10.14.0");
    assert.equal(webPackage.devDependencies["@eslint/js"], "^10.0.1");
    assert.equal(webPackage.devDependencies["typescript-eslint"], "^8.72.1");
    assert.equal(webPackage.devDependencies["eslint-config-next"], undefined);

    const eslintConfigPath = path.join(targetDir, "apps", "web", "eslint.config.mjs");
    assert.equal(fs.existsSync(eslintConfigPath), true);
    const eslintConfig = fs.readFileSync(eslintConfigPath, "utf8");
    assert.match(eslintConfig, /from "@eslint\/js"/);
    assert.match(eslintConfig, /from "typescript-eslint"/);
    assert.match(eslintConfig, /js\.configs\.recommended/);
    assert.match(eslintConfig, /tseslint\.configs\.recommended/);
    assert.match(eslintConfig, /globalIgnores/);
    assert.match(eslintConfig, /\.next\/\*\*/);
    assert.match(eslintConfig, /out\/\*\*/);
    assert.match(eslintConfig, /build\/\*\*/);
    assert.match(eslintConfig, /next-env\.d\.ts/);
  });
});

runTest("preserves Next.js public assets in fullstack container templates", () => {
  const nextjsDir = path.join(repoRoot, "modules", "frontend", "nextjs");
  const nextjsManifest = JSON.parse(fs.readFileSync(path.join(nextjsDir, "module.json"), "utf8"));
  assert.ok(nextjsManifest.requiredFiles.includes("apps/web/public/.gitkeep"));
  assert.equal(fs.existsSync(path.join(nextjsDir, "files", "apps", "web", "public", ".gitkeep")), true);

  const fullstackDockerfiles = [
    path.join(repoRoot, "modules", "deploy", "single-container-fullstack", "files", "Dockerfile.tmpl"),
    path.join(repoRoot, "modules", "deploy", "single-container", "files", "Dockerfile.fullstack.tmpl")
  ];
  for (const dockerfilePath of fullstackDockerfiles) {
    const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
    assert.match(
      dockerfile,
      /COPY --from=frontend-builder --chown=appuser:appuser \/workspace\/apps\/web\/public \.\/public\/app/
    );
    assert.match(
      dockerfile,
      /RUN if \[ -f package-lock\.json \]; then npm ci; else npm install; fi/
    );
  }
});

runTest("generates a composed python repository from profile runtime modules and policies", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "saas-python");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SaaS Python",
      profile: "saas-web-app",
      runtime: "python",
      modules: ["htmx", "mcp-python", "playwright-pdf", "single-container"],
      policies: ["mirror-instructions"],
      withCi: true
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "src", "saas_python", "interfaces", "http", "app.py")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "saas_python", "interfaces", "mcp", "__init__.py")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "templates", "index.html")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "templates", "pdf", "README.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "migrations", "README.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "Dockerfile")), true);
    assert.equal(fs.existsSync(path.join(targetDir, ".dockerignore")), true);
    const dockerfile = fs.readFileSync(path.join(targetDir, "Dockerfile"), "utf8");
    assert.match(dockerfile, /python:3\.14-slim@sha256:ac25e5af/);
    assert.match(dockerfile, /COPY \. \/app/);
    assert.match(dockerfile, /--no-cache-dir/);
    assert.match(dockerfile, /USER appuser/);
    const dockerignore = fs.readFileSync(path.join(targetDir, ".dockerignore"), "utf8");
    assert.match(dockerignore, /\*\*\/\.env\.\*/);
    assert.match(dockerignore, /!\*\*\/\.env\.example/);
    assert.match(dockerignore, /\*\*\/\*\.key/);
    const dependabotPath = path.join(targetDir, ".github", "dependabot.yml");
    assert.equal(fs.existsSync(dependabotPath), true);
    const dependabot = fs.readFileSync(dependabotPath, "utf8");
    const dependabotUpdates = [...dependabot.matchAll(/- package-ecosystem: ([^\r\n]+)\r?\n\s+directory: "([^"]+)"/g)]
      .map((match) => `${match[1]}:${match[2]}`);
    assert.deepEqual(dependabotUpdates, [
      "docker:/",
      "github-actions:/",
      "pip:/"
    ]);
    assert.doesNotMatch(dependabot, /package-ecosystem: (?:npm|cargo|composer)/);
    assert.doesNotMatch(dependabot, /directory: "\/(?:apps\/web|packages\/lib|apps\/api|mail)"/);
    assert.equal(fs.existsSync(path.join(targetDir, "CLAUDE.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, ".github", "workflows", "ci.yml")), true);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.profile, "saas-web-app");
    assert.equal(metadata.runtime, "python");
    assert.deepEqual(metadata.policies, ["security-baseline", "ci", "privacy-baseline", "performance-baseline", "mirror-instructions"]);

    const envExample = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(envExample, /DATABASE_URL=postgresql:\/\/app:app@localhost:5432\/saas-python/);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
    assert.equal(doctorResult.profile, "saas-web-app");
    assert.equal(doctorResult.runtime, "python");
  });
});

runTest("generates a composed chrome-mv3 browser extension repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "browser-ext");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Browser Ext",
      profile: "browser-extension",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // Extension-specific files from the chrome-mv3 module must land at repo root.
    assert.equal(fs.existsSync(path.join(targetDir, "manifest.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "vite.config.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "tsconfig.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "background", "background.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "popup", "popup.html")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "popup", "popup.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "shared", "messages.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "public", "icons", "README.md")), true);

    // The MV3 manifest must name the project and declare an MV3 service worker.
    const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, "manifest.json"), "utf8"));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.name, "Browser Ext");
    assert.equal(manifest.background.service_worker, "src/background/background.ts");

    // The module must override the runtime's stub package.json so vite/crxjs are present.
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.ok(pkg.devDependencies["@crxjs/vite-plugin"]);
    assert.ok(pkg.devDependencies.vite);
    assert.equal(pkg.scripts.dev, "vite");

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.profile, "browser-extension");
    assert.equal(metadata.runtime, "node");
    assert.deepEqual(metadata.modules, ["chrome-mv3"]);
    assert.ok(metadata.policies.includes("security-baseline"));

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Module: Chrome MV3 Extension/);
    assert.match(agents, /Profile: Browser Extension/);
  });
});

runTest("generates a composed boardgame.io game repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "board-game");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "My Card Game",
      profile: "board-game",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // Engine files from the boardgame-io-core module (the stack anchor).
    assert.equal(fs.existsSync(path.join(targetDir, "src", "game", "game.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "game", "moves.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "tests", "game.test.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "tsconfig.json")), true);

    // Server + React client come from the profile's default modules.
    assert.equal(fs.existsSync(path.join(targetDir, "src", "server", "index.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "server", "storage.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "client", "App.tsx")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "client", "Board.tsx")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "index.html")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "vite.config.ts")), true);

    // The anchor package.json must carry the full stack: engine + React toolchain.
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.ok(pkg.dependencies["boardgame.io"]);
    assert.ok(pkg.dependencies.react);
    assert.equal(pkg.overrides["boardgame.io"]["@koa/cors"], "^5.0.0");
    assert.equal(pkg.overrides["boardgame.io"]["koa-socket-2"]["socket.io"], "^4.8.4");
    assert.equal(pkg.overrides["boardgame.io"]["react-cookies"].cookie, "^1.0.2");
    assert.equal(pkg.overrides["boardgame.io"].svelte, "^5.57.3");
    assert.equal(pkg.scripts.test, "vitest run");
    assert.equal(pkg.scripts.serve, "tsx watch src/server/index.ts");

    // The rendered game must name the project slug and keep secret state filtered.
    const gameSource = fs.readFileSync(path.join(targetDir, "src", "game", "game.ts"), "utf8");
    assert.match(gameSource, /name: 'my-card-game'/);
    assert.match(gameSource, /PlayerView\.STRIP_SECRETS/);

    // The server must whitelist origins and wire env-selected persistence.
    const serverSource = fs.readFileSync(path.join(targetDir, "src", "server", "index.ts"), "utf8");
    assert.match(serverSource, /Origins\.LOCALHOST/);
    assert.match(serverSource, /db: await createStorage\(\)/);

    // The storage adapter must offer a persistent FlatFile path, not in-memory only.
    const storageSource = fs.readFileSync(path.join(targetDir, "src", "server", "storage.ts"), "utf8");
    assert.match(storageSource, /FlatFile/);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.profile, "board-game");
    assert.equal(metadata.runtime, "node");
    assert.deepEqual(metadata.modules, ["boardgame-io-server", "boardgame-io-react", "boardgame-io-core"]);
    assert.ok(metadata.policies.includes("game-fairness-baseline"));

    // The fairness policy must materialise as a governance doc.
    assert.equal(
      fs.existsSync(path.join(targetDir, "docs", "policies", "game-fairness-baseline.md")),
      true
    );

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Module: boardgame.io Core/);
    assert.match(agents, /Module: boardgame.io Server/);
    assert.match(agents, /Module: boardgame.io React Client/);
    assert.match(agents, /Profile: Board Game/);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
    assert.equal(doctorResult.profile, "board-game");
  });
});

runTest("composes the optional boardgame.io bot module with ai.enumerate", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "board-game-bot");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Bot Arena",
      profile: "board-game",
      modules: ["boardgame-io-bot"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "src", "ai", "enumerate.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "ai", "play-bot.ts")), true);

    const enumerateSource = fs.readFileSync(path.join(targetDir, "src", "ai", "enumerate.ts"), "utf8");
    assert.match(enumerateSource, /export function enumerate/);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.ok(metadata.modules.includes("boardgame-io-bot"));

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Module: boardgame.io Bots/);
  });
});

runTest("generates a composed realtime-session repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "realtime-session");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Card Coaching",
      profile: "realtime-session",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // Server (anchor) + shared state machine + React client.
    assert.equal(fs.existsSync(path.join(targetDir, "src", "shared", "types.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "server", "session.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "server", "index.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "client", "App.tsx")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "tests", "session.test.ts")), true);

    // The anchor package.json must carry Socket.IO (server + client) and the React toolchain.
    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.ok(pkg.dependencies["socket.io"]);
    assert.ok(pkg.dependencies["socket.io-client"]);
    assert.ok(pkg.dependencies.react);

    // The draw must be server-side and crypto-fair (randomInt from node:crypto).
    const sessionSource = fs.readFileSync(path.join(targetDir, "src", "server", "session.ts"), "utf8");
    assert.match(sessionSource, /from 'node:crypto'/);
    assert.match(sessionSource, /randomInt\(/);

    // Identity must be server-trusted via a token middleware.
    const serverSource = fs.readFileSync(path.join(targetDir, "src", "server", "index.ts"), "utf8");
    assert.match(serverSource, /io\.use\(/);
    assert.match(serverSource, /resolveToken/);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.profile, "realtime-session");
    assert.deepEqual(metadata.modules, ["socketio-session", "socketio-react"]);
    assert.ok(metadata.policies.includes("realtime-authority-baseline"));

    assert.equal(
      fs.existsSync(path.join(targetDir, "docs", "policies", "realtime-authority-baseline.md")),
      true
    );

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Module: Socket.IO Session Server/);
    assert.match(agents, /Module: Socket.IO React Client/);
    assert.match(agents, /Profile: Realtime Session/);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
    assert.equal(doctorResult.profile, "realtime-session");
  });
});

runTest("generates a composed tauri desktop repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "tauri-desktop");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Desktop Hub",
      profile: "desktop-app",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "Cargo.toml")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "main.rs")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "ui", "App.tsx")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src-tauri", "tauri.conf.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src-tauri", "src", "commands", "mod.rs")), true);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.runtime, "rust");
    assert.deepEqual(metadata.modules, ["tauri", "react", "sqlite"]);
  });
});

runTest("generates a composed tauri+svelte desktop repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "tauri-svelte");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Svelte Desktop",
      profile: "desktop-app-svelte",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "Cargo.toml")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "ui", "App.svelte")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src-tauri", "tauri.conf.json")), true);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.equal(metadata.runtime, "rust");
    assert.deepEqual(metadata.modules, ["tauri", "svelte", "sqlite"]);
  });
});

runTest("generates a composed tauri+sveltekit desktop repository", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "tauri-sveltekit");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SvelteKit Desktop",
      profile: "desktop-app-sveltekit",
      policies: []
    });

    applyOperations(targetDir, result.operations);

    assert.equal(fs.existsSync(path.join(targetDir, "Cargo.toml")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "vite.config.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "app.html")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "routes", "+page.svelte")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src", "routes", "+layout.ts")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "src-tauri", "tauri.conf.json")), true);

    const viteConfig = fs.readFileSync(path.join(targetDir, "vite.config.ts"), "utf8");
    assert.match(viteConfig, /pages: "dist"/);
    assert.match(viteConfig, /adapter-static/);

    const tauriConfig = JSON.parse(fs.readFileSync(path.join(targetDir, "src-tauri", "tauri.conf.json"), "utf8"));
    assert.equal(tauriConfig.build.frontendDist, "../dist");

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.deepEqual(metadata.modules, ["tauri", "sveltekit-static", "sqlite"]);
  });
});

runTest("desktop-app-svelte profile resolves with rust runtime", () => {
  const composition = resolveComposition(repoRoot, { profile: "desktop-app-svelte" });
  assert.equal(composition.runtime.manifest.name, "rust");
  assert.deepEqual(
    composition.modules.map((entry) => entry.manifest.name),
    ["tauri", "svelte", "sqlite"]
  );
  assert.deepEqual(composition.errors, []);
});

runTest("desktop-app-sveltekit profile resolves with rust runtime", () => {
  const composition = resolveComposition(repoRoot, { profile: "desktop-app-sveltekit" });
  assert.equal(composition.runtime.manifest.name, "rust");
  assert.deepEqual(
    composition.modules.map((entry) => entry.manifest.name),
    ["tauri", "sveltekit-static", "sqlite"]
  );
  assert.deepEqual(composition.errors, []);
});

runTest("tauri module accepts non-react frontends without errors", () => {
  const composition = resolveComposition(repoRoot, {
    runtime: "rust",
    modules: ["tauri", "svelte"]
  });
  assert.deepEqual(composition.errors, []);
});

runTest("composes the subscription-center-rust integration for an Axum service", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "sc-rust");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SC Rust",
      runtime: "rust",
      // The OIDC layer mounts onto an Axum router, so it cannot stand alone.
      modules: ["axum", "subscription-center-rust"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    // OIDC relying-party source lands under src/auth, plus the registration doc.
    for (const file of ["mod.rs", "config.rs", "oidc.rs", "session.rs", "router.rs"]) {
      assert.equal(fs.existsSync(path.join(targetDir, "src", "auth", file)), true);
    }
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "subscription-center.md")), true);

    // The flow must be Authorization Code + PKCE (S256) validated against JWKS.
    const oidc = fs.readFileSync(path.join(targetDir, "src", "auth", "oidc.rs"), "utf8");
    assert.match(oidc, /code_challenge_method/);
    assert.match(oidc, /Algorithm::ES256/);
    assert.match(oidc, /set_audience/);
    assert.match(oidc, /nonce mismatch/);

    // Session-kill must drop every session for a uid.
    const session = fs.readFileSync(path.join(targetDir, "src", "auth", "session.rs"), "utf8");
    assert.match(session, /fn kill_uid/);

    // The shared SC/KanIDM env contract must reach .env.example.
    const env = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(env, /OPENID_ISSUER_URL=/);
    assert.match(env, /SESSION_KILL_SECRET=/);

    // postgres arrives through axum's `implies`, without being asked for.
    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.deepEqual(metadata.modules, ["axum", "subscription-center-rust", "postgres"]);

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Module: SubscriptionCenter/);

    // The OIDC crates must reach Cargo.toml without a hand-edit.
    const cargoToml = fs.readFileSync(path.join(targetDir, "Cargo.toml"), "utf8");
    assert.match(cargoToml, /jsonwebtoken = \{ version = "11", default-features = false, features = \["aws_lc_rs"\] \}/);
    assert.match(cargoToml, /reqwest = \{ version = "0\.13", default-features = false, features = \["json", "rustls"\] \}/);
    assert.doesNotMatch(cargoToml, /webpki-roots/);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
  });
});

runTest("composes the subscription-center-fastapi integration over fastapi", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "sc-fastapi");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SC Api",
      runtime: "python",
      modules: ["fastapi", "subscription-center-fastapi"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    const authDir = path.join(targetDir, "src", "sc_api", "interfaces", "http", "auth");
    for (const file of ["__init__.py", "config.py", "oidc.py", "session.py", "session_kill.py", "router.py"]) {
      assert.equal(fs.existsSync(path.join(authDir, file)), true);
    }
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "subscription-center.md")), true);

    // ID-token validation: ES256 + audience + issuer + nonce.
    const oidc = fs.readFileSync(path.join(authDir, "oidc.py"), "utf8");
    assert.match(oidc, /ES256/);
    assert.match(oidc, /code_challenge_method/);

    const env = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(env, /SESSION_KILL_SECRET=/);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.deepEqual(metadata.modules, ["fastapi", "subscription-center-fastapi"]);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
  });
});

runTest("composes the subscription-center-node integration for an Express backend", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "sc-node");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SC Node",
      runtime: "node",
      modules: ["subscription-center-node"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    for (const file of ["index.ts", "config.ts", "oidc.ts", "session.ts", "router.ts"]) {
      assert.equal(fs.existsSync(path.join(targetDir, "src", "auth", file)), true);
    }
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "subscription-center.md")), true);

    const router = fs.readFileSync(path.join(targetDir, "src", "auth", "router.ts"), "utf8");
    assert.match(router, /\/internal\/session-kill/);
    assert.match(router, /timingSafeEqual/);
    const oidc = fs.readFileSync(path.join(targetDir, "src", "auth", "oidc.ts"), "utf8");
    assert.match(oidc, /enableNonRepudiationChecks\(configuration\)/);

    const env = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(env, /SESSION_KILL_SECRET=/);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
  });
});

runTest("composes the subscription-center-sveltekit integration over sveltekit", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "sc-svelte");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "SC Web",
      runtime: "node",
      modules: ["sveltekit", "subscription-center-sveltekit"],
      policies: []
    });

    applyOperations(targetDir, result.operations);

    const webSrc = path.join(targetDir, "apps", "web", "src");
    assert.equal(fs.existsSync(path.join(webSrc, "hooks.server.ts")), true);
    assert.equal(fs.existsSync(path.join(webSrc, "lib", "server", "oidc.ts")), true);
    assert.equal(fs.existsSync(path.join(webSrc, "routes", "auth", "callback", "+server.ts")), true);
    assert.equal(
      fs.existsSync(path.join(webSrc, "routes", "internal", "session-kill", "+server.ts")),
      true
    );
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "subscription-center.md")), true);

    const kill = fs.readFileSync(
      path.join(webSrc, "routes", "internal", "session-kill", "+server.ts"),
      "utf8"
    );
    // Bearer check must be constant-time.
    assert.match(kill, /safeEqual/);
    const oidc = fs.readFileSync(path.join(webSrc, "lib", "server", "oidc.ts"), "utf8");
    assert.match(oidc, /enableNonRepudiationChecks\(configuration\)/);
    const config = fs.readFileSync(path.join(webSrc, "lib", "server", "config.ts"), "utf8");
    assert.match(config, /from "\$app\/env\/private"/);
    assert.doesNotMatch(config, /process\.env/);
    assert.equal(fs.existsSync(path.join(webSrc, "env.ts")), true);

    const env = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(env, /OPENID_ISSUER_URL=/);

    const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
    assert.deepEqual(metadata.modules, ["sveltekit", "subscription-center-sveltekit"]);

    const doctorResult = compositionDoctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
  });
});

runTest("generates variant specific python package paths", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "python-app");
    const result = collectOperations(repoRoot, {
      targetDir,
      variant: "python",
      projectName: "Data Tools",
      stacks: ["fastapi", "postgres", "alembic", "mcp-python", "playwright-pdf", "single-container"],
      withCi: false,
      withMirrorFiles: false,
      packageManager: "uv"
    });

    applyOperations(targetDir, result.operations);

    assert.equal(
      fs.existsSync(path.join(targetDir, "src", "data_tools", "__init__.py")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "src", "data_tools", "main.py")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "src", "data_tools", "interfaces", "http", "app.py")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "src", "data_tools", "interfaces", "mcp", "__init__.py")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "migrations", "README.md")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(targetDir, "templates", "pdf", "README.md")),
      true
    );
    assert.equal(fs.existsSync(path.join(targetDir, "Dockerfile")), true);
    const dockerfile = fs.readFileSync(path.join(targetDir, "Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY \. \/app/);
    assert.match(dockerfile, /--no-cache-dir/);
    assert.match(dockerfile, /USER appuser/);
    const dockerignore = fs.readFileSync(path.join(targetDir, ".dockerignore"), "utf8");
    assert.match(dockerignore, /\*\*\/\.env\.\*/);
    assert.match(dockerignore, /!\*\*\/\.env\.example/);
    assert.match(dockerignore, /\*\*\/secrets\/\*\*/);
    assert.equal(
      fs.existsSync(path.join(targetDir, ".github", "workflows", "ci.yml")),
      false
    );
    assert.equal(fs.existsSync(path.join(targetDir, "CLAUDE.md")), false);

    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");
    assert.match(agents, /Repository type: `python`/);
    assert.match(agents, /Selected stack modules:/);
    assert.match(agents, /Python Overlay/);
    assert.match(agents, /Stack Module: FastAPI/);
    assert.match(agents, /`serve`: `uv run fastapi dev src\/data_tools\/interfaces\/http\/app.py`/);

    const metadata = JSON.parse(
      fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8")
    );
    assert.deepEqual(metadata.stacks, [
      "fastapi",
      "single-container",
      "playwright-pdf",
      "mcp-python",
      "alembic",
      "postgres"
    ]);

    const envExample = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
    assert.match(envExample, /DATABASE_URL=postgresql:\/\/app:app@localhost:5432\/data-tools/);

    const readme = fs.readFileSync(path.join(targetDir, "README.md"), "utf8");
    assert.match(readme, /Selected stack modules:/);

    const doctorResult = doctor(repoRoot, targetDir);
    assert.equal(doctorResult.ok, true);
    assert.deepEqual(doctorResult.stacks, [
      "fastapi",
      "single-container",
      "playwright-pdf",
      "mcp-python",
      "alembic",
      "postgres"
    ]);
  });
});

runTest("doctor reports missing files", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "broken");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, ".agentum-template.json"),
      JSON.stringify({
        projectName: "Broken",
        variant: "node",
        stacks: [],
        packageManager: "pnpm",
        withCi: false,
        withMirrorFiles: false
      }),
      "utf8"
    );

    const result = doctor(repoRoot, targetDir);
    assert.equal(result.ok, false);
    assert.ok(result.results.some((entry) => entry.ok === false));
  });
});

runTest("scan detects major variants", () => {
  withTempDir((tempDir) => {
    const nextDir = path.join(tempDir, "next-app");
    fs.mkdirSync(nextDir, { recursive: true });
    fs.writeFileSync(
      path.join(nextDir, "package.json"),
      JSON.stringify({ dependencies: { next: "15.0.0", react: "19.0.0" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(nextDir, "next.config.ts"), "export default {};\n", "utf8");

    const pythonDir = path.join(tempDir, "python-app");
    fs.mkdirSync(pythonDir, { recursive: true });
    fs.writeFileSync(path.join(pythonDir, "pyproject.toml"), "[project]\nname='demo'\n", "utf8");

    const wpDir = path.join(tempDir, "wp-plugin");
    fs.mkdirSync(path.join(wpDir, "includes"), { recursive: true });
    fs.writeFileSync(
      path.join(wpDir, "wordpress-plugin.php"),
      "<?php\n/**\n * Plugin Name: Demo Plugin\n */\n",
      "utf8"
    );
    fs.writeFileSync(path.join(wpDir, "composer.json"), "{\"autoload\":{\"psr-4\":{\"App\\\\\":\"src/\"}}}", "utf8");
    fs.writeFileSync(path.join(wpDir, "includes", "bootstrap.php"), "<?php\nadd_action('init', static function(){});\n", "utf8");

    const nextScan = scanRepository(repoRoot, nextDir);
    const pythonScan = scanRepository(repoRoot, pythonDir);
    const wpScan = scanRepository(repoRoot, wpDir);

    assert.equal(nextScan.detectedVariant, "nextjs");
    assert.equal(pythonScan.detectedVariant, "python");
    assert.equal(wpScan.detectedVariant, "wordpress-plugin");
    assert.equal(wpScan.projectStyle, "wordpress-plugin");
  });
});

runTest("retrofit plan classifies add merge manual and present files", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "existing-react");
    fs.mkdirSync(path.join(targetDir, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(targetDir, "vite.config.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(path.join(targetDir, "README.md"), "# Existing App\n", "utf8");
    fs.writeFileSync(path.join(targetDir, ".gitignore"), "node_modules/\n", "utf8");
    fs.writeFileSync(path.join(targetDir, ".env.example"), "APP_ENV=development\n", "utf8");
    fs.writeFileSync(path.join(targetDir, "AGENTS.md"), "# Custom Rules\n", "utf8");
    fs.writeFileSync(path.join(targetDir, ".github", "workflows", "ci.yml"), "name: Existing CI\n", "utf8");

    const plan = buildRetrofitPlan(repoRoot, targetDir, {
      withCi: true,
      withMirrorFiles: true
    });

    assert.equal(plan.variant, "react");
    assert.ok(plan.presentGovernance.includes(".gitignore"));
    assert.ok(plan.presentGovernance.includes(".env.example"));
    assert.ok(plan.missingFiles.includes("docs/security-checklist.md"));
    assert.ok(plan.proposedOperations.some((item) => item.kind === "merge" && item.file === "README.md"));
    assert.ok(plan.proposedOperations.some((item) => item.kind === "merge" && item.file === ".gitignore"));
    assert.ok(plan.proposedOperations.some((item) => item.kind === "add" && item.file === ".agentum-template.json"));
    assert.ok(plan.manualReviewItems.some((item) => item.file === "AGENTS.md"));
    assert.ok(plan.manualReviewItems.some((item) => item.file === ".github/workflows/ci.yml"));
  });
});

runTest("retrofit apply adds and merges without overwriting manual files", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "legacy-node");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { typescript: "5.0.0" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(targetDir, "tsconfig.json"), "{ }\n", "utf8");
    fs.writeFileSync(path.join(targetDir, "README.md"), "# Legacy Node\n", "utf8");
    fs.writeFileSync(path.join(targetDir, ".gitignore"), "dist/\n", "utf8");
    fs.writeFileSync(path.join(targetDir, "AGENTS.md"), "# Keep me\n", "utf8");

    const plan = buildRetrofitPlan(repoRoot, targetDir);
    writeRetrofitPlan(repoRoot, targetDir, plan);
    applyRetrofitPlan(repoRoot, targetDir);

    const readme = fs.readFileSync(path.join(targetDir, "README.md"), "utf8");
    const gitignore = fs.readFileSync(path.join(targetDir, ".gitignore"), "utf8");
    const agents = fs.readFileSync(path.join(targetDir, "AGENTS.md"), "utf8");

    assert.match(readme, /Agentum Governance/);
    assert.match(gitignore, /node_modules\//);
    assert.equal(agents, "# Keep me\n");
    assert.equal(fs.existsSync(path.join(targetDir, ".agentum", "retrofit-plan.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "docs", "security-checklist.md")), true);
  });
});

runTest("retrofit apply rejects stale plans", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "stale-node");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { typescript: "5.0.0" }, scripts: { test: "node --test" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(targetDir, "tsconfig.json"), "{ }\n", "utf8");

    const plan = buildRetrofitPlan(repoRoot, targetDir);
    writeRetrofitPlan(repoRoot, targetDir, plan);
    fs.writeFileSync(path.join(targetDir, "README.md"), "# changed after plan\n", "utf8");

    assert.throws(() => applyRetrofitPlan(repoRoot, targetDir), /stale/i);
  });
});

runTest("refactor plan identifies hotspots and writes markdown and json", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "messy-react");
    fs.mkdirSync(path.join(targetDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(targetDir, "vite.config.ts"), "export default {};\n", "utf8");
    fs.writeFileSync(
      path.join(targetDir, "src", "Dashboard.tsx"),
      `import React, { useState } from "react";\n${"const a = 1;\n".repeat(260)}fetch("/api/data");\nexport function Dashboard(){return <div />;}\n`,
      "utf8"
    );

    const plan = buildRefactorPlan(repoRoot, targetDir);
    writeRefactorPlan(repoRoot, targetDir, plan);

    assert.ok(plan.hotspots.some((item) => item.file === "src/Dashboard.tsx"));
    assert.ok(plan.steps.length >= 2);
    assert.equal(fs.existsSync(path.join(targetDir, ".agentum", "refactor-plan.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, ".agentum", "refactor-plan.json")), true);
  });
});

runTest("wordpress refactor plan recommends adapter separation", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "wp-plugin");
    fs.mkdirSync(path.join(targetDir, "includes"), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "wordpress-plugin.php"),
      "<?php\n/**\n * Plugin Name: Demo Plugin\n */\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(targetDir, "composer.json"),
      JSON.stringify({ description: "Generated PHP project skeleton", autoload: { "psr-4": { App: "src/" } } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(targetDir, "includes", "class-api.php"),
      `<?php\nadd_action('init', static function(){});\n${"// line\n".repeat(260)}`,
      "utf8"
    );

    const plan = buildRefactorPlan(repoRoot, targetDir);
    assert.equal(plan.projectStyle, "wordpress-plugin");
    assert.ok(plan.architectureTarget.description.includes("includes/"));
    assert.ok(plan.adapterFiles.some((file) => file === "includes/class-api.php"));
    assert.ok(plan.serviceExtractionCandidates.length > 0);
  });
});

runAsyncTest("scan doctor and retrofit-plan support json output", async () => {
  return withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "json-react");
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, "package.json"),
      JSON.stringify({ dependencies: { react: "19.0.0", vite: "6.0.0" } }),
      "utf8"
    );
    fs.writeFileSync(path.join(targetDir, "vite.config.ts"), "export default {};\n", "utf8");

    const scanIo = createIoCapture();
    const retrofitIo = createIoCapture();
    const applyIo = createIoCapture();
    const doctorIo = createIoCapture();

    return Promise.resolve()
      .then(() => runCli(["scan", targetDir, "--json"], scanIo))
      .then(() => {
        const scanJson = JSON.parse(scanIo.read());
        assert.equal(scanJson.detectedVariant, "react");
        assert.ok(Array.isArray(scanJson.presentFiles));
        assert.ok(scanJson.repoFingerprint);
        assert.deepEqual(scanJson.selectedStacks, []);
      })
      .then(() => runCli(["retrofit-plan", targetDir, "--json"], retrofitIo))
      .then(() => {
        const retrofitJson = JSON.parse(retrofitIo.read());
        assert.equal(retrofitJson.status, "written");
        assert.equal(retrofitJson.variant, "react");
        assert.ok(Array.isArray(retrofitJson.proposedOperations));
        assert.equal(retrofitJson.version, 2);
        assert.equal(retrofitJson.freshness.status, "fresh");
      })
      .then(() => runCli(["retrofit-apply", targetDir], applyIo))
      .then(() => runCli(["doctor", targetDir, "--json"], doctorIo))
      .then(() => {
        const doctorJson = JSON.parse(doctorIo.read());
        assert.equal(doctorJson.ok, true);
        assert.equal(doctorJson.variant, "react");
        assert.ok(Array.isArray(doctorJson.results));
        assert.deepEqual(doctorJson.stacks, []);
      });
  });
});

runAsyncTest("cli lists stacks and generates python stack composition", async () => {
  return withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "stacked-python");
    const listIo = createIoCapture();
    const newIo = createIoCapture();
    const doctorIo = createIoCapture();

    return Promise.resolve()
      .then(() => runCli(["list-stacks", "--variant", "python"], listIo))
      .then(() => {
        const output = listIo.read();
        assert.match(output, /backend\tfastapi\t/);
        assert.match(output, /storage\tpostgres\t/);
      })
      .then(() =>
        runCli(
          [
            "new",
            targetDir,
            "--variant",
            "python",
            "--project-name",
            "Stacked Python",
            "--package-manager",
            "uv",
            "--stacks",
            "fastapi,htmx,postgres,alembic,mcp-python"
          ],
          newIo
        )
      )
      .then(() => {
        assert.equal(fs.existsSync(path.join(targetDir, "templates", "index.html")), true);
      })
      .then(() => runCli(["doctor", targetDir, "--json"], doctorIo))
      .then(() => {
        const doctorJson = JSON.parse(doctorIo.read());
        assert.deepEqual(doctorJson.stacks, ["fastapi", "htmx", "mcp-python", "alembic", "postgres"]);
      });
  });
});

runAsyncTest("cli validates explains and generates composed projects", async () => {
  return withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "composed-cli");
    const validateIo = createIoCapture();
    const explainIo = createIoCapture();
    const newIo = createIoCapture();
    const doctorIo = createIoCapture();

    return Promise.resolve()
      .then(() =>
        runCli(
          [
            "validate-stack",
            "--profile",
            "saas-web-app",
            "--runtime",
            "python",
            "--modules",
            "htmx,mcp-python,playwright-pdf,single-container",
            "--policies",
            "mirror-instructions",
            "--with-ci",
            "--json"
          ],
          validateIo
        )
      )
      .then(() => {
        const payload = JSON.parse(validateIo.read());
        assert.equal(payload.ok, true);
        assert.equal(payload.runtime, "python");
        assert.ok(payload.modules.includes("postgres"));
      })
      .then(() =>
        runCli(
          [
            "explain-stack",
            "--profile",
            "desktop-app",
            "--json"
          ],
          explainIo
        )
      )
      .then(() => {
        const payload = JSON.parse(explainIo.read());
        assert.equal(payload.runtime, "rust");
        assert.deepEqual(payload.modules, ["tauri", "react", "sqlite"]);
      })
      .then(() =>
        runCli(
          [
            "new",
            targetDir,
            "--profile",
            "saas-web-app",
            "--runtime",
            "python",
            "--project-name",
            "Composed CLI",
            "--modules",
            "htmx,mcp-python,playwright-pdf,single-container",
            "--policies",
            "mirror-instructions",
            "--with-ci"
          ],
          newIo
        )
      )
      .then(() => runCli(["doctor", targetDir, "--json"], doctorIo))
      .then(() => {
        const payload = JSON.parse(doctorIo.read());
        assert.equal(payload.profile, "saas-web-app");
        assert.equal(payload.runtime, "python");
        assert.ok(payload.modules.includes("fastapi"));
      });
  });
});

runTest("static secure forms and Friendly Captcha compose without clobbering and fail closed", () => {
  withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "site");
    const result = collectCompositionOperations(repoRoot, {
      targetDir,
      projectName: "Secure Site",
      profile: "static-content-site",
      modules: ["static-mail-gateway", "friendly-captcha", "ssm-secure-forms"],
      policies: []
    });
    applyOperations(targetDir, result.operations);
    assert.equal(compositionDoctor(repoRoot, targetDir).ok, true);

    const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8"));
    assert.equal(pkg.dependencies["@friendlycaptcha/sdk"], "1.1.5");
    assert.equal(pkg.scripts.prebuild, "node scripts/copy-captcha-assets.js");
    assert.equal(pkg.scripts["prebuild:staging"], "node scripts/copy-captcha-assets.js");
    assert.equal(pkg.scripts["prevalidate:content"], "node scripts/copy-captcha-assets.js");
    assert.match(fs.readFileSync(path.join(targetDir, "templates", "contact-form.js"), "utf8"), /module\.exports = require\("\.\/contact-form-renderer\.js"\);/);
    assert.equal(fs.existsSync(path.join(targetDir, "templates", "secure-form.js")), true);

    const sdkDir = path.join(targetDir, "node_modules", "@friendlycaptcha", "sdk");
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(path.join(sdkDir, "site.min.js"), "window.frcaptcha={attach:function(){}};\n");
    childProcess.execFileSync(process.execPath, ["scripts/copy-captcha-assets.js"], { cwd: targetDir });
    assert.match(fs.readFileSync(path.join(targetDir, "assets", "js", "vendor", "friendly-captcha.min.js"), "utf8"), /frcaptcha/);

    const contact = require(path.join(targetDir, "templates", "contact-form-renderer.js"));
    const captcha = {
      provider: "friendlycaptcha", sitekey: "public_sitekey_12345", endpoint: "eu", start_mode: "auto"
    };
    const renderedContact = contact({
      endpoint: "/mail/send", recipient: "hello@example.test", fallback_email: "hello@example.test",
      fields: [{ name: "message", label: "Message", required: true }], captcha
    });
    assert.match(renderedContact, /data-api-endpoint="https:\/\/eu\.frcapi\.com"/);
    assert.match(renderedContact, /button type="submit" class="btn" disabled/);
    assert.throws(() => contact({ endpoint: "/mail/send", captcha: { provider: "other", sitekey: "public_sitekey_12345" } }), /provider must be friendlycaptcha/);
    assert.throws(() => contact({ endpoint: "/mail/send", captcha: { provider: "friendlycaptcha", sitekey: "public_sitekey_12345", token: "secret" } }), /must never be public/);

    const secure = require(path.join(targetDir, "templates", "secure-form-renderer.js"));
    const renderedSecure = secure({
      endpoint: "/secure-form/submit", privacy_url: "/privacy/",
      fields: [{ name: "message", type: "text", label: "Message", required: true }],
      uploads: [{ slot: "attachment", label: "Attachment", max_bytes: 6291456, extensions: ["pdf"] }],
      captcha
    });
    assert.match(renderedSecure, /id="secureForm"/);
    assert.match(renderedSecure, /fieldset id="secureFormFields" disabled/);
    assert.match(renderedSecure, /data-upload-slot="attachment"/);
    assert.match(renderedSecure, /name="message" data-secure-field/);
    assert.match(renderedSecure, /id="secureFormThanks"[^>]+role="status"[^>]+tabindex="-1"/);
    assert.throws(() => secure({ endpoint: "https://evil.test/secure-form/submit", privacy_url: "/privacy/", fields: [{ name: "message" }] }), /same-origin/);
    assert.throws(() => secure({ privacy_url: "/privacy/", recipient: "attacker@example.test", fields: [{ name: "message" }] }), /must never be browser/);
    assert.throws(() => secure({ privacy_url: "/privacy/", fields: [{ name: "privacy" }] }), /reserved/);
    assert.throws(() => secure({ privacy_url: "/privacy/", fields: [{ name: "reset" }] }), /reserved/);
    assert.throws(() => secure({ privacy_url: "/privacy/", fields: [{ name: "x" }, { name: "X" }] }), /duplicates/);
    assert.throws(() => secure({ privacy_url: "/privacy/", fields: [{ name: "x" }], uploads: [{ slot: "x", extensions: ["txt"] }] }), /duplicates/);
    assert.throws(() => secure({ privacy_url: "/privacy/", fields: [{ name: "x" }], uploads: [{ slot: "a", extensions: ["txt"] }, { slot: "A", extensions: ["txt"] }] }), /duplicates/);
    const lowerLimit = secure({ privacy_url: "/privacy/", fields: [{ name: "x" }], uploads: [{ slot: "attachment", max_bytes: 1048576, extensions: ["txt"] }] });
    assert.match(lowerLimit, /One file up to 1 MiB \(1,048,576 bytes\)/);

    const profileExample = JSON.parse(fs.readFileSync(path.join(targetDir, "docs", "secure-form-profile.example.json"), "utf8"));
    assert.deepEqual(Object.keys(profileExample).sort(), ["fields", "maxFiles", "maxTotalBytes", "uploads", "version"]);
    assert.equal(profileExample.version, 1);
    assert.deepEqual(Object.keys(profileExample.fields), ["name", "email", "message", "privacy"]);
    assert.deepEqual(profileExample.fields.privacy, { label: "Privacy consent", required: true, maxChars: 1, type: "exact", value: "1" });
    assert.deepEqual(Object.keys(profileExample.uploads), ["attachment"]);
    assert.equal(profileExample.maxFiles, 1);

    const jsonDocument = (frontmatter, body = "") => `---\n${JSON.stringify(frontmatter)}\n---\n\n${body}\n`;
    fs.writeFileSync(path.join(targetDir, "content", "site.md"), jsonDocument({
      meta: { site_name: "Secure Site", site_title: "Secure Site", lang: "en", base_url: "https://example.test/" }, nav: [], contact: {}, footer: {}
    }));
    fs.writeFileSync(path.join(targetDir, "content", "startseite", "index.md"), jsonDocument({ slug: "", title: "Home" }));
    fs.writeFileSync(path.join(targetDir, "content", "datenschutz", "index.md"), jsonDocument({ slug: "privacy", title: "Privacy" }));
    fs.writeFileSync(path.join(targetDir, "content", "kontakt", "index.md"), jsonDocument({
      slug: "kontakt", title: "Contact", form: { endpoint: "/mail/send", recipient: "hello@example.test", fields: [{ name: "message" }], captcha }
    }));
    fs.writeFileSync(path.join(targetDir, "content", "sensible-anfrage", "index.md"), jsonDocument({
      slug: "sensible-anfrage", title: "Secure", extra_css: ["/secure-form.css"], secure_form: {
        endpoint: "/secure-form/submit", privacy_url: "/privacy/", fields: [{ name: "message", required: true }], captcha
      }
    }));
    const markedDir = path.join(targetDir, "node_modules", "marked");
    const yamlDir = path.join(targetDir, "node_modules", "yaml");
    fs.mkdirSync(markedDir, { recursive: true });
    fs.mkdirSync(yamlDir, { recursive: true });
    fs.writeFileSync(path.join(markedDir, "index.js"), `class Renderer {}\nconst marked = { Renderer, setOptions() {}, parse(value) { return value ? '<p>' + value + '</p>' : ''; }, lexer() { return []; } };\nmodule.exports = { marked };\n`);
    fs.writeFileSync(path.join(yamlDir, "index.js"), `module.exports = { parse: JSON.parse };\n`);
    childProcess.execFileSync(process.execPath, ["build.js"], { cwd: targetDir });
    const headers = fs.readFileSync(path.join(targetDir, "dist", "_headers"), "utf8");
    const ssmManifest = JSON.parse(fs.readFileSync(path.join(targetDir, "dist", "ssm-headers.json"), "utf8"));
    assert.match(headers, /frame-src 'self' https:\/\/eu\.frcapi\.com/);
    assert.match(ssmManifest.headers["Content-Security-Policy"], /frame-src 'self' https:\/\/eu\.frcapi\.com/);
    assert.match(headers, /connect-src 'self'[^;]*https:\/\/eu\.frcapi\.com/);
    assert.doesNotMatch(headers, /unsafe-inline|unsafe-eval/);
    assert.match(fs.readFileSync(path.join(targetDir, "dist", "kontakt", "index.html"), "utf8"), /frc-captcha/);
    assert.match(fs.readFileSync(path.join(targetDir, "dist", "sensible-anfrage", "index.html"), "utf8"), /secureForm/);

    delete require.cache[require.resolve(path.join(targetDir, "assets", "js", "friendly-captcha.js"))];
    require(path.join(targetDir, "assets", "js", "friendly-captcha.js"));
    assert.equal(globalThis.AgentumCaptcha.validResponse(".UNINITIALIZED"), false);
    assert.equal(globalThis.AgentumCaptcha.validResponse(".RESET"), false);
    assert.equal(globalThis.AgentumCaptcha.validResponse("solution-token"), true);
    delete require.cache[require.resolve(path.join(targetDir, "assets", "js", "secure-form.js"))];
    require(path.join(targetDir, "assets", "js", "secure-form.js"));
    assert.equal(globalThis.AgentumSecureForm.classifyResponse(201, { ok: true }), "success");
    assert.equal(globalThis.AgentumSecureForm.classifyResponse(201, { ok: false }), "unknown");
    assert.equal(globalThis.AgentumSecureForm.classifyResponse(502, null), "stored");
    assert.equal(globalThis.AgentumSecureForm.classifyResponse(503, null), "unknown");
    assert.equal(globalThis.AgentumSecureForm.classifyResponse(403, null), "rejected");
  });
});

runAsyncTest("actual static form clients enforce payload and in-flight invariants", async () => {
  await runStaticFormClientTests(repoRoot);
});

runAsyncTest("wizard guides through a desktop app setup", async () => {
  return withTempDir((tempDir) => {
    const targetDir = path.join(tempDir, "soliCalc");
    const wizardIo = createInteractiveIoCapture([
      "",
      "",
      "desktop-app",
      "",
      "",
      "",
      "",
      "n",
      "n"
    ]);

    return Promise.resolve()
      .then(() => runCli(["wizard", targetDir], wizardIo))
      .then(() => {
        assert.equal(fs.existsSync(path.join(targetDir, "Cargo.toml")), true);
        assert.equal(fs.existsSync(path.join(targetDir, "src-tauri", "tauri.conf.json")), true);
        assert.equal(fs.existsSync(path.join(targetDir, ".env.example")), true);

        const metadata = JSON.parse(fs.readFileSync(path.join(targetDir, ".agentum-template.json"), "utf8"));
        assert.equal(metadata.profile, "desktop-app");
        assert.equal(metadata.runtime, "rust");
        assert.deepEqual(metadata.modules, ["tauri", "react", "sqlite"]);

        const envExample = fs.readFileSync(path.join(targetDir, ".env.example"), "utf8");
        assert.match(envExample, /DATABASE_URL=sqlite:\/\/\/\.\/data\/app\.db/);
        assert.match(wizardIo.read(), /Available profiles:/);
        assert.match(wizardIo.read(), /Preparing soliCalc \(rust\) with cargo/);
      });
  });
});

Promise.all(pendingAsyncTests).then(() => {
  if (!process.exitCode) {
    console.log("All tests passed.");
  }
});
