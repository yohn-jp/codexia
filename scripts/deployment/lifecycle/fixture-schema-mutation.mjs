// Runs inside a disposable fixture image build: the declarations gain the probe tables and one migration step creates
// the same tables. Arguments: <table> [history-table].
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { packagedSchemaFingerprint } from '@codexia/persistence-postgres';

const [table, historyTable] = [process.argv[2], process.argv[3]];
if (!/^[a-z_]+$/u.test(table) || (historyTable !== undefined && !/^[a-z_]+$/u.test(historyTable))) {
  throw new Error('Invalid probe table');
}
const directory = new URL('../schema/', import.meta.resolve('@codexia/persistence-postgres'));
const columns = '(id uuid PRIMARY KEY, note text NOT NULL);';
appendFileSync(new URL('public.sql', directory), `\nCREATE TABLE ${table} ${columns}\n`);
if (historyTable) appendFileSync(new URL('codexia_job_history.sql', directory), `\nCREATE TABLE ${historyTable} ${columns}\n`);
mkdirSync(new URL('migrations/', directory), { recursive: true });
const list = new URL('migrations/steps.json', directory);
const step = table.replaceAll('_', '-');
const history = historyTable ? `\nCREATE TABLE codexia_job_history.${historyTable} ${columns}` : '';
writeFileSync(new URL(`migrations/${step}.sql`, directory), `CREATE TABLE ${table} ${columns}${history}\n`);
writeFileSync(list, JSON.stringify([...JSON.parse(readFileSync(list, 'utf8')), step]));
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
    "    const role = (await pool.query('SELECT current_user AS role')).rows[0].role;",
    '    const next = "SELECT nextval(\'codexia_lifecycle.certification_fault\') AS n";',
    "    if (role === 'codexia_admin' && (await pool.query(next)).rows[0].n === '1') process.exit(137);",
  ].join('\n');
  writeFileSync(auth, source.replace(signature, interruption));
}
