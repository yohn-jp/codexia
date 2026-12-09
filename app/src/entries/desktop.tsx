import '../styles.css';
import { createRoot } from 'react-dom/client';
import { installNativeSelectCspCompatibility } from '../browser/nativeSelect';
import { ConsoleEntry } from '../console/ConsoleEntry';
import { PersistenceEntry } from '../persistence/PersistenceEntry';
import { applyThemeMode, loadThemeMode } from '../theme';
import { loadProductWebFonts } from '../web-fonts';

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');
const theme = loadThemeMode();
applyThemeMode(theme);
installNativeSelectCspCompatibility(document);
createRoot(root).render(
  window.location.pathname === '/console' || window.location.pathname.startsWith('/console/') ? (
    <ConsoleEntry />
  ) : (
    <PersistenceEntry />
  ),
);
loadProductWebFonts();
