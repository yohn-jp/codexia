import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalRenovateConfig,
  dependencyInventory,
  renderedRenovateConfig,
  verifyRenovatePolicy
} from "./renovate-policy.mjs";

test("renovate.json is generated from StrictDoc with fail-closed automerge", () => {
  const config = canonicalRenovateConfig();
  assert.equal(config.automerge, false);
  assert.equal(config.platformAutomerge, false);
  assert.equal(config.automergeType, "pr");
  assert.equal(config.automergeStrategy, "merge-commit");
  assert.ok(renderedRenovateConfig().endsWith("\n"));
  assert.ok(verifyRenovatePolicy().manifestCount >= 25);
});

test("all direct external dependency declarations are inventoried", () => {
  const report = dependencyInventory();
  assert.ok(report.directDeclarationCount >= 60);
  assert.ok(report.uniqueExternalPackages >= 35);
  assert.ok(report.dependencies.some((entry) => entry.package === "@codemirror/view" && entry.adoption === "approval-required"));
  assert.ok(report.dependencies.some((entry) => entry.package === "react" && entry.version));
  assert.ok(report.managedSources.includes("deploy/opentofu/supply/manifest.json"));
  assert.ok(report.otherManagedPins.some((entry) => entry.family === "python"));
  assert.ok(report.otherManagedPins.some((entry) => entry.family === "swiftpm"));
  assert.ok(report.otherManagedPins.some((entry) => entry.family === "github-actions"));
  assert.ok(report.otherManagedPins.some((entry) => entry.name === "opentofu"));
  for (const [name, version] of [
    ["uv", "0.13.10"], ["ORAS", "1.4.0"], ["pgTAP", "1.3.4"],
    ["tbls", "1.97.0"], ["age", "1.3.2"], ["sharp-override", "0.35.5"]
  ]) {
    assert.ok(report.otherManagedPins.some((entry) => entry.name === name && entry.version === version),
      `Missing supply-chain version pin: ${name}@${version}`);
  }
  for (const name of ["chromium", "chromium-squashfs", "postgresImage"]) {
    assert.ok(report.otherManagedPins.some((entry) => entry.name === name && entry.version.includes("sha256:")),
      `Missing digest pin: ${name}`);
  }
  assert.ok(report.otherManagedPins.find((entry) => entry.name === "uv").integrity.length === 4);
  assert.ok(report.managedSources.includes("scripts/shared/python-env.sh"));
  assert.ok(report.managedSources.includes("packages/persistence-postgres/tests/db-contract/toolchain.json"));
});
