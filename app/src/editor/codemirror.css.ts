import { globalStyle, style } from '@vanilla-extract/css';

// Single owner of the manuscript editor's box and of the CodeMirror DOM it renders.
// Declarations are the effective values measured in the desktop shell (the only shell mounted):
// CodeMirror's base theme (specificity 0,2,0, injected before application sheets) owns
// line-height/font-family of .cm-scroller, padding of .cm-line and .cm-content white-space, and
// those are therefore not declared here. Runtime typography stays on the element's inline style and
// the --editor-* custom properties; only var() references appear in this file.

export const manuscriptInput = style({
  flex: '1',
  width: '100%',
  minHeight: '60vh',
  overflow: 'hidden',
  alignSelf: 'center',
  border: '0',
  borderRadius: '0',
  background: 'transparent',
  selectors: {
    '&:focus-within': { outline: '3px solid var(--focus-ring)', outlineOffset: '2px' },
  },
  '@media': {
    '(max-width: 1180px)': { minHeight: '48vh' },
    print: { display: 'none' },
  },
});

globalStyle(`${manuscriptInput} .cm-editor`, {
  minHeight: '60vh',
  color: 'var(--ink)',
  background: 'transparent',
  fontFamily: 'var(--editor-font-family, var(--manuscript-serif))',
  fontSize: 'var(--editor-font-size, 16px)',
});
// The focus ring belongs to the wrapper (:focus-within), so the inner editor outline stays off.
globalStyle(`${manuscriptInput} .cm-editor.cm-focused`, { outline: 'none', outlineOffset: '2px' });
globalStyle(`${manuscriptInput} .cm-activeLine`, { background: 'var(--surface-subtle)' });

globalStyle(`${manuscriptInput} .cm-scroller`, {
  minHeight: '60vh',
  letterSpacing: 'var(--editor-letter-spacing, 0.02em)',
  '@media': { '(max-width: 1180px)': { minHeight: '48vh' } },
});

globalStyle(`${manuscriptInput} .cm-content`, {
  minHeight: '60vh',
  marginInline: 'auto',
  maxInlineSize: 'min(100%, var(--reader-max-width, 960px))',
  paddingBlock: '1rem 5rem',
  paddingInline: '0.5rem',
  fontFamily: 'var(--editor-font-family)',
  fontSize: 'var(--editor-font-size, 16px)',
  lineHeight: 'var(--editor-line-height, 1.85)',
  letterSpacing: 'var(--editor-letter-spacing)',
  textWrap: 'pretty',
  '@media': { '(max-width: 1180px)': { minHeight: '48vh' } },
});

// CodeMirror's default placeholder (#888) is below 4.5:1 on the paper surfaces; the semantic token meets WCAG 2.2 AA.
globalStyle(`${manuscriptInput} .cm-placeholder`, { color: 'var(--placeholder)', fontStyle: 'italic' });

globalStyle(`${manuscriptInput} .cm-term-adornment`, {
  textDecorationLine: 'underline',
  textDecorationStyle: 'dotted',
  textDecorationColor: 'currentColor',
  textUnderlineOffset: '0.18em',
});
globalStyle(`${manuscriptInput} .cm-text-anchor`, { borderRadius: '0.12em', paddingInline: '0.02em' });
globalStyle(`${manuscriptInput} .cm-text-anchor-current`, {
  borderBottom: '1px solid color-mix(in srgb, currentColor 55%, transparent)',
  background: 'color-mix(in srgb, currentColor 7%, transparent)',
});
globalStyle(`${manuscriptInput} .cm-text-anchor-current[role="link"]`, { cursor: 'pointer' });
// No semantic token exists for the needs-review amber; the literals are kept until one is added to the theme tokens.
globalStyle(`${manuscriptInput} .cm-text-anchor-needs_review`, {
  borderBottom: '1px dashed #9a6700',
  background: 'color-mix(in srgb, #e7a520 15%, transparent)',
  textDecoration: 'underline wavy #9a6700',
  textUnderlineOffset: '0.2em',
});
globalStyle(`${manuscriptInput} .cm-text-anchor-proposed`, {
  borderBottom: '1px dotted color-mix(in srgb, currentColor 55%, transparent)',
  background: 'color-mix(in srgb, currentColor 4%, transparent)',
});
