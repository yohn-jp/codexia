import type { ComponentPropsWithRef } from 'react';
import { type BadgeVariants, badgeStyle } from './badge.css';

export type BadgeProps = ComponentPropsWithRef<'span'> & BadgeVariants;

export function Badge({ tone, className, ...props }: BadgeProps) {
  const variantClass = badgeStyle({ tone });
  return <span {...props} className={className ? `${variantClass} ${className}` : variantClass} />;
}
