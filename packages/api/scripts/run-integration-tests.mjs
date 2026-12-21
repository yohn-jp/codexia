import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const localAuthFixtureHosts = ['codexia-mcp-fixture.test', 'localhost', '127.0.0.1'];

function appendNoProxyHosts(value) {
  return [...new Set([...(value ?? '').split(',').map(host => host.trim()).filter(Boolean), ...localAuthFixtureHosts])].join(',');
}

const environment = {
  ...process.env,
  NO_PROXY: appendNoProxyHosts(process.env.NO_PROXY),
  no_proxy: appendNoProxyHosts(process.env.no_proxy),
};
const testFiles = [
  '../test/better-auth.integration.test.ts',
  '../test/passkey-bootstrap.acceptance.test.ts',
  '../test/persistence-author-api.integration.test.ts',
  '../test/persistence-route-admission.integration.test.ts',
  '../test/backup-console.integration.test.ts',
].map(path => fileURLToPath(new URL(path, import.meta.url)));
const child = spawn(
  process.execPath,
  ['--use-env-proxy', '--import', 'tsx', '--test', '--test-concurrency=1', ...process.argv.slice(2), ...testFiles],
  { env: environment, stdio: 'inherit' },
);
const [code, signal] = await once(child, 'exit');
process.exitCode = code ?? (signal ? 1 : 0);
