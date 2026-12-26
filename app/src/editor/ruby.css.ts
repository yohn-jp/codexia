import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';

/** One paragraph of ruby text.  */
export const line = style({ minHeight: '1em', margin: '0 0 0.55em' });
/** Ruby container: readings are placed over the base text. */
export const ruby = style({ rubyPosition: 'over' });
/** Reading text (rt): muted and half the base size. */
export const reading = style({ color: themeVars.rubyMuted, fontSize: '0.55em' });
/** 傍点: the same sesame marks as the public reader and EPUB. */
export const bouten = style({ textEmphasis: 'filled sesame', WebkitTextEmphasis: 'filled sesame' });
