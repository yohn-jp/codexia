import type { PublicViewHost } from '@codexia/contracts';
import { type CommandCandidate, commandKey, createCommandGate } from '../ui/command-contract';
import { browserPanelForm } from './ContributionHost.css';

/** The presentation and command contract a mounted public view borrows. One view has one host. */
export function publicViewHost(): PublicViewHost {
  const current = new Map<string, CommandCandidate>();
  const gate = createCommandGate(() => [...current.values()]);
  return {
    formClass: part => browserPanelForm[part],
    command: ({ id, args, label, blocked, request }) => {
      const candidate = gate.bind({
        id,
        scope: {},
        args,
        label,
        isCurrent: () => true,
        blocked: () => blocked,
        request: async () => {
          await request();
        },
      });
      current.set(commandKey(candidate.invocation), candidate);
      return () => void candidate.request();
    },
  };
}
