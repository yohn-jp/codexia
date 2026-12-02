import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** One paragraph of ruby text. Its class name is also the reading-pager hook. */
export const line = style({ minHeight: '1em', margin: '0 0 0.55em' });
/** Ruby container: readings are placed over the base text. */
export const ruby = style({ rubyPosition: 'over' });
/** Reading text (rt): muted and half the base size. */
export const reading = style({ color: themeVars.rubyMuted, fontSize: '0.55em' });
