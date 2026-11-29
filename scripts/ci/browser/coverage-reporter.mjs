import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { summarizeBrowserCoverage } from "./shards.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function timingSteps(steps) {
  return steps.flatMap(step => [
    ...(step.category === "test.step" && /^(CI|E2E) phase: /u.test(step.title) ? [{ title: step.title, durationMs: step.duration }] : []),
    ...timingSteps(step.steps ?? []),
  ]);
}


// Use a source-location-independent identity. The profile is an independent
// comparison dimension; a title rename deliberately starts a new identity.
function stableId(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Prefer the innermost failed named phase, not the enclosing test.step.
// Only authored, static phase codes enter the public CI summary.
function failedPhase(steps) {
  const first = steps.find(step => step.error);
  if (!first) return null;
  const nested = failedPhase(first.steps ?? []);
  if (nested && nested !== "unclassified") return nested;
  if (first.category === "test.step" && /^(CI|E2E) phase: [a-z0-9-]+$/u.test(first.title)) return first.title;
  if (first.category === "hook") return "hook";
  return "unclassified";
}

function traceReferences(attempt) {
  return attempt.attachments.flatMap(attachment => {
    if (attachment.name !== "trace" || !attachment.path) return [];
    const relative = path.relative(root, attachment.path).split(path.sep).join("/");
    return relative.startsWith("tests/e2e/test-results/") ? [relative] : [];
  });
}

function attemptEvidence(attempt, testId, profile) {
  const evidence = { durationMs: attempt.duration, status: attempt.status, phases: timingSteps(attempt.steps) };
  if (["failed", "timedOut", "interrupted"].includes(attempt.status)) {
    const phase = failedPhase(attempt.steps) ?? "unclassified";
    return { ...evidence, failure: {
      phase,
      // Coarse grouping, not a claim that these failures share a root cause.
      signature: stableId(testId, profile, phase, attempt.status),
      traces: traceReferences(attempt),
    } };
  }
  return evidence;
}

function numericRunIdentity(value) {
  return /^\d+$/u.test(value ?? "") ? value : null;
}

export default class BrowserCoverageReporter {
  constructor({ outputFile }) {
    if (typeof outputFile !== "string" || outputFile.length === 0) {
      throw new Error("The browser coverage reporter requires an outputFile");
    }
    this.outputFile = path.resolve(outputFile);
    this.discovered = [];
  }

  onBegin(_config, suite) {
    this.discovered = suite.allTests();
  }

  async onEnd(result) {
    const outcomes = this.discovered.map((test) => {
      if (test.results.length === 0) return "notRun";
      return test.outcome();
    });
    const profile = process.env.CODEXIA_E2E_PROFILE ?? "";
    const shard = process.env.CODEXIA_E2E_SHARD ?? "";
    const project = process.env.CODEXIA_E2E_PROJECT ?? "";
    const file = process.env.CODEXIA_E2E_TEST_FILE ?? "";
    let summary;
    let error;
    try {
      summary = summarizeBrowserCoverage({ expected: this.discovered.length, outcomes });
      if (summary.executed === 0) error = "No browser case executed";
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught);
    }
    const complete = Boolean(summary)
      && result.status === "passed"
      && summary.executed > 0
      && summary.failed === 0
      && summary.notRun === 0;
    const report = {
      schemaVersion: 1,
      sourceSha: process.env.CODEXIA_EXPECTED_SHA ?? null,
      outcome: complete ? "PASS" : "FAIL",
      runStatus: result.status,
      runId: numericRunIdentity(process.env.GITHUB_RUN_ID),
      runAttempt: numericRunIdentity(process.env.GITHUB_RUN_ATTEMPT),
      runtime: { os: process.platform, arch: process.arch, node: process.version },
      profile,
      shard,
      project,
      file,
      ...summary,
      ...(error ? { error } : {}),
      tests: this.discovered.map((test, index) => {
        const testId = stableId(test.titlePath().slice(1));
        return {
          testId,
          title: test.titlePath().join(" › "),
          file: path.relative(root, test.location.file),
          line: test.location.line,
          outcome: outcomes[index],
          attempts: test.results.map(attempt => attemptEvidence(attempt, testId, profile)),
        };
      }),
    };
    await mkdir(path.dirname(this.outputFile), { recursive: true });
    await writeFile(this.outputFile, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`BROWSER_COVERAGE ${JSON.stringify(report)}\n`);
    if (!complete) return { status: "failed" };
  }
}
