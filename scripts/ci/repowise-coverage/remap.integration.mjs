import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { c8ReportArgs, c8ReporterEnvironment } from './coverage-contract.mjs';
import { validateLcov } from './lcov.mjs';
import { remapRuntimeUrls } from './v8.mjs';

test('actual c8 remaps executed and unexecuted lines from a generated file absent in the collector', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'repowise-c8-remap-'));
  try {
    const producer = path.join(root, 'producer');
    const checkout = path.join(root, 'checkout');
    const source = 'packages/fixture/src/choose.ts';
    const generated = 'packages/fixture/dist/choose.js';
    const raw = path.join(root, 'raw');
    const merged = path.join(root, 'merged');
    const report = path.join(root, 'report');
    for (const directory of [
      path.dirname(path.join(producer, source)),
      path.dirname(path.join(producer, generated)),
      path.dirname(path.join(checkout, source)),
      raw,
      merged,
      report,
    ])
      mkdirSync(directory, { recursive: true });
    // Fixed TypeScript compiler output and source map, with distinct taken/untaken return lines.
    const ts = [
      'function choose(flag: boolean): number {',
      '  if (flag) {',
      '    return 1;',
      '  }',
      '  return 2;',
      '}',
      'choose(true);',
      '',
    ].join('\n');
    const js = [
      'function choose(flag) {',
      '    if (flag) {',
      '        return 1;',
      '    }',
      '    return 2;',
      '}',
      'choose(true);',
      '//# sourceMappingURL=choose.js.map',
    ].join('\n');
    writeFileSync(path.join(producer, source), ts);
    writeFileSync(path.join(checkout, source), ts);
    writeFileSync(path.join(producer, generated), js);
    writeFileSync(
      path.join(producer, generated + '.map'),
      JSON.stringify({
        version: 3,
        file: 'choose.js',
        sourceRoot: '',
        sources: ['../src/choose.ts'],
        names: [],
        mappings:
          'AAAA,SAAS,MAAM,CAAC,IAAa;IAC3B,IAAI,IAAI,EAAE,CAAC;QACT,OAAO,CAAC,CAAC;IACX,CAAC;IACD,OAAO,CAAC,CAAC;AACX,CAAC;AACD,MAAM,CAAC,IAAI,CAAC,CAAC',
      }),
    );
    execFileSync(process.execPath, [path.join(producer, generated)], {
      cwd: producer,
      env: { ...c8ReporterEnvironment(process.env), NODE_V8_COVERAGE: raw },
    });
    let retained = 0;
    for (const name of readdirSync(raw)) {
      const value = JSON.parse(readFileSync(path.join(raw, name), 'utf8'));
      const count = remapRuntimeUrls(value, producer, checkout);
      if (count === 0) continue;
      retained += count;
      writeFileSync(path.join(merged, name), JSON.stringify(value));
    }
    assert.equal(retained, 1);
    const reporter = fileURLToPath(new URL('./node_modules/c8/bin/c8.js', import.meta.url));
    execFileSync(process.execPath, [reporter, ...c8ReportArgs(merged, report)], {
      cwd: checkout,
      env: c8ReporterEnvironment(process.env),
      stdio: 'inherit',
    });
    const { report: sanitized } = validateLcov(readFileSync(path.join(report, 'lcov.info')), checkout);
    const lines = sanitized.toString('utf8').split('\n');
    assert.deepEqual(
      lines.filter(line => line.startsWith('SF:')),
      ['SF:' + source],
    );
    assert.ok(lines.includes('DA:3,1'), 'the taken return line must have exactly one hit');
    assert.ok(lines.includes('DA:5,0'), 'the untaken return line must have zero hits');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
