import { LOCAL_INFERENCE_LIMITS } from '@codexia/contracts';
import { EventSourceParserStream } from 'eventsource-parser/stream';

export const DEFAULT_LOCAL_INFERENCE_PORT = 1234;
export interface LocalModel {
  id: string;
}
export interface LocalInferenceOptions {
  model: string;
  apiKey?: string;
}
const encoder = new TextEncoder();

function validatedPort(port: number) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw new Error('ポートは1から65535までの整数で指定してください。');
  return port;
}

export class LocalInferenceClient {
  private busy = false;
  private port: number;

  constructor(
    private readonly fetcher: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
    port = DEFAULT_LOCAL_INFERENCE_PORT,
  ) {
    this.port = validatedPort(port);
  }
  setPort(port: number) {
    this.port = validatedPort(port);
  }
  getPort() {
    return this.port;
  }

  private async request(apiKey: string, parent?: AbortSignal, body?: string) {
    const timeout = AbortSignal.timeout(LOCAL_INFERENCE_LIMITS.timeoutMs);
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
    signal.throwIfAborted();
    const key = apiKey.trim();
    if (key.length > 4096) throw new Error('APIキーが長すぎます。');
    const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers.Accept = 'text/event-stream';
    }
    const path = body ? 'chat/completions' : 'models';
    const response = await this.fetcher(`http://127.0.0.1:${this.port}/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers,
      body,
      signal,
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    }).catch(error => {
      // The browser reports a refused or blocked connection only as an English TypeError.
      if (error instanceof TypeError)
        throw new Error(
          'ローカルモデルへ接続できませんでした。サーバーの起動、ポート番号、ローカルネットワーク接続の許可を確認してください。',
        );
      throw error;
    });
    if (
      !response.ok ||
      !response.body ||
      (body && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream')
    ) {
      await response.body?.cancel();
      throw new Error(`ローカルAPIの応答を確認してください（HTTP ${response.status}）。`);
    }
    return response.body;
  }

  async listModels(apiKey = '', signal?: AbortSignal): Promise<LocalModel[]> {
    const stream = await this.request(apiKey, signal);
    let size = 0;
    const bounded = stream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > 1024 * 1024) throw new Error('モデル一覧が1 MiBを超えています。');
          controller.enqueue(chunk);
        },
      }),
    );
    const value = await new Response(bounded).json();
    if (!Array.isArray(value?.data)) throw new Error('モデル一覧の形式が正しくありません。');
    const ids = new Set<string>();
    for (const item of value.data) {
      if (typeof item?.id === 'string' && item.id.trim() && item.id.length <= 512) ids.add(item.id);
    }
    return Array.from(ids, id => ({ id }));
  }

  async infer(
    system: string,
    prompt: string,
    options: LocalInferenceOptions,
    signal: AbortSignal,
    onProgress?: (characters: number) => void,
    onText?: (text: string) => void,
  ): Promise<string> {
    if (this.busy) throw new Error('別の生成が進行中です。');
    if (!options.model.trim() || options.model.length > 512) throw new Error('モデルを選択してください。');
    if (encoder.encode(system).length + encoder.encode(prompt).length > LOCAL_INFERENCE_LIMITS.inputBytes)
      throw new Error('入力が128 KiBを超えています。');
    this.busy = true;
    try {
      const stream = await this.request(
        options.apiKey ?? '',
        signal,
        JSON.stringify({
          model: options.model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: prompt },
          ],
          stream: true,
        }),
      );
      const events = stream
        .pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))
        .pipeThrough(new EventSourceParserStream({ onError: 'terminate', maxBufferSize: 512 * 1024 }));
      let result = '';
      let bytes = 0;
      for await (const { data } of events) {
        if (data === '[DONE]') return result;
        if (!data) continue;
        let chunk: { error?: unknown; choices?: { delta?: { content?: unknown } }[] };
        try {
          chunk = JSON.parse(data);
        } catch {
          throw new Error('生成データの形式が正しくありません。');
        }
        if (chunk?.error || !Array.isArray(chunk?.choices)) throw new Error('ローカルAPIが生成に失敗しました。');
        const text = chunk.choices[0]?.delta?.content;
        if (text == null) continue;
        if (typeof text !== 'string') throw new Error('生成された内容がテキストではありません。');
        bytes += encoder.encode(text).length;
        if (bytes > LOCAL_INFERENCE_LIMITS.outputBytes) throw new Error('出力が64 KiBを超えています。');
        result += text;
        onProgress?.(result.length);
        onText?.(result);
      }
      throw new Error('生成が完了する前に接続が切れました。');
    } finally {
      this.busy = false;
    }
  }
}
