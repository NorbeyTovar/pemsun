import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase, upsertUniversity } from './db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNIES_IES_URL = 'https://www.datos.gov.co/resource/n5yy-8nav.json?%24limit=2000';

const STOP_WORDS = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'Y', 'E', 'EN', 'EL', 'PARA', 'POR', 'A']);

export function normalizeWebsiteUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /^na$/i.test(trimmed) || /^no\s*tiene$/i.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.includes('.')) return `https://${trimmed}`;
  return null;
}

export function deriveShortName(name) {
  const words = String(name ?? '')
    .replace(/[-–—]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w.toUpperCase()));
  if (words.length <= 1) return (name ?? '').slice(0, 20);
  const acronym = words.map((w) => w[0].toUpperCase()).join('');
  return acronym.length >= 2 && acronym.length <= 8 ? acronym : name.slice(0, 22);
}

/**
 * Normalizes a Datos Abiertos (n5yy-8nav) IES row into the universities schema.
 */
export function normalizeSniesIesRow(row) {
  const sectorRaw = (row.sector ?? '').trim().toLowerCase();
  const sector = sectorRaw.includes('oficial') || sectorRaw.includes('públic') || sectorRaw.includes('public')
    ? 'Pública'
    : sectorRaw.includes('privad')
      ? 'Privada'
      : 'No especificado';

  return {
    snies_code: String(row.c_digo_instituci_n).trim(),
    country_code: 'CO',
    name: String(row.nombre_instituci_n ?? '').trim(),
    short_name: deriveShortName(row.nombre_instituci_n),
    city: String(row.municipio_domicilio || row.departamento_domicilio || 'Colombia').trim(),
    sector,
    website_url: normalizeWebsiteUrl(row.p_gina_web),
  };
}

export async function fetchColombianIesFromSnies() {
  const res = await fetch(SNIES_IES_URL, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Datos Abiertos respondió ${res.status}: ${res.statusText}`);
  }
  const rows = await res.json();
  return rows
    .filter((r) => r.c_digo_instituci_n && r.nombre_instituci_n)
    .map(normalizeSniesIesRow);
}

export function saveColombianIes(db, institutions) {
  const existingStmt = db.prepare('SELECT short_name, ror_id FROM universities WHERE snies_code = ?');
  db.exec('BEGIN');
  try {
    let count = 0;
    for (const inst of institutions) {
      const existing = existingStmt.get(inst.snies_code);
      upsertUniversity(db, {
        ...inst,
        short_name: existing?.short_name || inst.short_name,
        ror_id: existing?.ror_id ?? null,
      });
      count++;
    }
    db.exec('COMMIT');
    return count;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// CLI: node sync_colombia_snies.mjs [--db pensums.db]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbFlagIdx = process.argv.indexOf('--db');
  const dbPath = dbFlagIdx !== -1 ? process.argv[dbFlagIdx + 1] : join(__dirname, 'pensums.db');

  console.log('Descargando IES oficiales de Colombia (Datos Abiertos n5yy-8nav)...');
  const institutions = await fetchColombianIesFromSnies();

  const db = openDatabase(dbPath);
  try {
    const saved = saveColombianIes(db, institutions);
    const total = db.prepare('SELECT COUNT(*) AS total FROM universities WHERE country_code = ?').get('CO');
    console.log(`Sincronizadas ${saved} IES de Colombia en ${dbPath} (total CO en BD: ${total.total}).`);
  } finally {
    db.close();
  }
}
