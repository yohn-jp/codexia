import '../styles.css';
import { createRoot } from 'react-dom/client';
import { helpPath, parseApplicationLocation } from '../application/navigation';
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
// Load only the selected screen; the static loading notice in index.html stays until it is ready. An import failure is
// distinct from its session or persistence state. No Suspense: React throttles a resolved boundary with a timer.
const Entry = await (isConsole
  ? import('../console/ConsoleEntry').then(({ ConsoleEntry }) => () => (
      <ConsoleEntry helpHref={(article, target) => helpPath(article, parseApplicationLocation(target)?.resource)} />
    ))
  : import('../persistence/PersistenceEntry').then(module => module.PersistenceEntry)
).catch(() => EntryLoadFailure);
createRoot(root).render(<Entry />);
loadProductWebFonts();
