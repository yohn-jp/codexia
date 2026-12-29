import type { CSSProperties } from '@vanilla-extract/css';
import { createVar, fallbackVar, globalStyle } from '@vanilla-extract/css';
import { themeVars } from './theme.css';

export const editorTypographyVars = {
  fontFamily: createVar('editor-font-family'),
  fontSize: createVar('editor-font-size'),
  letterSpacing: createVar('editor-letter-spacing'),
  lineHeight: createVar('editor-line-height'),
} as const;
export const readerTypographyVars = {
  fontFamily: createVar('reader-font-family'),
  fontSize: createVar('reader-font-size'),
  letterSpacing: createVar('reader-letter-spacing'),
  lineHeight: createVar('reader-line-height'),
} as const;
export const readerMaxWidth = createVar('reader-max-width');

globalStyle(':root', {
  fontFamily: themeVars.manuscriptSans,
  lineHeight: '1.5',
  color: themeVars.ink,
  background: themeVars.pageBg,
  fontSynthesis: 'none',
  textRendering: 'optimizeLegibility',
});
globalStyle('*', { boxSizing: 'border-box' });
globalStyle('html, body, #root', { minWidth: '320px', minHeight: '100%', margin: '0' });
globalStyle('#root', { display: 'flow-root' });
globalStyle('body', { minHeight: '100vh', color: themeVars.ink, background: themeVars.pageBg });
globalStyle('button, input, textarea', { font: 'inherit' });
globalStyle(
  'button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, summary:focus-visible, a:focus-visible, [tabindex]:focus-visible',
  { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
);
// React portals the print document directly to body so print styles must cross the #root boundary.
globalStyle(
  'body > .pg-print-document,\nbody > .pg-print-document::before,\nbody > .pg-print-document::after,\nbody > .pg-print-document *,\nbody > .pg-print-document *::before,\nbody > .pg-print-document *::after',
  { boxSizing: 'border-box' },
);
globalStyle('body > .pg-print-document.print-view', {
  maxWidth: fallbackVar(readerMaxWidth, '960px'),
  margin: '0 auto',
  fontFamily: fallbackVar(readerTypographyVars.fontFamily, themeVars.manuscriptSerif),
  fontSize: fallbackVar(readerTypographyVars.fontSize, '12pt'),
  lineHeight: fallbackVar(readerTypographyVars.lineHeight, '1.8'),
  letterSpacing: fallbackVar(readerTypographyVars.letterSpacing, '0'),
});
globalStyle('body > .pg-print-document.print-view.is-vertical', { maxHeight: fallbackVar(readerMaxWidth, '960px') });
globalStyle('body > .pg-print-document.print-view', { display: 'none' });
globalStyle('*, *::before, *::after', {
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      scrollBehavior: 'auto !important' as unknown as CSSProperties['scrollBehavior'],
      animationDuration: '0.01ms !important',
      transitionDuration: '0.01ms !important',
    },
  },
});
globalStyle('body', { '@media': { print: { background: themeVars.printPaper } } });
globalStyle('.status, .scratch-panel', { '@media': { print: { display: 'none !important' } } });
globalStyle('body > .pg-print-document.print-view', {
  '@media': {
    print: {
      display: 'block !important',
      minHeight: '0',
      overflow: 'visible',
      padding: '0',
      border: '0',
      color: themeVars.printInk,
      background: themeVars.printPaper,
      whiteSpace: 'pre-wrap',
    },
  },
});
globalStyle('body > .pg-print-document.print-view.is-vertical', { '@media': { print: { writingMode: 'vertical-rl' } } });
globalStyle('html:has(> body > .pg-print-document),\n  body:has(> .pg-print-document)', {
  '@media': { print: { height: 'auto', minHeight: '0', maxHeight: 'none', overflow: 'visible' } },
});
globalStyle('body:has(> .pg-print-document)', {
  '@media': { print: { position: 'static', transform: 'none', background: themeVars.printPaper } },
});
globalStyle('body:has(> .pg-print-document) > #root', { '@media': { print: { display: 'none !important' } } });
globalStyle('body > .pg-print-document', { '@media': { print: { maxWidth: 'none', overflowWrap: 'anywhere' } } });

// Module panels mark the controls that need a permission, and the panel host names the ones the account lacks.
for (const permission of ['propose', 'publish']) {
  globalStyle(`[data-denies~="${permission}"] [data-requires~="${permission}"]`, { display: 'none' });
}
