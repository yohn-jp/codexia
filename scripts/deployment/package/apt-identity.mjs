import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// APTの機械可読なパッケージ識別情報。規範的な設計はAPT-DISTRIBUTION.sdocが所有する。
export const APT_IDENTITY = Object.freeze({
  name: 'codexia-bootstrap',
  architecture: 'amd64',
  suite: 'resolute',
  component: 'main',
  repositoryPrefix: 'codexia',
});

// Release/CIのシェル入口も同じ値を消費する。
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { name, architecture, suite, component, repositoryPrefix } = APT_IDENTITY;
  process.stdout.write(`${name} ${architecture} ${suite} ${component} ${repositoryPrefix}\n`);
}
