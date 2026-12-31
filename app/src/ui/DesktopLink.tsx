import type { ComponentPropsWithoutRef, MouseEvent } from 'react';

/** A real address that an ordinary click follows inside the application, through the screen's own guard. */
export function DesktopLink({
  href,
  onNavigate,
  ...props
}: Omit<ComponentPropsWithoutRef<'a'>, 'href' | 'onClick'> & { href: string; onNavigate: (href: string) => void }) {
  const follow = (event: MouseEvent<HTMLAnchorElement>) => {
    // A modified click opens another tab, which leaves this screen as it is.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(href);
  };
  return <a {...props} href={href} onClick={follow} />;
}
