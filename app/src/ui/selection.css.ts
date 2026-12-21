import { themeVars } from '../theme.css';

/**
 * The one visual for a selected or current item: a filled surface with a full boundary.
 * Spread it into a state selector; a one-sided accent line is never a selection mark.
 */
export const selectedSurface = {
  borderColor: themeVars.surfaceSelectedBorder,
  background: themeVars.surfaceSelected,
} as const;
