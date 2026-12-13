import assert from 'node:assert/strict';
import path from 'node:path';

export function inRuntimeSourceScope(relative) {
  return /^(?:packages\/[^/]+\/src|modules\/[^/]+\/src|scripts)\//u.test(relative);
}

function isReportableSource(relative) {
  if (!inRuntimeSourceScope(relative) || relative.endsWith('.d.ts')) return false;
  if (/\.(?:test|spec)\.(?:js|cjs|mjs|jsx|ts|tsx)$/u.test(relative)) return false;
  if (relative.startsWith('scripts/ci/repowise-coverage/')) return false;
  return !relative.split('/').some(segment => ['node_modules', 'dist', 'build', 'coverage'].includes(segment));
}

export function validateLcov(report, repositoryRoot) {
  assert.ok(Buffer.isBuffer(report) && report.length > 0, 'Repowise LCOV report is missing');
  const text = report.toString('utf8');
  assert.equal(Buffer.from(text, 'utf8').compare(report), 0, 'Repowise LCOV report is not valid UTF-8');
  const sourceFiles = [];
  let lineRecords = 0;
  let current = null;
  const sanitized = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line) continue;
    if (line.startsWith('SF:')) {
      assert.equal(current, null, 'LCOV source record is nested');
      const source = line.slice(3);
      assert.ok(
        source &&
          // biome-ignore lint/suspicious/noControlCharactersInRegex: LCOV source paths containing control characters are deliberately refused.
          !/[\u0000-\u001f\u007f]/u.test(source) &&
          !path.isAbsolute(source) &&
          !source.includes('\\') &&
          !source.split('/').includes('..'),
        'LCOV source path is absolute or unsafe',
      );
      assert.ok(isReportableSource(source), 'LCOV source is outside the documented runtime coverage scope');
      assert.ok(/\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/u.test(source), 'LCOV source has an unsupported extension');
      sourceFiles.push(source);
      current = { source, lines: new Map() };
    } else if (line.startsWith('DA:')) {
      assert.ok(current, 'LCOV line data is outside a source record');
      assert.match(line, /^DA:\d+,\d+(?:,[A-Za-z0-9]+)?$/u, 'Invalid LCOV line coverage record');
      const [, lineNumber, hits] = /^DA:(\d+),(\d+)/u.exec(line);
      const lineNo = Number(lineNumber);
      const hitCount = Number(hits);
      assert.ok(
        Number.isSafeInteger(lineNo) && lineNo > 0 && Number.isSafeInteger(hitCount) && hitCount >= 0 && !current.lines.has(lineNumber),
        'LCOV line number or hit count is invalid or duplicated',
      );
      current.lines.set(lineNumber, hitCount);
      lineRecords += 1;
    } else if (line === 'end_of_record') {
      assert.ok(current, 'LCOV record boundary is missing a source');
      const hitCount = [...current.lines.values()].filter(hits => hits > 0).length;
      if (current.lines.size > 0) {
        sanitized.push(`SF:${current.source}`);
        for (const [lineNumber, hits] of current.lines) sanitized.push(`DA:${lineNumber},${hits}`);
        sanitized.push(`LF:${current.lines.size}`, `LH:${hitCount}`, 'end_of_record');
      }
      current = null;
    } else if (!/^(?:FN|FNDA|FNF|FNH|BRDA|BRF|BRH|TN):/u.test(line) && !/^(?:LF|LH):\d+$/u.test(line)) {
      throw new Error('Repowise report contains an unsupported LCOV record');
    }
    // Drop function and branch metadata; line summaries are recomputed from DA records.
  }
  assert.equal(current, null, 'LCOV report ended with an incomplete source record');
  assert.ok(sourceFiles.length > 0 && new Set(sourceFiles).size === sourceFiles.length, 'LCOV report has no unique source paths');
  assert.ok(lineRecords > 0, 'LCOV report has no line coverage records');
  for (const source of sourceFiles) {
    const absolute = path.resolve(repositoryRoot, source);
    const relative = path.relative(repositoryRoot, absolute);
    assert.ok(relative && !relative.startsWith('..') && isReportableSource(relative), 'LCOV path escapes the checkout');
  }
  const output = Buffer.from(`${sanitized.join('\n')}\n`, 'utf8');
  return {
    report: output,
    summary: { bytes: output.length, files: sanitized.filter(line => line.startsWith('SF:')).length, lines: lineRecords },
  };
}
