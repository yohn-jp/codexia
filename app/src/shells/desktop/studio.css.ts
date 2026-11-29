import type { CSSProperties } from '@vanilla-extract/css';
import { scopedGlobalStyle as globalStyle } from '../../styles/scoped-global-style.css';

// Visually hides the heading supplied by the header prop (feature content, not a layout-owned element).
globalStyle('.st-studio-header-slot > h1', {
  position: 'absolute',
  width: '1px',
  height: '1px',
  margin: '-1px',
  padding: '0',
  overflow: 'hidden',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
});
