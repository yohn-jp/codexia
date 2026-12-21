import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/** The approved Codexia mark. Entries choose a size; none redraws or clips it. */
export const brandMarkStyle = recipe({
  base: { display: 'block', flex: '0 0 auto', aspectRatio: '1', objectFit: 'contain', borderRadius: themeVars.radiusControl },
  variants: {
    size: {
      small: { inlineSize: '1.75rem', blockSize: '1.75rem' },
      large: { inlineSize: '2.5rem', blockSize: '2.5rem', boxShadow: themeVars.shadowPopover },
    },
  },
  defaultVariants: { size: 'small' },
});

export type BrandMarkVariants = NonNullable<RecipeVariants<typeof brandMarkStyle>>;
