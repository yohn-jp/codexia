// Runs inside a disposable fixture image build: only the declarations gain the probe tables. Arguments: <table> [history-table].
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { packagedSchemaFingerprint } from '@codexia/persistence-postgres';

const [table, historyTable] = [process.argv[2], process.argv[3]];
if (!/^[a-z_]+$/u.test(table) || (historyTable !== undefined && !/^[a-z_]+$/u.test(historyTable))) {
  throw new Error('Invalid probe table');
}
const directory = new URL('../schema/', import.meta.resolve('@codexia/persistence-postgres'));
const columns = '(id uuid PRIMARY KEY, note text NOT NULL);';
appendFileSync(new URL('public.sql', directory), `\nCREATE TABLE ${table} ${columns}\n`);
if (historyTable) appendFileSync(new URL('codexia_job_history.sql', directory), `\nCREATE TABLE ${historyTable} ${columns}\n`);
const file = '/app/update-identity.json';
const identity = JSON.parse(readFileSync(file, 'utf8'));
identity.migrationFingerprint = await packagedSchemaFingerprint();
writeFileSync(file, `${JSON.stringify(identity)}\n`);

// Interrupt the first certification after the steps committed, before the receipt. The sequence in the fixture
// database makes it happen once, so the same image can resume.
if (process.env.CODEXIA_FIXTURE_INTERRUPT_CERTIFICATION === '1') {
  const auth = '/app/node_modules/@codexia/api/dist/auth-schema.js';
  const signature = 'export async function verifyAuthSchema(pool, requireOwnerSetup = false) {';
  const source = readFileSync(auth, 'utf8');
  if (!source.includes(signature)) throw new Error('Auth schema verification entry is missing');
  const interruption = [
    signature,
    "    const role = (await pool.query('SELECT current_user AS role, current_database() AS database')).rows[0];",
    '    const next = "SELECT nextval(\'codexia_lifecycle.certification_fault\') AS n";',
    "    if (role.role === 'codexia_admin' && role.database === 'codexia' && (await pool.query(next)).rows[0].n === '1') process.exit(137);",
  ].join('\n');
  writeFileSync(auth, source.replace(signature, interruption));
}
