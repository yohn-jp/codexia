// Linux SwiftUI preview of Codexia screens (#2553). Tether is an external tool: it is fetched into a
// work directory outside the repository and only run as a command. It is not a product dependency.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { capture } from './capture.mjs';
import pins from './pins.json' with { type: 'json' };

const repository = resolve(import.meta.dirname, '../../..');
const home = resolve(process.env.CODEXIA_IOS_PREVIEW_HOME || join(homedir(), '.cache/codexia-ios-preview'));
const adapter = resolve(process.env.CODEXIA_PREVIEW_ADAPTER || join(import.meta.dirname, 'adapter'));
const tether = join(home, 'tether');
const tool = join(tether, 'Tools/tether-preview/swiftui');
const swiftHome = join(home, `swift-${pins.swift.version}`);
const environment = {
  ...process.env,
  PATH: `${join(swiftHome, 'usr/bin')}:${process.env.PATH}`,
  TETHER_SWIFT_HOME: swiftHome,
  TETHER_SWIFTUI_CACHE: join(home, 'cache'),
};

const usage = `Usage: pnpm ios:preview <command>
  setup                          Fetch the pinned Tether and Swift toolchain
  build [--ref <commit>]         Compile the current sources, or those of a commit
  serve [--ref <commit>]         Build, then serve the app on 127.0.0.1 (--port, default 3211)
  capture [--ref <commit>]       Build, drive the app and save verified screenshots (--out <dir>)
  compare --ref <commit>         Capture the commit and the current sources under the same conditions`;

const output = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', env: environment }).trim();
const run = (command, args, cwd) => execFileSync(command, args, { cwd, stdio: 'inherit', env: environment });
const git = (cwd, ...args) => output('git', args, cwd);

function checkoutRevision(directory, expected) {
  const actual = git(directory, 'rev-parse', 'HEAD');
  if (actual !== expected) throw new Error(`${directory} is at ${actual}, expected ${expected}. Delete it and run setup.`);
  if (git(directory, 'status', '--porcelain', '--untracked-files=no'))
    throw new Error(`${directory} was modified. Delete it and run setup.`);
}

/** The pins must equal what Tether's own build script fetches. */
async function verifyTether() {
  checkoutRevision(tether, pins.tether.revision);
  const script = await readFile(join(tool, 'build.py'), 'utf8');
  const constant = name => script.match(new RegExp(`^${name} = "(.*)"$`, 'm'))?.[1];
  for (const [name, expected] of [
    ['SWIFT_VERSION', pins.swift.version],
    ['SDK_SHA256', pins.swift.wasmSdkSha256],
    ['RUNTIME_URL', pins.swiftuiWeb.url],
    ['RUNTIME_COMMIT', pins.swiftuiWeb.revision],
  ]) {
    if (constant(name) !== expected) throw new Error(`Tether's ${name} is ${constant(name)}, expected ${expected}.`);
  }
}

async function setup() {
  await mkdir(home, { recursive: true });
  const present = await readdir(join(tether, '.git')).catch(() => null);
  if (!present) {
    run('git', ['init', '--quiet', tether]);
    run('git', ['fetch', '--quiet', '--depth', '1', pins.tether.url, pins.tether.revision], tether);
    run('git', ['checkout', '--quiet', '--detach', pins.tether.revision], tether);
  }
  await verifyTether();
  run('bash', [join(tool, 'setup-linux.sh')]);
}

/** Every file below a directory, or none if it is missing. */
async function filesIn(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
}

/**
 * Put the sources that the adapter names into one module folder. Codexia sources are unchanged
 * except for the imports of modules that become part of that module, and the declared replacements.
 */
