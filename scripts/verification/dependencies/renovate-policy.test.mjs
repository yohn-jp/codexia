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
});
