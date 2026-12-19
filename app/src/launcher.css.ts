import { style } from '@vanilla-extract/css';
import { themeVars } from './theme.css';

/** First screen: one quiet column on the page background, vertically weighted above centre like a title page. */
export const page = style({
  minBlockSize: '100vh',
  display: 'grid',
  alignContent: 'center',
  justifyItems: 'start',
  gap: '2rem',
  boxSizing: 'border-box',
  inlineSize: 'min(100%, 44rem)',
  marginInline: 'auto',
  paddingBlock: 'clamp(2rem, 8vh, 5rem) clamp(4rem, 14vh, 9rem)',
  paddingInline: 'clamp(1.5rem, 6vw, 3rem)',
});

export const brand = style({ display: 'flex', alignItems: 'center', gap: '0.75rem' });
export const brandMark = style({ inlineSize: '2.5rem', blockSize: '2.5rem', borderRadius: '0.6rem', boxShadow: themeVars.shadowPopover });
export const brandName = style({ color: themeVars.ink, fontSize: '1.1rem', fontWeight: '600', letterSpacing: '0.12em' });

export const headline = style({
  margin: '0',
  color: themeVars.ink,
  fontFamily: themeVars.manuscriptSerif,
  fontSize: 'clamp(2rem, 5.2vw, 3.4rem)',
  fontWeight: '600',
  lineHeight: '1.45',
  textWrap: 'balance',
});

/** Keeps each clause of the headline whole when it wraps. */
export const phrase = style({ display: 'inline-block' });

export const lead = style({ margin: '0', maxInlineSize: '34rem', color: themeVars.muted, lineHeight: '1.9', textWrap: 'pretty' });

export const actions = style({ display: 'grid', justifyItems: 'start', gap: '0.75rem' });
export const note = style({ margin: '0', color: themeVars.muted, fontSize: '0.84rem' });
