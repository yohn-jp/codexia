/** The Native ChangeSet ports a host gives module actions, and the author's decision on a registered set. */
export function changeSetPorts(store, projectId, reader, actorId = 'module-acceptance-author') {
  return {
    async propose() {
      throw new Error('Modules register Native ChangeSets only');
    },
    proposeChangeSet: (moduleId, input) => store.proposeModuleChange(moduleId, reader.snapshot, input, { actorId }),
    findChangeSet: (moduleId, proposalId) => store.findModuleChange(moduleId, projectId, proposalId, actorId),
  };
}

export const readChangeSet = (persistence, reference) => persistence.read(reader => reader.getChangeSet(reference.projectId, reference.id));

export async function approveChangeSet(persistence, reference, approvedBy = 'module-acceptance-owner') {
  const { version } = await readChangeSet(persistence, reference);
  return persistence.transaction(tx =>
    tx.approveChangeSet({ projectId: reference.projectId, changeSetId: reference.id, expectedVersion: version, approvedBy }),
  );
}

export const applyChangeSet = (persistence, changeSet) =>
  persistence.transaction(tx =>
    tx.applyChangeSet({ projectId: changeSet.projectId, changeSetId: changeSet.id, expectedVersion: changeSet.version }),
  );

export async function approveAndApply(persistence, reference, approvedBy) {
  return applyChangeSet(persistence, await approveChangeSet(persistence, reference, approvedBy));
}

/** The same ports as a module action sees them when a test invokes it without a ModuleRuntime. */
export function actionContextPorts(store, projectId, reader, moduleId, actorId) {
  const host = changeSetPorts(store, projectId, reader, actorId);
  return {
    propose: host.propose,
    proposeChangeSet: input => host.proposeChangeSet(moduleId, input),
    findChangeSet: proposalId => host.findChangeSet(moduleId, proposalId),
  };
}
