import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';

/** Canonical form controls. Contexts pick a control; they never restyle it from an ancestor selector. */
export const fieldStyle = recipe({
  base: {
    boxSizing: 'border-box',
    minInlineSize: '0',
    border: '1px solid var(--input-border)',
    color: 'var(--ink)',
    background: 'var(--paper)',
    font: 'inherit',
  },
  variants: {
    control: {
      text: { inlineSize: '100%', minBlockSize: '2.75rem', paddingBlock: '0.55rem', paddingInline: '0.7rem', borderRadius: '0.35rem' },
      textarea: { inlineSize: '100%', padding: '0.9rem', borderRadius: '0.35rem' },
      select: { minBlockSize: '2.75rem', paddingBlock: '0.45rem', paddingInline: '0.65rem', borderRadius: '0.35rem' },
      check: {
        inlineSize: '1.1rem',
        minInlineSize: '1.1rem',
        blockSize: '1.1rem',
        minBlockSize: '1.1rem',
        padding: '0',
        flex: '0 0 auto',
        accentColor: 'var(--accent-strong)',
      },
    },
  },
  defaultVariants: { control: 'text' },
});

export type FieldVariants = NonNullable<RecipeVariants<typeof fieldStyle>>;
