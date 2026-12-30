/** 画面と受入試験が共有する表示名。改名はここだけを直す。 */
export const workspaceLabels = {
  layout: 'レイアウト',
  focusWriting: '集中執筆',
  panelTabs: 'パネル',
  toolbar: 'ワークスペース配置',
} as const;

/** パネル一覧の見出し。並びは一覧の表示順。 */
export const panelGroupLabels = {
  basic: '基本',
  research: '調べる',
  story: '世界と物語',
  proofreading: '推敲と診断',
  speaker: '話者と台詞',
  publishing: '書き出しと公開',
  assistant: 'AIと接続',
} as const;
