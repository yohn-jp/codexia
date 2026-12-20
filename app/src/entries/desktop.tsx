import '../styles.css';
import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { installNativeSelectCspCompatibility } from '../browser/nativeSelect';
import { applyThemeMode, loadThemeMode } from '../theme';
import { loadProductWebFonts } from '../web-fonts';

// The console and the authoring workspace are separate screens; each loads only its own code.
const ConsoleEntry = lazy(() => import('../console/ConsoleEntry').then(module => ({ default: module.ConsoleEntry })));
const PersistenceEntry = lazy(() => import('../persistence/PersistenceEntry').then(module => ({ default: module.PersistenceEntry })));

const root = document.getElementById('root');
if (!root) throw new Error('Missing React root');
const theme = loadThemeMode();
applyThemeMode(theme);
installNativeSelectCspCompatibility(document);
const isConsole = window.location.pathname === '/console' || window.location.pathname.startsWith('/console/');
createRoot(root).render(<Suspense fallback={null}>{isConsole ? <ConsoleEntry /> : <PersistenceEntry />}</Suspense>);
loadProductWebFonts();
