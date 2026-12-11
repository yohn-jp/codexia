# Codexia — Agent instructions

## Authority and scope

Follow the latest explicit user instruction, accepted Issue and owning normative design. [Documentation authority](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc) defines precedence; code, tests and CI are evidence, not design authorities. Resolve conflicts explicitly; do not rewrite a contract to match an implementation. Implement the accepted outcome, not adjacent work. Do not invent backward compatibility, parallel implementations, abstractions or requirements. Reuse existing owners and standard/library features under the [dependency policy](docs/architecture/DEPENDENCY-POLICY.sdoc).

PostgreSQL is the sole manuscript authority. Product targets are Windows Chromium desktop web and native iOS SwiftUI; no authoring Mobile Web/PWA or cross-browser author UI acceptance. Preserve independent public/auth obligations. Mockups are not specifications. Follow the owning security and deployment contracts; application owner access never grants operator infrastructure or restore authority.

Read only relevant contracts from the [documentation index](docs/README.md). Entry points:
- Product/domain: [System design](docs/architecture/SYSTEM-DESIGN.sdoc), [Data model](docs/architecture/DATA-MODEL.sdoc), [Internal boundaries](docs/architecture/INTERNAL-BOUNDARIES.sdoc), [MCP-first](docs/architecture/MCP-FIRST.sdoc).
- UI: [UX contract](docs/design/UX-CONTRACT.sdoc), [user flows](docs/design/USER-SCREEN-FLOW.sdoc), [admin flows](docs/design/ADMIN-SCREEN-FLOW.sdoc), [web design system](app/DESIGN.md), [iOS](docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc).
- Deployment: [lifecycle](docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc), [Bootstrap/OpenTofu](docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc), [IaC](docs/deployment/IAC.sdoc), [backup console](docs/architecture/BACKUP-CONSOLE-CONTRACT.sdoc).
- Verification: [CI/CD](docs/verification/CI-CD.sdoc), [test architecture](docs/verification/TEST-ARCHITECTURE-OPTIMIZATION.sdoc), [verification reference](docs/verification/VERIFICATION-REFERENCE.sdoc), [implementation contract](docs/architecture/SPECIFICATION-IMPLEMENTATION-CONTRACT.sdoc).

## Execution

Inspect current target and relevant contracts; complete the authorized change, including necessary dependency work, commit, normal push and PR. Use an isolated named branch/worktree. Parallelize only independent work. No direct main changes, force-push, guard bypass, unrelated edits, /goal, unauthorized Issue closure, merge, release, deployment or production operations. Use the approved agent Git identity; never add personal identifiers (including anonymized personal email). Preserve legitimate authorship and signatures. Do not spend time removing tool-injected attribution; it is not a review finding or acceptance gate. Do not disclose sensitive session data.

Use [CONTRIBUTING](CONTRIBUTING.md) and the PR template. Record progress, decisions, changes, verification, exact-head CI, blockers and remaining work in the PR; keep its body current. Draft knowingly unfinished implementations. Do not duplicate work reports in the session. End implementation work with PR URL(s) only. If no PR is appropriate or possible, record the outcome in the owning Issue and return its URL; if neither surface is accessible, state the blocker briefly. Ask only for essential unresolved decisions. No empty PRs for reporting.

Review the actual diff against the owning contract and reachable behavior; consolidate evidence-backed findings. Do not modify code or merge during review without authorization. For authorized integration, use successful exact-head Verify; with Merge Queue, the exact queue-group candidate is the integration gate and manual base update is unnecessary. Otherwise verify current main ancestry and exact-head checks. Use the existing read-only merge-readiness advisory when applicable. Do not force full PR verification solely to reuse main proof.

## Validation

Use the prepared cloud environment and `bash scripts/dev/exec.sh <command> [args...]` ([cloud development](docs/verification/CLOUD-DEVELOPMENT.sdoc)); mismatched/missing toolchain is not verification. Use `pnpm install --frozen-lockfile` when needed. For local unit feedback use `bash scripts/dev/exec.sh pnpm test:unit:changed` and applicable contract/type/build/browser/integration/deployment checks. The existing CI impact planner and verification contracts own required checks; local selection does not replace exact-head Verify. Reuse existing evidence and fixtures; add only missing independent proofs or concrete regression cases. Never treat pending, skipped, blocked or not-run checks as passed. Avoid redundant runs, fixed sleeps and CI polling; use observed completion and bounded condition/event waits. Verification does not publish/deploy.

Prefer optional RTK for verbose exploration, original commands otherwise. Read authoritative specs, diffs, machine-readable output, failure details and formal evidence unfiltered. Do not repeat side effects for output. Use `rtk gain` for estimated savings, not measured total tokens.

## Task-specific guidance

Use [Japanese documentation](.agents/skills/japanese-documentation/SKILL.md) for Japanese docs and follow [SDoc authoring](docs/architecture/SDOC-AUTHORING.sdoc). For substantive UI design use [Impeccable](.agents/skills/impeccable/SKILL.md) when useful and inspect rendered results at supported sizes. For unfamiliar web platform capabilities consult the relevant vendored [Modern Web Guidance guides](.agents/skills/modern-web-guidance/guides) directly; no mandatory search or broad scan for routine edits. Use its CLI only if local guidance is insufficient and an exact reviewed version is available; do not run unpinned latest packages or widen permissions. Project authority, supported targets, dependency/security policy and PR-only reporting override generic skill advice. Load only applicable guidance; no mandatory skill disclosure or per-session reports.

Keep durable instructions here and product decisions in their owning contracts. Auto memory may retain reusable operational lessons, not task history, CI state, copied rules or alternative specifications. Keep work tracking in Issues/PRs and machine evidence in artifacts.
