import { globalStyle } from '@vanilla-extract/css';
import type { CSSProperties } from '@vanilla-extract/css';

// Rendered by the persistence feature (legend), so it is not owned by the shell layout.
globalStyle('.st-desktop-visually-hidden', {
  position: 'absolute',
  width: '1px',
  height: '1px',
  padding: '0',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  clipPath: 'inset(50%)',
});
