import { Button, type ButtonProps } from './Button';
import { useCommand } from './use-command';

/** A button whose operation goes through the shared command contract. */
export function CommandButton({
  command,
  action,
  onRequest,
  disabled,
  children,
  ...props
}: Omit<ButtonProps, 'onClick' | 'children' | 'type'> & {
  command: string;
  action: string;
  onRequest: () => unknown;
  children: string;
}) {
  const run = useCommand({ id: command, action, label: children, blocked: disabled ? '現在は実行できません。' : null, request: onRequest });
  return (
    <Button {...props} type="button" disabled={disabled} onClick={run}>
      {children}
    </Button>
  );
}
