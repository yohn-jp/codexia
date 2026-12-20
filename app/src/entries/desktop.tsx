import '../styles.css';
import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { installNativeSelectCspCompatibility } from '../browser/nativeSelect';
import { applyThemeMode, loadThemeMode } from '../theme';
import { Button } from '../ui/Button';
import { StatusMessage } from '../ui/StatusMessage';
import { loadProductWebFonts } from '../web-fonts';

function EntryLoadFailure() {
  return (
    <main>
      <StatusMessage tone="error" role="alert">
        画面を読み込めませんでした。接続を確認して再読み込みしてください。
      </StatusMessage>
      <Button type="button" tone="outline" size="control" onClick={() => window.location.reload()}>
        再読み込み
      </Button>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');
const theme = loadThemeMode();
applyThemeMode(theme);
installNativeSelectCspCompatibility(document);
const isConsole = window.location.pathname === '/console' || window.location.pathname.startsWith('/console/');
// Load only the selected screen; an import failure is distinct from its session or persistence state.
const Entry = lazy(() =>
  (isConsole
    ? import('../console/ConsoleEntry').then(module => ({ default: module.ConsoleEntry }))
    : import('../persistence/PersistenceEntry').then(module => ({ default: module.PersistenceEntry }))
  ).catch(() => ({ default: EntryLoadFailure })),
);
createRoot(root).render(
  <Suspense fallback={<StatusMessage role="status">画面を読み込み中…</StatusMessage>}>
    <Entry />
  </Suspense>,
);
loadProductWebFonts();
