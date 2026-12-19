import { useId, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { rememberUiMode, UI_MODE_PREFERENCE_KEY } from './application/navigation';
import { PublicModuleView, publicModuleIdForPath } from './contributions/PublicModuleView';
import { applyThemeMode, loadThemeMode, persistThemeMode, type ThemeMode } from './theme';
import { Button } from './ui/Button';
import { loadProductWebFonts } from './web-fonts';
import './styles.css';
import * as styles from './launcher.css';

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');
const theme = loadThemeMode();
applyThemeMode(theme);

// The public reader remains a distinct read-only presentation. No Git authoring
// workspace or automatic fallback is reachable through the launcher.
const isReader = window.location.pathname.startsWith('/r/');
let remembered: string | null = null;
try {
  remembered = localStorage.getItem(UI_MODE_PREFERENCE_KEY);
} catch {
  /* The picker works without local storage. */
}
if (!isReader && (remembered === 'desktop' || remembered === 'mobile')) {
  const search = new URLSearchParams(window.location.search);
  search.delete('store');
  window.location.replace(`/desktop${search.size ? `?${search}` : ''}${window.location.hash}`);
} else {
  createRoot(root).render(isReader ? <PublicReader initialTheme={theme} /> : <InterfaceChoice />);
  loadProductWebFonts();
}

function PublicReader({ initialTheme }: { initialTheme: ThemeMode }) {
  const [themeMode, setThemeMode] = useState(initialTheme);
  const [themeError, setThemeError] = useState('');
  const moduleId = publicModuleIdForPath(window.location.pathname);
  if (!moduleId) return <main role="alert">公開読書ビューが見つかりません。</main>;
  return (
    <PublicModuleView
      moduleId={moduleId}
      themeMode={themeMode}
      themeError={themeError}
      onThemeChange={next => {
        setThemeMode(next);
        try {
          persistThemeMode(next);
          setThemeError('');
        } catch {
          setThemeError('外観設定を保存できませんでした。');
        }
      }}
    />
  );
}

function InterfaceChoice() {
  const uniqueElementId = useId();
  const start = () => {
    rememberUiMode('desktop');
    const search = new URLSearchParams(window.location.search);
    search.delete('store');
    window.location.assign(`/desktop${search.size ? `?${search}` : ''}${window.location.hash}`);
  };
  return (
    <main className={styles.page} aria-labelledby={`${uniqueElementId}-title`}>
      <div className={styles.brand}>
        <img className={styles.brandMark} src="/favicon.svg" alt="" width="40" height="40" />
        <span className={styles.brandName}>Codexia</span>
      </div>
      <h1 className={styles.headline} id={`${uniqueElementId}-title`}>
        <span className={styles.phrase}>章を重ねても、</span>
        <span className={styles.phrase}>物語の脈絡を手放さない。</span>
      </h1>
      <p className={styles.lead}>長編小説のための執筆環境です。原稿の正本はPostgreSQLに一本化され、書きかけの一文は保護されます。</p>
      <div className={styles.actions}>
        <Button type="button" onClick={start}>
          執筆を始める
        </Button>
        <p className={styles.note}>Windowsの Chrome / Edge で、キーボードで執筆します。</p>
      </div>
    </main>
  );
}
