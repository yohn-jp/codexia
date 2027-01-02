import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readStrictDocToolchain } from '../strictdoc/toolchain.mjs';
import { packSpecifications, verifySpecifications } from './specifications.mjs';

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function documentationFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = join(directory, entry.name);
    if (entry.isDirectory()) return documentationFiles(file);
    return /\.(?:md|sdoc)$/u.test(entry.name) ? [file] : [];
  });
}

function validateDocumentationLinks() {
  let checked = 0;
  for (const sourceFile of documentationFiles(join(REPOSITORY_ROOT, 'docs'))) {
    const content = readFileSync(sourceFile, 'utf8');
    for (const match of content.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/gu)) {
      const raw = match[1].trim().split(/\s+/u, 1)[0].replace(/^<|>$/gu, '');
      if (!raw || raw.startsWith('#')) continue;
      const target = raw.split(/[?#]/u, 1)[0];
      const repositoryLink = /^https:\/\/github\.com\/yohn-jp\/codexia\/(blob|tree)\/main\/(.+)$/u.exec(target);
      let resolved;
      if (repositoryLink) {
        const [, kind, relativePath] = repositoryLink;
        resolved = resolve(REPOSITORY_ROOT, decodeURIComponent(relativePath));
        assert.ok(resolved.startsWith(REPOSITORY_ROOT + sep), `${sourceFile}: repository link escapes the checkout: ${raw}`);
        const stat = statSync(resolved);
        assert.equal(stat.isFile(), kind === 'blob', `${sourceFile}: ${raw} has the wrong GitHub path type`);
        assert.equal(stat.isDirectory(), kind === 'tree', `${sourceFile}: ${raw} has the wrong GitHub path type`);
        checked += 1;
        continue;
      }
      if (/^[a-z][a-z0-9+.-]*:/iu.test(target) || target.startsWith('/')) continue;
      resolved = resolve(dirname(sourceFile), decodeURIComponent(target));
      assert.ok(resolved.startsWith(REPOSITORY_ROOT + sep), `${sourceFile}: relative link escapes the checkout: ${raw}`);
      assert.doesNotThrow(() => statSync(resolved), `${sourceFile}: relative link target is missing: ${raw}`);
      checked += 1;
    }
  }
  return checked;
}

test('documentation links resolve to local targets or correctly typed repository paths', () => {
  assert.ok(validateDocumentationLinks() > 0, 'documentation links must resolve to existing paths with the correct GitHub path type');
});

test('[TEST-TRC-08-001] projects obligations, reverse surfaces, and evidence links without conformance promotion', () => {
  const root = mkdtempSync(join(tmpdir(), 'pages-spec-'));
  try {
    const output = join(root, 'export');
    const site = join(root, 'site');
    mkdirSync(join(output, 'html', 'docs', 'requirements'), { recursive: true });
    mkdirSync(join(output, 'json'), { recursive: true });
    writeFileSync(join(output, 'html/index.html'), '<html><head></head><body>Requirements</body></html>');
    writeFileSync(
      join(output, 'html/docs/requirements/REQUIREMENT-REGISTER.sdoc-TRACE.html'),
      '<html><head></head><body><p id="verified">Trace</p><a href="./REQUIREMENT-REGISTER.sdoc-TRACE.html#meaning">Meaning</a><a href="#meaning">In-page meaning</a><a href="./REQUIREMENT-REGISTER.sdoc-TRACE.html#verified">Verified</a></body></html>',
    );
    writeFileSync(
      join(output, 'html/docs/requirements/REQUIREMENT-REGISTER.sdoc.html'),
      '<html><head></head><body><p id="meaning">Meaning</p><a href="https://github.com/yohn-jp/codexia/blob/main/docs/design/screen-catalog.json">Model</a></body></html>',
    );
    writeFileSync(join(output, 'json/index.json'), '{}');
    const sha = 'a'.repeat(40);
    const exactRun = {
      testId: 'TEST-TRC-01-001',
      sourceSha: sha,
      repository: 'yohn-jp/codexia',
      runId: '42',
      attempt: 1,
      job: 'specification',
      task: 'pages-requirements-trace',
      result: 'PASS',
      url: 'https://github.com/yohn-jp/codexia/actions/runs/42',
    };
    const rawFiles = [
      'html/index.html',
      'html/docs/requirements/REQUIREMENT-REGISTER.sdoc-TRACE.html',
      'html/docs/requirements/REQUIREMENT-REGISTER.sdoc.html',
      'json/index.json',
    ]
      .sort()
      .map(name => {
        const bytes = readFileSync(join(output, name));
        return { name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
      });
    const report = {
      exports: { rawFiles },
      source: { sourceSha: sha, worktreeClean: true, documentScope: 'public', registerPath: 'docs/requirements/REQUIREMENT-REGISTER.sdoc' },
      toolchain: readStrictDocToolchain(),
      traceability: {
        TRC01: { status: 'LOCAL_PASS' },
        TRC02: { status: 'LOCAL_PASS' },
        TRC07: { status: 'PENDING_PAGES_PUBLISH', staticStaging: 'PASSED', browserAcceptance: 'PASSED' },
        gates: Object.fromEntries(
          Array.from({ length: 8 }, (_, index) => [
            `G${index}`,
            { status: index === 0 ? 'LOCAL_PASS' : index === 7 ? 'PARTIAL' : 'NOT_RUN', evidence: `Gate ${index} evidence` },
          ]),
        ),
      },
      obligationTrace: {
        rows: [
          {
            requirementId: 'REQ-UI-001',
            obligationId: 'OBL-REQ-UI-001-O01',
            obligationText: 'Native UI remains separately accepted',
            decisionStatus: 'ACCEPTED',
            mappingStatus: 'PARTIAL',
            requirementImplementationIdentifiers: ['Native state machine design target'],
            status: 'PARTIAL',
            designRefs: ['[Traceability design](STRICTDOC-TRACEABILITY.sdoc)'],
            sourceRefs: [{ path: 'scripts/strictdoc/case-results.mjs', range: '17, 28', LINE_RANGE: '17, 28' }],
            implementationIdentifiers: ['packages/api/src/job-history-store.ts: JobHistoryStore (target candidate)'],
            surfaceIdentifiers: [],
            testIds: ['TEST-TRC-01-001', 'TEST-TRC-02-001', 'TEST-TRC-03-001'],
            exactRuns: [exactRun],
          },
        ],
        gaps: ['OBL-REQ-UI-001-O01: no semantic/device acceptance'],
      },
      reverseTrace: {
        rows: [
          {
            surface: { kind: 'mcpTool', id: 'list_projects' },
            requirementId: 'REQ-UI-001',
            obligationId: 'OBL-REQ-UI-001-O01',
            status: 'UNVERIFIED',
            provenance: 'Literal registration',
            source: { path: 'scripts/strictdoc/reverse-trace.mjs', line: 18 },
            testIds: ['TEST-TRC-01-001'],
            exactRuns: [exactRun],
          },
          {
            surface: { kind: 'mcpTool', id: 'unlinked.export' },
            status: 'UNMAPPED',
            provenance: 'Literal registration',
            source: { path: 'scripts/strictdoc/reverse-trace.mjs', line: 19 },
            inventoryClassification: 'candidate REQ-MCP-002; effect remains unverified',
            candidateRequirementIds: ['REQ-MCP-002'],
            testIds: [],
            exactRuns: [],
          },
        ],
        gaps: [{ kind: 'BLOCKED', provenance: 'Discovery limitation', area: 'native-ios-runtime', reason: 'Physical device not tested' }],
      },
      caseExecutions: [
        {
          testId: 'TEST-TRC-01-001',
          name: 'observed trace test',
          result: 'PASSED',
          sourceRefs: [{ path: 'scripts/strictdoc/verify.test.mjs', line: 23 }],
          file: 'scripts/strictdoc/verify.test.mjs',
          line: 23,
        },
        {
          testId: 'TEST-TRC-02-001',
          name: 'declared test not run',
          result: 'NOT_RUN',
          sourceRefs: [{ path: 'scripts/strictdoc/verify.test.mjs' }],
        },
        {
          testId: 'TEST-TRC-03-001',
          name: 'declared test skipped',
          result: 'SKIPPED',
          sourceRefs: [{ path: 'scripts/strictdoc/verify.test.mjs' }],
        },
      ],
      publication: { status: 'NOT_PUBLISHED', publisher: '.github/workflows/repository-audit.yml' },
      execution: {
        status: 'IN_PROGRESS',
        sourceSha: sha,
        repository: 'yohn-jp/codexia',
        runId: '42',
        runAttempt: 1,
        job: 'specification',
        task: 'pages-requirements-trace',
        runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/42',
      },
    };
    report.obligationTrace.rows.push({
      ...report.obligationTrace.rows[0],
      requirementId: 'REQ-UI-006',
      obligationId: 'OBL-REQ-UI-006-O01',
      requirementImplementationIdentifiers: ['WRT-01/REC-01 design target'],
      testIds: [],
      exactRuns: [],
    });
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(report));
    packSpecifications(site, output, sha, {
      status: 'OBSERVED',
      sourceSha: sha,
      verifyObservation: {
        sourceSha: sha,
        status: 'in_progress',
        conclusion: null,
        runId: '43',
        attempt: 2,
        runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/43',
        observedAt: '2026-11-29T05:00:00Z',
      },
      repository: 'yohn-jp/codexia',
      runId: '43',
      attempt: 2,
      job: 'types',
      task: 'requirements-trace',
      runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/43',
      artifactId: 987,
      artifactDigest: `sha256:${'d'.repeat(64)}`,
      passedCaseIds: ['TEST-TRC-01-001'],
    });
    const manifest = verifySpecifications(site, sha);
    assert.equal(manifest.sourceSha, sha);
    for (const path of ['scripts/strictdoc/inputs.mjs', 'scripts/strictdoc/output-links.mjs']) {
      const sha256 = createHash('sha256')
        .update(readFileSync(join(REPOSITORY_ROOT, path)))
        .digest('hex');
      assert.ok(
        manifest.inputContracts.some(input => input.path === path && input.sha256 === sha256),
        path,
      );
    }
    const publishedTrace = readFileSync(join(site, 'requirements/html/docs/requirements/REQUIREMENT-REGISTER.sdoc-TRACE.html'), 'utf8');
    assert.equal((publishedTrace.match(/REQUIREMENT-REGISTER\.sdoc\.html#meaning/gu) ?? []).length, 2);
    assert.match(publishedTrace, /REQUIREMENT-REGISTER\.sdoc-TRACE\.html#verified/u);
    const publishedDoc = readFileSync(join(site, 'requirements/html/docs/requirements/REQUIREMENT-REGISTER.sdoc.html'), 'utf8');
    assert.ok(publishedDoc.includes(`github.com/yohn-jp/codexia/blob/${sha}/docs/design/screen-catalog.json`));
    const designIndex = readFileSync(join(site, 'requirements/html/index.html'), 'utf8');
    assert.match(designIndex, /href="\.\.\/\.\.\/"/u);
    assert.match(designIndex, /class="cx-pages-navigation"/u);
    assert.match(designIndex, /href="\.\.\/\.\.\/requirements\/html\/" aria-current="page"/u);
    assert.doesNotMatch(designIndex, /class="portal-links"/u);
    const tracePage = readFileSync(join(site, 'requirements/traceability/index.html'), 'utf8');
    const traceJson = JSON.parse(readFileSync(join(site, 'requirements/traceability/traceability.json'), 'utf8'));
    assert.match(tracePage, /REQ-UI-001/u);
    assert.match(tracePage, /no semantic\/device acceptance/u);
    assert.match(tracePage, /mcpTool/u);
    assert.equal(traceJson.sourceSha, sha);
    assert.equal(traceJson.pagesQualification.status, 'PENDING_PAGES_PUBLISH');
    assert.equal(traceJson.pagesQualification.sourceSha, sha);
    assert.equal(traceJson.pagesQualification.publicUrlConfirmation, 'PENDING');
    assert.equal(traceJson.verificationReceipt.status, 'OBSERVED');
    assert.equal(traceJson.qualificationGates.G7.status, 'PARTIAL');
    assert.equal(traceJson.qualificationGates.G7.runStatus, undefined, 'private gate diagnostics must not be projected');
    assert.match(tracePage, /仕様の認定ゲート/u);
    assert.match(tracePage, /Gate 7 evidence/u);
    assert.equal(traceJson.verificationReceipt.artifactId, 987);
    assert.equal(traceJson.caseExecutions[0].verificationArtifact.url, 'https://github.com/yohn-jp/codexia/actions/runs/43/artifacts/987');
    assert.equal(
      traceJson.caseExecutions[1].verificationArtifact,
      undefined,
      'artifact identity must only be attached to observed passed case IDs',
    );
    assert.match(tracePage, /TRC-07 生成時点: <strong>公開待ち<\/strong>/u);
    assert.equal(traceJson.requirements[0].decisionStatus, 'ACCEPTED');
    assert.equal(traceJson.requirements[0].mappingStatus, 'PARTIAL');
    assert.equal(
      traceJson.requirements[0].implementationDeclarationStatus,
      undefined,
      'implementation status must not be authored from the canon',
    );
    assert.equal(traceJson.summary.mappingCounts.PARTIAL, 2);
    assert.equal(traceJson.caseExecutions[0].result, 'PASSED');
    assert.equal(traceJson.caseExecutions[0].sourceLinks[0].line, 23, 'discovered source line is retained');
    assert.match(traceJson.caseExecutions[0].sourceLinks[0].url, /#L23$/u, 'discovered source line is linked');
    assert.deepEqual(traceJson.caseExecutions[0].sourceRefs[0], { path: 'scripts/strictdoc/verify.test.mjs', line: 23 });
    assert.deepEqual(
      traceJson.obligations[0].sourceRefs[0],
      { path: 'scripts/strictdoc/case-results.mjs' },
      'legacy authored ranges are dropped',
    );
    assert.equal(traceJson.execution.runUrl, 'https://github.com/yohn-jp/codexia/actions/runs/42');
    assert.equal(traceJson.obligations[0].exactRuns[0].job, 'specification');
    assert.equal(traceJson.requirements[0].area, 'UI');
    assert.equal(traceJson.summary.areaCounts.UI.obligationCount, 2);
    const partial = traceJson.requirements.find(item => item.requirementId === 'REQ-UI-006');
    assert.equal(partial.mappingStatus, 'PARTIAL');
    assert.equal(partial.applicability, undefined, 'implementation time is not a canonical label');
    assert.equal(traceJson.summary.reverseDispositionCounts.CANDIDATE_ONLY, 1);
    assert.match(tracePage, /id="surface-2"[^>]*data-status="UNMAPPED CANDIDATE_ONLY"/u);
    assert.match(tracePage, /id="surface-1"[^>]*data-status="UNVERIFIED LINKED"/u);
    assert.equal(traceJson.reverseTrace[1].requirementId, null, 'candidate IDs must not become accepted requirement links');
    assert.deepEqual(traceJson.reverseTrace[1].candidateRequirementIds, ['REQ-MCP-002']);
    assert.equal(traceJson.caseExecutions[1].result, 'NOT_RUN');
    assert.equal(traceJson.caseExecutions[1].sourceRefs[0].path, 'scripts/strictdoc/verify.test.mjs');
    assert.equal(traceJson.caseExecutions[2].result, 'SKIPPED');
    assert.equal(traceJson.caseExecutions[2].exactRuns.length, 0, 'a skip must not create passing run evidence');
    assert.equal(traceJson.summary.evidenceFreshness.status, 'IN_PROGRESS');
    assert.equal(traceJson.summary.evidenceFreshness.sourceSha, sha);
    assert.deepEqual(traceJson.obligations[0].implementationLinks, [
      {
        identifier: 'packages/api/src/job-history-store.ts: JobHistoryStore (target candidate)',
        path: 'packages/api/src/job-history-store.ts',
        url: `https://github.com/yohn-jp/codexia/blob/${sha}/packages/api/src/job-history-store.ts`,
      },
    ]);
    assert.equal(traceJson.referenceAudit.broken.length, 0);
    assert.match(tracePage, /<search\b/u);
    assert.match(tracePage, /name="area"/u);
    assert.match(
      tracePage,
      new RegExp(`https://github\\.com/yohn-jp/codexia/blob/${sha}/docs/requirements/STRICTDOC-TRACEABILITY\\.sdoc`, 'u'),
    );
    assert.match(tracePage, /href="#obligation-OBL-REQ-UI-001-O01"/u);
    assert.match(tracePage, /href="#test-TEST-TRC-01-001"/u);
    assert.match(tracePage, /NOT_RUN/u);
    assert.match(tracePage, /SKIPPED/u);
    assert.match(tracePage, /TRACE.html/u, 'StrictDoc standard trace matrix remains directly linked');
    assert.match(tracePage, /未対応は対応義務・実装参照が未接続/u);
    assert.match(tracePage, /追跡対応は正規ソースと関係から生成し、実装済みや製品適合を意味しません/u);

    const staleReference = structuredClone(report);
    staleReference.obligationTrace.rows[0].implementationIdentifiers.push(
      'packages/api/src/missing-implementation.ts: MissingImplementation',
    );
    staleReference.obligationTrace.rows[0].sourceRefs.push({ path: 'packages/api/src/missing-trace-target.ts' });
    staleReference.reverseTrace.gaps.push({ kind: 'BLOCKED', source: { path: 'packages/api/src/missing-gap-source.ts' } });
    staleReference.obligationTrace.gaps.push('OBL-REQ-UI-001-O01: no exact-source run evidence for TEST-TRC-02-001');
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(staleReference));
    const staleSite = join(root, 'stale-reference');
    packSpecifications(staleSite, output, sha);
    const staleTrace = JSON.parse(readFileSync(join(staleSite, 'requirements/traceability/traceability.json'), 'utf8'));
    assert.ok(
      staleTrace.referenceAudit.broken.some(
        item => item.kind === 'implementation' && item.path === 'packages/api/src/missing-implementation.ts',
      ),
    );
    assert.ok(staleTrace.referenceAudit.broken.some(item => item.path === 'packages/api/src/missing-trace-target.ts'));
    assert.ok(staleTrace.referenceAudit.broken.some(item => item.path === 'packages/api/src/missing-gap-source.ts'));
    assert.equal(staleTrace.summary.brokenReferenceCount, staleTrace.referenceAudit.broken.length);
    assert.deepEqual(
      staleTrace.verificationReceipt,
      { status: 'NOT_AVAILABLE', sourceSha: sha },
      'missing Verify evidence must remain explicit',
    );
    assert.match(
      readFileSync(join(staleSite, 'requirements/traceability/index.html'), 'utf8'),
      /data-status="UNVERIFIED"[^>]*data-search="[^"]*no exact-source run evidence/u,
    );
    assert.match(readFileSync(join(staleSite, 'requirements/traceability/index.html'), 'utf8'), /missing-trace-target\.ts/u);
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(report));

    for (const [name, mutate, message] of [
      [
        'wrong-strictdoc-version',
        data => {
          data.toolchain.strictdocVersion = '0.0.0';
        },
        /toolchain lock mismatch/iu,
      ],
      [
        'wrong-strictdoc-lock',
        data => {
          data.toolchain.requirementsLockSha256 = '0'.repeat(64);
        },
        /toolchain lock mismatch/iu,
      ],
      [
        'pages-complete-without-public-proof',
        data => {
          data.traceability.TRC07.status = 'PASSED';
        },
        /TRC-07/iu,
      ],
      [
        'foreign-publisher-claim',
        data => {
          data.publication.publisher = 'other-workflow.yml';
        },
        /publication claim/iu,
      ],
      [
        'obligation-job',
        data => {
          data.obligationTrace.rows[0].exactRuns[0].job = 'other-job';
        },
        /job/iu,
      ],
      [
        'obligation-task',
        data => {
          data.obligationTrace.rows[0].exactRuns[0].task = 'other-task';
        },
        /task/iu,
      ],
      [
        'unobserved-test',
        data => {
          data.obligationTrace.rows[0].exactRuns[0].testId = 'TEST-TRC-02-001';
        },
        /TEST-ID|test execution/iu,
      ],
      [
        'reverse-evidence',
        data => {
          data.reverseTrace.rows[0].exactRuns[0].runId = '43';
        },
        /run mismatch|reverse trace exact-run evidence mismatch/iu,
      ],
    ]) {
      const invalid = structuredClone(report);
      mutate(invalid);
      writeFileSync(join(output, 'trace-report.json'), JSON.stringify(invalid));
      assert.throws(() => packSpecifications(join(root, `bad-${name}`), output, sha), message);
    }
    const browserCase = report.caseExecutions[1];
    browserCase.sourceRefs = [{ path: 'tests/e2e/ui-v1.acceptance.spec.ts', line: 238 }];
    report.obligationTrace.gaps.push('OBL-REQ-UI-001-O01: no exact-source run evidence for TEST-TRC-02-001');
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(report));
    const browserSite = join(root, 'browser');
    const browserReceipt = {
      status: 'OBSERVED',
      sourceSha: sha,
      verifyObservation: {
        sourceSha: sha,
        status: 'in_progress',
        conclusion: null,
        runId: '43',
        attempt: 2,
        runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/43',
        observedAt: '2026-11-29T05:00:00Z',
      },
      repository: 'yohn-jp/codexia',
      runId: '43',
      attempt: 2,
      job: 'types',
      task: 'requirements-trace',
      runUrl: 'https://github.com/yohn-jp/codexia/actions/runs/43',
      artifactId: 987,
      artifactDigest: `sha256:${'d'.repeat(64)}`,
      passedCaseIds: ['TEST-TRC-01-001'],
      productBrowser: [
        {
          job: 'browser-full-ui-v1',
          task: 'browser-full-ui-v1',
          attempt: 1,
          profile: 'full',
          project: 'chromium',
          artifactId: 654,
          artifactDigest: `sha256:${'e'.repeat(64)}`,
          passedCaseIds: ['TEST-TRC-02-001'],
        },
      ],
    };
    packSpecifications(browserSite, output, sha, browserReceipt);
    const browserTrace = JSON.parse(readFileSync(join(browserSite, 'requirements/traceability/traceability.json'), 'utf8'));
    assert.equal(browserTrace.caseExecutions[1].result, 'PASSED');
    assert.equal(browserTrace.verifyObservation.status, 'in_progress');
    const independent = {
      status: 'NOT_AVAILABLE',
      sourceSha: sha,
      verifyObservation: { ...browserReceipt.verifyObservation, status: 'completed', conclusion: 'failure' },
      productBrowser: browserReceipt.productBrowser,
    };
    const independentSite = join(root, 'independent-browser');
    packSpecifications(independentSite, output, sha, independent);
    const independentTrace = JSON.parse(readFileSync(join(independentSite, 'requirements/traceability/traceability.json'), 'utf8'));
    assert.equal(independentTrace.verificationReceipt.status, 'NOT_AVAILABLE');
    assert.equal(independentTrace.verifyObservation.conclusion, 'failure');
    assert.equal(independentTrace.caseExecutions[1].result, 'PASSED');
    assert.equal(browserTrace.qualificationGates.G4.status, 'PARTIAL');
    assert.equal(browserTrace.caseExecutions[1].exactRuns[0].artifactId, 654);
    assert.equal(browserTrace.caseExecutions[1].exactRuns[0].attempt, 1);
    assert.equal(browserTrace.caseExecutions[1].exactRuns[0].sourceSha, sha);
    assert.deepEqual(browserTrace.obligations[0].exactRuns[1], browserTrace.caseExecutions[1].exactRuns[0]);
    assert.equal(browserTrace.obligations[0].mappingStatus, 'PARTIAL');
    assert.equal(browserTrace.caseExecutions[2].result, 'SKIPPED');
    assert.ok(!browserTrace.gaps.obligations.some(gap => gap.includes('no exact-source run evidence for TEST-TRC-02-001')));
    const browserHtml = readFileSync(join(browserSite, 'requirements/traceability/index.html'), 'utf8');
    assert.match(browserHtml, /full\/chromium · 実行 43 \/ 試行 1 · 成果物 654/u);
    browserReceipt.productBrowser[0].passedCaseIds = ['TEST-TRC-03-001'];
    assert.throws(() => packSpecifications(join(root, 'foreign-browser-case'), output, sha, browserReceipt), /foreign case/u);
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(report));
    writeFileSync(join(site, 'requirements/html/index.html'), 'tampered');
    assert.throws(() => verifySpecifications(site, sha), /size|digest/i);
    assert.throws(() => packSpecifications(join(root, 'other'), output, 'c'.repeat(40)), /source/i);
    writeFileSync(join(output, 'json/index.json'), '{"stale":true}');
    assert.throws(() => packSpecifications(join(root, 'stale'), output, sha), /StrictDoc.*(?:size|digest)/i);
    report.execution.sourceSha = 'b'.repeat(40);
    writeFileSync(join(output, 'trace-report.json'), JSON.stringify(report));
    assert.throws(() => packSpecifications(join(root, 'bad-execution'), output, sha), /exact.source/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
