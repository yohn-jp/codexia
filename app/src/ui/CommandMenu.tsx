import { type Ref, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from './Button';
import { CommandCluster, type DirectionalCommand } from './CommandCluster';
import * as styles from './CommandMenu.css';
import type { CommandSource } from './CommandSearch';
import { type CommandCandidate, type CommandInvocation, type CommandResult, createCommandGate, executeCommand } from './command-contract';
import type { Direction } from './input-assistance';
import { Modal, useShownModal } from './Modal';
import { StatusMessage } from './StatusMessage';
import { useCommandShortcut } from './use-command-shortcut';

/** The fixed first level. A category never moves, whatever the availability of the operations under it. */
const categories = [
  { menu: 'works', direction: 'north', label: '作品・検索' },
  { menu: 'revise', direction: 'east', label: '推敲・AI' },
  { menu: 'changes', direction: 'south', label: '変更確認' },
  { menu: 'layout', direction: 'west', label: '配置' },
] as const;
type Menu = (typeof categories)[number]['menu'];

/** The fixed position of one existing command. It places a command and carries no guard or handler of its own. */
export interface CommandMenuSlot {
  menu: Menu;
  direction: Direction;
  /** Names the position while its owner offers no command, for example when a module is not installed. */
  label: string;
  matches(invocation: CommandInvocation): boolean;
}

const arrows: Readonly<Record<string, Direction>> = { ArrowUp: 'north', ArrowRight: 'east', ArrowDown: 'south', ArrowLeft: 'west' };

function MenuDialog({
  source,
  slots,
  onClose,
  onResult,
}: {
  source: CommandSource;
  slots: readonly CommandMenuSlot[];
  onClose(): void;
  onResult(result: CommandResult): void;
}) {
  const dialog = useShownModal();
  useSyncExternalStore(source.subscribe, source.snapshot);
  const [menu, setMenu] = useState<Menu>();
  const body = useRef<HTMLDivElement>(null);
  const categoryCommands = useRef<readonly CommandCandidate[]>([]);
  const [gate] = useState(() => createCommandGate(() => categoryCommands.current));
  const first = categories.map(category =>
    gate.bind({
      id: 'DISPLAY-01.A',
      scope: {},
      args: { menu: category.menu },
      label: category.label,
      isCurrent: () => true,
      blocked: () => null,
      request: () => setMenu(category.menu),
    }),
  );
  useLayoutEffect(() => {
    categoryCommands.current = first;
  });
  const focusDirection = (direction: Direction) =>
    body.current?.querySelector<HTMLButtonElement>(`button[data-direction="${direction}"]:not(:disabled)`)?.focus();
  // Returning to the first level keeps the author's place on the category they came from.
  const previous = useRef<Direction>('north');
  useEffect(() => {
    const target = menu === undefined ? previous.current : undefined;
    const button =
      body.current?.querySelector<HTMLButtonElement>(`button[data-direction="${target}"]:not(:disabled)`) ??
      body.current?.querySelector<HTMLButtonElement>('button[data-direction]:not(:disabled)');
    // A level without an available operation keeps focus on the menu, so its keys keep working.
    (button ?? body.current)?.focus();
    if (menu !== undefined) previous.current = categories.find(category => category.menu === menu)?.direction ?? 'north';
  }, [menu]);

  useLayoutEffect(() => {
    if (document.activeElement === document.body) body.current?.focus();
  });

  function offered(slot: CommandMenuSlot): CommandCandidate {
    const matching = source.candidates().filter(candidate => slot.matches(candidate.invocation));
    const found = matching.length === 1 ? matching[0] : undefined;
    if (!found)
      return {
        invocation: { id: 'DISPLAY-01.A', scope: {}, args: { missing: slot.label } },
        label: slot.label,
        admission: () => ({ kind: 'blocked', reason: 'この画面では利用できません。' }),
        request: async () => ({ kind: 'unknown' }),
      };
    return {
      ...found,
      async request() {
        // Close before dispatch so native dialog focus restoration cannot override the owner's focus target.
        dialog.current?.close();
        const result = await executeCommand(source.candidates(), found.invocation);
        onResult(result);
        return result;
      },
    };
  }
  const commands: readonly DirectionalCommand[] =
    menu === undefined
      ? categories.map((category, index) => ({ direction: category.direction, command: first[index] }))
      : slots.filter(slot => slot.menu === menu).map(slot => ({ direction: slot.direction, command: offered(slot) }));
  const title = categories.find(category => category.menu === menu)?.label ?? '道具';
  return (
    <Modal
      ref={dialog}
      title={title}
      size="form"
      onClose={onClose}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
        const direction = arrows[event.key];
        if (event.key === 'Enter' && event.repeat) {
          // A held key must not walk through the levels and confirm a command the author did not choose.
          event.preventDefault();
        } else if (direction) {
          event.preventDefault();
          focusDirection(direction);
        } else if (menu !== undefined && (event.key === 'Escape' || event.key === 'Backspace')) {
          event.preventDefault();
          setMenu(undefined);
        }
      }}
      footer={
        <>
          {menu === undefined ? null : (
            <Button type="button" tone="ghost" onClick={() => setMenu(undefined)}>
              戻る
            </Button>
          )}
          <Button type="button" onClick={() => dialog.current?.close()}>
            閉じる
          </Button>
        </>
      }
    >
      <div ref={body} className={styles.body} tabIndex={-1}>
        {/* A level is a new cluster: a gesture held on the previous one cannot confirm here. */}
        <CommandCluster key={menu ?? 'root'} label={title} commands={commands} />
      </div>
    </Modal>
  );
}

/** Hierarchical directional entry to commands that their owners also offer through buttons and search. */
export function CommandMenu({
  source,
  slots,
  triggerRef,
}: {
  source: CommandSource;
  slots: readonly CommandMenuSlot[];
  triggerRef?: Ref<HTMLButtonElement>;
}) {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState('');
  const show = useEffectEvent(() => {
    setFailure('');
    setOpen(true);
  });
  useCommandShortcut('e', source, open, () => show());
  return (
    <>
      <Button
        type="button"
        tone="toolbar"
        size="toolbar"
        ref={triggerRef}
        aria-keyshortcuts="Control+Shift+E Meta+Shift+E"
        aria-haspopup="dialog"
        onClick={() => {
          if (source.composing()) return;
          setFailure('');
          setOpen(true);
        }}
      >
        道具
      </Button>
      {failure ? (
        <StatusMessage role="alert" tone="error">
          {failure}
        </StatusMessage>
      ) : null}
      {open ? (
        <MenuDialog
          source={source}
          slots={slots}
          onClose={() => setOpen(false)}
          onResult={result => {
            if (result.kind !== 'requested' && result.kind !== 'cancelled')
              setFailure('reason' in result ? result.reason : '操作は実行されませんでした。対象と状態を確認してください。');
          }}
        />
      ) : null}
    </>
  );
}
