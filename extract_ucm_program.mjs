import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_URL = 'https://www.ucm.es/estudios/grado-ade-plan';

/**
 * Fetches and parses a UCM study plan page into the normalized pensums JSON format.
 * @param {string} url
 */
export async function extractUcmPlan(url = DEFAULT_URL) {
  const res = await fetch(url, { headers: { 'User-Agent': 'pensums-colombia-prototype/1.0' } });
  if (!res.ok) {
    throw new Error(`UCM respondió ${res.status}: ${res.statusText}`);
  }
  const html = await res.text();
  const parts = html.split(/<h[234][^>]*>\s*Curso\s+(\d)\s*<\/h[234]>/i);

  const courses = [];
  for (let i = 1; i < parts.length; i += 2) {
    const curso = Number.parseInt(parts[i], 10);
    const section = parts[i + 1];
    const rows = section.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
    for (const row of rows) {
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) =>
        m[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      );
      if (cells.length >= 4 && /^\d+$/.test(cells[0])) {
        const component = cells[2];
        courses.push({
          code: cells[0],
          name: cells[1],
          semester: curso,
          credits: Math.round(Number.parseFloat(cells[3])),
          component,
          is_elective: /optativa/i.test(component),
        });
      }
    }
  }

  return {
    university: {
      ror_id: 'https://ror.org/02p0gd045',
      country_code: 'ES',
      name: 'Universidad Complutense de Madrid',
      short_name: 'UCM',
      city: 'Madrid',
      sector: 'Pública',
      website_url: 'https://www.ucm.es',
    },
    program: {
      snies_code: 'ES-UCM-ADE',
      name: 'Grado en Administración y Dirección de Empresas',
      degree_title: 'Graduado o Graduada en Administración y Dirección de Empresas',
      modality: 'Presencial',
      semesters: 4,
      total_credits: 240,
      curriculum_url: url,
    },
    courses,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.argv[2] ?? DEFAULT_URL;
  const outPath = process.argv[3] ?? join(__dirname, 'data', 'ucm_ade.json');
  const payload = await extractUcmPlan(url);
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log(`Extraídas ${payload.courses.length} asignaturas de UCM -> ${outPath}`);
}
