import type { BrowserPanelFormPart } from '@codexia/contracts';
import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';
import { buttonStyle } from '../ui/button.css';
import { fieldStyle } from '../ui/field.css';
import { statusMarginBlock, statusStyle } from '../ui/status.css';

export const host = style({
  margin: '1rem 0',
  padding: '1rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.55rem',
  background: themeVars.paper,
  '@media': { print: { display: 'none !important' } },
});

export const heading = style({ margin: '0 0 0.7rem', fontSize: '1rem' });

export const card = style({
  minWidth: '0',
  padding: '0.75rem',
  border: `1px solid ${themeVars.line}`,
  borderRadius: '0.45rem',
  background: themeVars.proposalBg,
});

export const cardTitle = style({ margin: '0 0 0.55rem', fontSize: '0.92rem' });

/** Layout for module-owned form DOM. Controls themselves use the shared desktop recipes. */
export const browserPanelForm: Record<BrowserPanelFormPart, string> = {
  stack: style({ display: 'grid', gap: '1rem', minInlineSize: 0 }),
  section: style({
    display: 'grid',
    gap: '0.625rem',
    minInlineSize: 0,
    selectors: { '&:not(:first-child)': { borderBlockStart: `1px solid ${themeVars.line}`, paddingBlockStart: '0.875rem' } },
  }),
  heading: style({ margin: 0, color: themeVars.ink, fontSize: '0.875rem', fontWeight: 650, lineHeight: 1.4 }),
  help: style({ margin: 0, color: themeVars.muted, fontSize: '0.8125rem', lineHeight: 1.55, overflowWrap: 'anywhere' }),
  field: style({ display: 'grid', gap: '0.25rem', minInlineSize: 0, fontSize: '0.875rem', lineHeight: 1.4, color: themeVars.ink }),
  compact: style({ display: 'block', maxInlineSize: '8rem' }),
  consent: style({
    display: 'flex',
    alignItems: 'center',
    gap: '0.625rem',
    minBlockSize: '2.4rem',
    fontSize: '0.875rem',
    lineHeight: 1.45,
    color: themeVars.ink,
    cursor: 'pointer',
    selectors: { '&:has(input:disabled)': { color: themeVars.muted, cursor: 'not-allowed' } },
  }),
  actions: style({ display: 'flex', flexWrap: 'wrap', columnGap: '0.5rem', rowGap: '0.375rem', alignItems: 'center', minInlineSize: 0 }),
  text: fieldStyle({ control: 'text' }),
  select: fieldStyle({ control: 'select' }),
  check: fieldStyle({ control: 'check' }),
  primary: style([buttonStyle({ tone: 'primary', size: 'compact' }), { fontSize: '0.875rem' }]),
  secondary: style([buttonStyle({ tone: 'outline', size: 'compact' }), { fontSize: '0.875rem' }]),
  status: style([
    statusStyle(),
    {
      display: 'block',
      minInlineSize: 0,
      fontSize: '0.8125rem',
      overflowWrap: 'anywhere',
      vars: { [statusMarginBlock]: '0' },
      selectors: { '&:empty': { minBlockSize: 0, position: 'absolute' } },
    },
  ]),
  endpoint: style({ display: 'block', minInlineSize: 0, color: themeVars.muted, fontSize: '0.8125rem', overflowWrap: 'anywhere' }),
  result: style({
    margin: 0,
    minInlineSize: 0,
    overflowX: 'auto',
    overflowWrap: 'anywhere',
    selectors: { '&:empty': { position: 'absolute' } },
  }),
};
