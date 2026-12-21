import type { ComponentPropsWithRef } from 'react';
import { type StatusVariants, statusStyle } from './status.css';

export type StatusMessageProps = ComponentPropsWithRef<'p'> & StatusVariants;

/** Callers choose the live-region role; tone never replaces text or role for conveying state. */
export function StatusMessage({ tone, frame, className, ...props }: StatusMessageProps) {
  const variantClass = statusStyle({ tone, frame });
  return <p {...props} className={className ? `${variantClass} ${className}` : variantClass} />;
}
