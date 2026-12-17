import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase, upsertUniversity, upsertProgram } from './db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PREGRADOS_URL = 'https://www.uniandes.edu.co/es/oferta-academica/pregrados';
const TUITION_URL = 'https://matriculas.uniandes.edu.co/pregrado/valores-pregrado';

const UNIANDES_UNI = {
  snies_code: '1813',
  ror_id: 'https://ror.org/02mhbdp94',
  country_code: 'CO',
  name: 'Universidad de los Andes',
  short_name: 'Uniandes',
  city: 'Bogotá D.C.',
  sector: 'Privada',
  website_url: 'https://www.uniandes.edu.co',
};

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchUniandesPregradosList() {
  const res = await fetch(PREGRADOS_URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Uniandes pregrados respondió ${res.status}`);
  const html = await res.text();
  const matches = [...html.matchAll(/<a[^>]*href="(https:\/\/www\.uniandes\.edu\.co\/es\/programas\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  const seen = new Map();
  for (const m of matches) {
    const href = m[1];
    const name = m[2].replace(/<[^>]+>/g, ' ').replace(/arrow_outward/gi, '').replace(/\s+/g, ' ').trim();
    if (name && !seen.has(href)) seen.set(href, name);
  }
  return [...seen.entries()].map(([url, name]) => ({ name, url }));
}

export async function fetchUniandesProgramDetail({ name, url }) {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
  const html = await res.text();
  const text = stripHtml(html);

  const sniesMatch = text.match(/SNIES[:\s#-]*(\d{3,6})/i);
  const creditsMatch = text.match(/(\d{2,3})\s*cr[eé]ditos/i);
  const semestersMatch = text.match(/(\d{1,2})\s*semestres/i);
  const titleMatch = text.match(/T[ií]tulo\s*(?:que\s*otorga)?[:\s]+([^.;]{5,90})/i);
  const isMedicina = /medicina/i.test(name);
  const tuition = isMedicina ? 40823000 : 28690000;
  const slug = url.split('/').pop();

  return {
    snies_code: sniesMatch?.[1] ?? `UNIANDES-${slug}`,
    name,
    degree_title: titleMatch?.[1]?.trim() ?? null,
    modality: /virtual/i.test(text.slice(0, 3000)) ? 'Virtual' : 'Presencial',
    campus: 'Bogotá D.C.',
    semesters: semestersMatch ? Number.parseInt(semestersMatch[1], 10) : (isMedicina ? 12 : 8),
    total_credits: creditsMatch ? Number.parseInt(creditsMatch[1], 10) : 130,
    curriculum_url: url,
    tuition_per_semester: tuition,
    tuition_currency: 'COP',
    tuition_year: 2027,
    tuition_notes: isMedicina
      ? 'Valor matrícula semestral Medicina: $40.823.000 COP.'
      : 'Matrícula completa (>=10 créditos): $28.690.000 COP. Media matrícula (5-9 créditos): 50% ($14.345.000 COP). Cuarto de matrícula (<=4 créditos): 25% ($7.172.500 COP).',
    tuition_url: TUITION_URL,
  };
}

export async function syncUniandesPregrados(db) {
  const list = await fetchUniandesPregradosList();
  const details = [];
  const batchSize = 8;
  for (let i = 0; i < list.length; i += batchSize) {
    const batch = list.slice(i, i + batchSize);
    const settled = await Promise.all(batch.map((item) => fetchUniandesProgramDetail(item)));
    details.push(...settled);
  }

  const uniId = upsertUniversity(db, UNIANDES_UNI);
  const existingProgStmt = db.prepare('SELECT id, curriculum_url FROM programs WHERE snies_code = ?');
  const courseCountStmt = db.prepare('SELECT COUNT(*) AS cnt FROM courses WHERE program_id = ?');

  db.exec('BEGIN');
  try {
    for (const prog of details) {
      const existing = existingProgStmt.get(prog.snies_code);
      const hasCourses = existing ? courseCountStmt.get(existing.id).cnt > 0 : false;
      // Preserve specialized curriculum_url (e.g. ISIS PDF) when full courses are already loaded
      const payload = hasCourses && existing.curriculum_url
        ? { ...prog, curriculum_url: existing.curriculum_url }
        : prog;
      upsertProgram(db, uniId, payload);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return details;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbFlagIdx = process.argv.indexOf('--db');
  const dbPath = dbFlagIdx !== -1 ? process.argv[dbFlagIdx + 1] : join(__dirname, 'pensums.db');
  console.log(`Extrayendo todos los pregrados oficiales de Uniandes -> ${dbPath}...`);
  const db = openDatabase(dbPath);
  try {
    const programs = await syncUniandesPregrados(db);
    console.log(`Sincronizados ${programs.length} pregrados de Uniandes.`);
    console.table(programs.map((p) => ({
      snies: p.snies_code,
      programa: p.name,
      semestres: p.semesters,
      creditos: p.total_credits,
      matricula: `$${p.tuition_per_semester.toLocaleString('es-CO')}`,
    })));
  } finally {
    db.close();
  }
}
