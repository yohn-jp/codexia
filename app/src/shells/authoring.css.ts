import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../styles/scoped-global-style.css';

globalStyle('.st-studio-topbar', {
  '@media': { print: { display: 'none !important' } },
});
