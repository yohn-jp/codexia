const search = document.querySelector('#design-search');
if (search) {
  void new window.PagefindUI({
    element: '#design-search',
    bundlePath: new URL('./design-search/', document.baseURI).pathname,
    baseUrl: new URL('./requirements/html/', document.baseURI).pathname,
    showImages: false,
    translations: {
      placeholder: '設計文書を検索',
      clear_search: '検索を消去',
      load_more: '結果をもっと表示',
      search_label: '設計文書を検索',
      filters_label: '絞り込み',
      zero_results: '一致する文書がありません',
      many_results: '[COUNT] 件の結果',
      one_result: '1 件の結果',
      alt_search: '[DIFFERENT_TERM] で再検索',
      search_suggestion: '別のキーワードを試してください',
    },
  });
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.key !== '/' || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
    return;
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select'))) return;
  const input = document.querySelector('#design-search .pagefind-ui__search-input');
  if (!input) return;
  event.preventDefault();
  input.focus();
});
