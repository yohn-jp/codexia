# Contributing to Codexia

Start with the [documentation index](docs/README.md), [design authority](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc), [system design](docs/architecture/SYSTEM-DESIGN.sdoc) and the owning domain contract. Code and tests must conform to accepted designs; their current contents are not normative specifications.

For third-party dependencies, follow the [normative library selection policy](docs/architecture/DEPENDENCY-POLICY.sdoc) and [existing dependency register](docs/architecture/DEPENDENCY-INVENTORY.sdoc): prefer maintained libraries for security-sensitive general-purpose behavior, select the latest stable release, distinguish manifest SemVer ranges from lockfile-resolved versions, record any evidence-backed compatibility exception, and verify affected contracts. Update the dependency register in the **same PR** when an adoption rationale, coupled update requirement, or compatibility exception changes. A selected dependency is not evidence that implementation or CI validation is complete.

- Agree on a scoped problem and acceptance criteria before implementation.
- Work on an isolated branch and submit a pull request; do not write directly to `main`.
- Preserve Core's dependency boundary and shared authorization, mutation and recovery contracts.
- Describe behavior changes, relevant dependencies and validation actually executed.
- Keep work repositories, manuscripts, credentials, caches, embeddings and model artifacts out of source control.
- Use the applicable organization agent governance for agent-assisted changes.

Install with `pnpm install --frozen-lockfile` when needed. Select local checks by affected contracts; use the existing `pnpm test:unit:changed` for unit feedback and run applicable type, build, audit, browser, integration and deployment checks. Follow [AGENTS.md](AGENTS.md#validation), [CI/CD](docs/verification/CI-CD.sdoc) and [verification](docs/verification/VERIFICATION-REFERENCE.sdoc); local selection never replaces required exact-head CI. Verification does not publish or deploy. Publication uses the [gated release workflow](docs/verification/OCI-RELEASE.sdoc).

## 共通クラウド開発環境

Claude Code CloudとCodex Cloudは、同一の `scripts/dev/setup.sh` を使用する。環境設定、キャッシュ復元、DB・ブラウザーの追加準備は [クラウド開発手順](docs/verification/CLOUD-DEVELOPMENT.sdoc) を参照する。

## Pull requests and commits

Use the [pull request template](.github/PULL_REQUEST_TEMPLATE.md) for every PR. Keep its four headings in order and replace its guidance comments with concise, factual content. The body describes the **actual proposed changes and current evidence**, not just the original plan; update it as the diff or validation state changes.

- **Summary:** state the problem and intended outcome; link the applicable Issue or accepted design contract when one exists.
- **Changes and scope:** describe implemented behavior and material design decisions; identify preserved invariants or exclusions when they affect review.
- **Validation:** report checks actually run and their observed results. Distinguish passed, failed, pending, skipped, blocked and not-run work; link relevant CI evidence and do not claim success for a different commit. For performance changes, show the same metrics before and after with measurement context and variance rather than claiming causality from one run.
- **Risks and follow-up:** disclose known limitations, unverified acceptance, remaining work and operational or release boundaries when relevant. Write `None identified` if there are no known items; never silently describe unverified behavior as complete.

Include screenshots or interaction evidence for visual changes, and production/rollback or approval boundaries for deployment changes, **when applicable**; do not create empty mandatory subsections for unrelated work. A knowingly unfinished implementation belongs in a Draft PR; pending CI alone does not make an otherwise complete implementation a draft. A PR is not merge-ready merely because the description is complete; follow the exact-HEAD verification and authorization requirements in [AGENTS.md](AGENTS.md).

Use clear, scoped commit subjects; prefer `type(scope): summary` where appropriate. Preserve accurate Git author/committer identities, legitimate human co-authors and cryptographic signatures. Follow [AGENTS.md](AGENTS.md#execution) for tool-injected attribution and PR-only agent reporting.

## Documentation

Codexia自身の設計・要求・運用・検証文書は日本語を標準とし、機械識別子と固定形式は維持する。SDocの執筆、文書の階層化、改訂時の受入は [SDoc執筆規約](docs/architecture/SDOC-AUTHORING.sdoc) に従う。

Update the owning normative design document before implementing architectural changes. Classify it as normative, runbook, proposal or historical evidence according to [design authority](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc). A code/design mismatch is a deviation until an explicit design change is approved.

Write documentation as a maintained reference for users, contributors or operators. Describe supported behavior, ownership, invariants and reproducible procedures. Identify design proposals by their intended contract and keep them separate from supported runtime behavior.

Do not put dates, dated filenames, inspected branch/commit snapshots, Issue/PR/Epic numbers, waves, implementation phases, campaign instructions, progress checklists or execution results in documentation. Put work tracking in issues and pull requests, and machine results in check artifacts. A required API identifier, configuration name, dependency version or artifact-digest placeholder belongs in the procedure that uses it.

Update references when moving or removing documents. Check relative links and verify commands against the repository entry points. Preserve licensing/provenance requirements and immutable verification inputs without treating historical audit material as product instructions.

For security concerns, use [SECURITY.md](SECURITY.md).
