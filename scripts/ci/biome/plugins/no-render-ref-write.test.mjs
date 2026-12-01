import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const biome = process.env.BIOME_BIN ?? 'biome';
const available = spawnSync(biome, ['--version'], { encoding: 'utf8' }).status === 0;
const plugin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'no-render-ref-write.grit');

function lint(source) {
  const dir = mkdtempSync(path.join(tmpdir(), 'render-ref-'));
  writeFileSync(path.join(dir, 'biome.json'), JSON.stringify({ linter: { enabled: true, rules: { preset: 'none' } }, plugins: [plugin] }));
  writeFileSync(path.join(dir, 'sample.tsx'), source);
  const result = spawnSync(biome, ['lint', '--config-path', dir, '--colors=off', path.join(dir, 'sample.tsx')], { encoding: 'utf8' });
  return [...`${result.stdout}${result.stderr}`.matchAll(/sample\.tsx:(\d+):\d+ plugin/gu)].map(match => Number(match[1]));
}

test('a ref written while a component or hook renders is reported', { skip: !available }, () => {
  const lines = lint(`export function Bad() {
  const ref = useRef(0);
  ref.current = 1;
  if (ref.current) ref.current = 2;
  return null;
}
export function useBad(): number {
  const ref = useRef(0);
  ref.current = 3;
  return ref.current;
}
`);
  assert.deepEqual(lines, [3, 4, 9]);
});

test('a ref written in an effect, an event handler or a helper is not', { skip: !available }, () => {
  const lines = lint(`export function Good() {
  const ref = useRef(0);
  useLayoutEffect(() => { ref.current = 1; });
  const onClick = (): void => { ref.current = 2; };
  async function run() { ref.current = 3; }
  function helper() { ref.current = 4; }
  return <button onClick={onClick} onFocus={run} onBlur={helper} />;
}
`);
  assert.deepEqual(lines, []);
});
