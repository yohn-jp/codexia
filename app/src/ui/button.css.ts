import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';
import { selectedSurface } from './selection.css';

/**
 * Canonical button. Owns shape, tone, size and state.
 * Contexts (toolbar, header, dialog) choose a variant; they never restyle the button from an ancestor selector.
 */
export const buttonStyle = recipe({
  base: {
    boxSizing: 'border-box',
    border: `1px solid ${themeVars.inputBorder}`,
    borderRadius: themeVars.radiusControl,
    cursor: 'pointer',
    font: 'inherit',
    selectors: {
      '&:disabled': { opacity: '0.55', cursor: 'not-allowed' },
    },
  },
  variants: {
    tone: {
      primary: {
        color: themeVars.buttonForeground,
        background: themeVars.accent,
        selectors: { '&:hover:not(:disabled)': { background: themeVars.accentStrong } },
      },
      quiet: {
        color: themeVars.accentStrong,
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': { color: themeVars.buttonForeground, background: themeVars.accentStrong },
        },
      },
      outline: {
        color: themeVars.ink,
        background: themeVars.paper,
        selectors: { '&:hover:not(:disabled)': { background: themeVars.surfaceHover } },
      },
      quietMuted: {
        borderColor: themeVars.line,
        color: themeVars.muted,
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': {
            borderColor: themeVars.accent,
            color: themeVars.accentStrong,
            background: themeVars.surfaceSelected,
          },
        },
      },
      danger: {
        borderColor: themeVars.dangerBorder,
        color: themeVars.dangerForeground,
        background: themeVars.dangerBg,
        selectors: { '&:hover:not(:disabled)': { background: themeVars.dangerHover } },
      },
      dangerOutline: {
        borderColor: themeVars.dangerBorder,
        color: themeVars.errorText,
        background: themeVars.paper,
        selectors: { '&:hover:not(:disabled)': { background: themeVars.errorBg } },
      },
      chrome: {
        borderColor: 'transparent',
        color: themeVars.muted,
        background: 'transparent',
        selectors: { '&:hover:not(:disabled)': { color: themeVars.ink, background: themeVars.surfaceHover } },
      },
      toolbar: {
        borderColor: themeVars.line,
        color: themeVars.ink,
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
          '&[aria-expanded="true"]': selectedSurface,
        },
      },
      ghost: {
        borderColor: 'transparent',
        color: themeVars.ink,
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': { background: themeVars.surfaceHover },
          '&[aria-pressed="true"], &[aria-current="true"]': selectedSurface,
        },
      },
    },
    size: {
      default: { minBlockSize: themeVars.controlHeight, paddingBlock: '0.55rem', paddingInline: '0.9rem' },
      control: {
        minBlockSize: themeVars.controlHeight,
        paddingBlock: '0.35rem',
        paddingInline: '0.65rem',
        fontSize: themeVars.fontSizeBody,
      },
      inline: { minBlockSize: '2.3rem', paddingBlock: '0.4rem', paddingInline: '0.6rem', fontSize: '0.82rem' },
      /** Triggers at the end of a toolbar, shared with disclosure summaries. */
      toolbar: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        minInlineSize: themeVars.controlHeight,
        minBlockSize: themeVars.controlHeight,
        paddingBlock: '6px',
        paddingInline: 'clamp(0.45rem, 0.9vw, 0.8rem)',
        fontSize: '12px',
        fontWeight: '600',
      },
      compact: { minBlockSize: themeVars.controlHeightCompact, paddingBlock: '0.35rem', paddingInline: '0.55rem' },
      dense: { minBlockSize: themeVars.controlHeightDense, paddingBlock: '0.125rem', paddingInline: '8px', fontSize: '11px' },
      icon: { minBlockSize: '1.625rem', minInlineSize: '1.625rem', paddingBlock: '0.125rem', paddingInline: '0.3rem' },
    },
  },
  defaultVariants: { tone: 'primary', size: 'default' },
});

export type ButtonVariants = NonNullable<RecipeVariants<typeof buttonStyle>>;
