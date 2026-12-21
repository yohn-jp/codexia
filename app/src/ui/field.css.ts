import { style } from '@vanilla-extract/css';
import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/* A field's label can share a row with one contextual navigation action. */
export const fieldHeading = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  gap: '0.25rem',
});

/** Checkbox and radio share one size and accent; the browser draws the shape. */
const choice = {
  inlineSize: '1.1rem',
  minInlineSize: '1.1rem',
  blockSize: '1.1rem',
  minBlockSize: '1.1rem',
  padding: '0',
  flex: '0 0 auto',
  accentColor: themeVars.accentStrong,
} as const;

/** Canonical form controls. Contexts pick a control; they never restyle it from an ancestor selector. */
export const fieldStyle = recipe({
  base: {
    boxSizing: 'border-box',
    minInlineSize: '0',
    border: `1px solid ${themeVars.inputBorder}`,
    borderRadius: themeVars.radiusControl,
    color: themeVars.ink,
    background: themeVars.paper,
    font: 'inherit',
    selectors: { '&:user-invalid, &[aria-invalid="true"]': { borderColor: themeVars.errorBorder } },
  },
  variants: {
    control: {
      text: { inlineSize: '100%', minBlockSize: themeVars.controlHeight, paddingBlock: '0.55rem', paddingInline: '0.7rem' },
      textarea: { inlineSize: '100%', padding: '0.9rem' },
      select: {
        minBlockSize: themeVars.controlHeight,
        paddingBlock: '0.45rem',
        paddingInline: '0.65rem',
        fontSize: themeVars.fontSizeBody,
      },
      file: {
        inlineSize: '100%',
        minBlockSize: themeVars.controlHeight,
        padding: '0.35rem',
        fontSize: themeVars.fontSizeBody,
        color: themeVars.muted,
        selectors: {
          '&::file-selector-button': {
            marginInlineEnd: '0.7rem',
            minBlockSize: '2.05rem',
            paddingInline: '0.8rem',
            border: `1px solid ${themeVars.inputBorder}`,
            borderRadius: '0.3rem',
            color: themeVars.ink,
            background: themeVars.paper,
            font: 'inherit',
            cursor: 'pointer',
          },
          '&:hover:not(:disabled)::file-selector-button': { background: themeVars.surfaceHover },
          '&:disabled::file-selector-button': { opacity: '0.55', cursor: 'not-allowed' },
        },
      },
      check: choice,
      radio: choice,
    },
    /** Shell chrome density; matches the dense button height. */
    density: {
      regular: {},
      dense: { minBlockSize: themeVars.controlHeightDense, paddingBlock: '0.125rem', paddingInline: '8px', fontSize: '12px' },
    },
  },
  defaultVariants: { control: 'text', density: 'regular' },
});

export type FieldVariants = NonNullable<RecipeVariants<typeof fieldStyle>>;
