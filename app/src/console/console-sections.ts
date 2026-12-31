export const CONSOLE_SECTIONS = [
  { key: 'security', path: '/console/security', title: 'セキュリティ', description: 'パスキーとセッションを管理します。' },
  { key: 'members', path: '/console/members', title: '利用者', description: '招待と作品ごとの権限を管理します。' },
  { key: 'identity', path: '/console/identity', title: 'ログイン方式（IdP）', description: '外部IDプロバイダーの設定を管理します。' },
  { key: 'mcp', path: '/console/mcp', title: '外部AI（MCP）', description: '外部AIに許可する作品と権限を管理します。' },
  { key: 'consents', path: '/console/consents', title: 'アプリ同意', description: '保存済みのアプリ同意を確認・取り消します。' },
  { key: 'drive', path: '/console/drive-sync', title: 'Google接続', description: '公開先のGoogleアカウントを接続します。' },
  { key: 'backups', path: '/console/backups', title: 'バックアップ', description: '保管先と保全状況を確認します。' },
] as const;
