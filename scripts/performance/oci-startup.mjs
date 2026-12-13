import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function observeOciStartup(input) {
  const match = /^("[^"]+")\|("[^"]+")\|([\s\S]+)$/u.exec(input.trim());
  if (!match) return { status: 'NOT_CHECKED', attempts: [] };
  const created = Date.parse(JSON.parse(match[1]));
  const started = Date.parse(JSON.parse(match[2]));
  if (!Number.isFinite(created) || !Number.isFinite(started) || started < created) return { status: 'NOT_CHECKED', attempts: [] };
  const logs = JSON.parse(match[3]);
  const attempts = [];
  if (Array.isArray(logs)) {
    for (const entry of logs.slice(0, 20)) {
      const start = Date.parse(entry.Start);
      const end = Date.parse(entry.End);
      if (Number.isFinite(start) && Number.isFinite(end) && start >= started && end >= start && Number.isSafeInteger(entry.ExitCode)) {
        attempts.push({ sinceContainerStartMs: start - started, durationMs: end - start, exitCode: entry.ExitCode });
      }
    }
  }
  attempts.sort((a, b) => a.sinceContainerStartMs - b.sinceContainerStartMs);
  return {
    status: attempts.length ? 'OBSERVED' : 'NOT_CHECKED',
    ociCreateToStartMs: started - created,
    attempts,
    coverage: 'retained-health-history-only',
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [checkpoint, containerId] = process.argv.slice(2);
  if (!/^[a-z0-9-]+$/u.test(checkpoint) || !/^(?:sha256:)?[a-f0-9]{64}$/u.test(containerId)) throw new Error('Invalid runtime identity');
  let observation;
  try {
    observation = observeOciStartup(readFileSync(0, 'utf8'));
  } catch {
    observation = { status: 'NOT_CHECKED', attempts: [] };
  }
  console.log(JSON.stringify({ checkpoint, containerId, ...observation }));
}
