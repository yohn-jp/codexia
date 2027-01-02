import { useCallback, useEffect, useState } from 'react';

const PUSHED = 'changeSetWorkspace';

export interface ChangeSetWorkspaceRoute {
  /** 空文字列は、対象を指定せず一覧を開く。 */
  changeSetId: string;
  operation: number | null;
}

function readRoute(href: string): ChangeSetWorkspaceRoute | null {
  const query = new URL(href).searchParams;
  const changeSetId = query.get('changes');
  if (changeSetId === null) return null;
  const operation = query.get('op');
  return { changeSetId, operation: operation !== null && /^\d+$/.test(operation) ? Number(operation) : null };
}

function routeUrl(route: ChangeSetWorkspaceRoute | null): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('changes');
  url.searchParams.delete('op');
  if (route) {
    url.searchParams.set('changes', route.changeSetId);
    if (route.operation !== null) url.searchParams.set('op', String(route.operation));
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

/** 専用画面の開閉は作品アドレスのqueryだけが持つ。直接開けて、原稿の経路と保護は変えない。 */
export function useChangeSetWorkspaceRoute() {
  const [route, setRoute] = useState(() => readRoute(window.location.href));
  useEffect(() => {
    const sync = () => setRoute(readRoute(window.location.href));
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  const open = useCallback((next: ChangeSetWorkspaceRoute) => {
    window.history.pushState({ ...window.history.state, [PUSHED]: true }, '', routeUrl(next));
    setRoute(next);
  }, []);
  /** 表示する提案はアドレスが正本。画面内の選択もここへ書き、戻る・進むと表示を一致させる。閉じている間は何もしない。 */
  const select = useCallback((changeSetId: string) => {
    const current = readRoute(window.location.href);
    if (!current || current.changeSetId === changeSetId) return;
    const next = { changeSetId, operation: null };
    window.history.replaceState(window.history.state, '', routeUrl(next));
    setRoute(next);
  }, []);
  /** 別の画面へ移る直前に、履歴を戻らず現在のアドレスから外す。 */
  const dismiss = useCallback(() => {
    window.history.replaceState(window.history.state, '', routeUrl(null));
    setRoute(null);
  }, []);
  /** 作者が閉じる。この画面が積んだ履歴は戻して、同じアドレスを二重に残さない。 */
  const close = useCallback(() => {
    if (window.history.state?.[PUSHED]) window.history.back();
    else dismiss();
  }, [dismiss]);
  return { route, open, select, close, dismiss };
}
