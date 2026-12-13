const labels = new Map([
  ['ready', '利用可能'],
  ['partial', '一部収録'],
  ['blocked', '取得不可'],
  ['no-diff', '差分なし'],
  ['unavailable', '利用不可'],
]);

export function statusBadge(status) {
  const state = labels.has(status) ? status : 'unavailable';
  return `<span class="cx-pages-badge" data-state="${state}">${labels.get(state)}</span>`;
}
