import assert from "node:assert/strict";
import test from "node:test";
import { requireExplicitApply } from "./migrate-auth.js";

test("auth migrations require the explicit apply flag", () => {
  assert.throws(() => requireExplicitApply([]));
  assert.throws(() => requireExplicitApply(["--dry-run"]));
  assert.throws(() => requireExplicitApply(["--apply", "unexpected"]));
  assert.doesNotThrow(() => requireExplicitApply(["--apply"]));
});
