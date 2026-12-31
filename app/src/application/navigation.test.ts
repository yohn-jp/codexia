import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applicationPath,
  driveSyncPath,
  helpPath,
  helpReturnPath,
  parseApplicationLocation,
  parseDesktopView,
  readUiModePreference,
  rememberUiMode,
} from './navigation.js';

test('Desktop application paths retain exact resource identity and reject the retired route', () => {
  const resource = { projectId: 'owner/work one', volumeId: 'volume-1', chapterId: 'chapter-2', sceneId: 'scene/3' };
  const path = applicationPath('desktop', resource, 'theme=dark');
  assert.equal(path, '/desktop/projects/owner%2Fwork%20one/scenes/scene%2F3?theme=dark&volume=volume-1&chapter=chapter-2');
  assert.deepEqual(parseApplicationLocation(path), { mode: 'desktop', resource });
  assert.deepEqual(parseApplicationLocation('/desktop'), { mode: 'desktop', resource: null });
  assert.equal(parseApplicationLocation('/mobile/projects/p/scenes/s'), null);
});

test('retired Mobile preference cannot select an authoring route', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
  values.set('scriptorium:ui-mode', 'mobile');
  assert.equal(readUiModePreference(storage), null);
  assert.equal(rememberUiMode('desktop', storage), true);
  assert.equal(readUiModePreference(storage), 'desktop');
});

test('desktop views separate the library, a work, the guide and unknown addresses', () => {
  assert.deepEqual(parseDesktopView('/desktop/'), { view: 'library' });
  assert.deepEqual(parseDesktopView('/desktop/library'), { view: 'library' });
  assert.deepEqual(parseDesktopView('/desktop/projects/p/scenes/s'), { view: 'work' });
  assert.deepEqual(parseDesktopView('/desktop/help/'), { view: 'help', article: null });
  assert.deepEqual(parseDesktopView('/desktop/help/writing'), { view: 'help', article: 'writing' });
  assert.deepEqual(parseDesktopView('/desktop/nothing'), { view: 'unknown' });
  assert.deepEqual(parseDesktopView('/desktop/help/writing/more'), { view: 'unknown' });
  assert.deepEqual(parseDesktopView('/desktop/projects/p'), { view: 'work' });
  assert.deepEqual(parseDesktopView('/desktop/?project=p&scene=s'), { view: 'work' });
  assert.deepEqual(parseDesktopView('/desktop/writing?project=p'), { view: 'work' });
  for (const path of ['/desktop/projects/p/unknown', '/desktop/projects/p/scenes/s/unknown', '/desktop/nothing?project=p']) {
    assert.deepEqual(parseDesktopView(path), { view: 'unknown' }, path);
  }
  assert.deepEqual(parseDesktopView('/desktop/help/unknown?project=p'), { view: 'help', article: 'unknown' });
  const context = { projectId: 'work one', sceneId: 'scene/1' };
  const contextualGuide = helpPath('writing', context);
  assert.deepEqual(parseDesktopView(contextualGuide), { view: 'help', article: 'writing' });
  assert.equal(helpReturnPath(contextualGuide), applicationPath('desktop', context));
  assert.equal(helpReturnPath('/desktop/help/writing?return=https://example.test'), null);
});

test('the Drive sync screen is addressed per work and keeps the originating document', () => {
  assert.deepEqual(parseDesktopView(driveSyncPath('work one', 'doc/1')), {
    view: 'drive-sync',
    projectId: 'work one',
    documentId: 'doc/1',
  });
  assert.deepEqual(parseDesktopView(driveSyncPath('work')), { view: 'drive-sync', projectId: 'work', documentId: null });
  assert.deepEqual(parseDesktopView('/desktop/projects/work/drive-sync/extra'), { view: 'unknown' });
});
