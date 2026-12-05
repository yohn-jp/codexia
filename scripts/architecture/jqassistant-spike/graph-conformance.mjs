import { readFile, readdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve, join, dirname, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';

// Only typed StrictDoc fields, official LikeC4 metadata and parsed source AST
// are authoritative. Human STATEMENT text is never interpreted as a rule.
const OPERATORS = new Set(['FORBID_DIRECT', 'REQUIRE_EDGE']);
const RELATIONS = new Set(['TS_STATIC_IMPORT']);
const REFERENCE = /^likec4:([a-zA-Z][a-zA-Z0-9_.-]*)$/u;

function requireValid(ok, reason) {
  if (!ok) throw new Error('BLOCKED: ' + reason);
}

function collectNodes(value, all = [], seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return all;
  seen.add(value);
  if (typeof value._NODE_TYPE === 'string') all.push(value);
  for (const part of Object.values(value)) collectNodes(part, all, seen);
  return all;
}

export function projectNormativeGraph(strictdoc, likec4) {
  requireValid(Array.isArray(strictdoc?.DOCUMENTS), 'missing official StrictDoc DOCUMENTS export');
  requireValid(likec4?.elements && !Array.isArray(likec4.elements), 'missing LikeC4 elements export');

  const nodes = collectNodes(strictdoc);
  const uids = new Set(nodes.filter(n => typeof n.UID === 'string').map(n => n.UID));
  const constraints = nodes.filter(n => n._NODE_TYPE === 'ARCH_CONSTRAINT');
  requireValid(constraints.length > 0, 'no ARCH_CONSTRAINT nodes in official StrictDoc JSON export');
  const unique = new Set();
  const active = [];
  const inactive = [];

  for (const n of constraints) {
    requireValid(typeof n.UID === 'string' && /^ARCH-[A-Z]+-[0-9]{3}$/u.test(n.UID),
      'invalid ARCH_CONSTRAINT UID: ' + String(n.UID));
    requireValid(!unique.has(n.UID), 'duplicate constraint UID ' + n.UID);
    unique.add(n.UID);
    requireValid(['ACCEPTED', 'PROPOSED', 'RETIRED'].includes(n.DECISION_STATUS),
      n.UID + ' has invalid DECISION_STATUS');
    requireValid(['CURRENT', 'FUTURE_TARGET', 'RETIRED'].includes(n.APPLICABILITY),
      n.UID + ' has invalid APPLICABILITY');
    requireValid(typeof n.OWNER_UID === 'string' && uids.has(n.OWNER_UID),
      n.UID + ' has unknown design owner ' + String(n.OWNER_UID));
    requireValid(OPERATORS.has(n.PREDICATE), n.UID + ' has unsupported predicate');
    requireValid(RELATIONS.has(n.RELATION), n.UID + ' has unsupported relation');
    requireValid(n.SCOPE === 'PRODUCTION', n.UID + ' unsupported scope');
    const from = REFERENCE.exec(n.SUBJECT ?? '')?.[1];
    const to = REFERENCE.exec(n.OBJECT ?? '')?.[1];
    requireValid(from && to && from !== to, n.UID + ' must reference distinct LikeC4 element IDs');
    requireValid(likec4.elements[from] && likec4.elements[to], n.UID + ' refers to missing LikeC4 element');
    const entry = {
      uid: n.UID,
      ownerUid: n.OWNER_UID,
      predicate: n.PREDICATE,
      relation: n.RELATION,
      scope: n.SCOPE,
      subject: from,
      object: to,
      source: 'strictdoc:' + n.UID,
    };
    if (n.DECISION_STATUS === 'ACCEPTED' && n.APPLICABILITY === 'CURRENT') {
      active.push(entry);
    } else {
      inactive.push({ ...entry, status: 'NOT_APPLICABLE' });
    }
  }

  requireValid(active.length > 0, 'no accepted current structural constraints');
  active.sort((a, b) => a.uid.localeCompare(b.uid));
  const referenced = new Set(active.flatMap(c => [c.subject, c.object]));
  const owners = {};
  for (const id of referenced) {
    const packageRoot = likec4.elements[id]?.metadata?.sourceWorkspace;
    requireValid(typeof packageRoot === 'string' &&
      /^(?:app|packages\/[a-z0-9-]+|modules\/\*)$/u.test(packageRoot),
      'LikeC4 ' + id + ' has no valid sourceWorkspace binding');
    owners[id] = packageRoot;
  }

  const graphNodes = [
    ...active.map(c => ({ id: c.source, type: 'ARCH_CONSTRAINT', ownerUid: c.ownerUid })),
    ...[...referenced].sort().map(id => ({
      id: 'likec4:' + id, type: 'ARCH_ELEMENT', sourceWorkspace: owners[id],
    })),
  ];
  const graphEdges = active.flatMap(c => [
    { from: c.source, to: 'likec4:' + c.subject, type: 'SUBJECT' },
    { from: c.source, to: 'likec4:' + c.object, type: 'OBJECT' },
  ]);

  return {
    nodes: graphNodes,
    edges: graphEdges,
    constraints: active,
    inactive,
    workspaceBindings: owners,
    totalConstraints: constraints.length,
  };
}

async function knownWorkspaceNames(root) {
  const names = new Set();
  for (const location of ['app', 'packages', 'modules']) {
    const paths = location === 'app' ? ['app'] :
      (await readdir(join(root, location), { withFileTypes: true }))
        .filter(e => e.isDirectory()).map(e => location + '/' + e.name);
    for (const dir of paths) {
      try {
        const manifest = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8'));
        if (typeof manifest.name === 'string') names.add(manifest.name);
      } catch {
        // Not all directories are workspace packages. The selected bindings
        // are validated more strictly by enumeratePackages.
      }
    }
  }
  return names;
}

async function enumeratePackages(root, workspaceBindings) {
  const packages = [];
  const assignedRoots = new Set();
  for (const [id, pattern] of Object.entries(workspaceBindings).sort(([a], [b]) => a.localeCompare(b))) {
    const paths = pattern.endsWith('/*')
      ? (await readdir(join(root, pattern.slice(0, -2)), { withFileTypes: true }))
        .filter(e => e.isDirectory()).map(e => pattern.slice(0, -1) + e.name).sort()
      : [pattern];
    requireValid(paths.length > 0, 'no workspace directories matched ' + id + ':' + pattern);
    let matches = 0;
    for (const dir of paths) {
      let manifest;
      try {
        manifest = JSON.parse(await readFile(join(root, dir, 'package.json'), 'utf8'));
      } catch {
        if (pattern.endsWith('/*')) continue;
        throw new Error('BLOCKED: missing or invalid workspace manifest ' + dir);
      }
      requireValid(typeof manifest.name === 'string' && manifest.name.startsWith('@codexia/'),
        'non-Codexia workspace manifest ' + dir);
      requireValid(!assignedRoots.has(dir), 'ambiguous LikeC4 source ownership: ' + dir);
      assignedRoots.add(dir);
      packages.push({ id, name: manifest.name, root: dir });
      matches++;
    }
    requireValid(matches > 0, 'zero valid workspaces for ' + id);
  }
  const names = new Set();
  for (const p of packages) {
    requireValid(!names.has(p.name), 'duplicate workspace package name ' + p.name);
    names.add(p.name);
  }
  return packages;
}

function ownerForPath(path, packages) {
  return packages.find(p => path === p.root || path.startsWith(p.root + '/'));
}

async function walkSource(root, packageRoot) {
  const base = join(root, packageRoot, 'src');
  let folders;
  try { folders = await readdir(base, { withFileTypes: true }); }
  catch { throw new Error('BLOCKED: no source directory ' + packageRoot + '/src'); }
  const queue = [{ dir: base, entries: folders }];
  const result = [];
  while (queue.length) {
    const { dir, entries } = queue.pop();
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.reports') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'test' || entry.name === 'tests') continue;
        queue.push({ dir: full, entries: await readdir(full, { withFileTypes: true }) });
      } else if (entry.isFile() && /\.tsx?$/u.test(entry.name) &&
        !/(\.test|\.spec|\.d)\.tsx?$/u.test(entry.name)) {
        result.push(full);
      }
    }
  }
  return result.sort();
}

