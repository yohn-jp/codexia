import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { recipe } from '@vanilla-extract/recipes';
import { themeVars } from '../theme.css';

/** Phone width where the paged reader applies; above it the text keeps its normal flow and the paging controls stay hidden. */
const phone = '(max-width: 760px)';
export const readingPageWidth = createVar('reading-page-width');
export const pageOffset = createVar('reading-page-offset');
export const pageTransition = createVar('reading-page-transition');

export const pager = style({
  position: 'relative',
  width: '100%',
  minHeight: 'inherit',
  '@media': { [phone]: { height: '60vh', minHeight: '22rem', overflow: 'hidden', touchAction: 'pan-y' } },
});

export const content = style({
  minHeight: 'inherit',
  transform: `translateX(${pageOffset})`,
  transition: pageTransition,
  vars: { [pageOffset]: '0px', [pageTransition]: 'transform 180ms ease-out', [readingPageWidth]: '100%' },
});

/** Writing direction of the paged text: vertical columns run right to left, horizontal pages are CSS columns. */
export const contentDirection = styleVariants({
  horizontal: {
    '@media': { [phone]: { height: '100%', columnWidth: readingPageWidth, columnGap: '0', columnFill: 'auto' } },
  },
  vertical: {
    writingMode: 'vertical-rl',
    textOrientation: 'mixed',
    '@media': { [phone]: { width: 'max-content', height: '100%', overflow: 'visible' } },
  },
});

/** The reader's text block (the single child of the content): one page's size and padding. */
export const readingPage = styleVariants({
  horizontal: {
    '@media': {
      [phone]: {
        width: readingPageWidth,
        height: '100%',
        maxWidth: 'none',
        boxSizing: 'border-box',
        padding: '1rem 1.4rem',
        overflowWrap: 'anywhere',
      },
    },
  },
  vertical: {
    '@media': { [phone]: { maxHeight: 'none', height: '100%', width: 'max-content', padding: '0.8rem 1rem' } },
  },
});

/** Page counter: shown on phone width unless the paging chrome is hidden (the chrome variant decides the display). */
export const count = recipe({
  base: {
    '@media': {
      [phone]: {
        position: 'absolute',
        right: '0.7rem',
        bottom: '0.45rem',
        zIndex: '2',
        margin: '0',
        padding: '0.15rem 0.45rem',
        borderRadius: '999px',
        color: themeVars.muted,
        background: themeVars.paper,
        fontSize: '0.72rem',
      },
    },
  },
  variants: {
    chrome: {
      visible: { display: 'none', '@media': { [phone]: { display: 'block' } } },
      hidden: { display: 'none' },
    },
  },
  defaultVariants: { chrome: 'visible' },
});

/** Previous and next buttons: hidden on desktop, placed at the page edges on phone width. */
export const control = recipe({
  base: {
    minWidth: '2.75rem',
    minHeight: '2.75rem',
    padding: '0.3rem',
    border: `1px solid ${themeVars.inputBorder}`,
    borderRadius: '999px',
    color: themeVars.accentStrong,
    background: themeVars.paper,
    fontSize: '1.5rem',
    lineHeight: '1',
    opacity: '0.82',
    '@media': {
      [phone]: {
        position: 'absolute',
        top: '50%',
        zIndex: '3',
        transform: 'translateY(-50%)',
        selectors: { '&:disabled': { visibility: 'hidden' } },
      },
    },
  },
  variants: {
    chrome: {
      visible: { display: 'none', '@media': { [phone]: { display: 'block' } } },
      hidden: { display: 'none' },
    },
    side: {
      previous: { '@media': { [phone]: { left: '0.2rem' } } },
      next: { '@media': { [phone]: { right: '0.2rem' } } },
    },
  },
  defaultVariants: { chrome: 'visible' },
});

/** Tap zones are decorative markers for pointer hit-testing on the viewport; they never render. */
export const tapZone = style({ display: 'none' });
