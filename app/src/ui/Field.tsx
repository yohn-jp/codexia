import { codePointLimitMessage } from '@codexia/contracts';
import { type ComponentPropsWithRef, type Ref, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { fieldStyle } from './field.css';

function join(variantClass: string, className?: string): string {
  return className ? `${variantClass} ${className}` : variantClass;
}

/**
 * The HTTP contract counts maxLength in Unicode code points, while the native `maxlength` attribute counts
 * UTF-16 units. The excess is reported through constraint validation, which blocks the form submission.
 */
function useCodePointLimit<T extends HTMLInputElement | HTMLTextAreaElement>(maximum: number | undefined, value: unknown, ref?: Ref<T>) {
  const field = useRef<T>(null);
  useImperativeHandle(ref, () => field.current as T, []);
  useLayoutEffect(() => {
    if (maximum === undefined) return;
    field.current?.setCustomValidity(codePointLimitMessage(String(value ?? ''), maximum));
  }, [maximum, value]);
  return field;
}

export function TextInput({
  className,
  maxCodePoints,
  ref,
  ...props
}: Omit<ComponentPropsWithRef<'input'>, 'type'> & {
  type?: 'text' | 'email' | 'url' | 'password' | 'search' | 'number' | 'time';
  maxCodePoints?: number;
}) {
  const field = useCodePointLimit<HTMLInputElement>(maxCodePoints, props.value, ref);
  return <input {...props} ref={field} className={join(fieldStyle({ control: 'text' }), className)} />;
}

export function CheckInput({ className, ...props }: Omit<ComponentPropsWithRef<'input'>, 'type'> & { type: 'checkbox' | 'radio' }) {
  return <input {...props} className={join(fieldStyle({ control: props.type === 'radio' ? 'radio' : 'check' }), className)} />;
}

export function TextArea({ className, maxCodePoints, ref, ...props }: ComponentPropsWithRef<'textarea'> & { maxCodePoints?: number }) {
  const field = useCodePointLimit<HTMLTextAreaElement>(maxCodePoints, props.value, ref);
  return <textarea {...props} ref={field} className={join(fieldStyle({ control: 'textarea' }), className)} />;
}

export function Select({ className, ...props }: ComponentPropsWithRef<'select'>) {
  return <select {...props} className={join(fieldStyle({ control: 'select' }), className)} />;
}
