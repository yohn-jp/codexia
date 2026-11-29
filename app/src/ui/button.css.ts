import { recipe, type RecipeVariants } from '@vanilla-extract/recipes';

/**
 * Canonical button. Owns shape, tone, size and state.
 * Contexts (toolbar, header, dialog) choose a variant; they never restyle the button from an ancestor selector.
 */
export const buttonStyle = recipe({
  base: {
    boxSizing: 'border-box',
    border: '1px solid var(--input-border)',
    borderRadius: '0.4rem',
    cursor: 'pointer',
    font: 'inherit',
    selectors: {
      '&:disabled': { opacity: '0.55', cursor: 'not-allowed' },
    },
  },
  variants: {
    tone: {
      primary: {
        color: 'var(--button-foreground)',
        background: 'var(--accent)',
        selectors: { '&:hover:not(:disabled)': { background: 'var(--accent-strong)' } },
      },
      quiet: {
        color: 'var(--accent-strong)',
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': { color: 'var(--button-foreground)', background: 'var(--accent-strong)' },
        },
      },
      outline: {
        color: 'var(--ink)',
        background: 'var(--paper)',
        selectors: { '&:hover:not(:disabled)': { background: 'var(--surface-hover)' } },
      },
      quietMuted: {
        borderColor: 'var(--line)',
        color: 'var(--muted)',
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': {
            borderColor: 'var(--accent)',
            color: 'var(--accent-strong)',
            background: 'var(--surface-selected)',
          },
        },
      },
      danger: {
        borderColor: 'var(--danger-border)',
        color: 'var(--danger-foreground)',
        background: 'var(--danger-bg)',
        selectors: { '&:hover:not(:disabled)': { background: 'var(--danger-hover)' } },
      },
      dangerOutline: {
        borderColor: 'var(--danger-border)',
        color: 'var(--error-text)',
        background: 'var(--paper)',
        selectors: { '&:hover:not(:disabled)': { background: 'var(--error-bg)' } },
      },
      chrome: {
        borderColor: 'transparent',
        color: 'var(--muted)',
        background: 'transparent',
        selectors: { '&:hover:not(:disabled)': { color: 'var(--ink)', background: 'var(--surface-hover)' } },
      },
      ghost: {
        borderColor: 'transparent',
        color: 'var(--ink)',
        background: 'transparent',
        selectors: {
          '&:hover:not(:disabled)': { background: 'var(--surface-hover)' },
          '&[aria-pressed="true"], &[aria-current="true"]': {
            borderColor: 'var(--surface-selected-border)',
            background: 'var(--surface-selected)',
          },
        },
      },
    },
    size: {
      default: { minBlockSize: '2.75rem', paddingBlock: '0.55rem', paddingInline: '0.9rem' },
      control: { minBlockSize: '2.75rem', paddingBlock: '0.35rem', paddingInline: '0.65rem', borderRadius: '0.35rem' },
      inline: { minBlockSize: '2.3rem', paddingBlock: '0.4rem', paddingInline: '0.6rem', fontSize: '0.82rem' },
      compact: { minBlockSize: '2.4rem', paddingBlock: '0.35rem', paddingInline: '0.55rem' },
      dense: { minBlockSize: '34px', paddingBlock: '0.125rem', paddingInline: '8px', fontSize: '11px' },
      icon: { minBlockSize: '1.625rem', minInlineSize: '1.625rem', paddingBlock: '0.125rem', paddingInline: '0.3rem' },
    },
  },
  defaultVariants: { tone: 'primary', size: 'default' },
});

export type ButtonVariants = NonNullable<RecipeVariants<typeof buttonStyle>>;
