import { pathToFileURL } from 'node:url';

/**
 * Distributes `totalCredits` across `count` courses as evenly as possible (e.g. 16 across 6 -> 3,3,3,3,2,2).
 */
function distributeCredits(count, totalCredits) {
  if (count <= 0) return [];
  const base = Math.floor(totalCredits / count);
  let rem = totalCredits % count;
  return Array.from({ length: count }, () => base + (rem-- > 0 ? 1 : 0));
}

/**
 * Parses a PUJ /carrera-* HTML page into a normalized program payload.
 */
export function parsePujHtml(html, { sniesCode, name, degreeTitle, url, codePrefix = 'PUJ' }) {
  const idx = html.search(/Semestre\s*1\b/i);
  if (idx === -1) {
    throw new Error(`No se encontró bloque "Semestre 1" en ${url}`);
  }

  const slice = html.slice(Math.max(0, idx - 300), idx + 45000);
  const stopIdx = slice.search(/\/\*|@charset|<footer/i);
  const relevant = stopIdx > 0 ? slice.slice(0, stopIdx) : slice;

  const lines = relevant
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(?:li|tr|div|p|h[1-6]|td|th|span)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&aacute;/gi, 'á').replace(/&eacute;/gi, 'é').replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó').replace(/&uacute;/gi, 'ú').replace(/&ntilde;/gi, 'ñ')
    .replace(/[ \t]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^Año\s+\d+$/i.test(l) && !/data-prev-icon/i.test(l));

  const semesters = [];
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const semMatch = line.match(/^Semestre\s+(\d+)$/i);
    if (semMatch) {
      const semNum = Number.parseInt(semMatch[1], 10);
      if (semesters.some((x) => x.semester === semNum) || current?.semester === semNum) {
        break;
      }
      if (current && current.names.length > 0) semesters.push(current);
      current = { semester: semNum, names: [], credits: null };
      continue;
    }
    if (!current) continue;

    if (/^\d{1,2}$/.test(line) && /^Cr[eé]ditos$/i.test(lines[i + 1] ?? '')) {
      current.credits = Number.parseInt(line, 10);
      i++; // skip "Créditos"
      continue;
    }
    if (/^Cr[eé]ditos$/i.test(line)) continue;
    if (line.length > 1 && line.length < 110) {
      current.names.push(line);
    }
  }
  if (current && current.names.length > 0) semesters.push(current);

  const courses = [];
  let totalCredits = 0;

  for (const s of semesters) {
    const semCredits = s.credits ?? s.names.length * 3;
    totalCredits += semCredits;
    const dist = distributeCredits(s.names.length, semCredits);

    s.names.forEach((courseName, idxCourse) => {
      const isElective = /electiva|complementaria|[eé]nfasis/i.test(courseName);
      courses.push({
        code: `${codePrefix}-${s.semester}${String(idxCourse + 1).padStart(2, '0')}`,
        name: courseName,
        semester: s.semester,
        credits: dist[idxCourse],
        component: isElective ? 'Electiva / Complementaria' : 'Núcleo / Formación',
        is_elective: isElective,
      });
    });
  }

  return {
    university: {
      snies_code: '1701',
      ror_id: 'https://ror.org/03etyjw28',
      country_code: 'CO',
      name: 'Pontificia Universidad Javeriana',
      short_name: 'PUJ',
      city: 'Bogotá D.C.',
      sector: 'Privada',
      website_url: 'https://www.javeriana.edu.co',
    },
    program: {
      snies_code: sniesCode,
      name,
      degree_title: degreeTitle ?? null,
      modality: 'Presencial',
      campus: 'Bogotá D.C.',
      semesters: semesters.length,
      total_credits: totalCredits,
      curriculum_url: url,
    },
    courses,
  };
}

export async function extractPujProgram({ slug, sniesCode, name, degreeTitle, codePrefix }) {
  const url = `https://www.javeriana.edu.co/${slug}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'pensums-colombia-prototype/1.0' } });
  if (!res.ok) throw new Error(`PUJ ${slug} respondió ${res.status}`);
  const html = await res.text();
  return parsePujHtml(html, { sniesCode, name, degreeTitle, url, codePrefix });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [slug, sniesCode = '948', name = 'Programa PUJ'] = process.argv.slice(2);
  if (!slug) {
    console.error('Uso: node extract_puj_program.mjs <slug> <sniesCode> <name>');
    process.exit(1);
  }
  const payload = await extractPujProgram({ slug, sniesCode, name });
  console.log(`Extraído ${payload.program.name}: ${payload.courses.length} materias, ${payload.program.total_credits} créditos, ${payload.program.semesters} semestres.`);
}
