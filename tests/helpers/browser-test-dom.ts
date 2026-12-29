import assert from 'node:assert/strict';

type Listener = (event: Event) => void;

export class TestElement {
  readonly tagName: string;
  readonly children: TestElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  textContent = '';
  value = '';
  type = '';
  checked = false;
  disabled = false;
  rows = 0;
  maxLength = 0;
  placeholder = '';

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  append(...nodes: TestElement[]): void {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes: TestElement[]): void {
    this.children.splice(0, this.children.length, ...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(name: string, listener: EventListenerOrEventListenerObject | null): void {
    if (!listener) return;
    const callbacks = this.listeners.get(name) ?? [];
    callbacks.push(typeof listener === 'function' ? (listener as Listener) : event => listener.handleEvent(event));
    this.listeners.set(name, callbacks);
  }

  removeEventListener(name: string, listener: EventListenerOrEventListenerObject | null): void {
    const callbacks = this.listeners.get(name) ?? [];
    this.listeners.set(
      name,
      callbacks.filter(callback => callback !== listener),
    );
  }

  dispatch(name: string, fields: Record<string, unknown> = {}): void {
    const event = { type: name, ...fields } as Event;
    for (const callback of this.listeners.get(name) ?? []) callback(event);
  }

  click(): void {
    if (!this.disabled) this.dispatch('click');
  }
}

export class TestDocument {
  createElement(tagName: string): TestElement {
    return new TestElement(tagName);
  }
}

export function walk(root: TestElement): TestElement[] {
  return [root, ...root.children.flatMap(walk)];
}

export function find(root: TestElement, predicate: (node: TestElement) => boolean): TestElement {
  const node = walk(root).find(predicate);
  assert.ok(node, 'expected element');
  return node;
}
