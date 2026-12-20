import { type DesktopInferenceFrame, LOCAL_INFERENCE_LIMITS, type StationInferenceFrame } from '@codexia/contracts';
import type { LocalInferenceClient, LocalInferenceOptions } from './local-inference.js';

interface StationInferenceBridgeOptions {
  projectId: string;
  client: LocalInferenceClient;
  getInferenceOptions(): LocalInferenceOptions;
  onStatus(status: string): void;
  onPolicyClose(resetSettings?: boolean): void;
  onActivity(active: boolean): void;
  signal: AbortSignal;
}

// Account for JSON escaping. The client separately bounds the decoded UTF-8 input.
const MAX_UNOPENED_ATTEMPTS = 3;
const MAX_FRAME_BYTES = LOCAL_INFERENCE_LIMITS.inputBytes * 6 + 1024;
function parseFrame(raw: unknown): StationInferenceFrame | undefined {
  if (typeof raw !== 'string' || new TextEncoder().encode(raw).length > MAX_FRAME_BYTES) return;
  try {
    const frame = JSON.parse(raw);
    if (typeof frame?.id !== 'string' || !frame.id || frame.id.length > 128) return;
    if (frame.type === 'cancel') return frame;
    if (frame.type === 'infer' && typeof frame.system === 'string' && typeof frame.prompt === 'string') return frame;
  } catch {
    return;
  }
}

/** One explicit opt-in per mounted project panel. Reconnect the socket, never the request. */
export class StationInferenceBridge {
  private socket?: WebSocket;
  private retry?: ReturnType<typeof setTimeout>;
  private delay = 500;
  private unopened = 0;
  private active?: { id: string; controller: AbortController };

  constructor(private readonly options: StationInferenceBridgeOptions) {}

  setEnabled(enabled: boolean) {
    this.dispose();
    if (enabled) {
      this.delay = 500;
      this.unopened = 0;
      this.connect();
    }
  }

  dispose() {
    clearTimeout(this.retry);
    const socket = this.socket;
    this.socket = undefined;
    this.cancel();
    socket?.close(1000, 'disabled');
    this.options.onStatus('外部MCPへの推論提供は停止しています。');
  }

  private cancel() {
    if (!this.active) return;
    this.active.controller.abort();
    this.active = undefined;
    this.options.onActivity(false);
  }

  private connect() {
    if (this.options.signal.aborted) return;
    const url = new URL(`/api/projects/${encodeURIComponent(this.options.projectId)}/local-inference`, window.location.origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.options.onPolicyClose();
      this.options.onStatus('ブラウザの接続許可を確認してください。');
      return;
    }
    this.socket = socket;
    let opened: number | undefined;
    this.options.onStatus('Station に接続しています…');
    socket.onopen = () => {
      if (socket !== this.socket) return;
      opened = performance.now();
      this.unopened = 0;
      this.send(socket, { type: 'ready' });
      this.options.onStatus('Station に接続しました。外部MCPの認可と推論結果は、利用するクライアントで確認してください。');
    };
    socket.onmessage = event => {
      if (socket !== this.socket || this.options.signal.aborted) return;
      const frame = parseFrame(event.data);
      if (!frame) return socket.close(4009, 'invalid frame');
      if (frame.type === 'cancel') {
        if (this.active?.id === frame.id) this.cancel();
      } else void this.infer(socket, frame);
    };
    socket.onclose = event => {
      if (socket !== this.socket) return;
      this.socket = undefined;
      this.cancel();
      if (event.code === 1008 || event.code >= 4000) {
        this.options.onPolicyClose(event.code === 1008);
        this.options.onStatus('接続が拒否されました。ログイン状態と他のタブでの利用を確認し、もう一度許可してください。');
        return;
      }
      // A failed Upgrade exposes no HTTP status to the page, so the cause is unknown. Bound attempts that never opened.
      if (opened === undefined && ++this.unopened >= MAX_UNOPENED_ATTEMPTS) {
        this.options.onPolicyClose();
        this.options.onStatus('Station に接続できませんでした。接続状態とログイン状態を確認し、もう一度許可してください。');
        return;
      }
      if (opened !== undefined && performance.now() - opened >= 30_000) this.delay = 500;
      this.options.onStatus('Station との接続が切れました。再接続します。');
      this.retry = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(30_000, this.delay * 2);
    };
  }

  private send(socket: WebSocket, frame: DesktopInferenceFrame) {
    if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(frame));
    return true;
  }

  private async infer(socket: WebSocket, { id, system, prompt }: Extract<StationInferenceFrame, { type: 'infer' }>) {
    if (this.active) {
      this.send(socket, { type: 'error', id });
      return;
    }
    const controller = new AbortController();
    this.active = { id, controller };
    this.options.onActivity(true);
    let lastProgress = -Infinity;
    try {
      const text = await this.options.client.infer(system, prompt, this.options.getInferenceOptions(), controller.signal, characters => {
        const now = performance.now();
        if (!controller.signal.aborted && now - lastProgress >= 250) {
          lastProgress = now;
          this.send(socket, { type: 'progress', id, characters });
        }
      });
      if (!controller.signal.aborted && this.send(socket, { type: 'result', id, text })) {
        this.options.onStatus('ローカルモデルの回答を Station に送信しました。外部MCPクライアントで受信結果を確認してください。');
      }
    } catch {
      if (!controller.signal.aborted && this.send(socket, { type: 'error', id })) {
        this.options.onStatus('外部MCPからの推論に失敗しました。ローカルモデルの稼働を確認してください。');
      }
    } finally {
      if (this.active?.controller === controller) {
        this.active = undefined;
        this.options.onActivity(false);
      }
    }
  }
}
