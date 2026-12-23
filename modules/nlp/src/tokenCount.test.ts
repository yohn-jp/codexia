import assert from 'node:assert/strict';
import test from 'node:test';
import { isSafeHuggingFaceModelId, resolveTokenCountConfiguration, sourceApproxTokenCount, validateTokenCountTexts } from './tokenCount.js';

test('source-approved approximation counts CJK code points and conservatively rounds other text', () => {
  assert.equal(sourceApproxTokenCount(''), 0);
  assert.equal(sourceApproxTokenCount('駅で別れ'), 4);
  assert.equal(sourceApproxTokenCount('abcdef'), 2);
  assert.equal(sourceApproxTokenCount('駅abc'), 2);
});

test('approximation counts every supported CJK range per code point, supplementary ideographs included', () => {
  for (const cjk of ['\u3000', 'あ', 'ア', '\u3400', '駅', '\uF900', '\uFAFB', '\uFF21', '𠮷', '\u{2F800}', '\u{30000}']) {
    assert.equal(sourceApproxTokenCount(cjk.repeat(3)), 3, `U+${cjk.codePointAt(0)?.toString(16)}`);
  }
  for (const other of ['a', 'é', '😀', '\u{1F200}', '\u{40000}']) {
    assert.equal(sourceApproxTokenCount(other.repeat(3)), 1, `U+${other.codePointAt(0)?.toString(16)}`);
  }
});

test('token counter selects only explicit and tokenizer-scoped model configurations', () => {
  const environment = { CODEXIA_TOKENIZER_MODEL: 'env/tokenizer', CODEXIA_LLM_MODEL: 'env/llm' };
  assert.equal(resolveTokenCountConfiguration(environment, { modelId: ' explicit/model ' }).modelId, 'explicit/model');
  assert.equal(resolveTokenCountConfiguration(environment).modelId, 'env/tokenizer');
  assert.equal(
    resolveTokenCountConfiguration({ CODEXIA_LLM_MODEL: 'env/llm' }).fallbackReason,
    'model_unconfigured',
    'provider settings must not select the tokenizer',
  );
  assert.equal(resolveTokenCountConfiguration({}).fallbackReason, 'model_unconfigured');
  assert.equal(
    resolveTokenCountConfiguration({ CODEXIA_TOKENIZER_BACKEND: 'approx', CODEXIA_TOKENIZER_MODEL: 'env/tokenizer' }).fallbackReason,
    'backend_approx',
  );
  assert.equal(
    resolveTokenCountConfiguration({ CODEXIA_TOKENIZER_MODEL: 'https://secret.example/tokenizer' }).fallbackReason,
    'tokenizer_unavailable',
  );
  assert.equal(resolveTokenCountConfiguration({ CODEXIA_TOKENIZER_MODEL: 'https://secret.example/tokenizer' }).modelId, undefined);
  assert.equal(isSafeHuggingFaceModelId('Xenova/multilingual-e5-small'), true);
  assert.equal(isSafeHuggingFaceModelId('../../outside'), false);
  assert.equal(isSafeHuggingFaceModelId('https://example.test/model'), false);
});

test('standalone runtime can select a mounted read-only tokenizer cache', () => {
  assert.equal(resolveTokenCountConfiguration({ CODEXIA_TOKENIZER_MODELS_DIR: '/models' }).modelsDir, '/models');
  assert.equal(
    resolveTokenCountConfiguration({ CODEXIA_TOKENIZER_MODELS_DIR: '/models', CODEXIA_TOKENIZER_MODEL: 'env/tokenizer' }).modelId,
    'env/tokenizer',
  );
});

test('token count batches accept their resource limits and reject the first excess input', () => {
  const perTextLimit = 'é'.repeat(32_768);
  assert.deepEqual(validateTokenCountTexts([perTextLimit]), [perTextLimit]);
  assert.throws(() => validateTokenCountTexts([`${perTextLimit}x`]), /UTF-8 bytes/);

  const halfSizePassage = 'x'.repeat(32_768);
  const batchLimit = Array.from({ length: 32 }, () => halfSizePassage);
  assert.equal(validateTokenCountTexts(batchLimit).length, 32);
  assert.throws(() => validateTokenCountTexts([...batchLimit, 'x']), /total at most/);

  const itemLimit = Array.from({ length: 128 }, () => '駅');
  assert.equal(validateTokenCountTexts(itemLimit).length, 128);
  assert.throws(() => validateTokenCountTexts([...itemLimit, '駅']), /between 1 and/);
  assert.throws(() => validateTokenCountTexts([]), /between 1 and/);
});
