import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Preview of a recovered legacy draft: a bordered panel inside the library disclosure. */
export const preview = style({
  padding: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.65rem',
  background: themeVars.paper,
});
