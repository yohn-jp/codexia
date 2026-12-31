import type { MemberList } from '../settings/member-client';
import type { OwnerIdentity } from '../settings/owner-security-client';

/** One sentence per operation group on the console home, derived from reads the console screens already make. */

export function securityReadiness(passkeys: number, sessions: number): string {
  return `登録済みパスキー ${passkeys}件・有効なセッション ${sessions}件`;
}

export function memberReadiness({ members, invitations }: MemberList): string {
  const suspended = members.filter(member => !member.active).length;
  const unassigned = members.filter(member => member.active && member.projects.length === 0).length;
  return `登録済み ${members.length}人（作品未割当 ${unassigned}人・停止中 ${suspended}人）・招待中 ${invitations.length}件`;
}

export function identityReadiness(provider: OwnerIdentity['provider']): string {
  if (provider === 'active') return '管理画面で設定した外部IDプロバイダーは有効です。';
  if (provider === 'staged' || provider === 'verified') return '管理画面に有効化前の外部IDプロバイダー設定があります。';
  if (provider === 'disabled') return '管理画面で設定した外部IDプロバイダーは無効です。';
  return '外部IDプロバイダーは未設定です。';
}

export function consentReadiness(consents: number): string {
  return `保存したアプリ同意 ${consents}件`;
}

export function backupReadiness({ enabled, degraded }: { enabled: boolean; degraded: boolean }): string {
  if (degraded) return '保全に必要な稼働状態を確認できません。';
  return enabled ? '保存先は有効です。' : '保存先は未設定です。';
}
