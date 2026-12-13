// Read-only manual Actions directory. Workflow YAML is the sole inventory authority.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const YAML = createRequire(new URL('../../packages/http-contract/package.json', import.meta.url))('yaml');
const workflows = fileURLToPath(new URL('../../.github/workflows/', import.meta.url));
const escapeHtml = value =>
  String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const base = 'https://github.com/yohn-jp/codexia/actions/workflows/';

export function manualWorkflows() {
  return readdirSync(workflows)
    .filter(name => /\.ya?ml$/u.test(name))
    .sort()
    .flatMap(file => {
      const source = YAML.parse(readFileSync(join(workflows, file), 'utf8'));
      const trigger = source?.on?.workflow_dispatch;
      if (trigger === undefined) return [];
      const inputs =
        trigger?.inputs && typeof trigger.inputs === 'object'
          ? Object.entries(trigger.inputs).map(([name, value]) => ({
              name,
              required: value?.required === true,
              description: value?.description || '',
              default: value?.default,
            }))
          : [];
      return [{ file, name: source.name || file, inputs }];
    });
}

function renderInput(input) {
  const required = input.required ? '（必須）' : '';
  const description = input.description ? ` — ${escapeHtml(input.description)}` : '';
  const defaultValue = input.default === undefined ? '' : `（初期値: ${escapeHtml(input.default)}）`;
  return `<li><code>${escapeHtml(input.name)}</code>${required}${description}${defaultValue}</li>`;
}

function renderWorkflow(item) {
  const url = `${base}${encodeURIComponent(item.file)}`;
  const fields = item.inputs.length
    ? `<details><summary>入力: ${item.inputs.length}件</summary><ul>${item.inputs.map(renderInput).join('')}</ul></details>`
    : '<span>追加入力なし</span>';
  return `<li class="cx-pages-card"><a class="cx-pages-action" href="${url}">${escapeHtml(item.name)}</a> <code class="cx-pages-code">${escapeHtml(item.file)}</code><div>${fields}</div></li>`;
}

export function generateManualActions(site) {
  const items = manualWorkflows();
  const categories = [
    ['ブートストラップ・配布', /bootstrap|apt-publish|production-preflight|production-bootstrap|deployment-config/u],
    ['バックエンド・配備', /backend|push-|ansible-|publish-oci/u],
    ['フロントエンド・公開', /frontend|product-site|cloud-development/u],
    ['検証 / 保守', /./u],
  ];
  const groups = categories
    .map(([title, pattern], index) => {
      const selected = items.filter(
        item => pattern.test(item.file) && !categories.slice(0, index).some(([, earlier]) => earlier.test(item.file)),
      );
      if (!selected.length) return '';
      return `<section><h2>${escapeHtml(title)}</h2><ul class="cx-pages-grid cx-pages-workflow-list">${selected.map(renderWorkflow).join('')}</ul></section>`;
    })
    .join('\n');
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>手動Actions | Codexia</title></head><body><main class="cx-pages-container cx-pages-main"><header class="cx-pages-hero"><h1>手動実行するGitHub Actions</h1><p>mainのWorkflow YAMLにworkflow_dispatchがあるものを自動列挙しています。実行可否・ブランチ制約・承認はGitHub側の設定とWorkflowで決まります。ここからは実行せず、GitHub Actionsの画面を開きます。</p><p>入力内容・保護環境・実行前提は各Workflowの定義を確認してください。<a href="https://github.com/yohn-jp/codexia/actions">GitHub Actions一覧</a></p></header>${groups}</main></body></html>\n`;
  mkdirSync(join(site, 'actions'), { recursive: true });
  writeFileSync(join(site, 'actions', 'index.html'), html);
  return items.length;
}
