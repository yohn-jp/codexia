// Independent expected outcomes: neither Rego rules nor a JSON policy
// dynamically generate the successful cases.
function snapshot(changes = {}) {
  return {
    apiContainer: 'api-a', apiImage: 'image-a', apiHealth: 'healthy',
    apiUnit: 'active', quadletSha: 'quadlet-a', releaseSha: 'release-a',
    dbContainer: 'db-a', dbImage: 'postgres-a', apiWriterCount: 1,
    databaseSentinel: 'preserved',
    volumes: {
      postgres: { name: 'pg', mountpoint: '/pg', createdAt: 'pg-created' },
      data: { name: 'data', mountpoint: '/data', createdAt: 'data-created' },
      history: { name: 'history', mountpoint: '/history', createdAt: 'history-created' },
    },
    ...changes,
  };
}
const preserved = snapshot();
const upgraded = snapshot({
  apiContainer: 'api-b', apiImage: 'image-b',
  quadletSha: 'quadlet-b', releaseSha: 'release-b',
});
const recreated = snapshot({ apiContainer: 'api-b' });
export const expected = {
  'first-activation': { current: snapshot({ databaseSentinel: 'not-created' }), previous: null, dlvIds: ['DLV-R6-01'] },
  'better-auth-activation': { current: snapshot(), previous: null, dlvIds: ['DLV-R6-01'] },
  'same-digest-reapply': {
    current: snapshot({ databaseSentinel: 'not-created' }), previous: snapshot({ databaseSentinel: 'not-created' }), dlvIds: ['DLV-R8-01'],
  },
  'better-auth-same-digest': { current: snapshot(), previous: preserved, dlvIds: ['DLV-R8-01','DLV-R8-13'] },
  'missing-executor': { current: snapshot(), previous: preserved, dlvIds: ['DLV-R8-06'] },
  'private-backup-socket-restart': {
    current: snapshot({ dbContainer: 'db-b', apiContainer: 'api-b' }),
    previous: preserved, dlvIds: ['DLV-R8-08'],
  },
  'console-unconfigured': { current: snapshot(), previous: preserved, dlvIds: ['DLV-R8-07'] },
  'compatible-update': { current: upgraded, previous: preserved, dlvIds: ['DLV-R8-04','DLV-R8-12'] },
  'better-auth-compatible-update': { current: upgraded, previous: preserved, dlvIds: ['DLV-R8-04','DLV-R8-13'] },
  'failed-candidate-rollback': { current: recreated, previous: preserved, dlvIds: ['DLV-R8-14'] },
  'better-auth-rollback': { current: recreated, previous: preserved, dlvIds: ['DLV-R8-14'] },
  'interrupted-recovery': { current: recreated, previous: preserved, dlvIds: ['DLV-R8-15'] },
  'backup-interruption-recovery': { current: recreated, previous: preserved, dlvIds: ['DLV-REC-04'] },
  'required-off-vm-backup-failure': { current: recreated, previous: preserved, dlvIds: ['DLV-R8-11'] },
};
export function bound(checkpoint, example = expected[checkpoint]) {
  return structuredClone({
    checkpoint, expectedImageId: example.current.apiImage,
    current: example.current, previous: example.previous,
  });
}
export function counterexamples() {
  const cases = [];
  const add = (checkpoint, label, alter) => {
    const input = bound(checkpoint);
    alter(input);
    cases.push({ checkpoint, label, input });
  };
  for (const checkpoint of Object.keys(expected)) {
    add(checkpoint, 'wrong-image', x => { x.expectedImageId = 'unbound-image'; });
    add(checkpoint, 'unhealthy', x => { x.current.apiHealth = 'unhealthy'; });
    add(checkpoint, 'writer-count', x => { x.current.apiWriterCount = 2; });
    add(checkpoint, 'sentinel', x => { x.current.databaseSentinel = 'tampered'; });
    add(checkpoint, 'missing-volume', x => { delete x.current.volumes.history.mountpoint; });
    if (expected[checkpoint].previous === null) {
      add(checkpoint, 'unexpected-prior', x => { x.previous = snapshot(); });
    } else {
      add(checkpoint, 'missing-prior', x => { x.previous = null; });
      add(checkpoint, 'changed-database', x => { x.current.dbImage = 'new-db-image'; });
      add(checkpoint, 'replaced-volume', x => { x.current.volumes.postgres.createdAt = 'replacement'; });
    }
  }
  for (const checkpoint of ['same-digest-reapply','better-auth-same-digest','missing-executor','console-unconfigured']) {
    add(checkpoint, 'writer-replaced', x => { x.current.apiContainer = 'api-b'; });
    add(checkpoint, 'release-changed', x => { x.current.releaseSha = 'release-b'; });
  }
  for (const checkpoint of ['compatible-update','better-auth-compatible-update']) {
    add(checkpoint, 'not-replaced', x => { x.current.apiContainer = x.previous.apiContainer; });
    add(checkpoint, 'same-image', x => {
      x.current.apiImage = x.previous.apiImage;
      x.expectedImageId = x.current.apiImage;
    });
    add(checkpoint, 'quadlet-not-updated', x => { x.current.quadletSha = x.previous.quadletSha; });
    add(checkpoint, 'release-not-updated', x => { x.current.releaseSha = x.previous.releaseSha; });
  }
  for (const checkpoint of ['failed-candidate-rollback','better-auth-rollback']) {
    add(checkpoint, 'writer-not-recreated', x => { x.current.apiContainer = x.previous.apiContainer; });
    add(checkpoint, 'wrong-restored-image', x => { x.current.apiImage = 'image-c'; x.expectedImageId = 'image-c'; });
    add(checkpoint, 'wrong-release', x => { x.current.releaseSha = 'release-c'; });
  }
  add('private-backup-socket-restart', 'db-not-recreated', x => { x.current.dbContainer = x.previous.dbContainer; });
  add('private-backup-socket-restart', 'writer-not-recreated', x => { x.current.apiContainer = x.previous.apiContainer; });
  for (const checkpoint of ['interrupted-recovery','backup-interruption-recovery','required-off-vm-backup-failure']) {
    add(checkpoint, 'wrong-prior-image', x => { x.current.apiImage = 'image-c'; x.expectedImageId = 'image-c'; });
    add(checkpoint, 'changed-quadlet', x => { x.current.quadletSha = 'quadlet-c'; });
  }
  add('compatible-update', 'unknown-checkpoint', x => { x.checkpoint = 'undocumented-transition'; });
  add('compatible-update', 'malformed-previous', x => { x.previous.volumes.postgres.createdAt = null; });
  add('compatible-update', 'missing-candidate', x => { x.expectedImageId = ''; });
  return cases;
}
