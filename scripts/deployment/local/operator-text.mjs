/**
 * Operator-facing wording of the observed state, plans and resources. Pure functions of typed observations: nothing here
 * observes, decides or approves, and internal identifiers (axis letters, IaC addresses, blocker codes) stay in the
 * diagnostics report while the screen uses the operator's words.
 */

const AXIS = {
  M: ['管理方式', { unprepared: '未準備', ready: '準備済み', unknown: '不明' }],
  H: ['VM基盤', { absent: '未構築', partial: '一部のみ構築', ready: '構築済み', drift: '想定と差異あり', unknown: '不明' }],
  D: [
    'データベース',
    { absent: '未作成', pristine: '作成直後（未使用）', compatible: '稼働・互換', incompatible: '互換なし', lost: '喪失', unknown: '不明' },
  ],
  A: [
    'Owner 登録',
    {
      absent: '未開始',
      pending: '登録待ち',
      unprepared: '登録済み（有効化の準備前）',
      ready: '有効化の準備済み',
      legacy: '旧方式',
      incompatible: '互換なし',
      recovery: '復旧が必要',
      unknown: '不明',
    },
  ],
  B: [
    'Backend',
    {
      absent: '停止中・未配備',
      setup: '登録専用で稼働',
      compatible: '通常稼働・互換',
      incompatible: '互換なし',
      fault: '異常',
      unknown: '不明',
    },
  ],
  F: ['Frontend', { absent: '未公開', compatible: '公開済み・互換', incompatible: '互換なし', fault: '異常', unknown: '不明' }],
  T: ['中断された作業', { none: 'なし', resume: '再開待ちあり', recover: '復旧が必要', unknown: '不明' }],
};

const text = value =>
  String(value ?? '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();

/** The observed state axes as operator sentences (`VM基盤: 構築済み`). The raw axis letters remain in diagnostics. */
export function describeState(state) {
  return Object.entries(AXIS)
    .filter(([axis]) => axis !== 'M' || state?.M === 'unknown')
    .map(([axis, [name, values]]) => `${name}: ${values[state?.[axis]] ?? `不明（${text(state?.[axis])}）`}`);
}

const BLOCKER = {
  'state-or-intent-not-admitted': '現在の状態では、この操作を安全に開始できません',
  'incomplete-state-evidence': '観測の証跡が不足しています',
  'incompatible-ordinary-update': '通常更新では扱えない変更を含みます',
  'missing-preservation-evidence': '保全（バックアップ）の証跡がありません',
  'database-schema-plan-unverified': 'DBスキーマの変更計画を確認できません。DB・Backendの変更は開始しません',
  'destructive-schema-change-without-backup': '破壊的DB変更には検証済みバックアップが必要です（省略不可）',
  'missing-backup-destination': '更新前バックアップの保存先が未設定です',
  'unsupported-api-epoch-change': 'API epoch が基準版以降の正方向更新ではないか、稼働中の Frontend が一致しません',
  'legacy-operator-oidc': '廃止した運用者設定OIDCの認証設定が残っています。管理OIDCへ移行してから更新してください',
  'api-epoch-with-auth-settings': 'API epoch の更新と認証設定の変更は同時に行えません。先に認証設定の変更だけを配備してください',
  'missing-or-expired-window': '承認ウィンドウがありません、または期限切れです',
  'unverified-installed-backend-publication': '稼働中 Backend の公開元を署名済み Release で確認できません',
  'stale-backend-candidate': '認定 Backend が古くなっています',
  'stale-or-conflicting-frontend-candidate': '認定 Frontend が古い、または競合しています',
  'writer-ledger-identity-mismatch': '稼働中 Backend の台帳 identity が一致しません',
  'recovery-plan-required': '復旧計画が必要です',
  'unverified-fresh-installation': '新規インストールを確認できません',
  'unverified-bootstrap-publication': '初回公開の安全性を確認できません。公開ゲート・保護経路・Owner引渡し状態を確認してください',
  'unconverged-tunnel-ingress':
    'Tunnel ingressが承認済みの構成に収束していません。runでTunnelのPlanを確認して承認してください。適用済みの場合は反映を待って再実行してください',
};
export const describeBlockers = codes => codes.map(code => BLOCKER[code] ?? `未分類の阻害要因（${text(code)}）`);

const APPROVAL = {
  bootstrap: '基盤準備（ホスト・データベース・登録用サービス）',
  'database-initialization': 'データベースの初期化',
  'owner-enrollment': 'Owner 登録の開始（登録用 grant の発行）',
  'first-install': '初回インストール（通常 Backend の初回有効化）',
  'database-use': '既存データベースの使用',
  'auth-settings': 'ステージ済み認証設定の適用（Backend の再有効化）',
  'backup-omission': '更新前バックアップなし（復元点は作成されません）',
  'api-epoch-upgrade': 'API epoch の更新（旧版のクライアントは更新が必要）',
  publication: '認定 release の公開',
  recovery: '復旧',
  maintenance: '保守',
};
export const describeApprovals = codes => codes.map(code => APPROVAL[code] ?? text(code));

/** An approval window in the operator's local time (with its zone) and in UTC, which the evidence keeps. */
export function describeWindow(window, { timeZone } = {}) {
  const format = value => {
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return text(value);
    const local = new Intl.DateTimeFormat('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZoneName: 'short',
      ...(timeZone ? { timeZone } : {}),
    }).format(date);
    // When the operator's zone already is UTC the second rendering only repeats the first.
    return /\sUTC$/u.test(local) ? local : `${local}（UTC ${date.toISOString().slice(0, 16).replace('T', ' ')}）`;
  };
  return [`この承認の有効期間: ${format(window.notBefore)} から ${format(window.notAfter)} まで`];
}

