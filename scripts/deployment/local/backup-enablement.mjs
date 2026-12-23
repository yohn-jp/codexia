// 稼働後の既存VMに backup 実行主体を配備する。保持と収束の判断は既存の Ansible（base 段の backup-runtime）が持つ。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NeedsAction } from './session.mjs';

/** 復旧担当者の公開recipientと、承認した provider 境界。形式の検査は Ansible が行う。 */
const requireInputs = (serviceHome, stateDirectory) => {
  const record = path.join(stateDirectory, 'deployed-release.json');
  const config = path.join(serviceHome, '.config/codexia-backup');
  const inputs = [path.join(config, 'age-recipient.txt'), path.join(config, 'policy.json')];
  if (!fs.existsSync(record)) throw new NeedsAction('NOT_ACTIVE', '初回有効化（R6）が完了していない', '初回配備を完了してから再実行する');
  const missing = inputs.filter(file => !fs.existsSync(file));
  if (missing.length)
    throw new NeedsAction(
      'BACKUP_INPUT_MISSING',
      `バックアップの入力がない: ${missing.join(' / ')}`,
      'codexia 所有のファイルとして復旧用の公開 age recipient と保存先の境界（policy.json）を置いて再実行する',
    );
  return inputs;
};

/** 承認に拘束し、Ansible が実際に使う入力と照合する値。recipient は Ansible と同じく該当行だけを使う。 */
const readApproved = ([recipientFile, policyFile]) => ({
  codexia_backup_expected_age_recipient: fs
    .readFileSync(recipientFile, 'utf8')
    .split('\n')
    .filter(line => /^age1[0-9a-z]+$/u.test(line))
    .join('\n'),
  codexia_backup_expected_policy_sha256: createHash('sha256').update(fs.readFileSync(policyFile)).digest('hex'),
});

export async function enableBackup({ serviceHome, stateDirectory, acquireRelease, approve, runStage, notice }) {
  const inputs = requireInputs(serviceHome, stateDirectory);
  await acquireRelease();
  const expected = readApproved(inputs);
  const approved = await approve({
    id: 'backup-runtime',
    title: 'バックアップ実行主体の配備',
    binding: expected,
    question: 'バックアップ実行主体を配備しますか？',
    details: [
      ...inputs.map(file => `入力: ${file}`),
      `recipient: ${expected.codexia_backup_expected_age_recipient}`,
      `policy.json sha256: ${expected.codexia_backup_expected_policy_sha256}`,
      '変更: 暗号化鍵（未作成時）・DBの専用ロールとjournal・systemd user unit を配備し、APIを再起動する',
      '変更しない: 定期実行（無効のまま）・保存先の資格（Consoleで登録する）',
    ],
  });
  if (!approved)
    throw new NeedsAction('NOT_APPROVED', 'バックアップ実行主体の配備は承認されませんでした。変更していません', '承認する場合は再実行');
  await runStage('base', { codexia_backup_runtime_approved: true, codexia_database_initialization_approved: false }, expected);
  notice('バックアップ実行主体を配備した。本番復元後に停止している場合は停止のまま維持する');
  return 0;
}
