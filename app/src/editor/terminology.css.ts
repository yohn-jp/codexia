import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

// Terminology decorations inside the CodeMirror editor are styled by codemirror.css.ts.
globalStyle('.term-navigation', {
  display: 'inline',
  minHeight: '0',
  margin: '0',
  padding: '0',
  border: '0',
  borderRadius: '0',
  color: 'inherit',
  background: 'transparent',
  font: 'inherit',
  letterSpacing: 'inherit',
  lineHeight: 'inherit',
  textAlign: 'inherit',
  textDecorationLine: 'underline',
  textDecorationStyle: 'dotted',
  textDecorationColor: 'currentColor',
  textUnderlineOffset: '0.18em',
  cursor: 'pointer',
});
globalStyle('.term-navigation:focus-visible', { outline: '2px solid currentColor', outlineOffset: '2px' });
