import { style } from '@vanilla-extract/css';
import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/**
 * Appearance selector. `inline` is the page default (public module view).
 * `header` is the Desktop masthead placement: a compact label that keeps the select at the shell control height.
 */
export const themeControl = recipe({
  base: {
    display: 'inline-flex',
    alignItems: 'center',
    color: themeVars.muted,
    whiteSpace: 'nowrap',
    '@media': { '(max-width: 640px)': { marginLeft: 'auto' } },
  },
  variants: {
    placement: {
      inline: { gap: '0.4rem', fontSize: '0.8rem' },
      // The visible name is carried by the select's aria-label; the label text stays out of the masthead.
      header: {
        gap: '5px',
        fontSize: '0',
        '@media': { '(max-width: 680px)': { flex: '0 0 auto' } },
      },
    },
  },
  defaultVariants: { placement: 'inline' },
});

export type ThemeControlVariants = NonNullable<RecipeVariants<typeof themeControl>>;

export const themeSelect = recipe({
  base: {
    maxInlineSize: '100%',
    minWidth: '0',
    minHeight: '2.75rem',
    border: `1px solid ${themeVars.inputBorder}`,
    borderRadius: '0.35rem',
    color: themeVars.ink,
    background: themeVars.paper,
    font: 'inherit',
  },
  variants: {
    placement: {
      inline: { padding: '0.35rem 0.5rem' },
      header: { padding: '0.35rem 8px', fontSize: '12px' },
    },
  },
  defaultVariants: { placement: 'inline' },
});

export const themeError = style({
  position: 'absolute',
  top: '100%',
  right: '1rem',
  zIndex: '4',
  padding: '0.35rem 0.55rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
  fontSize: '0.75rem',
});
