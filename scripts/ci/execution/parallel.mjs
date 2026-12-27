// Bounded execution with exclusive barriers. A rejected sibling never cancels the rest.
export async function runBounded(items, execute, { limit = 2, exclusive = () => false } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid concurrency limit');
  const results = new Array(items.length);
  async function settle(index) {
    try {
      results[index] = { status: 'fulfilled', value: await execute(items[index], index) };
    } catch (reason) {
      results[index] = { status: 'rejected', reason };
    }
  }
  let offset = 0;
  while (offset < items.length) {
    if (exclusive(items[offset])) {
      await settle(offset++);
      continue;
    }
    let end = offset;
    while (end < items.length && !exclusive(items[end])) end++;
    let cursor = offset;
    await Promise.all(
      Array.from({ length: Math.min(limit, end - offset) }, async () => {
        while (cursor < end) await settle(cursor++);
      }),
    );
    offset = end;
  }
  return results;
}

export async function runDependencyBuilds(targets, dependenciesOf, build, limit = 2) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid concurrency limit');
  const pending = new Map([...new Set(targets)].map(id => [id, dependenciesOf(id)]));
  const results = new Map();
  const running = new Map();
  async function execute(id) {
    try {
      await build(id);
      results.set(id, { status: 'passed' });
    } catch (error) {
      results.set(id, { status: 'failed', error: String(error) });
    }
  }
  while (pending.size || running.size) {
    const before = pending.size;
    for (const [id, dependencies] of pending) {
      if (running.size === limit) break;
      if (!dependencies.every(dep => results.has(dep))) continue;
      pending.delete(id);
      const failed = dependencies.filter(dep => results.get(dep).status !== 'passed');
      if (failed.length) {
        results.set(id, { status: 'blocked', error: `Failed prerequisites: ${failed.join(', ')}` });
      } else {
        running.set(
          id,
          execute(id).finally(() => running.delete(id)),
        );
      }
    }
    if (running.size) await Promise.race(running.values());
    else if (pending.size === before) throw new Error('Unresolved workspace build dependency');
  }
  return results;
}
