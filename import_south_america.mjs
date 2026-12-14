import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase } from './db.mjs';
import { importProgramFromPayload } from './import_program.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_JSON = join(__dirname, 'data', 'south_america_sistemas.json');

export function importSouthAmericaDataset(db, jsonPath = DEFAULT_JSON) {
  const entries = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const results = [];
  for (const entry of entries) {
    const res = importProgramFromPayload(db, entry, { strict: false });
    results.push({
      country: entry.university.country_code,
      university: entry.university.short_name,
      program: entry.program.name,
      courses: res.validation.summary.courseCount,
    });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbPath = process.argv[2] ?? join(__dirname, 'pensums_global.db');
  const db = openDatabase(dbPath);
  try {
    const imported = importSouthAmericaDataset(db);
    console.log(`Importados ${imported.length} programas de Suramérica en ${dbPath}`);
    console.table(imported);
  } finally {
    db.close();
  }
}
