import { type BrowserModuleContext, type BrowserPanelFormPart, codePointLimitMessage } from '@codexia/contracts';
import {
  type ButtonHTMLAttributes,
  createContext,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useContext,
} from 'react';

/** The host's answer to `BrowserPanelFormPart`; these wrappers only name a part and never carry presentation. */
type Part = (part: BrowserPanelFormPart) => string;
export const PartContext = createContext<Part>(() => '');
export const partOf =
  (context: BrowserModuleContext): Part =>
  part =>
    context.formClass?.(part) ?? '';
export const usePart = (): Part => useContext(PartContext);

export function Stack({ label, children }: { label?: string; children: ReactNode }) {
  const part = usePart();
  return (
    <section className={part('stack')} aria-label={label}>
      {children}
    </section>
  );
}

export function Group({ title, label, children }: { title?: string; label?: string; children: ReactNode }) {
  const part = usePart();
  return (
    <section className={part('section')} aria-label={label ?? title}>
      {title ? <h4 className={part('heading')}>{title}</h4> : null}
      {children}
    </section>
  );
}

type Labeled = { label: string };
/** `maxCodePoints` reports the excess through constraint validation, which blocks the form submission. */
type Limited = { maxCodePoints?: number };
const reportExcess = (value: unknown, maximum: number | undefined) => (control: HTMLInputElement | null) => {
  if (maximum !== undefined) control?.setCustomValidity(codePointLimitMessage(String(value ?? ''), maximum));
};

export function TextField({ label, maxCodePoints, ...props }: Labeled & Limited & InputHTMLAttributes<HTMLInputElement>) {
  const part = usePart();
  return (
    <label className={part('field')}>
      <span>{label}</span>
      <input {...props} ref={reportExcess(props.value, maxCodePoints)} className={part('text')} />
    </label>
  );
}

export function AreaField({ label, ...props }: Labeled & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const part = usePart();
  return (
    <label className={part('field')}>
      <span>{label}</span>
      <textarea {...props} className={part('text')} />
    </label>
  );
}

export function ChoiceField({ label, ...props }: Labeled & SelectHTMLAttributes<HTMLSelectElement>) {
  const part = usePart();
  return (
    <label className={part('field')}>
      <span>{label}</span>
      <select {...props} className={part('select')} />
    </label>
  );
}

export function Text(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={usePart()('text')} />;
}

export function Actions({ children }: { children: ReactNode }) {
  return <div className={usePart()('actions')}>{children}</div>;
}

export function Button({
  tone = 'secondary',
  type = 'button',
  ...props
}: { tone?: 'primary' | 'secondary' } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button {...props} type={type} className={usePart()(tone)} />;
}

export function Help({ children }: { children: ReactNode }) {
  return <p className={usePart()('help')}>{children}</p>;
}

export function Result({ children }: { children: ReactNode }) {
  return <pre className={usePart()('result')}>{children}</pre>;
}

export function List({ label, children }: { label?: string; children: ReactNode }) {
  return (
    <ul className={usePart()('list')} aria-label={label}>
      {children}
    </ul>
  );
}

export function Item({ children }: { children: ReactNode }) {
  return <li className={usePart()('item')}>{children}</li>;
}

export function Heading({ children }: { children: ReactNode }) {
  return <h4 className={usePart()('heading')}>{children}</h4>;
}

export function Notice({ role, children }: { role: 'alert' | 'status'; children: ReactNode }) {
  return (
    <output role={role} className={usePart()('status')}>
      {children}
    </output>
  );
}
