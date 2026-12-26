import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { initializeFreshPostgresSchema } from '../src/schema.js';

// Only the packaged schema and its NOLOGIN owner are shared. Each test writes to its own database.
export function packagedSchemaTemplate(admin: Pool, connectionString: string) {
  const suffix = randomUUID().replaceAll('-', '').slice(0, 20);
  const database = `codexia_schema_tpl_${suffix}`;
  const owner = `codexia_owner_tpl_${suffix}`;
  let ready: Promise<void> | undefined;

  async function initialize() {
    await admin.query(`CREATE ROLE ${owner} NOLOGIN`);
    await admin.query(`CREATE DATABASE ${database} OWNER ${owner}`);
    const url = new URL(connectionString);
    url.pathname = `/${database}`;
    await initializeFreshPostgresSchema(url.toString(), { ownerRole: owner });
  }

  return {
    owner,
    async clone(target: string) {
      if (!/^codexia_(schema|migration)_[a-f0-9]{20}$/u.test(target)) throw new Error('Invalid disposable database name');
      ready ??= initialize();
      await ready;
      await admin.query(`CREATE DATABASE ${target} TEMPLATE ${database} OWNER ${owner}`);
    },
    async close() {
      if (!ready) return;
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.query(`DROP ROLE IF EXISTS ${owner}`);
    },
  };
}
