import { createVar, fallbackVar } from '@vanilla-extract/css';
import { type RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/** Contexts set this variable to space a status message; they never override its margin property. */
export const statusMarginBlock = createVar();

export const statusStyle = recipe({
  base: { minBlockSize: '1.5rem', marginBlock: fallbackVar(statusMarginBlock, '0.25rem'), marginInline: '0', lineHeight: '1.5' },
  variants: {
    tone: {
      neutral: { color: themeVars.muted },
      error: { color: themeVars.error },
      success: { color: themeVars.success },
    },
    /** A notification: boxed on all sides so it reads as a message, never as a one-sided accent line. */
    frame: {
      none: {},
      notice: {
        paddingBlock: themeVars.spaceSm,
        paddingInline: themeVars.spaceMd,
        border: `1px solid ${themeVars.line}`,
        borderRadius: themeVars.radiusControl,
        background: themeVars.paper,
        overflowWrap: 'anywhere',
      },
    },
  },
  compoundVariants: [
    {
      variants: { tone: 'error', frame: 'notice' },
      style: { borderColor: themeVars.errorBorder, color: themeVars.errorText, background: themeVars.errorBg },
    },
    { variants: { tone: 'success', frame: 'notice' }, style: { borderColor: themeVars.success } },
  ],
  defaultVariants: { tone: 'neutral', frame: 'none' },
});

export type StatusVariants = NonNullable<RecipeVariants<typeof statusStyle>>;
