import { packagedSchemaFingerprint } from '../../../packages/persistence-postgres/src/schema-source.ts';

console.log(await packagedSchemaFingerprint());
