import type { BrowserModuleContext, BrowserPanelFormPart } from './index.js';

/** A panel body builder that applies only `BrowserPanelFormPart` names; the host owns every color, size and border. */
export interface PanelForm {
  /** Creates an element, optionally with text and a presentation part. */
  el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, part?: BrowserPanelFormPart): HTMLElementTagNameMap[K];
  /** Applies a part to an existing element. */
  paint<T extends HTMLElement>(node: T, part: BrowserPanelFormPart): T;
  stack(...children: HTMLElement[]): HTMLElement;
  section(title: string | null, ...children: HTMLElement[]): HTMLElement;
  /** A label wrapping one control; the control receives the matching control part. */
  field(label: string, control: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): HTMLLabelElement;
  /** A label row of one checkbox or radio. */
  consent(label: string, control: HTMLInputElement): HTMLLabelElement;
  actions(...buttons: HTMLElement[]): HTMLElement;
  button(label: string, tone?: 'primary' | 'secondary'): HTMLButtonElement;
  help(text: string): HTMLElement;
  status(): HTMLOutputElement;
  result(): HTMLElement;
}

export function panelForm(context: Pick<BrowserModuleContext, 'formClass'>): PanelForm {
  const paint = <T extends HTMLElement>(node: T, part: BrowserPanelFormPart): T => {
    const className = context.formClass?.(part);
    if (className) node.className = className;
    return node;
  };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, part?: BrowserPanelFormPart) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return part ? paint(node, part) : node;
  };
  const controlPart = (control: HTMLElement): BrowserPanelFormPart => {
    const tag = control.tagName.toLowerCase();
    if (tag === 'select') return 'select';
    const type = (control as HTMLInputElement).type;
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) return type === 'radio' ? 'radio' : 'check';
    return 'text';
  };
  return {
    el,
    paint,
    stack: (...children) => {
      const node = el('div', undefined, 'stack');
      node.append(...children);
      return node;
    },
    section: (title, ...children) => {
      const node = el('section', undefined, 'section');
      if (title) node.append(el('h4', title, 'heading'));
      node.append(...children);
      return node;
    },
    field: (label, control) => {
      const node = el('label', undefined, 'field');
      paint(control, controlPart(control));
      node.append(el('span', label), control);
      return node;
    },
    consent: (label, control) => {
      const node = el('label', undefined, 'consent');
      paint(control, controlPart(control));
      node.append(control, el('span', label));
      return node;
    },
    actions: (...buttons) => {
      const node = el('div', undefined, 'actions');
      node.append(...buttons);
      return node;
    },
    button: (label, tone = 'secondary') => {
      const node = el('button', label, tone);
      node.type = 'button';
      return node;
    },
    help: text => el('p', text, 'help'),
    status: () => {
      const node = el('output', undefined, 'status');
      node.setAttribute('aria-live', 'polite');
      return node;
    },
    result: () => el('div', undefined, 'result'),
  };
}
