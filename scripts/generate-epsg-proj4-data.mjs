import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const records = JSON.parse(
  readFileSync(resolve(root, 'node_modules/@zwishing/epsg-index/all.json'), 'utf8'),
);

const rows = [];
const projjsonRows = [];
const codesWithoutProj4 = [];

for (const [code, record] of Object.entries(records).sort(([a], [b]) => Number(a) - Number(b))) {
  const proj4 = typeof record.proj4 === 'string' ? record.proj4.trim() : '';
  if (proj4) {
    rows.push(`${code}\t${proj4}`);
  } else {
    codesWithoutProj4.push(code);
  }

  if (record.projjson && typeof record.projjson === 'string') {
    projjsonRows.push(`${code}\t${record.projjson}`);
  }
}

const output = `export const EPSG_PROJ4_TABLE: string = ${JSON.stringify(rows.join('\n'))};
export const EPSG_CODES_WITHOUT_PROJ4: string = ${JSON.stringify(`|${codesWithoutProj4.join('|')}|`)};
`;

writeFileSync(resolve(root, 'src/domain/geo/epsg-proj4-data.ts'), output);

const projjsonOutput = `export const EPSG_PROJJSON_PATH_TABLE: string = ${JSON.stringify(projjsonRows.join('\n'))};
`;

writeFileSync(resolve(root, 'src/domain/geo/epsg-projjson-data.ts'), projjsonOutput);
