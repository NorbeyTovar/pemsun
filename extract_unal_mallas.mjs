import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE = 'https://pregrado.unal.edu.co/mallas/facultades/FacultadIngenieriaAdministracion/';

const ROMAN_TO_NUM = {
  I: 1, II: 2, III: 3, IV: 4, V: 5,
  VI: 6, VII: 7, VIII: 8, IX: 9, X: 10,
};

function decodeEntities(s) {
  return s
    .replace(/&aacute;/gi, 'á').replace(/&eacute;/gi, 'é').replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó').replace(/&uacute;/gi, 'ú').replace(/&ntilde;/gi, 'ñ')
    .replace(/&Aacute;/gi, 'Á').replace(/&Eacute;/gi, 'É').replace(/&Iacute;/gi, 'Í')
    .replace(/&Oacute;/gi, 'Ó').replace(/&Uacute;/gi, 'Ú').replace(/&Ntilde;/gi, 'Ñ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapComponent(cls) {
  if (/credit-fun|componente_fun/i.test(cls)) return 'Fundamentación';
  if (/credit-dis|componente_dis/i.test(cls)) return 'Disciplinar';
  if (/credit-lib|componente_lib/i.test(cls)) return 'Libre Elección';
  if (/credit-niv|componente_niv/i.test(cls)) return 'Nivelación';
  return 'Disciplinar';
}

export async function extractUnalMalla({ slug, sniesCode, name, degreeTitle, outFile }) {
  const url = `${BASE}${slug}/`;
  const [htmlRes, pathRes] = await Promise.all([
    fetch(url, { headers: { 'User-Agent': 'pensums-colombia-prototype/1.0' } }),
    fetch(`${url}js/path.js`, { headers: { 'User-Agent': 'pensums-colombia-prototype/1.0' } }).catch(() => null),
  ]);
  if (!htmlRes.ok) throw new Error(`UNAL ${slug} respondió ${htmlRes.status}`);
  const html = await htmlRes.text();
  const pathJs = pathRes && pathRes.ok ? await pathRes.text() : '';

  const semParts = html.split(/<h3[^>]*class="romans"[^>]*>\s*([IVX]+)\s*<\/h3>/i);
  const rawCourses = [];
  const usedCodes = new Set();

  for (let i = 1; i < semParts.length; i += 2) {
    const sem = ROMAN_TO_NUM[semParts[i].trim().toUpperCase()];
    if (!sem) continue;
    const block = semParts[i + 1];
    const tables = block.match(/<table[^>]*class="tg"[^>]*>[\s\S]*?<\/table>/gi) || [];

    for (const tbl of tables) {
      const id = tbl.match(/id="([^"]+)"/i)?.[1] ?? '';
      const creditMatch = tbl.match(/class="[^"]*(credit-(?:fun|dis|lib|niv))[^"]*"[^>]*>\s*(\d+)\s*<\/th>/i);
      const credits = creditMatch ? Number.parseInt(creditMatch[2], 10) : 3;
      const component = creditMatch ? mapComponent(creditMatch[1]) : 'Disciplinar';
      const rawName = tbl.match(/<a[^>]*>([\s\S]*?)<\/a>/i)?.[1] ?? tbl.match(/class="tg-5xmk"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? id;
      const courseName = decodeEntities(rawName.replace(/<[^>]+>/g, ' '));

      const rawCodeCell = tbl.match(/class="[^"]*componente_(?:fun|dis|lib|niv)[^"]*"[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? '';
      const codeDigits = rawCodeCell.replace(/<[^>]+>/g, '').trim().match(/\b\d{5,8}\b/)?.[0];

      let code = codeDigits || `UNAL-${id || `${sem}-${rawCourses.length}`}`;
      if (usedCodes.has(code)) {
        code = `${code}-S${sem}-${rawCourses.length}`;
      }
      usedCodes.add(code);

      rawCourses.push({
        _id: id,
        code,
        name: courseName,
        semester: sem,
        credits,
        component,
        is_elective: component === 'Libre Elección' || /libre\s*elecci|optativa|electiva/i.test(courseName),
      });
    }
  }

  // Parse prerequisites from path.js: switch (clickedId) { case 'prereq': elementsToHighlight = ['target1', ...]; }
  const idToCourse = new Map(rawCourses.filter((c) => c._id).map((c) => [c._id, c]));
  const caseRegex = /case\s+['"]([^'"]+)['"]\s*:\s*elementsToHighlight\s*=\s*\[([^\]]*)\]/g;
  for (const m of pathJs.matchAll(caseRegex)) {
    const prereq = idToCourse.get(m[1]);
    if (!prereq) continue;
    const targets = [...m[2].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1]);
    for (const targetId of targets) {
      const target = idToCourse.get(targetId);
      if (target && target.semester > prereq.semester) {
        target.prerequisites = target.prerequisites ?? [];
        if (!target.prerequisites.includes(prereq.code)) {
          target.prerequisites.push(prereq.code);
        }
      }
    }
  }

  const courses = rawCourses.map(({ _id, ...rest }) => rest);
  const totalCredits = courses.reduce((a, b) => a + b.credits, 0);
  const maxSem = Math.max(...courses.map((c) => c.semester));

  const payload = {
    university: {
      snies_code: '1104',
      country_code: 'CO',
      name: 'UNIVERSIDAD NACIONAL DE COLOMBIA',
      short_name: 'UNAL Palmira',
      city: 'Palmira',
      sector: 'Pública',
      website_url: 'https://www.palmira.unal.edu.co',
    },
    program: {
      snies_code: sniesCode,
      name,
      degree_title: degreeTitle,
      modality: 'Presencial',
      campus: 'Palmira',
      semesters: maxSem,
      total_credits: totalCredits,
      curriculum_url: url,
    },
    courses,
  };

  const outPath = join(__dirname, 'data', outFile);
  writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return { name, outFile, courses: courses.length, credits: totalCredits, semesters: maxSem };
}

const TARGETS = [
  {
    slug: 'admin_empresas',
    sniesCode: '1104-ADMI',
    name: 'Administración de Empresas',
    degreeTitle: 'Administrador(a) de Empresas',
    outFile: 'unal_palmira_admin.json',
  },
  {
    slug: 'ing_ambiental',
    sniesCode: '1104-IAMB',
    name: 'Ingeniería Ambiental',
    degreeTitle: 'Ingeniero(a) Ambiental',
    outFile: 'unal_palmira_ambiental.json',
  },
  {
    slug: 'dis_industrial',
    sniesCode: '1104-DIND',
    name: 'Diseño Industrial',
    degreeTitle: 'Diseñador(a) Industrial',
    outFile: 'unal_palmira_diseno.json',
  },
];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = [];
  for (const t of TARGETS) {
    results.push(await extractUnalMalla(t));
  }
  console.table(results);
}
