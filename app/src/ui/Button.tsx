import type { ComponentPropsWithRef } from 'react';
import { type ButtonVariants, buttonStyle } from './button.css';

export type ButtonProps = ComponentPropsWithRef<'button'> & ButtonVariants;

export function Button({ tone, size, className, ...props }: ButtonProps) {
  const variantClass = buttonStyle({ tone, size });
  // biome-ignore lint/a11y/useButtonType: `type` is forwarded from the caller; forms rely on the native default.
  return <button {...props} className={className ? `${variantClass} ${className}` : variantClass} />;
}
