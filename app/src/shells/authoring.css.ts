import { globalStyle } from '@vanilla-extract/css';
import type { CSSProperties } from '@vanilla-extract/css';

globalStyle('.st-studio-topbar', {
  '@media': { print: { display: 'none !important' } },
});
