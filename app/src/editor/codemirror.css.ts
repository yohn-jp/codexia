import { fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { editorTypographyVars, readerMaxWidth } from '../styles.css';
import { themeVars } from '../theme.css';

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
    '&:focus-within': { outline: `3px solid ${themeVars.focusRing}`, outlineOffset: '2px' },
  },
  '@media': {
    '(max-width: 1180px)': { minHeight: '48vh' },
    print: { display: 'none' },
  },
});

globalStyle(`${manuscriptInput} .cm-editor`, {
  minHeight: '60vh',
  color: themeVars.ink,
  background: 'transparent',
  fontFamily: fallbackVar(editorTypographyVars.fontFamily, themeVars.manuscriptSerif),
  fontSize: fallbackVar(editorTypographyVars.fontSize, '16px'),
});
// The focus ring belongs to the wrapper (:focus-within), so the inner editor outline stays off.
globalStyle(`${manuscriptInput} .cm-editor.cm-focused`, { outline: 'none', outlineOffset: '2px' });
globalStyle(`${manuscriptInput} .cm-activeLine`, { background: themeVars.surfaceSubtle });
globalStyle(`${manuscriptInput} .cm-editor.cm-has-selection .cm-activeLine`, { background: 'transparent' });
// CodeMirror's default selection colours assume a light surface; both states follow the theme instead.
globalStyle(`${manuscriptInput} .cm-selectionLayer .cm-selectionBackground`, {
  background: `color-mix(in srgb, ${themeVars.accent} 20%, ${themeVars.folio})`,
});
globalStyle(`${manuscriptInput} .cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground`, {
  background: `color-mix(in srgb, ${themeVars.accent} 30%, ${themeVars.folio})`,
});

globalStyle(`${manuscriptInput} .cm-scroller`, {
  minHeight: '60vh',
  letterSpacing: fallbackVar(editorTypographyVars.letterSpacing, '0.02em'),
  '@media': { '(max-width: 1180px)': { minHeight: '48vh' } },
});

globalStyle(`${manuscriptInput} .cm-content`, {
  minHeight: '60vh',
  marginInline: 'auto',
  maxInlineSize: `min(100%, ${fallbackVar(readerMaxWidth, '960px')})`,
  paddingBlock: '1rem 5rem',
  paddingInline: '0.5rem',
  fontFamily: editorTypographyVars.fontFamily,
  fontSize: fallbackVar(editorTypographyVars.fontSize, '16px'),
  lineHeight: fallbackVar(editorTypographyVars.lineHeight, '1.85'),
  letterSpacing: editorTypographyVars.letterSpacing,
  textWrap: 'pretty',
  '@media': { '(max-width: 1180px)': { minHeight: '48vh' } },
});

// CodeMirror's default placeholder (#888) is below 4.5:1 on the paper surfaces; the semantic token meets WCAG 2.2 AA.
globalStyle(`${manuscriptInput} .cm-placeholder`, { color: themeVars.placeholder, fontStyle: 'italic' });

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
globalStyle(`${manuscriptInput} .cm-text-anchor-needs_review`, {
  borderBottom: `1px dashed ${themeVars.attention}`,
  background: `color-mix(in srgb, ${themeVars.attentionTint} 15%, transparent)`,
  textDecoration: `underline wavy ${themeVars.attention}`,
  textUnderlineOffset: '0.2em',
});
globalStyle(`${manuscriptInput} .cm-text-anchor-proposed`, {
  borderBottom: '1px dotted color-mix(in srgb, currentColor 55%, transparent)',
  background: 'color-mix(in srgb, currentColor 4%, transparent)',
});

// Ruby and emphasis notation stays editable text: the marks only recede and the reading shrinks.
globalStyle(`${manuscriptInput} .cm-markup-delimiter`, { color: themeVars.rubyMuted, textEmphasis: 'none' });
globalStyle(`${manuscriptInput} .cm-ruby-base`, {
  borderBlockEnd: `1px solid ${themeVars.rubyMuted}`,
});
globalStyle(`${manuscriptInput} .cm-ruby-reading`, { color: themeVars.rubyMuted, fontSize: '0.75em', textEmphasis: 'none' });
globalStyle(`${manuscriptInput} .cm-bouten`, { textEmphasis: 'filled sesame' });
// Proposal marks sit in the left margin beside the text, outside the content DOM.
globalStyle(`${manuscriptInput} .cm-proposal-mark`, {
  position: 'absolute',
  left: 0,
  inlineSize: '1.25rem',
  blockSize: '1.5rem',
  padding: 0,
  border: `1px solid ${themeVars.accent}`,
  borderRadius: '999px',
  background: themeVars.folio,
  color: themeVars.ink,
  fontSize: '0.75rem',
  cursor: 'pointer',
});
globalStyle(`${manuscriptInput} .cm-proposal-marks`, { position: 'absolute', insetBlockStart: 0, insetInlineStart: 0 });
globalStyle(`${manuscriptInput} .cm-content`, { paddingInlineStart: '1.5rem' });