/** Local time of one instant with its zone name (Device Flow expiry, approval expiry). */
export const localTime = (value, { timeZone } = {}) =>
  describeWindow({ notBefore: value, notAfter: value }, { timeZone })[0].split(' から ')[0].replace('この承認の有効期間: ', '');

// ---------------------------------------------------------------------------------------------------------------------
// Cloudflare resources (UX-18): the IaC address and UUID are secondary to the real name and kind.

const KIND = {
  cloudflare_zero_trust_access_tag: 'Access タグ',
  cloudflare_zero_trust_access_policy: 'Access policy',
  cloudflare_zero_trust_access_application: 'Access アプリケーション',
  cloudflare_zero_trust_access_service_token: 'Service Token',
  cloudflare_dns_record: 'DNS レコード',
  cloudflare_zero_trust_tunnel_cloudflared: 'Tunnel',
  cloudflare_zero_trust_tunnel_cloudflared_config: 'Tunnel の ingress 設定',
  cloudflare_worker: 'Worker',
  cloudflare_workers_route: 'Worker route',
};

/**
 * `names` carries the observed/approved identity of this installation (product and management hostnames, repository id,
 * tunnel and Worker names). Returns `{ kind, name }`; an address the table does not know is shown as-is, never hidden.
 */
export function describeResource(address, names = {}) {
  const [, type, local, key] = /^([a-z0-9_]+)\.([A-Za-z0-9_-]+)(?:\["([^"]+)"\]|\[(\d+)\])?$/u.exec(address) ?? [];
  const kind = KIND[type];
  if (!kind) return { kind: '資源', name: text(address) };
  const id = names.repositoryId;
  const byKey = key ? ` (${text(key)})` : '';
  const named = {
    'cloudflare_zero_trust_access_tag.codexia': `Codexia ${id ?? ''}`.trim(),
    'cloudflare_zero_trust_access_policy.probe': `Codexia ${id} identity-probe`,
    'cloudflare_zero_trust_access_policy.ssh': `Codexia SSH (${id})`,
    'cloudflare_zero_trust_access_policy.public_protocol': `Codexia ${id} public-protocol`,
    'cloudflare_zero_trust_access_application.native': `Codexia ${id} native-api`,
    'cloudflare_zero_trust_access_application.product': `Codexia（${text(names.productHostname)}）`,
    'cloudflare_zero_trust_access_application.probe': `Codexia 疎通確認${byKey}`,
    'cloudflare_zero_trust_access_application.management': `Codexia management SSH（${text(names.managementHostname)}）`,
    'cloudflare_zero_trust_access_application.public_protocol': `Codexia 公開プロトコル${byKey}`,
    'cloudflare_zero_trust_access_service_token.purpose': `codexia-${id}-${text(key).replace(/_/gu, '-')}`,
    'cloudflare_dns_record.product': text(names.productHostname),
    'cloudflare_dns_record.management': text(names.managementHostname),
    'cloudflare_zero_trust_tunnel_cloudflared.codexia': text(names.tunnelName ?? 'codexia'),
    'cloudflare_zero_trust_tunnel_cloudflared_config.codexia': text(names.tunnelName ?? 'codexia'),
    'cloudflare_worker.frontend': text(names.workerName ?? 'codexia-frontend'),
    'cloudflare_workers_route.codexia': text(names.productHostname),
  }[`${type}.${local}`];
  return { kind, name: named ? text(named) : `${text(local)}${byKey}` };
}

const ACTION = { create: '新規作成', update: '変更', delete: '削除', read: '読取り', 'no-op': '変更なし（再利用）' };
export const describeActions = actions =>
  actions.length === 2 && actions[0] === 'delete' && actions[1] === 'create'
    ? '置換（削除して作成）'
    : actions.length === 2 && actions[0] === 'create' && actions[1] === 'delete'
      ? '置換（作成して削除）'
      : actions.map(action => ACTION[action] ?? text(action)).join('＋');

/** Existing resources adopted into the OpenTofu State: Cloudflare itself is not changed by an import. */
export function describeImports(pending, names) {
  return pending.map(item => {
    const { kind, name } = describeResource(item.address, names);
    return `既存の ${kind}「${name}」を State に取り込む（Cloudflare 側は変更しない） — ID ${text(item.importId)}`;
  });
}

/**
 * Operator view of a saved plan: counts per action, then each non-no-op change by real name with its before/after.
 * `lines` is the redacted `describeChanges(plan)` output, so what is read is what the digest binds.
 */
export function describePlanResources(plan, lines, names) {
  const counts = {};
  const reused = [];
  for (const change of plan.resource_changes ?? []) {
    const actions = change.change?.actions ?? [];
    if (actions.every(action => action === 'no-op')) {
      reused.push(describeResource(change.address, names));
      continue;
    }
    const label = describeActions(actions);
    counts[label] = (counts[label] ?? 0) + 1;
  }
  const out = [
    Object.keys(counts).length
      ? `変更の内訳: ${Object.entries(counts)
          .map(([label, count]) => `${label} ${count} 件`)
          .join(' / ')}`
      : '変更はありません',
    ...(reused.length ? [`変更なしで再利用: ${reused.map(item => `${item.kind}「${item.name}」`).join('、')}`] : []),
  ];
  for (const line of lines) {
    const heading = /^変更: (\S+) \[([^\]]+)\]$/u.exec(line);
    if (heading) {
      const { kind, name } = describeResource(heading[1], names);
      out.push(`${describeActions(heading[2].split('+'))}: ${kind}「${name}」`);
    } else out.push(line);
  }
  return out;
}
