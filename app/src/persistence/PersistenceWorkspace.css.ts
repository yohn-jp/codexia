import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Workspace root: full-height page in the ink colour; its padding is the document default. */
export const root = style({ minHeight: '100vh', color: themeVars.ink });
