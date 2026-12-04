# Contributing to Codexia

Start with the [documentation index](docs/README.md), [design authority](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc), [system design](docs/architecture/SYSTEM-DESIGN.sdoc) and the owning domain contract. Code and tests must conform to accepted designs; their current contents are not normative specifications.

For third-party dependencies, follow the [normative library selection policy](docs/architecture/DEPENDENCY-POLICY.sdoc) and [existing dependency register](docs/architecture/DEPENDENCY-INVENTORY.sdoc): prefer maintained libraries for security-sensitive general-purpose behavior, select the latest stable release, distinguish manifest SemVer ranges from lockfile-resolved versions, record any evidence-backed compatibility exception, and verify affected contracts. Update the direct-dependency register in the **same PR** as any dependency manifest change. A selected dependency is not evidence that implementation or CI validation is complete.

- Agree on a scoped problem and acceptance criteria before implementation.
- Work on an isolated branch and submit a pull request; do not write directly to `main`.
- Preserve Core's dependency boundary and shared authorization, mutation and recovery contracts.
- Describe behavior changes, relevant dependencies and validation actually executed.
- Keep work repositories, manuscripts, credentials, caches, embeddings and model artifacts out of source control.
- Use the applicable organization agent governance for agent-assisted changes.

Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm audit:core`. Run test-source/safety type checks and the browser, integration or image checks appropriate to the changed paths; see [verification](docs/verification/VERIFICATION-REFERENCE.sdoc). Verification does not publish or deploy. Publication uses the [gated release workflow](docs/verification/OCI-RELEASE.sdoc).

## 共通クラウド開発環境

Claude Code Cloud / Codex Cloud の Environment setup script は、チェックアウト済みリポジトリのルートから次を実行する。

```bash
bash scripts/dev/setup.sh
```

Linux x64/arm64を対象とする。Verifyの固定Node版とpackage.jsonのpackageManagerを参照し、必要なNodeをユーザー領域へ取得して配布元のSHA256と照合し、Corepack経由で固定pnpmとfrozen lockfileの依存を準備する。OS全体や本番環境は変更しない。新しいシェルでPATHが引き継がれない場合は、検証コマンドの前に次を実行する。

```bash
source "$HOME/.local/share/codexia-dev/env.sh"
node --version
pnpm --version
```

Cloud側のシェル初期化設定でこのenv.shを読み込める場合は自動化する。キャッシュ復元後やbranch変更後はsetupを再実行し、固定版・lockfileを再照合する。セットアップに必要なHTTPS通信先はNode公式配布元とlockfileの依存配布元。DB検証が必要な場合のみ既存の `scripts/dev/cloud-db.sh` を使用し、ブラウザー検証が必要な場合のみ `pnpm exec playwright install chromium` を実行する。DockerやブラウザーのOS依存が利用できない場合は未検証と記録する。

## Pull requests and commits

Use the [pull request template](.github/PULL_REQUEST_TEMPLATE.md) for every PR. Keep its four headings in order and replace its guidance comments with concise, factual content. The body describes the **actual proposed changes and current evidence**, not just the original plan; update it as the diff or validation state changes.

- **Summary:** state the problem and intended outcome; link the applicable Issue or accepted design contract when one exists.
- **Changes and scope:** describe implemented behavior and material design decisions; identify preserved invariants or exclusions when they affect review.
- **Validation:** report checks actually run and their observed results. Distinguish passed, failed, pending, skipped, blocked and not-run work; link relevant CI evidence and do not claim success for a different commit. For performance changes, show the same metrics before and after with measurement context and variance rather than claiming causality from one run.
- **Risks and follow-up:** disclose known limitations, unverified acceptance, remaining work and operational or release boundaries when relevant. Write `None identified` if there are no known items; never silently describe unverified behavior as complete.

Include screenshots or interaction evidence for visual changes, and production/rollback or approval boundaries for deployment changes, **when applicable**; do not create empty mandatory subsections for unrelated work. A knowingly unfinished implementation belongs in a Draft PR; pending CI alone does not make an otherwise complete implementation a draft. A PR is not merge-ready merely because the description is complete; follow the exact-HEAD verification and authorization requirements in [AGENTS.md](AGENTS.md).

Use clear, scoped commit subjects; prefer `type(scope): summary` where appropriate. Do not add AI-generated-by or promotional footers, AI co-author trailers, or AI session links to commit messages or PR bodies. Preserve accurate Git author/committer identities, legitimate human co-authors and cryptographic signatures.

## Documentation

Codexia自身の設計・要求・運用・検証文書は日本語を標準とし、機械識別子と固定形式は維持する。SDocの執筆、文書の階層化、改訂時の受入は [SDoc執筆規約](docs/architecture/SDOC-AUTHORING.sdoc) に従う。

Update the owning normative design document before implementing architectural changes. Classify it as normative, runbook, proposal or historical evidence according to [design authority](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc). A code/design mismatch is a deviation until an explicit design change is approved.

Write documentation as a maintained reference for users, contributors or operators. Describe supported behavior, ownership, invariants and reproducible procedures. Identify design proposals by their intended contract and keep them separate from supported runtime behavior.

Do not put dates, dated filenames, inspected branch/commit snapshots, Issue/PR/Epic numbers, waves, implementation phases, campaign instructions, progress checklists or execution results in documentation. Put work tracking in issues and pull requests, and machine results in check artifacts. A required API identifier, configuration name, dependency version or artifact-digest placeholder belongs in the procedure that uses it.

Update references when moving or removing documents. Check relative links and verify commands against the repository entry points. Preserve licensing/provenance requirements and immutable verification inputs without treating historical audit material as product instructions.

For security concerns, use [SECURITY.md](SECURITY.md).
