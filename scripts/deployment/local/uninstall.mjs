/**
 * `codexia-bootstrap uninstall`, unprivileged half: delete the Cloudflare resources the State records, under the host
 * lock the root parent holds. It reuses the run path's target selection, retained-State recovery and observer. Anything
 * unreadable or unidentified stops with nothing removed; there is no resume path, a rerun handles what is still recorded.
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { NeedsAction } from './session.mjs';

const PRODUCT_RECORD = 'cloudflare_dns_record.product';
const TUNNEL = 'cloudflare_zero_trust_tunnel_cloudflared.codexia';
const DATA_WARNING = [
  'VM 内の DB（原稿を含む）・秘密・State・VM 内バックアップを削除します。元に戻せません。',
  '原稿を残すには、中止して作品ごとのオープンエクスポート（ZIP）か VM 外バックアップを先に取得してください。',
  '撤去対象の Cloudflare SSH 経由では接続が切断されます。完了を確認できなければ別経路から sudo codexia-bootstrap uninstall を再実行してください。',
];

/** True only when Podman, on the product's own graph root, positively reports that the PostgreSQL volume does not exist. */
export function stateVolumeAbsent(serviceHome, run = spawnSync) {
  const podman = args => run('podman', args, { encoding: 'utf8', timeout: 30_000 });
  const root = podman(['info', '--format', '{{.Store.GraphRoot}}']);
  return (
    root.status === 0 &&
    root.stdout.trim() === path.join(serviceHome, '.local/share/containers/storage') &&
    podman(['volume', 'exists', 'codexia-postgres']).status === 1
  );
}

export async function uninstallCloudflare({
  hasState,
  stateAbsent,
  retainedState,
  recover,
  readResources,
  select,
  destroy,
  assertNoConnectors,
  stopConnector,
  confirm,
  notice,
}) {
  const approve = async expected => {
    for (const line of DATA_WARNING) notice(line);
    if (String((await confirm(expected)) ?? '').trim() !== expected)
      throw new NeedsAction('NOT_APPROVED', '撤去を中止しました。何も削除していません', 'sudo codexia-bootstrap uninstall');
  };
  if (!hasState()) {
    // Missing credentials say nothing about the State itself or about what it recorded in Cloudflare.
    if (retainedState() || !stateAbsent())
      throw new NeedsAction(
        'STATE_UNPROVEN',
        'State の資格がありませんが、State が存在しないことを確認できません。何も削除していません',
        '退避 State と VM 内の DB を確認し、State の資格を復旧してから再実行してください',
      );
    notice('この VM に OpenTofu State はありません。Cloudflare は変更しません（専用資源があれば残ります）。');
    return approve('uninstall');
  }
  let target;
  if (retainedState()) {
    target = await select();
    await recover(target);
  }
  const resources = await readResources();
  if (!resources.length) {
    notice('State に Cloudflare 資源の記録はありません。Cloudflare は変更しません。');
    return approve('uninstall');
  }
  target ??= await select();
  const product = resources.find(item => item.address === PRODUCT_RECORD);
  const result = await destroy({
    target,
    confirm: async ({ digest, recorded, unrecorded }) => {
      notice(`削除する Cloudflare 資源（Account ${target.accountId} / Zone ${target.zoneId}、plan ${digest.slice(0, 16)}）:`);
      for (const { address, attributes } of recorded) notice(`  ${address}（ID ${attributes.id}）`);
      if (unrecorded.length) notice(`State に記録がないため残る資源: ${unrecorded.join(', ')}`);
      await approve(product?.attributes.name ?? 'uninstall');
      // An active connector blocks the Tunnel deletion; another VM's connector must not be cut off.
      await stopConnector();
      const tunnel = recorded.find(item => item.address === TUNNEL);
      if (tunnel) await assertNoConnectors(target.accountId, tunnel.attributes.id);
      return true;
    },
  });
  if (result.status !== 'REMOVED') throw new NeedsAction('NOT_APPROVED', '撤去を中止しました', 'sudo codexia-bootstrap uninstall');
  notice('Cloudflare の専用資源を削除しました。');
}
