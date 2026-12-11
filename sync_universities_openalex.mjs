import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase, upsertUniversityByRor } from './db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Fetches education institutions from OpenAlex for a given ISO country code (or 'ALL').
 * @param {{ countryCode?: string, limit?: number }} options
 * @returns {Promise<Array<object>>}
 */
export async function fetchUniversitiesFromOpenAlex({ countryCode = 'CO', limit = 25 } = {}) {
  const filters = ['type:education'];
  if (countryCode && countryCode.toUpperCase() !== 'ALL') {
    filters.push(`country_code:${countryCode.toUpperCase()}`);
  }

  const params = new URLSearchParams({
    filter: filters.join(','),
    'per-page': String(Math.min(Math.max(1, limit), 200)),
    sort: 'cited_by_count:desc',
  });

  const url = `https://api.openalex.org/institutions?${params.toString()}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'pensums-colombia-prototype/1.0' },
  });

  if (!res.ok) {
    throw new Error(`OpenAlex respondió ${res.status}: ${res.statusText}`);
  }

  const data = await res.json();
  return (data.results ?? [])
    .filter((inst) => inst.ror || inst.id)
    .map((inst) => ({
      ror_id: inst.ror ?? inst.id,
      country_code: inst.country_code ?? (countryCode !== 'ALL' ? countryCode.toUpperCase() : 'XX'),
      name: inst.display_name,
      short_name: inst.display_name_acronyms?.[0] || inst.display_name.slice(0, 24),
      city: inst.geo?.city || inst.geo?.region || 'Desconocida',
      sector: 'No especificado',
      website_url: inst.homepage_url ?? null,
    }));
}

/**
 * Imports a list of global universities into SQLite inside a transaction.
 */
export function saveGlobalUniversities(db, universities) {
  db.exec('BEGIN');
  try {
    const ids = universities.map((u) => upsertUniversityByRor(db, u));
    db.exec('COMMIT');
    return ids.length;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// CLI: node sync_universities_openalex.mjs [CO|ES|US|ALL] [limit=20] [--db pensums_global.db]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const positional = [];
  let dbPath = join(__dirname, 'pensums_global.db');

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--db' && args[i + 1]) {
      dbPath = args[++i];
    } else if (!args[i].startsWith('--')) {
      positional.push(args[i]);
    }
  }

  const countryCode = positional[0] ?? 'CO';
  const limit = Number.parseInt(positional[1] ?? '20', 10) || 20;

  console.log(`Consultando OpenAlex (país=${countryCode}, límite=${limit})...`);
  const universities = await fetchUniversitiesFromOpenAlex({ countryCode, limit });

  const db = openDatabase(dbPath);
  try {
    const count = saveGlobalUniversities(db, universities);
    console.log(`Guardadas/actualizadas ${count} universidades en ${dbPath}`);
    const rows = db.prepare(`
      SELECT country_code AS pais, short_name AS sigla, name AS universidad, city AS ciudad, website_url AS web
      FROM universities
      ORDER BY country_code, name
    `).all();
    console.table(rows);
  } finally {
    db.close();
  }
}
