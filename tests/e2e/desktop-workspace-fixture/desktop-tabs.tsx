import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../../app/src/ui/Button';
import { CommandCluster, type DirectionalCommand } from '../../../app/src/ui/CommandCluster';
import { type CommandCandidate, createCommandGate } from '../../../app/src/ui/command-contract';
import { useMenuAim } from '../../../app/src/ui/use-menu-aim';
import type { WorkspaceCommands, WorkspacePanel } from '../../../app/src/workspace/contracts';
import { createWorkspacePreset } from '../../../app/src/workspace/layout';
import { saveWorkspaceSnapshot } from '../../../app/src/workspace/persistence';
import { Workspace } from '../../../app/src/workspace/Workspace';

type GuardOutcome = boolean | 'delayed';

interface DesktopTabsFixtureMetrics {
  guardCalls: number;
  outcomes: GuardOutcome[];
  release?: () => void;
  arm(outcomes: GuardOutcome[]): void;
  releaseGuard(): void;
  changeScope(scope: string): void;
}

declare global {
  interface Window {
    __desktopTabsFixture?: DesktopTabsFixtureMetrics;
  }
}

const panelIds = ['editor', 'outline', 'inspector'];
const workspacePanels: WorkspacePanel[] = [
  { id: 'editor', title: 'Editor', render: () => <div data-testid="fixture-editor">Editor fixture</div> },
  { id: 'outline', title: 'Outline', render: () => <div data-testid="fixture-outline">Outline fixture</div> },
  {
    id: 'inspector',
    title: 'Inspector',
    render: () => (
      <div data-testid="fixture-inspector">
        Inspector fixture
        <input aria-label="Inspector note" />
      </div>
    ),
  },
];

function fixtureMetrics(): DesktopTabsFixtureMetrics {
  if (window.__desktopTabsFixture) return window.__desktopTabsFixture;
  const metrics: DesktopTabsFixtureMetrics = {
    guardCalls: 0,
    outcomes: [],
    arm(outcomes) {
      this.guardCalls = 0;
      this.outcomes = [...outcomes];
      this.release = undefined;
    },
    releaseGuard() {
      const release = this.release;
      this.release = undefined;
      release?.();
    },
    changeScope() {},
  };
  window.__desktopTabsFixture = metrics;
  return metrics;
}

function AssistanceFixture({ workspace, scope }: { workspace: React.RefObject<WorkspaceCommands | null>; scope: string }) {
  const current = useRef<readonly CommandCandidate[]>([]);
  const gate = useMemo(() => createCommandGate(() => current.current), []);
  const [enabled, setEnabled] = useState(true);
  const [group, setGroup] = useState('first');
  const submenu = useRef<HTMLDivElement>(null);
  const aim = useMenuAim(scope);
  const candidates: DirectionalCommand[] = workspacePanels.map((panel, index) => ({
    direction: (['north', 'east', 'south'] as const)[index],
    command: gate.bind({
      id: 'DISPLAY-01.A',
      scope: { workspace: scope },
      args: { panelId: panel.id, action: 'show' },
      label: panel.title,
      isCurrent: () => true,
      blocked: () => null,
      request: ({ panelId }) => workspace.current?.revealPanel({ id: panelId }) ?? false,
    }),
  }));
  useLayoutEffect(() => {
    current.current = candidates.map(item => item.command);
    return () => {
      current.current = [];
    };
  });
  return (
    <section aria-label="入力補助の試験" style={{ display: 'flex', alignItems: 'start', flexWrap: 'wrap', gap: '1rem' }}>
      <label>
        <input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> 補助
      </label>
      <CommandCluster commands={candidates} assistance={enabled} />
      <div style={{ display: 'flex', gap: '0.5rem' }} onPointerLeave={aim.cancel} onPointerDown={aim.cancel}>
        <div>
          {['first', 'second'].map(item => (
            <Button
              key={item}
              type="button"
              aria-expanded={item === group}
              onClick={() => {
                aim.cancel();
                setGroup(item);
              }}
              onPointerMove={event => {
                if (event.isPrimary && event.pointerType === 'mouse')
                  aim.move({ x: event.clientX, y: event.clientY }, submenu.current?.getBoundingClientRect(), event.buttons !== 0, () =>
                    setGroup(item),
                  );
              }}
            >
              {item}
            </Button>
          ))}
        </div>
        <div ref={submenu} style={{ width: 140, minHeight: 80 }} onPointerEnter={aim.cancel}>
          <output>{group}</output>
        </div>
      </div>
    </section>
  );
}

function DesktopTabsFixture(): ReactNode {
  const [scope, setScope] = useState('desktop-tabs-fixture');
  const metrics = fixtureMetrics();
  const workspace = useRef<WorkspaceCommands>(null);
  const assistance = new URLSearchParams(location.search).has('input-assistance');

  if (scope === 'desktop-tabs-fixture' && window.localStorage.getItem('scriptorium:workspace:v2:desktop-tabs-fixture:desktop') === null) {
    saveWorkspaceSnapshot(window.localStorage, scope, 'desktop', {
      layout: createWorkspacePreset('research', panelIds),
      floating: [],
    });
  }

  useEffect(() => {
    metrics.changeScope = nextScope => setScope(nextScope);
    return () => {
      metrics.changeScope = () => {};
    };
  }, [metrics]);

  const beforeLayoutChange = async (): Promise<boolean> => {
    const outcome = metrics.outcomes.shift();
    metrics.guardCalls += 1;
    if (outcome === 'delayed') {
      return new Promise<boolean>(resolve => {
        metrics.release = () => resolve(true);
      });
    }
    return outcome ?? true;
  };

  return (
    <>
      <output data-testid="desktop-tabs-scope">{scope}</output>
      {assistance && <AssistanceFixture workspace={workspace} scope={scope} />}
      <Workspace
        scope={scope}
        commands={workspace}
        mode="desktop"
        panels={workspacePanels}
        beforeLayoutChange={beforeLayoutChange}
        commandSource={{ candidates: () => [], subscribe: () => () => {}, snapshot: () => scope, composing: () => false }}
      />
    </>
  );
}

export function renderDesktopTabsFixture(root: HTMLElement): void {
  // The fixture's workspace is mounted in this isolated browser context only.
  createRoot(root).render(<DesktopTabsFixture />);
}