function importedModules(ast) {
  const imports = [];
  for (const node of ast.program.body) {
    if ((node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
         node.type === 'ExportAllDeclaration') && typeof node.source?.value === 'string') {
      imports.push({ specifier: node.source.value, line: node.loc?.start.line ?? 0 });
    } else if (node.type === 'TSImportEqualsDeclaration' &&
      node.moduleReference?.type === 'TSExternalModuleReference' &&
      typeof node.moduleReference.expression?.value === 'string') {
      imports.push({ specifier: node.moduleReference.expression.value, line: node.loc?.start.line ?? 0 });
    }
  }
  return imports;
}

export async function observeCode(root, normative) {
  const packages = await enumeratePackages(root, normative.workspaceBindings);
  const files = (await Promise.all(packages.map(async p =>
    (await walkSource(root, p.root)).map(file => ({ file, source: p })) ))).flat();
  requireValid(files.length > 0, 'zero production TypeScript source files');
  const edges = [];
  const unresolved = [];
  const counts = {};
  const packageByName = new Map(packages.map(p => [p.name, p]));
  const knownNames = await knownWorkspaceNames(root);
  let unmodeledKnownImports = 0;
  for (const { file, source } of files) {
    const text = await readFile(file, 'utf8');
    const location = relative(root, file).split(sep).join('/');
    let ast;
    try {
      ast = parse(text, { sourceType: 'unambiguous', plugins: file.endsWith('.tsx') ? ['typescript', 'jsx'] : ['typescript'],
        sourceFilename: location, errorRecovery: false });
    } catch (error) {
      throw new Error('BLOCKED: AST parse failed ' + location + ': ' + String(error.message), { cause: error });
    }
    counts[source.id] = (counts[source.id] ?? 0) + 1;
    for (const imp of importedModules(ast)) {
      const specifier = imp.specifier;
      let target;
      if (specifier.startsWith('@codexia/')) {
        const name = [...packageByName.keys()].sort((a, b) => b.length - a.length)
          .find(n => specifier === n || specifier.startsWith(n + '/'));
        target = name ? packageByName.get(name) : undefined;
        if (!target) {
          const known = [...knownNames].some(n => specifier === n || specifier.startsWith(n + '/'));
          if (known) unmodeledKnownImports++;
          else unresolved.push({ file: location, specifier, reason: 'unknown Codexia workspace import' });
        }
      } else if (specifier.startsWith('.')) {
        const targetPath = relative(root, resolve(dirname(file), specifier)).split(sep).join('/');
        target = ownerForPath(targetPath, packages);
      }
      if (target && source.id !== target.id) {
        edges.push({
          from: 'likec4:' + source.id,
          to: 'likec4:' + target.id,
          type: 'TS_STATIC_IMPORT',
          sourceFile: location,
          line: imp.line,
          specifier,
        });
      }
    }
  }
  requireValid(unresolved.length === 0, 'unresolved Codexia imports: ' + JSON.stringify(unresolved.slice(0, 6)));
  for (const id of Object.keys(normative.workspaceBindings)) {
    requireValid((counts[id] ?? 0) > 0, 'no scanned production source in ' + id);
  }
  edges.sort((a, b) =>
    a.from.localeCompare(b.from) || a.to.localeCompare(b.to) ||
    a.sourceFile.localeCompare(b.sourceFile) || a.line - b.line || a.specifier.localeCompare(b.specifier));

  return {
    nodes: files.map(({ file, source }) => ({
      id: 'source:' + relative(root, file).split(sep).join('/'),
      type: 'SOURCE_FILE',
      implements: 'likec4:' + source.id,
    })),
    edges,
    coverage: { sourceFiles: files.length, perElement: counts, unresolvedImports: 0, unmodeledKnownImports, parser: '@babel/parser', relation: 'TS_STATIC_IMPORT' },
  };
}

