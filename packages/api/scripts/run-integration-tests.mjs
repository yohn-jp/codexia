import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';

const localAuthFixtureHosts = ['codexia-mcp-fixture.test', 'localhost', '127.0.0.1'];

function appendNoProxyHosts(value) {
  return [
    ...new Set([
      ...(value ?? '')
        .split(',')
        .map(host => host.trim())
        .filter(Boolean),
      ...localAuthFixtureHosts,
    ]),
  ].join(',');
}

const environment = {
  ...process.env,
  NO_PROXY: appendNoProxyHosts(process.env.NO_PROXY),
  // Node は no_proxy を NO_PROXY より優先するため、未設定時は NO_PROXY の指定を引き継ぐ。
  no_proxy: appendNoProxyHosts(process.env.no_proxy || process.env.NO_PROXY),
};
const testArguments = process.argv.slice(2);
const testOptions = testArguments.filter(argument => argument.startsWith('-') && argument !== '--test');
const requestedTestFiles = testArguments.filter(argument => !argument.startsWith('-'));
if (requestedTestFiles.length === 0) throw new Error('統合テストのファイルを引数で指定してください。');
const testFiles = requestedTestFiles.map(path => resolve(process.cwd(), path));
const child = spawn(
  process.execPath,
  ['--use-env-proxy', '--import', 'tsx', '--test', '--test-concurrency=1', ...testOptions, ...testFiles],
  { env: environment, stdio: 'inherit' },
);
const [code, signal] = await once(child, 'exit');
process.exitCode = code ?? (signal ? 1 : 0);
