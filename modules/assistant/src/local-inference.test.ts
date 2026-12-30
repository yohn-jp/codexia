import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_INFERENCE_LIMITS } from '@codexia/contracts';
import { DEFAULT_LOCAL_INFERENCE_PORT, LocalInferenceClient } from './local-inference.js';

const encoder = new TextEncoder();

function streamResponse(events: string[]): Response {
  const chunks = events.map(value => encoder.encode(value));
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream; charset=utf-8' } },
  );
}

function delta(text: string): string {
  return `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
}

test('model diagnostics use only the configured numeric loopback port without ambient credentials or redirects', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new LocalInferenceClient(async (url, init) => {
    calls.push({ url, init });
    return Response.json({ data: [{ id: 'model-a' }, { id: 'model-a' }, { id: 'model-b' }, { name: 'ignore' }] });
  });

  assert.equal(client.getPort(), DEFAULT_LOCAL_INFERENCE_PORT);
  client.setPort(9123);
  assert.deepEqual(await client.listModels('  secret-token  '), [{ id: 'model-a' }, { id: 'model-b' }]);
  assert.equal(calls[0].url, 'http://127.0.0.1:9123/v1/models');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.cache, 'no-store');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.deepEqual(calls[0].init.headers, { Authorization: 'Bearer secret-token' });
});

test('streaming inference shares the OpenAI-compatible client, and reports text', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new LocalInferenceClient(async (url, init) => {
    calls.push({ url, init });
    return streamResponse(['data: {"choices":[{"delta":', '{"content":"hello "}}]}\n\n', delta('world'), 'data: [DONE]\n\n']);
  }, 7331);
  const progress: number[] = [];
  const streamed: string[] = [];

  const result = await client.infer(
    'Be concise.',
    'Say hello.',
    { model: 'model-a', apiKey: 'in-memory-secret' },
    new AbortController().signal,
    count => progress.push(count),
    text => streamed.push(text),
  );

  assert.equal(result, 'hello world');
  assert.deepEqual(progress, [6, 11]);
  assert.deepEqual(streamed, ['hello ', 'hello world']);
  assert.equal(calls[0].url, 'http://127.0.0.1:7331/v1/chat/completions');
  assert.deepEqual(calls[0].init.headers, {
    Authorization: 'Bearer in-memory-secret',
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    model: 'model-a',
    messages: [
      { role: 'system', content: 'Be concise.' },
      { role: 'user', content: 'Say hello.' },
    ],
    stream: true,
  });
});

test('a refused local connection rejects model discovery', async () => {
  let attempted = false;
  const client = new LocalInferenceClient(async () => {
    attempted = true;
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(client.listModels());
  assert.equal(attempted, true);
});

test('input is bounded by UTF-8 bytes before any local request starts', async () => {
  let fetchCalls = 0;
  const client = new LocalInferenceClient(async () => {
    fetchCalls++;
    return streamResponse(['data: [DONE]\n\n']);
  });
  const oversized = 'あ'.repeat(Math.ceil(LOCAL_INFERENCE_LIMITS.inputBytes / 3) + 1);

  await assert.rejects(client.infer('', oversized, { model: 'model-a' }, new AbortController().signal));
  assert.equal(fetchCalls, 0);
});

test('truncated and oversized model streams fail without returning partial text', async () => {
  const truncated = new LocalInferenceClient(async () => streamResponse([delta('partial')]));
  await assert.rejects(truncated.infer('', 'prompt', { model: 'model-a' }, new AbortController().signal));

  const oversized = new LocalInferenceClient(async () =>
    streamResponse([delta('x'.repeat(LOCAL_INFERENCE_LIMITS.outputBytes + 1)), 'data: [DONE]\n\n']),
  );
  await assert.rejects(oversized.infer('', 'prompt', { model: 'model-a' }, new AbortController().signal));
});

test('ports must remain numeric and inside the TCP port range', () => {
  const client = new LocalInferenceClient();
  for (const value of [0, -1, 65_536, 1.5, Number.NaN]) assert.throws(() => client.setPort(value));
});
