// Writes packages/shared/schemas/*.schema.json from the built zod schemas (run after `tsc`).
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { jsonSchemaFileContent, trainerJsonSchemas } from '../dist/json-schemas.js';

const outDir = fileURLToPath(new URL('../schemas/', import.meta.url));
mkdirSync(outDir, { recursive: true });
for (const [name, doc] of Object.entries(trainerJsonSchemas())) {
  writeFileSync(`${outDir}${name}.schema.json`, jsonSchemaFileContent(doc));
}
console.log(`wrote ${Object.keys(trainerJsonSchemas()).length} schemas to ${outDir}`);
