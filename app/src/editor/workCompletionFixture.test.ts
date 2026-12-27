import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from '../../../ios/CodexiaEditor/Tests/CodexiaEditorTests/Fixtures/work-completion.json' with { type: 'json' };
import { editorOffsetReader } from './sourceText';

// The Swift test target bundles the same file, so both platforms read one set of expectations.
test('work completion fixture ranges address the manuscript and CodeMirror positions', () => {
  for (const { id, source, expected, editorRange } of fixture.cases) {
    if (!expected.replace) continue;
    const { from, to, text } = expected.replace;
    assert.equal(source.slice(from, to), text, id);
    const toEditor = editorOffsetReader(source);
    assert.notEqual(toEditor(from), null, id);
    assert.notEqual(toEditor(to), null, id);
    if (editorRange) assert.deepEqual({ from: toEditor(from), to: toEditor(to) }, editorRange, id);
    const inserted = expected.accept && expected.candidates?.[expected.accept.candidate]?.text;
    if (inserted) assert.equal(source.slice(0, from) + inserted + source.slice(to), expected.accept?.source, id);
  }
});
