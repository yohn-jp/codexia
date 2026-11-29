import { createVar, fallbackVar } from '@vanilla-extract/css';
import { recipe, type RecipeVariants } from '@vanilla-extract/recipes';

/** Contexts set this variable to space a status message; they never override its margin property. */
export const statusMarginBlock = createVar();

export const statusStyle = recipe({
  base: { minBlockSize: '1.5rem', marginBlock: fallbackVar(statusMarginBlock, '0.25rem'), marginInline: '0', lineHeight: '1.5' },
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
