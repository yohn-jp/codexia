import { style, styleVariants } from '@vanilla-extract/css';

/** Reading view of the manuscript: a section inside the editor. It reflows with the Desktop viewport and its zoom. */
export const view = style({ minWidth: '0' });

/** The reading text block: horizontal text flows down the page, vertical text (tategaki) runs in columns from right to left. */
export const text = styleVariants({
  horizontal: {},
  vertical: { writingMode: 'vertical-rl', textOrientation: 'mixed' },
});
