import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const EVIDENCE = fileURLToPath(new URL('../../../evidence/deployment/LOCAL-BOOTSTRAP-CLOUDFLARE.md', import.meta.url));
const SCOPE = Object.freeze({ Account: 'com.cloudflare.api.account', Zone: 'com.cloudflare.api.account.zone' });

/**
 * The permission-group table the operator measured on a real account (evidence file, "発行ポリシーで使用した権限グループ"):
 * an oracle independent of the implementation's role plans. Rows: `| Account|Zone | name | 32-hex id |`.
 * @returns {Array<{ id: string, name: string, scopes: string[], is_selectable: boolean }>}
 */
export function measuredCatalog() {
  const rows = [];
  for (const line of fs.readFileSync(EVIDENCE, 'utf8').split('\n')) {
    const match = /^\| (Account|Zone) \| (.+?) \| ([0-9a-f]{32}) \|$/u.exec(line);
    if (match) rows.push({ id: match[3], name: match[2], scopes: [SCOPE[match[1]]], is_selectable: true });
  }
  if (rows.length !== 16) throw new Error(`measured catalog evidence changed: ${rows.length} rows`);
  return rows;
}

/**
 * Names the earlier plan used that the measured catalog does not contain. A catalog that carried them must still never
 * make them selectable by accident: the plan names no such group.
 */
export function decoyCatalog() {
  return ['Cloudflare Tunnel Write', 'Access Apps and Policies Write', 'Access Service Tokens Write', 'Workers Editor'].map((name, i) => ({
    id: (0xd0 + i).toString(16).padStart(32, '0'),
    name,
    scopes: [SCOPE.Account],
    is_selectable: true,
  }));
}

/** Measured groups plus decoys (the live catalog also lists many unrelated groups). */
export const catalogWithDecoys = () => [...measuredCatalog(), ...decoyCatalog()];
