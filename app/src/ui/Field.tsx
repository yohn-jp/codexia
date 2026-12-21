import type { ComponentPropsWithRef } from 'react';
import { fieldStyle } from './field.css';

function join(variantClass: string, className?: string): string {
  return className ? `${variantClass} ${className}` : variantClass;
}

export function TextInput({
  className,
  ...props
}: Omit<ComponentPropsWithRef<'input'>, 'type'> & { type?: 'text' | 'email' | 'url' | 'password' | 'search' | 'number' }) {
  return <input {...props} className={join(fieldStyle({ control: 'text' }), className)} />;
}

export function CheckInput({ className, ...props }: Omit<ComponentPropsWithRef<'input'>, 'type'> & { type: 'checkbox' | 'radio' }) {
  return <input {...props} className={join(fieldStyle({ control: props.type === 'radio' ? 'radio' : 'check' }), className)} />;
}

export function TextArea({ className, ...props }: ComponentPropsWithRef<'textarea'>) {
  return <textarea {...props} className={join(fieldStyle({ control: 'textarea' }), className)} />;
}

export function Select({ className, ...props }: ComponentPropsWithRef<'select'>) {
  return <select {...props} className={join(fieldStyle({ control: 'select' }), className)} />;
}
