import { styleVariants } from '@vanilla-extract/css';

/** Workspace frame: transparent to layout while the session is usable, removed while the session is blocked. */
export const workspaceFrame = styleVariants({
  open: { display: 'contents' },
  blocked: { display: 'none' },
});
