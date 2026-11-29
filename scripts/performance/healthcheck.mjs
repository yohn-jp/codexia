// Run inside the existing, already healthy disposable API container.
// Compare fresh Node processes; exclude Podman exec and timer scheduling.
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const endpoint = 'http://127.0.0.1:3000/health/ready';
const probes = {
  fetch: `fetch(${JSON.stringify(endpoint)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`,
  http: `const http = require('node:http'); const deadline = setTimeout(() => process.exit(1), 3000); const req = http.get(${JSON.stringify(endpoint)}, res => { clearTimeout(deadline); process.exit(res.statusCode >= 200 && res.statusCode < 300 ? 0 : 1); }); req.on('error', () => process.exit(1));`,
};
const samples = [];
for (let pair = 0; pair < 6; pair++) {
  for (const probe of pair % 2 === 0 ? ['fetch', 'http'] : ['http', 'fetch']) {
    const start = performance.now();
    const result = spawnSync(process.execPath, ['-e', probes[probe]], {
      timeout: 5000, stdio: 'ignore',
    });
    const sample = { pair, probe, durationMs: Math.round(performance.now() - start), exitCode: result.status, timedOut: result.error?.code === 'ETIMEDOUT' };
    samples.push(sample);
    console.log(JSON.stringify(sample));
    if (result.status !== 0) throw new Error('Healthcheck comparison failed; no successful timing attributed');
  }
}
for (const probe of Object.keys(probes)) {
  const times = samples.filter(sample => sample.probe === probe).map(sample => sample.durationMs).sort((a, b) => a - b);
  console.log(JSON.stringify({ probe, count: times.length, minMs: times[0], medianMs: (times[2] + times[3]) / 2, maxMs: times.at(-1) }));
}
