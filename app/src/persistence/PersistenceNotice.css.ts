import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** Error message block. Element-level spacing stays with the browser default; the box is owned here. */
export const alert = style({
  padding: '0.65rem 0.8rem',
  border: `1px solid ${themeVars.errorBorder}`,
  borderRadius: '0.35rem',
  color: themeVars.errorText,
  background: themeVars.errorBg,
});

/** An error block that carries an action beside its message; only the message is announced as the alert. */
export const alertWithAction = style({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem 0.75rem' });

export const alertText = style({ margin: '0' });

/** Status message block for a successful or informational notice. */
export const notice = style({
  padding: '0.65rem 0.8rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.35rem',
  background: themeVars.paper,
});

/** Empty state panel: a bordered section that centres its heading and explanation vertically. */
export const empty = style({
  minHeight: '15rem',
  display: 'grid',
  alignContent: 'center',
  gap: '0.5rem',
  padding: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.65rem',
  background: themeVars.paper,
});

export const emptyHeading = style({ margin: '0' });

export const emptyText = style({ margin: '0', color: themeVars.muted });
