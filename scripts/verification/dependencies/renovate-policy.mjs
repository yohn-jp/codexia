import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const POLICY_FILE = "docs/architecture/DEPENDENCY-POLICY.sdoc";
const INVENTORY_FILE = "docs/architecture/DEPENDENCY-INVENTORY.sdoc";
const MARKER = "codexia-renovate-config-v1";
const REQUIRED_SOURCES = [
  "pnpm-workspace.yaml",
  ".github/workflows/actions.lock",
  "deploy/ansible/requirements.txt",
  "deploy/opentofu/supply/manifest.json",
  "deploy/opentofu/cloudflare/.terraform.lock.hcl",
  "scripts/strictdoc/requirements.in",
  "Dockerfile",
  "Dockerfile.backend",
  "scripts/shared/python-env.sh",
  "scripts/ci/browser/install-oras.sh",
  "scripts/ci/browser/image-digests.mjs",
  "packages/persistence-postgres/tests/db-contract/toolchain.json",
  "deploy/quadlet/codexia-db.container",
  "packages/persistence-postgres/schema/toolchain.json"
];

const load = (path) => readFileSync(join(ROOT, path), "utf8");

export function canonicalRenovateConfig() {
  const source = load(POLICY_FILE);
  const markerAt = source.indexOf("\n" + MARKER + "\n");
  if (markerAt < 0 || source.indexOf("\n" + MARKER + "\n", markerAt + 1) !== -1) {
    throw new Error("Exactly one machine-readable Renovate policy is required in StrictDoc");
  }
  const text = source.slice(markerAt + MARKER.length + 2);
  const match = text.match(/^\s*```json\r?\n([\s\S]*?)\r?\n```/);
  if (!match) throw new Error("Missing JSON fenced configuration after policy marker");
  const parsed = JSON.parse(match[1]);
  if (parsed.automerge !== false || parsed.platformAutomerge !== false || (parsed.automergeType !== "pr" || parsed.automergeStrategy !== "merge-commit")) {
    throw new Error("Automerge must stay disabled until enforced GitHub checks are accepted");
  }
  for (const rule of parsed.packageRules ?? []) {
    if (!rule.description || !(rule.matchPackageNames || rule.matchManagers || rule.matchFileNames)) {
      throw new Error("Every Renovate packageRule needs a reason and a selector");
    }
    if (rule.automerge === true) {
      if (JSON.stringify([...rule.matchPackageNames ?? []].sort()) !== JSON.stringify(["@types/node", "parse5"]) ||
          JSON.stringify(rule.matchDepTypes) !== JSON.stringify(["devDependencies"]) ||
          JSON.stringify(rule.matchUpdateTypes) !== JSON.stringify(["patch"])) {
        throw new Error("Only approved low-risk development dependency patches may automerge");
      }
    }
  }
  return parsed;
}

export function renderedRenovateConfig() {
  return JSON.stringify(canonicalRenovateConfig(), null, 2) + "\n";
}

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, maxBuffer: 4 * 1024 * 1024 })
    .toString("utf8").split("\0").filter(Boolean);
}

