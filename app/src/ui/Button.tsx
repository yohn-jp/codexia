import type { ComponentPropsWithRef } from 'react';
import { type ButtonVariants, buttonStyle } from './button.css';

export type ButtonProps = ComponentPropsWithRef<'button'> & ButtonVariants;

export function Button({ tone, size, className, ...props }: ButtonProps) {
  const variantClass = buttonStyle({ tone, size });
  return <button {...props} className={className ? `${variantClass} ${className}` : variantClass} />;
}
