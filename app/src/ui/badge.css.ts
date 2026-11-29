import { recipe, type RecipeVariants } from '@vanilla-extract/recipes';

export const badgeStyle = recipe({
  base: {
    display: 'inline-block',
    paddingBlock: '0.22rem',
    paddingInline: '0.48rem',
    border: '1px solid var(--line)',
    borderRadius: '999px',
    fontSize: '0.74rem',
  },
  variants: {
    tone: {
      neutral: { color: 'var(--muted)', background: 'var(--badge-bg)' },
      current: {
        borderColor: 'var(--badge-selected-border)',
        color: 'var(--accent-strong)',
        background: 'var(--badge-selected-bg)',
        fontWeight: '700',
      },
    },
  },
  defaultVariants: { tone: 'neutral' },
});

export type BadgeVariants = NonNullable<RecipeVariants<typeof badgeStyle>>;