function catalogEntries() {
  const result = { production: {}, development: {} };
  let section = "";
  for (const line of load("pnpm-workspace.yaml").split(/\r?\n/)) {
    const heading = line.match(/^  (production|development):\s*$/);
    if (heading) {
      section = heading[1];
      continue;
    }
    if (section && /^\S/.test(line)) section = "";
    const value = line.match(/^    ['"]?([^'":]+)['"]?:\s*([^\s#]+)/);
    if (section && value) result[section][value[1]] = value[2];
  }
  return result;
}

function matchesRule(rule, name) {
  return (rule.matchPackageNames ?? []).some((pattern) =>
    pattern === name || (pattern.endsWith("/**") && name.startsWith(pattern.slice(0, -2))));
}


function namedVersion(source, pattern, label) {
  const match = load(source).match(pattern);
  if (!match?.[1]) throw new Error("Missing " + label + " version in " + source);
  return match[1];
}

function supplyChainPins() {
  const python = "scripts/shared/python-env.sh";
  const oras = "scripts/ci/browser/install-oras.sh";
  const toolchainPath = "packages/persistence-postgres/tests/db-contract/toolchain.json";
  const browser = "scripts/ci/browser/image-digests.mjs";
  const pins = [];
  const add = (source, name, version, family, integrity) => {
    if (typeof version !== "string" && typeof version !== "number") {
      throw new Error("Missing " + name + " version in " + source);
    }
    const row = { source, name, version: String(version), family };
    if (integrity) row.integrity = integrity;
    pins.push(row);
  };
  const uv = namedVersion(python, /^version=(\d+\.\d+\.\d+)$/m, "uv");
  const uvHashes = [...load(python).matchAll(/^\s+sha=([0-9a-f]{64})\s*;;/gm)].map(m => m[1]);
  if (uvHashes.length !== 4) throw new Error("All four uv release SHA-256 pins are required");
  add(python, "uv", uv, "toolchain", uvHashes);
  const orasVersion = namedVersion(oras, /oras-project\/oras\/releases\/download\/v(\d+\.\d+\.\d+)/, "ORAS");
  const orasChecksum = namedVersion(oras, /'([0-9a-f]{64})'\s+"\$archive"\s*\|\s*sha256sum/, "ORAS checksum");
  add(oras, "ORAS", orasVersion, "toolchain", [orasChecksum]);
  const tools = JSON.parse(load(toolchainPath));
  const quadletPath = "deploy/quadlet/codexia-db.container";
  const postgresImage = /^Image=(\S+)$/m.exec(load(quadletPath))?.[1];
  if (!/^.+@sha256:[0-9a-f]{64}$/u.test(postgresImage ?? "")) {
    throw new Error("PostgreSQL OCI image must have a pinned digest");
  }
  add(quadletPath, "postgresImage", postgresImage, "oci");
  for (const [name, entry, family] of [
    ["pgTAP", tools.pgtap, "verification"],
    ["tbls", tools.tbls, "verification"],
    ["age", tools.restoreDrill?.age, "verification"]
  ]) {
    if (!entry?.version) throw new Error("Missing " + name + " toolchain version");
    add(toolchainPath, name, entry.version, family, Object.values(entry.archives ?? {})
      .map(value => value.sha256).concat(entry.archiveSha256 ? [entry.archiveSha256] : []));
  }
  const schemaToolchain = "packages/persistence-postgres/schema/toolchain.json";
  const pgschema = JSON.parse(load(schemaToolchain));
  add(schemaToolchain, "pgschema", pgschema.version, "toolchain", Object.values(pgschema.assets ?? {}).map(value => value.sha256));
  const chromiumDigest = namedVersion(browser, /chromium:\s*'(sha256:[0-9a-f]{64})'/, "Chromium");
  const squashfs = namedVersion(browser, /reference:\s*'(ghcr\.io\/[^']+@sha256:[0-9a-f]{64})'/, "SquashFS");
  add(browser, "chromium", chromiumDigest, "oci");
  add(browser, "chromium-squashfs", squashfs, "oci");
  add("pnpm-workspace.yaml", "sharp-override",
    namedVersion("pnpm-workspace.yaml", /["']?@huggingface\/transformers>sharp["']?:\s*(\d+\.\d+\.\d+)/, "sharp override"), "supply");
  return pins;
}

function nonJavaScriptPins(paths) {
  const pins = [];
  const add = (source, name, version, family) => pins.push({ source, name, version, family });
  for (const path of paths) {
    if (/(?:^|\/)requirements\.(?:in|txt)$/.test(path)) {
      for (const line of load(path).split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z0-9_.-]+)\s*==\s*([^\s;#]+)/);
        if (match) add(path, match[1], match[2], "python");
      }
    }
    if (path.endsWith("/Package.resolved")) {
      const resolved = JSON.parse(load(path));
      for (const pin of resolved.pins ?? []) {
        if (pin.state?.version) add(path, pin.identity ?? pin.package, pin.state.version, "swiftpm");
      }
    }
    if (/(?:^|\/)Dockerfile(?:\.[^/]*)?$/.test(path)) {
      for (const match of load(path).matchAll(/^\s*ARG\s+([A-Z_]*(?:VERSION|IMAGE|DIGEST))=(\S+)/gm)) {
        add(path, match[1], match[2], "oci");
      }
    }
  }
  const actions = load(".github/workflows/actions.lock");
  const dependencySection = actions.slice(actions.indexOf("\ndependencies:\n") + "\ndependencies:\n".length);
  for (const match of dependencySection.matchAll(/^    '([^']+)':\r?\n        ref: '([^']+)'/gm)) {
    add(".github/workflows/actions.lock", match[1], match[2], "github-actions");
  }
  const supply = JSON.parse(load("deploy/opentofu/supply/manifest.json"));
  for (const field of ["opentofu", "cloudflareProvider", "cosignTool"]) {
    if (supply[field]?.version) add("deploy/opentofu/supply/manifest.json", field, supply[field].version, "supply");
  }
  const root = JSON.parse(load("package.json"));
  add("package.json", "pnpm", root.packageManager, "toolchain");
  add("package.json", "node", root.engines?.node ?? "unknown", "toolchain");
  return [...pins, ...supplyChainPins()].sort((a, b) => a.family.localeCompare(b.family) || a.name.localeCompare(b.name));
}

export function dependencyInventory() {
  const paths = trackedFiles();
  const existing = new Set(paths);
  for (const path of REQUIRED_SOURCES) {
    if (!existing.has(path)) throw new Error("Untracked dependency source: " + path);
  }
  const catalog = catalogEntries();
  const rules = canonicalRenovateConfig().packageRules;
  const entries = [];
  const manifests = paths.filter((path) => path === "package.json" || path.endsWith("/package.json"));
  for (const file of manifests) {
    const manifest = JSON.parse(load(file));
    for (const kind of ["dependencies", "devDependencies", "optionalDependencies"]) {
      for (const [name, declared] of Object.entries(manifest[kind] ?? {})) {
        if (declared.startsWith("workspace:") || declared.startsWith("file:") || declared.startsWith("link:")) continue;
        let version = declared;
        if (declared.startsWith("catalog:")) {
          const group = declared.slice("catalog:".length);
          version = catalog[group]?.[name];
          if (!version) throw new Error("Unresolved pnpm catalog: " + file + " -> " + name);
        }
        const decisions = rules.filter((rule) => matchesRule(rule, name));
        const blocked = decisions.some((rule) => rule.enabled === false);
        const approvalRequired = decisions.some((rule) => rule.dependencyDashboardApproval === true);
        const constrained = decisions.some((rule) => rule.allowedVersions);
        entries.push({
          package: name,
          manifest: file,
          kind,
          declaration: declared,
          version,
          adoption: blocked ? "restricted" : approvalRequired ? "approval-required" : constrained ? "version-constrained" : "latest-supported-stable-after-acceptance",
          reason: blocked || approvalRequired || constrained ? decisions.map((rule) => rule.description).join("; ") : "DOC-ARCHITECTURE-DEPENDENCY-POLICY"
        });
      }
    }
  }
  entries.sort((a, b) => a.package.localeCompare(b.package) || a.manifest.localeCompare(b.manifest));
  const managedSources = paths.filter((path) =>
    REQUIRED_SOURCES.includes(path) ||
    /(?:^|\/)(?:requirements\.(?:in|txt|lock)|requirements\.lock\.txt|Package\.(?:swift|resolved)|Dockerfile(?:\.[^/]*)?|actions\.lock|\.terraform\.lock\.hcl|manifest\.json)$/.test(path));
  return {
    manifestCount: manifests.length,
    directDeclarationCount: entries.length,
    uniqueExternalPackages: new Set(entries.map((row) => row.package)).size,
    managedSources,
    otherManagedPins: nonJavaScriptPins(paths),
    dependencies: entries
  };
}

export function verifyRenovatePolicy() {
  const expected = renderedRenovateConfig();
  if (load("renovate.json") !== expected) {
    throw new Error("renovate.json diverges from " + POLICY_FILE + ": regenerate using --write");
  }
  const inventory = load(INVENTORY_FILE);
  for (const name of ["@codemirror/view", "@simplewebauthn/server", "@types/node", "cf"]) {
    if (!inventory.includes(name)) throw new Error("Missing documented dependency constraint: " + name);
  }
  return dependencyInventory();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2] ?? "--check";
  if (mode === "--write") {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(ROOT, "renovate.json"), renderedRenovateConfig());
    process.stdout.write("Regenerated renovate.json from StrictDoc\n");
  } else if (mode === "--report") {
    process.stdout.write(JSON.stringify(verifyRenovatePolicy(), null, 2) + "\n");
  } else if (mode === "--check") {
    const report = verifyRenovatePolicy();
    process.stdout.write("Renovate policy matches StrictDoc; " + report.uniqueExternalPackages +
      " distinct external packages in " + report.manifestCount + " manifests\n");
  } else {
    throw new Error("Expected --check, --write or --report");
  }
}
