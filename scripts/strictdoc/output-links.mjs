import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

export function listStrictDocOutputFiles(root) {
  const result = [];
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name),
        stat = lstatSync(path);
      assert.ok(!stat.isSymbolicLink(), 'Symlink in StrictDoc output');
      if (stat.isDirectory()) walk(path);
      else {
        assert.ok(stat.isFile(), 'Non-regular StrictDoc output');
        result.push(relative(root, path).split(sep).join('/'));
      }
    }
  }
  walk(root);
  return result;
}

// StrictDoc emits anchor links to table/trace views that only exist in the document view.
export function rewriteStrictDocViewLinks(htmlRoot) {
  const paths = listStrictDocOutputFiles(htmlRoot).filter(name => /\.sdoc(?:-DEEP-TRACE|-TRACE|-TABLE)?\.html$/u.test(name));
  const anchors = new Map(
    paths.map(name => {
      const source = readFileSync(join(htmlRoot, name), 'utf8');
      return [resolve(htmlRoot, name), new Set([...source.matchAll(/\s+id="([^"]+)"/gu)].map(match => match[1]))];
    }),
  );
  for (const name of paths) {
    const file = join(htmlRoot, name);
    const source = readFileSync(file, 'utf8');
    const viewSuffix = /-(?:DEEP-TRACE|TRACE|TABLE)\.html$/u;
    const updated = source.replace(
      /\bhref="((?:\.\.?\/)*[^"#?:]*?\.sdoc-(?:DEEP-TRACE|TRACE|TABLE)\.html)?#([^"]+)"/gu,
      (link, reference, fragment) => {
        const view = reference ?? basename(file);
        if (!viewSuffix.test(view)) return link;
        const document = view.replace(viewSuffix, '.html');
        const decoded = decodeURIComponent(fragment);
        if (anchors.get(resolve(dirname(file), view))?.has(decoded) || !anchors.get(resolve(dirname(file), document))?.has(decoded))
          return link;
        return `href="${document}#${fragment}"`;
      },
    );
    writeFileSync(file, updated);
  }
  return paths;
}
