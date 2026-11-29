import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.cm-term-adornment', {
  textDecorationLine: 'underline',
  textDecorationStyle: 'dotted',
  textDecorationColor: 'currentColor',
  textUnderlineOffset: '0.18em',
});
globalStyle('.cm-text-anchor', { borderRadius: '0.12em', paddingInline: '0.02em' });
globalStyle('.cm-text-anchor-current', {
  borderBottom: '1px solid color-mix(in srgb, currentColor 55%, transparent)',
  background: 'color-mix(in srgb, currentColor 7%, transparent)',
});
globalStyle('.cm-text-anchor-current[role="link"]', { cursor: 'pointer' });
globalStyle('.cm-text-anchor-needs_review', {
  borderBottom: '1px dashed #9a6700',
  background: 'color-mix(in srgb, #e7a520 15%, transparent)',
  textDecoration: 'underline wavy #9a6700',
  textUnderlineOffset: '0.2em',
});
globalStyle('.cm-text-anchor-proposed', {
  borderBottom: '1px dotted color-mix(in srgb, currentColor 55%, transparent)',
  background: 'color-mix(in srgb, currentColor 4%, transparent)',
});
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
