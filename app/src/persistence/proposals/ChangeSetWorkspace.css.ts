import { style } from '@vanilla-extract/css';
import { themeVars } from '../../theme.css';

export const layer = style({
  position: 'fixed',
  inset: 0,
  zIndex: 40,
  display: 'flex',
  flexDirection: 'column',
  background: themeVars.folio,
  color: themeVars.ink,
  '@media': { print: { display: 'none' } },
});
/** scroll位置を失わないよう、配置を保ったまま見えなくする。 */
export const suspended = style([layer, { visibility: 'hidden' }]);
export const header = style({
  display: 'flex',
  flexShrink: 0,
  alignItems: 'center',
  gap: '0.75rem',
  padding: '0.4rem 1rem',
  borderBlockEnd: `1px solid ${themeVars.line}`,
});
export const title = style({ fontSize: '0.9rem', fontWeight: 700 });
export const body = style({ flex: 1, minBlockSize: 0, overflow: 'auto' });
/** 下の画面を保持したまま操作不能にするだけの入れ物で、配置には影響しない。 */
export const underlay = style({ display: 'contents' });
