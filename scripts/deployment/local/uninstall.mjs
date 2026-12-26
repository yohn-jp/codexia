/**
 * `codexia-bootstrap uninstall`, unprivileged half: delete the Cloudflare resources the State records. The root parent
 * (uninstall.py) stops the connector on request and removes the VM side only after this process exits successfully.
 * There is no resume path: every run reads what is still recorded and removes that.
 */

import { NeedsAction } from './session.mjs';

const PRODUCT_RECORD = 'cloudflare_dns_record.product';

export async function uninstallCloudflare({ readResources, confirm, connect, stopConnector, destroy, notice }) {
  let resources;
  try {
    resources = await readResources();
  } catch (error) {
    notice(`OpenTofu State を読めません（${String(error.message).split('\n')[0]}）`);
    resources = null;
  }
  const attribute = key => resources?.map(item => item.attributes[key]).find(Boolean) ?? null;
  const hostname = resources?.find(item => item.address === PRODUCT_RECORD)?.attributes.name ?? null;
  const expected = hostname ?? 'uninstall';
  if (resources?.length) {
    notice('削除する Cloudflare 資源（OpenTofu State の記録）:');
    for (const { address } of resources) notice(`  ${address}`);
  } else {
    // Without a readable State nothing in Cloudflare is deleted; the next `run` imports whatever remains.
    notice(
      resources
        ? 'State に Cloudflare 資源の記録はありません。'
        : 'Cloudflare 資源は削除しません。DB が停止しているだけなら、中止して起動してから実行してください。',
    );
    notice('Cloudflare に専用の Tunnel・DNS・Access・Worker が残っている場合があります（次の run が取り込みます）。');
  }
  notice('VM 内の DB（原稿を含む）・秘密・State・VM 内バックアップを削除します。元に戻せません。');
  notice('原稿を残すには、中止して作品ごとのオープンエクスポート（ZIP）か VM 外バックアップを先に取得してください。');
  if (String((await confirm(expected)) ?? '').trim() !== expected)
    throw new NeedsAction('NOT_APPROVED', '撤去を中止しました。何も変更していません', 'sudo codexia-bootstrap uninstall');
  if (!resources?.length) return;
  const accountId = attribute('account_id');
  const zoneId = attribute('zone_id');
  await connect({ accountId, zoneId, hostname });
  // An active connector blocks the Tunnel deletion.
  await stopConnector();
  await destroy();
  notice('Cloudflare の専用資源を削除しました。');
}
