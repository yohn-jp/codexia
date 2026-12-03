import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

export const badgeStyle = recipe({
  base: {
    display: 'inline-block',
    paddingBlock: '0.22rem',
    paddingInline: '0.48rem',
    border: `1px solid ${themeVars.line}`,
    borderRadius: '999px',
    fontSize: '0.74rem',
  },
  variants: {
    tone: {
      neutral: { color: themeVars.muted, background: themeVars.badgeBg },
      current: {
        borderColor: themeVars.badgeSelectedBorder,
        color: themeVars.accentStrong,
        background: themeVars.badgeSelectedBg,
        fontWeight: '700',
      },
    },
  },
  defaultVariants: { tone: 'neutral' },
});

export type BadgeVariants = NonNullable<RecipeVariants<typeof badgeStyle>>;