async function stage(ref) {
  const manifest = await readFile(join(adapter, 'preview-sources.json'), 'utf8').catch(() => {
    throw new Error(`No preview adapter in ${adapter}. Set CODEXIA_PREVIEW_ADAPTER to its directory.`);
  });
  const { include, exclude, generated, stripImports, replace } = JSON.parse(manifest);
  const sha = git(repository, 'rev-parse', '--verify', `${ref ?? 'HEAD'}^{commit}`);
  // The generated client and its runtime come from the current tree, so they must match the ref.
  const inputs = ['packages/http-contract', 'ios/CodexiaTransport/Package.resolved', 'ios/CodexiaTransport/openapi-generator-config.yaml'];
  if (ref && git(repository, 'diff', '--name-only', sha, '--', ...inputs))
    throw new Error(`The API contract differs from ${ref}. Capture that commit from its own checkout.`);
  // A stable path for each side keeps SwiftPM's incremental build.
  const key = createHash('sha256')
    .update(`${repository}\n${ref ? 'ref' : 'worktree'}`)
    .digest('hex')
    .slice(0, 16);
  const directory = join(home, 'stage', key, 'App');
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });

  const listing = ref ? ['ls-tree', '-r', '--name-only', sha] : ['ls-files', '--cached', '--others', '--exclude-standard'];
  const tracked = git(repository, ...listing, '--', ...include).split('\n');
  const copied = (await Promise.all(generated.map(path => filesIn(join(repository, path))))).flat().map(file => relative(repository, file));
  const adapted = (await filesIn(adapter)).map(file => `_adapter/${relative(adapter, file)}`);
  const imports = new RegExp(
    `^[ \\t]*(@\\w+(\\([^)]*\\))?[ \\t]+)*((public|internal|private|package)[ \\t]+)?import[ \\t]+((struct|class|enum|protocol)[ \\t]+)?(${stripImports.join('|')})(\\.\\w+)?[ \\t]*$`,
    'gm',
  );
  const digest = createHash('sha256');
  let count = 0;
  for (const file of [...tracked, ...copied, ...adapted].sort()) {
    if (!file.endsWith('.swift') || exclude.includes(file)) continue;
    let data;
    if (file.startsWith('_adapter/')) data = await readFile(join(adapter, file.slice('_adapter/'.length)), 'utf8');
    else if (ref && !copied.includes(file))
      data = execFileSync('git', ['show', `${sha}:${file}`], { cwd: repository, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    else data = await readFile(join(repository, file), 'utf8').catch(() => null);
    if (data === null) continue;
    data = data.replace(imports, '');
    for (const [from, to] of Object.entries(replace)) data = data.replaceAll(from, to);
    digest.update(`${file}\0`).update(data);
    // One module allows each file name once.
    await writeFile(join(directory, file.replaceAll('/', '_')), data);
    count += 1;
  }
  if (count === adapted.length) throw new Error('The adapter includes no Codexia source file.');
  const dirty = !ref && git(repository, 'status', '--porcelain', '--', ...include, adapter) !== '';
  return { directory, source: { sha, dirty, stagedSha256: digest.digest('hex') } };
}

async function build(ref) {
  await verifyTether();
  const started = Date.now();
  run('bash', [join(repository, 'scripts/ios/generate-api.sh')]);
  const { directory, source } = await stage(ref);
  const log = execFileSync('python3', [join(tool, 'build.py'), 'build', directory, '--name', 'Codexia'], {
    env: environment,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const buildId = log.trim().split('\n').at(-1);
  const seconds = (Date.now() - started) / 1000;
  checkoutRevision(join(home, 'cache', pins.swiftuiWeb.revision), pins.swiftuiWeb.revision);
  const record = { source, pins, swift: output('swift', ['--version']).split('\n')[0], buildId, buildSeconds: seconds };
  await writeFile(join(dirname(directory), 'build.json'), `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Build ${buildId} of ${source.sha}${source.dirty ? ' (modified)' : ''} in ${seconds.toFixed(1)} s`);
  return record;
}

/** Serve one build and wait for the server's own ready line. */
async function serve(record, port) {
  const server = spawn('python3', [join(tool, 'build.py'), 'serve', record.buildId, '--port', String(port)], {
    env: environment,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const ready = new Promise((done, fail) => {
    server.stdout.setEncoding('utf8').on('data', text => {
      const found = text.match(/ready on port (\d+)/);
      if (found) done(`http://127.0.0.1:${found[1]}/simulator`);
    });
    server.once('exit', code => fail(new Error(`The preview server exited with ${code}.`)));
  });
  return { url: await ready, server };
}

async function captureBuild(ref, directory) {
  const record = await build(ref);
  const { url, server } = await serve(record, 0);
  try {
    return await capture({ url, record, directory });
  } finally {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { ref: { type: 'string' }, out: { type: 'string' }, port: { type: 'string', default: '3211' } },
  });
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const out = resolve(values.out ?? join(home, 'captures', stamp));
  if (!relative(repository, out).startsWith('..')) throw new Error('Captures must be written outside the repository.');

  switch (positionals[0]) {
    case 'setup':
      return setup();
    case 'build':
      return build(values.ref);
    case 'serve': {
      const { url, server } = await serve(await build(values.ref), Number(values.port));
      console.log(url);
      return once(server, 'exit');
    }
    case 'capture':
      return captureBuild(values.ref, out);
    case 'compare': {
      if (!values.ref) throw new Error('compare needs --ref <commit>.');
      const before = await captureBuild(values.ref, join(out, 'before'));
      const after = await captureBuild(undefined, join(out, 'after'));
      const shots = after.captures.map(shot => ({
        name: shot.name,
        identical: before.captures.find(other => other.name === shot.name)?.sha256 === shot.sha256,
      }));
      await writeFile(join(out, 'comparison.json'), `${JSON.stringify({ before: before.source, after: after.source, shots }, null, 2)}\n`);
      return console.log(out);
    }
    default:
      console.error(usage);
      process.exitCode = 2;
  }
}

await main();
