import type { CommandMenuSlot } from '../ui/CommandMenu';

type Args = Readonly<Record<string, unknown>>;
const panel =
  (panelId: string, reference: boolean) =>
  ({ id, args }: { id: string; args: Args }) =>
    id === 'DISPLAY-01.A' && args.panelId === panelId && (args.action === 'reference') === reference;
const view =
  (action: string) =>
  ({ id, args }: { id: string; args: Args }) =>
    id === 'DISPLAY-01.A' && args.action === action;
const control =
  (control: string, args: Args = {}) =>
  (invocation: { id: string; args: Args }) =>
    invocation.id === control && Object.entries(args).every(([key, value]) => invocation.args[key] === value);

/** Where each existing author command sits in the directional menu. */
export const authoringMenu: readonly CommandMenuSlot[] = [
  { menu: 'works', direction: 'north', label: '知識と根拠を一時参照', matches: panel('inspector', true) },
  { menu: 'works', direction: 'east', label: '原稿検索を一時参照', matches: panel('module:search.panel', true) },
  { menu: 'works', direction: 'south', label: '作品と構成を開く', matches: panel('outline', false) },
  { menu: 'works', direction: 'west', label: '語彙庫を一時参照', matches: panel('vocabulary', true) },
  { menu: 'revise', direction: 'north', label: 'AIに依頼', matches: control('TOOL-01.A', { action: 'compose' }) },
  { menu: 'revise', direction: 'east', label: '選択範囲をAI推敲', matches: control('TOOL-01.A', { action: 'revise-selection' }) },
  { menu: 'revise', direction: 'south', label: '読み表示', matches: control('WRT-01.B') },
  { menu: 'revise', direction: 'west', label: '選択範囲を根拠にする', matches: control('WRT-01.C') },
  {
    menu: 'changes',
    direction: 'north',
    label: 'ChangeSet作業画面を開く',
    matches: control('REV-01.A', { destination: 'workspace', changeSetId: null }),
  },
  {
    menu: 'changes',
    direction: 'east',
    label: '提案一覧を開く',
    matches: ({ id, args }) => id === 'REV-01.A' && args.changeSetId === null && !('destination' in args),
  },
  { menu: 'changes', direction: 'south', label: '版の履歴を開く', matches: control('WRT-02.A') },
  { menu: 'changes', direction: 'west', label: '今すぐ保存', matches: ({ id }) => id === 'WRT-01.A' || id === 'REC-01.B' },
  { menu: 'layout', direction: 'north', label: '原稿に集中', matches: view('focus-writing') },
  { menu: 'layout', direction: 'east', label: '配置を編集', matches: view('layout') },
  { menu: 'layout', direction: 'south', label: '一時参照を閉じる', matches: view('close-reference') },
  { menu: 'layout', direction: 'west', label: 'パネル一覧を開く', matches: view('panel-list') },
];
