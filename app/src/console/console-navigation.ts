import { CONSOLE_SECTIONS } from './console-sections';

export const CONSOLE_NAVIGATION_REQUEST = 'codexia:console-navigation-request';

export type ConsoleDestination = '/console' | (typeof CONSOLE_SECTIONS)[number]['path'];

export function isConsoleDestination(value: unknown): value is ConsoleDestination {
  return value === '/console' || CONSOLE_SECTIONS.some(section => section.path === value);
}

/** Requests guarded navigation from the persistence entry's registered editor protector. */
export function requestConsoleNavigationTo(destination: ConsoleDestination): void {
  window.dispatchEvent(new CustomEvent(CONSOLE_NAVIGATION_REQUEST, { detail: destination }));
}

export function requestConsoleNavigation(): void {
  requestConsoleNavigationTo('/console');
}

export function consoleDestination(event: Event): ConsoleDestination {
  const value: unknown = event instanceof CustomEvent ? event.detail : undefined;
  return isConsoleDestination(value) ? value : '/console';
}
