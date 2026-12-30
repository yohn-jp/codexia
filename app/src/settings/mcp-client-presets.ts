/**
 * The one frontend definition of the external AI clients offered by name: their published CIMD identification URL,
 * whether this installation can register them, and how to add Codexia on their side. Choosing one saves nothing, and
 * the server alone decides which URL may be registered.
 */
export interface McpClientPreset {
  readonly id: 'chatgpt' | 'claude' | 'claude-code' | 'gemini-business' | 'antigravity' | 'other';
  readonly name: string;
  readonly summary: string;
  /** Published identification URL. Empty when the owner types it, or when the client cannot be registered. */
  readonly clientId: string;
  /** Why this client cannot be registered with the current method. */
  readonly unsupported?: string;
  readonly help?: { readonly label: string; readonly url: string };
  readonly steps: readonly string[];
  /** Text to paste on the client side, built for this installation's endpoint. */
  readonly snippet?: { readonly label: string; readonly value: (endpoint: string) => string };
}

const OTHER_CLIENT: McpClientPreset = {
  id: 'other',
  name: 'その他',
  summary: 'CIMDのHTTPS識別URLを持つMCPクライアント',
  clientId: '',
  steps: [
    'クライアントのMCP設定で、Streamable HTTPのサーバーとして接続先URLを追加します。',
    'クライアントが開くCodexiaの認可画面でサインインし、同意します。クライアントはCIMDとOAuth（PKCE）に対応している必要があります。',
  ],
};

export const MCP_CLIENT_PRESETS: readonly McpClientPreset[] = [
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    summary: 'OpenAIのチャット。開発者モードでアプリとして追加します',
    clientId: 'https://chatgpt.com/oauth/client.json',
    help: { label: 'OpenAIの開発者モードの案内', url: 'https://developers.openai.com/api/docs/guides/developer-mode' },
    steps: [
      'ChatGPTの設定で開発者モードを有効にします（ワークスペースでは管理者の許可が必要な場合があります）。',
      'アプリ（コネクタ）を新規作成し、MCPサーバーのURLに接続先URLを入力して、認証方式にOAuthを選びます。',
      '表示されるCodexiaの認可画面でサインインし、同意します。',
      'ChatGPTの画面に別のクライアントメタデータURLが表示された場合は、そのURLを「その他」で登録します。',
    ],
  },
  {
    id: 'claude',
    name: 'Claude',
    summary: 'Anthropicのチャット（Web・デスクトップ）',
    clientId: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
    help: {
      label: 'Claudeのカスタムコネクタの案内',
      url: 'https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp',
    },
    steps: [
      'Claudeのコネクタ設定で「カスタムコネクタを追加」を選びます（Team・Enterpriseではオーナーが追加します）。',
      'リモートMCPサーバーのURLに接続先URLを入力して追加します。',
      '接続を開始し、Codexiaの認可画面でサインインして同意します。',
    ],
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    summary: 'ターミナルで使うコーディングエージェント',
    clientId: 'https://claude.ai/oauth/claude-code-client-metadata',
    help: { label: 'Claude CodeのMCPの案内', url: 'https://code.claude.com/docs/en/mcp' },
    steps: [
      '次のコマンドを端末で実行して追加します。',
      'Claude Codeで /mcp を開き、codexiaを選んで認証します。ブラウザーの認可画面でサインインして同意します。',
    ],
    snippet: { label: '追加コマンド', value: endpoint => `claude mcp add --transport http codexia ${endpoint}` },
  },
  {
    id: 'gemini-business',
    name: 'Gemini Business',
    summary: 'Gemini EnterpriseのBusiness・Teamエディション',
    clientId: '',
    unsupported:
      '現行方式では接続未確認です。公式の設定画面はOAuthのクライアントIDとシークレットの手入力を求め、CIMDへの対応を示す公開仕様を確認できないため、登録できません。',
    help: {
      label: 'Gemini EnterpriseのカスタムMCPサーバーの案内',
      url: 'https://docs.cloud.google.com/gemini-enterprise/client/team/admin/custom-mcp-server',
    },
    steps: [],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    summary: 'GoogleのローカルApp・IDE・CLI（Remote Agentsは対象外）',
    clientId: 'https://antigravity.google/oauth/client-metadata.json',
    help: { label: 'AntigravityのMCPの案内', url: 'https://antigravity.google/docs/mcp' },
    steps: [
      'ローカルのApp・IDE・CLIが対象です。MCPの設定ファイル（~/.gemini/config/mcp_config.json）を開きます。',
      '次の内容を追加します。既存のmcpServersがある場合は、codexiaの項目だけを足します。',
      'AntigravityのMCP一覧から認証を開始し、Codexiaの認可画面でサインインして同意します。',
    ],
    snippet: {
      label: '設定JSON',
      value: endpoint => JSON.stringify({ mcpServers: { codexia: { serverUrl: endpoint } } }, null, 2),
    },
  },
  OTHER_CLIENT,
];

/** The preset whose published URL is exactly this one. A similar or edited URL is not that product. */
export function knownMcpClient(clientId: string): McpClientPreset | undefined {
  return clientId === '' ? undefined : MCP_CLIENT_PRESETS.find(preset => preset.clientId === clientId);
}

export function mcpClientName(clientId: string): string {
  return knownMcpClient(clientId)?.name ?? URL.parse(clientId)?.hostname ?? clientId;
}

export function mcpClientGuide(clientId: string): McpClientPreset {
  return knownMcpClient(clientId) ?? OTHER_CLIENT;
}

export function isHttpsUrl(value: string): boolean {
  return URL.parse(value)?.protocol === 'https:';
}
