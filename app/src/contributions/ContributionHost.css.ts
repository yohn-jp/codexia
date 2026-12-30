import type { BrowserPanelFormPart } from '@codexia/contracts';
import { style } from '@vanilla-extract/css';
import { themeVars } from '../theme.css';
import { buttonStyle } from '../ui/button.css';
import { fieldStyle } from '../ui/field.css';
import { statusMarginBlock, statusStyle } from '../ui/status.css';

/** A module panel fills the workspace panel body. The workspace owns the frame and the title; this adds neither, only the inset. */
export const card = style({ minWidth: '0', paddingBlock: themeVars.spaceSm, paddingInline: themeVars.spaceMd });

/** A module hides a part with `hidden`, which the display a part gives must not override. */
const concealable = { '&[hidden]': { display: 'none' } };

/**
 * Presentation of module-created form DOM: the host's answer to `BrowserPanelFormPart`.
 * Layout parts own spacing only. Control parts reuse the shared recipes, so a module never restyles a control.
 */
export const browserPanelForm: Record<BrowserPanelFormPart, string> = {
  stack: style({ display: 'grid', gap: themeVars.spaceLg, minInlineSize: 0, selectors: concealable }),
  section: style({
    display: 'grid',
    gap: themeVars.spaceSm,
    minInlineSize: 0,
    selectors: {
      ...concealable,
      '&:not(:first-child)': { borderBlockStart: `1px solid ${themeVars.line}`, paddingBlockStart: themeVars.spaceMd },
    },
  }),
  heading: style({ margin: 0, color: themeVars.ink, fontSize: themeVars.fontSizeBody, fontWeight: 650, lineHeight: 1.4 }),
  help: style({ margin: 0, color: themeVars.muted, fontSize: themeVars.fontSizeSmall, lineHeight: 1.55, overflowWrap: 'anywhere' }),
  field: style({
    display: 'grid',
    gap: themeVars.spaceXs,
    minInlineSize: 0,
    fontSize: themeVars.fontSizeBody,
    lineHeight: 1.4,
    color: themeVars.ink,
    selectors: concealable,
  }),
  compact: style({ display: 'block', maxInlineSize: '8rem' }),
  consent: style({
    display: 'flex',
    alignItems: 'center',
    gap: themeVars.spaceSm,
    minBlockSize: themeVars.controlHeightCompact,
    fontSize: themeVars.fontSizeBody,
    lineHeight: 1.45,
    color: themeVars.ink,
    cursor: 'pointer',
    selectors: { ...concealable, '&:has(input:disabled)': { color: themeVars.muted, cursor: 'not-allowed' } },
  }),
  actions: style({
    display: 'flex',
    flexWrap: 'wrap',
    gap: themeVars.spaceSm,
    alignItems: 'center',
    minInlineSize: 0,
    selectors: concealable,
  }),
  text: fieldStyle({ control: 'text' }),
  select: fieldStyle({ control: 'select' }),
  check: fieldStyle({ control: 'check' }),
  radio: fieldStyle({ control: 'radio' }),
  primary: style([buttonStyle({ tone: 'primary', size: 'compact' }), { fontSize: themeVars.fontSizeBody, selectors: concealable }]),
  secondary: style([buttonStyle({ tone: 'outline', size: 'compact' }), { fontSize: themeVars.fontSizeBody, selectors: concealable }]),
  status: style([
    statusStyle(),
    {
      display: 'block',
      minInlineSize: 0,
      fontSize: themeVars.fontSizeSmall,
      overflowWrap: 'anywhere',
      vars: { [statusMarginBlock]: '0' },
      selectors: { ...concealable, '&:empty': { minBlockSize: 0, position: 'absolute' } },
    },
  ]),
  endpoint: style({
    display: 'block',
    minInlineSize: 0,
    color: themeVars.muted,
    fontSize: themeVars.fontSizeSmall,
    overflowWrap: 'anywhere',
  }),
  result: style({
    margin: 0,
    minInlineSize: 0,
    overflowX: 'auto',
    overflowWrap: 'anywhere',
    selectors: { '&:empty': { position: 'absolute' } },
  }),
  list: style({ listStyle: 'none', margin: 0, padding: 0, display: 'grid', minInlineSize: 0 }),
  item: style({
    display: 'grid',
    gap: themeVars.spaceXs,
    minInlineSize: 0,
    paddingBlock: themeVars.spaceSm,
    overflowWrap: 'anywhere',
    selectors: { '&:not(:first-child)': { borderBlockStart: `1px solid ${themeVars.line}` } },
  }),
};
