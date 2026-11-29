import { recipe, type RecipeVariants } from '@vanilla-extract/recipes';

export const statusStyle = recipe({
  base: { minBlockSize: '1.5rem', marginBlock: '0.25rem', marginInline: '0', lineHeight: '1.5' },
  variants: {
    tone: {
      neutral: { color: 'var(--muted)' },
      error: { color: 'var(--error)' },
      success: { color: 'var(--success)' },
    },
  },
  defaultVariants: { tone: 'neutral' },
});

export type StatusVariants = NonNullable<RecipeVariants<typeof statusStyle>>;
