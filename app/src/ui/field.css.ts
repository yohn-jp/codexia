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

/** Canonical form controls. Contexts pick a control; they never restyle it from an ancestor selector. */
export const fieldStyle = recipe({
  base: {
    boxSizing: 'border-box',
    minInlineSize: '0',
    border: `1px solid ${themeVars.inputBorder}`,
    color: themeVars.ink,
    background: themeVars.paper,
    font: 'inherit',
  },
  variants: {
    control: {
      text: { inlineSize: '100%', minBlockSize: '2.75rem', paddingBlock: '0.55rem', paddingInline: '0.7rem', borderRadius: '0.35rem' },
      textarea: { inlineSize: '100%', padding: '0.9rem', borderRadius: '0.35rem' },
      select: { minBlockSize: '2.75rem', paddingBlock: '0.45rem', paddingInline: '0.65rem', borderRadius: '0.35rem', fontSize: '0.875rem' },
      file: {
        inlineSize: '100%',
        minBlockSize: '2.75rem',
        padding: '0.35rem',
        borderRadius: '0.35rem',
        fontSize: '0.875rem',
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
      check: {
        inlineSize: '1.1rem',
        minInlineSize: '1.1rem',
        blockSize: '1.1rem',
        minBlockSize: '1.1rem',
        padding: '0',
        flex: '0 0 auto',
        accentColor: themeVars.accentStrong,
      },
    },
  },
  defaultVariants: { control: 'text' },
});

export type FieldVariants = NonNullable<RecipeVariants<typeof fieldStyle>>;
