import { style } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/** Caption line (status and count above a list). Declared before the meta and detail classes, which set the size of captions that use it. */
export const eyebrowText = style({ margin: '0', color: themeVars.muted, fontSize: '0.84rem', overflowWrap: 'anywhere' });
/** Loading placeholder centred in its panel. */
export const loadingState = style({ margin: '3rem auto', color: themeVars.muted, textAlign: 'center' });

export const resultContent = style({
  maxHeight: '24rem',
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

export const jobProgress = style({ display: 'flex', alignItems: 'center', gap: '0.5rem' });
export const unreadCountBadge = style({ marginInlineStart: '0.35rem' });

export const dialog = style({
  width: 'min(54rem, calc(100vw - 2rem))',
  maxHeight: 'min(84vh, 52rem)',
  margin: 'auto',
  padding: '1rem',
  overflow: 'auto',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.6rem',
  color: themeVars.ink,
  background: themeVars.paper,
});

export const header = style({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem' });
export const title = style({ margin: '0' });
export const notificationHeader = style({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '1rem' });
export const notificationItem = recipe({
  variants: {
    read: {
      true: { opacity: '0.72' },
      false: {},
    },
  },
  defaultVariants: { read: false },
});
export const notificationRow = style({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' });
export const notificationContent = style({ minWidth: '0', overflowWrap: 'anywhere' });
export const notificationBody = style({ marginBlock: '0.35rem', whiteSpace: 'pre-wrap' });
export const footer = style({ display: 'flex', justifyContent: 'space-between', gap: '0.5rem', marginBlockStart: '1rem' });

export const panel = style({ marginTop: '1rem', paddingTop: '1rem', borderTop: `1px solid ${themeVars.line}` });
/** Panel body text: loading, empty and list detail copy share one size and line height. */
export const detail = style({ color: themeVars.muted, fontSize: '0.85rem', lineHeight: '1.5' });
/** Same copy size without the muted colour, for messages that carry their own tone (an error stays in the error colour). */
export const detailSize = style({ fontSize: '0.85rem', lineHeight: '1.5' });
export const mutedItem = style({ padding: '0.5rem', color: themeVars.muted, fontSize: '0.85rem', lineHeight: '1.5' });
export const list = style({ display: 'grid', gap: '0.55rem', padding: '0', margin: '0', listStyle: 'none' });
export const entry = style({
  display: 'grid',
  gap: '0.15rem',
  padding: '0.6rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.paper,
  overflowWrap: 'anywhere',
});
export const listMeta = style({ color: themeVars.muted, fontSize: '0.76rem' });