export function evaluateGraph(normative, observed) {
  requireValid(observed?.coverage?.unresolvedImports === 0, 'unresolved source observation');
  const results = [];
  for (const rule of normative.constraints) {
    const matches = observed.edges.filter(e =>
      e.type === rule.relation &&
      e.from === 'likec4:' + rule.subject &&
      e.to === 'likec4:' + rule.object);
    const status = rule.predicate === 'FORBID_DIRECT'
      ? (matches.length ? 'DEVIATION' : 'CONFORMANT')
      : (matches.length ? 'CONFORMANT' : 'MISSING');
    results.push({
      uid: rule.uid,
      ownerUid: rule.ownerUid,
      predicate: rule.predicate,
      subject: rule.subject,
      object: rule.object,
      status,
      observedEdges: matches.length,
      evidence: matches.slice(0, 12).map(e => ({ sourceFile: e.sourceFile, line: e.line, specifier: e.specifier })),
    });
  }
  return results;
}

export function summaryOf(results) {
  return {
    total: results.length,
    conformant: results.filter(x => x.status === 'CONFORMANT').length,
    deviation: results.filter(x => x.status === 'DEVIATION').length,
    missing: results.filter(x => x.status === 'MISSING').length,
  };
}

async function main(argv) {
  requireValid(argv.length === 8 && argv[0] === '--root' && argv[2] === '--strictdoc' &&
    argv[4] === '--likec4' && argv[6] === '--out',
    'usage: graph-conformance.mjs --root ROOT --strictdoc OFFICIAL_JSON --likec4 MODEL_JSON --out REPORT');
  const root = resolve(argv[1]);
  const [strictdoc, likec4] = await Promise.all([
    readFile(resolve(argv[3]), 'utf8').then(JSON.parse),
    readFile(resolve(argv[5]), 'utf8').then(JSON.parse),
  ]);
  const normative = projectNormativeGraph(strictdoc, likec4);
  const observed = await observeCode(root, normative);
  const results = evaluateGraph(normative, observed);
  const report = {
    sourceSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    normativeGraph: { nodes: normative.nodes, edges: normative.edges, count: normative.totalConstraints },
    observationGraph: { nodes: observed.nodes, edges: observed.edges, coverage: observed.coverage },
    results, summary: summaryOf(results),
  };
  await writeFile(resolve(argv[7]), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ sourceSha: report.sourceSha, coverage: observed.coverage,
    results, summary: report.summary }, null, 2));
  if (report.summary.deviation || report.summary.missing) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 2; });
}
