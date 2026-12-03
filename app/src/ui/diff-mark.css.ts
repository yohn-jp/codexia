import { styleVariants } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Inline revision highlights on theme tokens; the underline keeps the change visible without relying on hue. */
export const diffMark = styleVariants({
  add: { color: themeVars.ink, background: themeVars.diffAdd, boxShadow: `inset 0 -2px 0 ${themeVars.accent}` },
  remove: { color: themeVars.ink, background: themeVars.diffRemove, boxShadow: `inset 0 -2px 0 ${themeVars.accent}` },
});
