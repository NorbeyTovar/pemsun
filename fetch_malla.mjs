import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PDFParse } from 'pdf-parse';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createWorker } from 'tesseract.js';
import { openDatabase } from './db.mjs';
import { importProgramFromPayload } from './import_program.mjs';
import { parsePujHtml } from './extract_puj_program.mjs';
import { extractUcmPlan } from './extract_ucm_program.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const ROMAN_MAP = { I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8, IX: 9, X: 10, XI: 11, XII: 12 };
const ORDINAL_SEMESTERS = [
  [/^(?:primer|primero)\b/i, 1],
  [/^segundo\b/i, 2],
  [/^(?:tercer|tercero)\b/i, 3],
  [/^cuarto\b/i, 4],
  [/^quinto\b/i, 5],
  [/^sexto\b/i, 6],
  [/^s[eé]ptimo\b/i, 7],
  [/^octavo\b/i, 8],
  [/^noveno\b/i, 9],
  [/^d[eé]cimo\b/i, 10],
  [/^und[eé]cimo\b/i, 11],
  [/^duod[eé]cimo\b/i, 12],
];

function parseSemesterToken(tok) {
  if (!tok) return null;
  const upper = tok.trim().toUpperCase();
  if (ROMAN_MAP[upper]) return ROMAN_MAP[upper];
  for (const [re, num] of ORDINAL_SEMESTERS) {
    if (re.test(upper)) return num;
  }
  const n = Number.parseInt(tok, 10);
  return Number.isInteger(n) && n >= 1 && n <= 14 ? n : null;
}

const ORDINAL_HEADER_RE = /^(primer(?:o)?|segundo|tercer(?:o)?|cuarto|quinto|sexto|s[eé]ptimo|octavo|noveno|d[eé]cimo|und[eé]cimo|duod[eé]cimo)\s+(?:semestre|nivel|cuatrimestre|periodo|per[ií]odo|ciclo)\b/i;

/**
 * Reconstructs column-ordered text from multi-column graphic PDFs (e.g., 2-column USTA mallas)
 * using PDF.js item coordinates when distinct semester header columns are detected.
 */
async function extractSpatialPdfText(buf) {
  const doc = await getDocument({ data: new Uint8Array(buf), verbosity: 0 }).promise;
  const pageTexts = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const items = tc.items
      .filter((i) => typeof i.str === 'string' && i.str.trim().length > 0)
      .map((i) => ({ str: i.str.trim(), x: i.transform[4], y: i.transform[5] }));

    const headers = items
      .filter((i) => ORDINAL_HEADER_RE.test(i.str) || /^(?:semestre|nivel)\s+(?:[IVX]+|\d{1,2})\b/i.test(i.str))
      .sort((a, b) => b.y - a.y);

    // Group semester headers into horizontal row bands (within 40pt in Y)
    const rowBands = [];
    for (const h of headers) {
      let band = rowBands.find((b) => Math.abs(b.y - h.y) <= 40);
      if (!band) {
        band = { y: h.y, cols: [] };
        rowBands.push(band);
      }
      band.cols.push(h);
    }
    rowBands.forEach((b) => b.cols.sort((a, b2) => a.x - b2.x));

    const maxCols = Math.max(0, ...rowBands.map((b) => b.cols.length));
    if (maxCols < 2) {
      await doc.destroy();
      return null;
    }

    // Assign each item to its row band (header row just above item.y) and column within that row
    const cells = rowBands.map((b) => b.cols.map(() => []));
    for (const item of items) {
      let bandIdx = 0;
      for (let r = 0; r < rowBands.length; r++) {
        if (item.y <= rowBands[r].y + 25) bandIdx = r;
      }
      const cols = rowBands[bandIdx].cols;
      let colIdx = 0;
      for (let c = 1; c < cols.length; c++) {
        if (item.x >= cols[c].x - 40) colIdx = c;
      }
      cells[bandIdx][colIdx].push(item);
    }

    const lines = [];
    for (const row of cells) {
      for (const cell of row) {
        cell.sort((a, b) => (Math.abs(b.y - a.y) > 4 ? b.y - a.y : a.x - b.x));
        let curY = null;
        let curParts = [];
        for (const item of cell) {
          if (curY !== null && Math.abs(item.y - curY) > 4) {
            lines.push(curParts.join(' '));
            curParts = [];
          }
          curY = item.y;
          curParts.push(item.str);
        }
        if (curParts.length) lines.push(curParts.join(' '));
      }
    }
    pageTexts.push(lines.join('\n'));
  }
  await doc.destroy();
  return pageTexts.join('\n');
}

function cleanText(s) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&aacute;/gi, 'á').replace(/&eacute;/gi, 'é').replace(/&iacute;/gi, 'í')
    .replace(/&oacute;/gi, 'ó').replace(/&uacute;/gi, 'ú').replace(/&ntilde;/gi, 'ñ')
    .replace(/&Aacute;/gi, 'Á').replace(/&Eacute;/gi, 'É').replace(/&Iacute;/gi, 'Í')
    .replace(/&Oacute;/gi, 'Ó').replace(/&Uacute;/gi, 'Ú').replace(/&Ntilde;/gi, 'Ñ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses EAN-style PDFs where courses appear as `Cr. <N> <Name...> <Nuclear|Transversal|Electiva|Req. grado>`.
 */
function parseCreditBlockPdf(text) {
  const blockRegex = /\bCr\.\s*(\d{1,2})\b([\s\S]{3,}?)\b(Nuclear|Transversal|Electiva|Req\.\s*grado)(?=\s*(?:\r?\n|\t|[SC]\b|Cr\.|$))/gi;
  const raw = [];
  for (const m of text.matchAll(blockRegex)) {
    const credits = Number.parseInt(m[1], 10);
    const component = m[3].replace(/\s+/g, ' ').trim();
    const cleanedName = m[2]
      .replace(/(?:^|\s)[SC](?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanedName.length >= 3 && cleanedName.length <= 100 && !/cr[eé]ditos|unidad/i.test(cleanedName)) {
      raw.push({
        name: cleanedName,
        credits,
        component,
        is_elective: /electiv/i.test(component) || /electiv/i.test(cleanedName),
      });
    }
  }
  if (raw.length < 10) return null;

  const semCount = (text.match(/Semestre\s+\d+/gi) || []).length || 8;
  const targetPerSem = Math.round(raw.reduce((a, b) => a + b.credits, 0) / semCount) || 18;
  let sem = 1;
  let acc = 0;

  return raw.map((c, idx) => {
    if (sem < semCount && acc >= targetPerSem) {
      sem++;
      acc = 0;
    }
    acc += c.credits;
    return {
      code: `CRS-${idx + 1}`,
      name: c.name,
      semester: sem,
      credits: c.credits,
      component: c.component,
      is_elective: c.is_elective,
    };
  });
}

/**
 * Parses PDFs with ordinal semester headers (PRIMER SEMESTRE .. DÉCIMO SEMESTRE)
 * and `- Course Name` bullet items that may wrap across multiple lines.
 */
function parseOrdinalBulletPdf(text) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const hasOrdinalHeader = lines.some((l) => ORDINAL_HEADER_RE.test(l));
  const bulletCount = lines.filter((l) => /^-\s+\S/.test(l)).length;
  if (!hasOrdinalHeader || bulletCount < 5) return null;

  const footerNoise = /^(?:\d+\s+semestres|presencial\b|virtual\b|distancia\b|plan de estudios|resoluci[oó]n\b|aqu[ií] est[aá]|--\s*\d+\s+of\s+\d+\s*--|[A-ZÁÉÍÓÚÑ\s]+SNIES\s*\d+)/i;
  const courses = [];
  const seen = new Set();
  let currentSem = 0;
  let pendingCourse = null;

  const flushPending = () => {
    if (!pendingCourse) return;
    const name = pendingCourse.replace(/\s+/g, ' ').trim();
    pendingCourse = null;
    if (name.length < 3 || name.length > 140) return;
    const key = `${currentSem}|${name.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    courses.push({
      code: `CRS-${courses.length + 1}`,
      name,
      semester: currentSem,
      credits: 0,
      component: 'General',
      is_elective: /electiv|optativ|libre\s*elecci|[eé]nfasis/i.test(name),
    });
  };

  for (const line of lines) {
    const om = line.match(ORDINAL_HEADER_RE);
    if (om) {
      flushPending();
      const sem = parseSemesterToken(om[1]);
      if (sem) currentSem = sem;
      continue;
    }
    if (footerNoise.test(line)) {
      flushPending();
      continue;
    }
    if (/^-\s+/.test(line)) {
      flushPending();
      pendingCourse = line.replace(/^-\s+/, '').trim();
    } else if (pendingCourse && currentSem > 0) {
      pendingCourse += ` ${line}`;
    }
  }
  flushPending();
  return courses.length >= 5 ? courses : null;
}

/**
 * Parses plain text (from PDF or HTML) organized by semester/level headings into courses.
 */
export function parseCoursesFromText(text) {
  const normalizedText = text.replace(
    /(^|\n)\s*(\d{1,2}|[IVX]{1,4})\s*\r?\n\s*(semestre|nivel|cuatrimestre|periodo|per[ií]odo|ciclo)\b/gi,
    '$1$2 $3',
  );

  const creditBlocks = parseCreditBlockPdf(normalizedText);
  if (creditBlocks) return creditBlocks;

  const ordinalBullets = parseOrdinalBulletPdf(normalizedText);
  if (ordinalBullets) return ordinalBullets;

  const lines = normalizedText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 1);

  const courses = [];
  const seen = new Set();
  let currentSem = 0;
  let currentComponent = 'General';
  let seenFooter = false;

  const semRegex = /^(?:(?:semestre|nivel|cuatrimestre|periodo|per[ií]odo|curso|ciclo|a[ñn]o)\s+([IVX]+|\d{1,2})|([IVX]+|\d{1,2})\s+(?:semestre|nivel|cuatrimestre|periodo|per[ií]odo|curso|ciclo))\b/i;
  const compRegex = /^(?:componente|área|area)\s*[:\-]?\s*(.+)$/i;
  const noiseRegex = /^(?:total|cr[eé]ditos|creditos|cre\.|snies|resoluci[oó]n|vigencia|modalidad|duraci[oó]n|p[aá]gina|nombre completo|descripci[oó]n|nuclear|transversal|electiva|req\.\s*grado|nota:|haz clic|click para ver|acrobat|mineducaci[oó]n|acreditaci[oó]n|vigilada|cont[aá]ctanos|¿|razones para|conoce\b|descarga\b|inscr[ií]bete|tour virtual|pbx\b|tel[eé]fono|edificio\b|carrera\s+\d|sede\b|horario\b|nocturno\b|ciclo de\b|plan de estudios\b|presencial\b|semestres\b|psicolog[ií]a$|\*+)/i;
  const contactNoiseRegex = /(?:@|https?:\/\/|\.edu\.|\.com\b|ext\.:?\s*\d)/i;

  for (const rawLine of lines) {
    const line = rawLine.replace(/^[✔✓•\-–—]+\s*/, '').trim();
    if (line.length <= 2) continue;

    const sm = line.match(semRegex);
    if (sm) {
      const parsed = parseSemesterToken(sm[1] || sm[2]);
      if (parsed) {
        currentSem = parsed;
        continue;
      }
    }

    const cm = line.match(compRegex);
    if (cm && cm[1].length < 50) {
      currentComponent = cm[1].trim();
      continue;
    }

    if (noiseRegex.test(line) || contactNoiseRegex.test(line)) {
      if (currentSem > 0 && /^(?:pbx\b|sede\b|tel[eé]fono)/i.test(line) || contactNoiseRegex.test(line)) {
        seenFooter = true;
      }
      continue;
    }
    if (seenFooter) continue;
    if (/\bbarrio\b|#[-\s]*\d+/i.test(line)) continue;

    let code = null;
    let rest = line;
    const codeMatch = rest.match(/^([A-Z]{2,5}[-\s]?\d{3,5}|\d{5,8})\s+(.+)$/);
    if (codeMatch) {
      code = codeMatch[1].replace(/\s+/g, '-');
      rest = codeMatch[2].trim();
    }

    let credits = 0;
    let hasExplicitCredits = false;
    const credEndMatch = rest.match(/^(.+?)\s+(\d{1,2})\s*(?:cr[eé]ditos?|cr\.?|ects)?$/i);
    if (credEndMatch && credEndMatch[1].length >= 4) {
      rest = credEndMatch[1].trim();
      credits = Number.parseInt(credEndMatch[2], 10);
      hasExplicitCredits = true;
    } else {
      const credStartMatch = rest.match(/^(\d{1,2})\s+(?:cr[eé]ditos?\s+)?([A-ZÁÉÍÓÚÑ].{3,})$/);
      if (credStartMatch) {
        credits = Number.parseInt(credStartMatch[1], 10);
        rest = credStartMatch[2].trim();
        hasExplicitCredits = true;
      }
    }

    if (currentSem === 0 && !code && !hasExplicitCredits) continue;
    if (noiseRegex.test(rest)) continue;
    if (rest.length < 4 || rest.length > 120 || /^\d+$/.test(rest)) continue;
    if (!/[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(rest)) continue;

    // Join obvious wrapped continuation lines onto the previous course in the same semester
    const prev = courses[courses.length - 1];
    if (
      prev &&
      prev.semester === currentSem &&
      !code &&
      !hasExplicitCredits &&
      (/^(?:[a-záéíóúñ]|e\s+[A-Z])/.test(rest) ||
        /(?:[:\/]|\b(?:de|del|en|y|e|para|con|por|a|al))$|^fundamentos$|^arquitectura$/i.test(prev.name))
    ) {
      prev.name = `${prev.name} ${rest}`;
      continue;
    }

    const dedupeKey = `${currentSem}|${code ?? ''}|${rest.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    courses.push({
      code: code ?? `CRS-${courses.length + 1}`,
      name: rest,
      semester: currentSem,
      credits: Math.min(Math.max(credits, 0), 20),
      component: currentComponent,
      is_elective: /electiv|optativ|libre\s*elecci|complementari/i.test(rest),
    });
  }

  return courses;
}

/**
 * Parses HTML tables or semester sections from any generic university webpage.
 */
export function parseGenericHtmlMalla(html) {
  const courses = [];
  const seen = new Set();

  // Strategy 1: HTML tables with course rows
  const tables = html.match(/<table[\s\S]*?<\/table>/gi) || [];
  for (const tbl of tables) {
    const rows = tbl.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) || [];
    for (const row of rows) {
      const cells = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => cleanText(m[1]));
      if (cells.length < 2) continue;

      const joined = cells.join(' ');
      if (/^(?:c[oó]digo|asignatura|materia|nombre|cr[eé]ditos|semestre)/i.test(cells[0])) continue;

      let code = null;
      let name = null;
      let credits = null;
      let semester = 0;

      for (const cell of cells) {
        if (!code && /^(?:[A-Z]{2,5}[-\s]?\d{3,5}|\d{5,8})$/.test(cell)) {
          code = cell.replace(/\s+/g, '-');
        } else if (credits === null && /^\d{1,2}(?:\.0)?$/.test(cell)) {
          const n = Number.parseInt(cell, 10);
          if (n >= 0 && n <= 15) credits = n;
        } else if (semester === 0 && /^(?:sem(?:estre)?\s*)?([1-9]|1[0-2])$/i.test(cell)) {
          semester = Number.parseInt(cell.replace(/\D/g, ''), 10);
        } else if (!name && cell.length >= 4 && cell.length <= 120 && /[a-zA-ZáéíóúÁÉÍÓÚñÑ]{3,}/.test(cell)) {
          name = cell;
        }
      }

      if (name && (code || credits !== null || tables.length === 1)) {
        const key = `${semester}|${code ?? ''}|${name.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          courses.push({
            code: code ?? `CRS-${courses.length + 1}`,
            name,
            semester,
            credits: credits ?? 0,
            component: 'General',
            is_elective: /electiv|optativ|libre\s*elecci/i.test(name),
          });
        }
      }
    }
  }

  if (courses.length >= 5) return courses;

  // Strategy 2: Structured timeline/accordion blocks (e.g. USTA timeline-event__summary/details)
  let scopedHtml = html;
  if (html.includes('timeline-event__summary')) {
    const firstIdx = html.indexOf('timeline-event__summary');
    const lastIdx = html.lastIndexOf('timeline-event__details');
    if (firstIdx !== -1 && lastIdx > firstIdx) {
      scopedHtml = html.slice(Math.max(0, firstIdx - 80), lastIdx + 2500);
    }
  }

  // Strategy 3: Split cleaned text by semester headings
  const textWithBreaks = scopedHtml
    .replace(/<script[\s\S]*?<\/script>/gi, '\n')
    .replace(/<style[\s\S]*?<\/style>/gi, '\n')
    .replace(/<(?:nav|footer|header)[\s\S]*?<\/(?:nav|footer|header)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:li|tr|div|p|h[1-6]|td|th)>/gi, '\n')
    .replace(/[✔✓•]/g, '\n')
    .replace(/<[^>]+>/g, ' ');
  const perLineText = textWithBreaks
    .split(/\r?\n/)
    .map((l) => cleanText(l))
    .filter(Boolean)
    .join('\n');
  return parseCoursesFromText(perLineText);
}

/**
 * Extracts per-semester credit totals from HTML sections (e.g. USTA timeline blocks:
 * `<h3>I semestre</h3><p><strong>17 Créditos académicos</strong></p>`).
 */
export function extractSemesterCreditsFromHtml(html) {
  const normalized = html.replace(/&nbsp;/gi, ' ');
  const result = {};
  const blockRe = /<(?:h[1-6]|div|p|strong|span)[^>]*>\s*(?:([IVX]{1,4}|\d{1,2})\s+semestre|semestre\s+([IVX]{1,4}|\d{1,2}))\s*<\/(?:h[1-6]|div|p|strong|span)>[\s\S]{0,400}?(\d{1,2})\s*Cr[eé]ditos(?:\s+acad[eé]micos)?/gi;
  for (const m of normalized.matchAll(blockRe)) {
    const sem = parseSemesterToken(m[1] || m[2]);
    const cr = Number.parseInt(m[3], 10);
    if (sem && cr > 0 && cr <= 40 && !result[sem]) {
      result[sem] = cr;
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

function sumSemesterCredits(semesterCredits) {
  if (!semesterCredits) return 0;
  return Object.values(semesterCredits).reduce((a, b) => a + b, 0);
}

function findBestPdfLink(html, baseUrl) {
  const matches = [...html.matchAll(/href=["']([^"']+\.pdf[^"']*)["']/gi)].map((m) => m[1]);
  const slugWords = new URL(baseUrl).pathname
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
  const scored = matches
    .filter((u) => !/politica|reglamento|acuerdo|sostenibilidad|proteccion|datos|estatuto|calendario/i.test(u))
    .map((u) => {
      let score = 0;
      const decoded = decodeURIComponent(u).toLowerCase();
      if (/malla|pensum|plan[-_ ]?(?:de[-_ ]?)?estudios|curricul/i.test(decoded)) score += 10;
      if (/pregrado|programa|carrera/i.test(decoded)) score += 3;
      if (slugWords.some((w) => decoded.includes(w))) score += 4;
      return { url: new URL(u, baseUrl).href, score };
    })
    .sort((a, b) => b.score - a.score);
  return scored[0]?.score > 0 ? scored[0].url : null;
}

function getRegistrableDomain(hostname) {
  const parts = hostname.toLowerCase().replace(/^www\./, '').split('.');
  if (parts.length >= 3 && /^(?:edu|org|com|gov|gob|net|ac)$/.test(parts[parts.length - 2])) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

function resolveUniversityFromDb(db, { uniQuery, url, country }) {
  const hostname = new URL(url).hostname.replace(/^www\./, '');
  const domainPart = getRegistrableDomain(hostname);

  if (uniQuery) {
    const row = db.prepare(`
      SELECT * FROM universities
      WHERE LOWER(short_name) = LOWER(?) OR LOWER(name) LIKE '%' || LOWER(?) || '%'
      ORDER BY id LIMIT 1
    `).get(uniQuery, uniQuery);
    if (row) return row;
  }

  const byDomain = db.prepare(`
    SELECT * FROM universities
    WHERE LOWER(website_url) LIKE '%' || LOWER(?) || '%'
    ORDER BY id LIMIT 1
  `).get(domainPart);
  if (byDomain) return byDomain;

  return {
    snies_code: `EXT-${hostname.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12)}`,
    country_code: country || 'CO',
    name: uniQuery || hostname,
    short_name: (uniQuery || hostname.split('.')[0]).slice(0, 20),
    city: 'Por definir',
    sector: 'Privada',
    website_url: new URL(url).origin,
  };
}

function inferCountryFromUrl(url) {
  const host = new URL(url).hostname.toLowerCase();
  if (host.endsWith('.co')) return 'CO';
  if (host.endsWith('.es')) return 'ES';
  if (host.endsWith('.ar')) return 'AR';
  if (host.endsWith('.mx')) return 'MX';
  if (host.endsWith('.pe')) return 'PE';
  if (host.endsWith('.cl')) return 'CL';
  if (host.endsWith('.ec')) return 'EC';
  if (host.endsWith('.br')) return 'BR';
  if (host.endsWith('.uy')) return 'UY';
  if (host.endsWith('.ve')) return 'VE';
  if (host.endsWith('.bo')) return 'BO';
  if (host.endsWith('.py')) return 'PY';
  return 'CO';
}

function inferProgramNameFromHtml(html, url) {
  const h1 = cleanText(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? '');
  if (h1 && h1.length >= 4 && h1.length <= 90) {
    return h1.replace(/\s*[-|–]\s*(?:Pontificia|Universidad|UNAL|Uniandes|UCM).*$/i, '').trim();
  }
  const title = cleanText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  if (title) {
    return title.split(/\s*[|–-]\s*/)[0].trim();
  }
  const slug = new URL(url).pathname.split('/').filter(Boolean).pop() || 'Programa';
  return slug.replace(/^carrera-/, '').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Runs local Tesseract OCR over rendered PDF pages when a PDF has no selectable text.
 */
export async function extractOcrPdfText(buf, maxPages = 6) {
  const parser = new PDFParse({ data: buf });
  const shot = await parser.getScreenshot({ scale: 2 });
  await parser.destroy();
  if (!shot?.pages?.length) return '';

  const worker = await createWorker('spa');
  try {
    const chunks = [];
    for (const page of shot.pages.slice(0, maxPages)) {
      const { data: { text } } = await worker.recognize(Buffer.from(page.data));
      if (text) chunks.push(text);
    }
    return chunks.join('\n');
  } finally {
    await worker.terminate();
  }
}

function inferProgramNameFromPdf(text, url) {
  const explicit = text.match(/(?:Carrera en|Programa de|Pregrado en|Plan de estudios(?: de| en)?)\s+([A-ZÁÉÍÓÚÑ][^\n\r.;]{4,70})/i)?.[1];
  if (explicit && !/^[-•]/.test(explicit.trim())) {
    const cleaned = explicit.replace(/\s+Modalidad.*$/i, '').replace(/\s*SNIES.*$/i, '').trim();
    if (cleaned.length >= 4) return cleaned;
  }
  const rawFile = new URL(url).pathname.split('/').pop()?.replace(/\.pdf$/i, '') ?? '';
  let file = rawFile;
  try { file = decodeURIComponent(rawFile); } catch {}
  if (file.length >= 4) {
    return file
      .replace(/^brochure[-_\s]+/i, '')
      .replace(/(?:[-_\s]+(?:presencial|virtual|distancia|nm|plan|malla|pensum|web|\d{1,4}))+$/gi, '')
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return 'Programa académico';
}

/**
 * Universal extractor: fetches any university URL (HTML or PDF) and returns a normalized payload.
 */
export async function fetchUniversalMalla(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; pensums-colombia/1.0)' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} al consultar ${url}`);

  const contentType = res.headers.get('content-type') || '';
  const isPdf = contentType.includes('application/pdf') || /\.pdf(\?|$)/i.test(res.url);

  if (isPdf) {
    const buf = Buffer.from(await res.arrayBuffer());
    const parser = new PDFParse({ data: buf });
    const parsed = await parser.getText();
    await parser.destroy();
    const spatialText = await extractSpatialPdfText(buf).catch(() => null);
    let effectiveText = spatialText || parsed.text;
    let courses = parseCoursesFromText(effectiveText);
    let sourceType = 'pdf';

    if (courses.length === 0) {
      const ocrText = await extractOcrPdfText(buf).catch(() => '');
      if (ocrText.trim().length > 0) {
        const ocrCourses = parseCoursesFromText(ocrText);
        if (ocrCourses.length > 0) {
          courses = ocrCourses;
          effectiveText = `${parsed.text}\n${ocrText}`;
          sourceType = 'pdf-ocr';
        }
      }
    }

    const courseCredits = courses.reduce((a, b) => a + b.credits, 0);
    const planCreditsMatch = effectiveText.match(/\b(\d{2,3})\s*cr[eé]ditos\b/i)?.[1];
    const totalCredits = courseCredits > 0
      ? courseCredits
      : (sumSemesterCredits(options.semesterCredits) || (planCreditsMatch ? Number.parseInt(planCreditsMatch, 10) : 0));
    const maxSem = Math.max(0, ...courses.map((c) => c.semester));
    const sniesInPdf = effectiveText.match(/SNIES\s*[:#]?\s*(\d{3,7})/i)?.[1] || options.snies;
    const pdfProgName = inferProgramNameFromPdf(effectiveText, res.url);
    return {
      sourceType,
      resolvedUrl: res.url,
      sniesInDoc: sniesInPdf,
      detectedProgName: pdfProgName,
      detectedCountry: inferCountryFromUrl(res.url),
      courses,
      semesters: maxSem || 8,
      totalCredits,
    };
  }

  const html = await res.text();
  const sniesInHtml = html.match(/SNIES\s*[:#]?\s*(\d{3,7})/i)?.[1];
  const detectedProgName = inferProgramNameFromHtml(html, res.url);
  const detectedCountry = inferCountryFromUrl(res.url);

  // Specialized adapters when domain matches known clean patterns
  if (/javeriana\.edu\.co\/carrera-/i.test(res.url)) {
    const puj = parsePujHtml(html, {
      sniesCode: options.snies ?? sniesInHtml ?? `PUJ-${res.url.split('/').pop()}`,
      name: options.prog ?? detectedProgName,
      url: res.url,
    });
    return { sourceType: 'puj-html', resolvedUrl: res.url, sniesInDoc: sniesInHtml, detectedProgName, detectedCountry: 'CO', courses: puj.courses, semesters: puj.program.semesters, totalCredits: puj.program.total_credits, university: puj.university };
  }

  if (/ucm\.es\/estudios\/.*-plan/i.test(res.url)) {
    const ucm = await extractUcmPlan(res.url);
    return { sourceType: 'ucm-html', resolvedUrl: res.url, detectedProgName, detectedCountry: 'ES', courses: ucm.courses, semesters: ucm.program.semesters, totalCredits: ucm.program.total_credits, university: ucm.university };
  }

  let courses = parseGenericHtmlMalla(html);
  const semesterCredits = extractSemesterCreditsFromHtml(html);
  const pdfUrl = options.supportPdfUrl || findBestPdfLink(html, res.url);
  if (pdfUrl && (options.supportPdfUrl || courses.length < 5 || !/brochure/i.test(pdfUrl))) {
    try {
      const pdfRes = await fetchUniversalMalla(pdfUrl, {
        ...options,
        supportPdfUrl: undefined,
        snies: options.snies ?? sniesInHtml,
        prog: options.prog ?? detectedProgName,
        semesterCredits: options.semesterCredits ?? semesterCredits,
      });
      if (pdfRes.courses.length > courses.length) {
        return {
          ...pdfRes,
          detectedProgName: detectedProgName || pdfRes.detectedProgName,
          sniesInDoc: pdfRes.sniesInDoc || sniesInHtml,
        };
      }
    } catch {
      if (courses.length < 5) throw new Error(`No se pudo extraer la malla ni del HTML ni del PDF (${pdfUrl}).`);
    }
  }
  const courseCredits = courses.reduce((a, b) => a + b.credits, 0);
  const totalCredits = courseCredits > 0 ? courseCredits : sumSemesterCredits(semesterCredits);
  const maxSem = Math.max(0, ...courses.map((c) => c.semester));

  return {
    sourceType: 'generic-html',
    resolvedUrl: res.url,
    sniesInDoc: sniesInHtml,
    detectedProgName,
    detectedCountry,
    courses,
    semesters: maxSem || 8,
    totalCredits,
  };
}

/**
 * Downloads, extracts, saves JSON, and imports a curriculum URL into the given SQLite DB.
 */
export async function importMallaFromUrl(db, url, options = {}) {
  const { uniQuery, progName, snies, campus, country, savePath, pdfUrl } = options;
  const extracted = await fetchUniversalMalla(url, { snies, prog: progName, supportPdfUrl: pdfUrl });

  if (extracted.courses.length === 0) {
    throw new Error(`No se pudieron detectar materias automáticamente en ${extracted.resolvedUrl} (tipo: ${extracted.sourceType}).`);
  }

  const autoCountry = country || extracted.detectedCountry || 'CO';
  const university = extracted.university ?? resolveUniversityFromDb(db, { uniQuery, url: extracted.resolvedUrl, country: autoCountry });
  const slug = new URL(extracted.resolvedUrl).pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(-30) || 'programa';

  const payload = {
    university: {
      snies_code: university.snies_code ?? undefined,
      ror_id: university.ror_id ?? undefined,
      country_code: university.country_code ?? autoCountry,
      name: university.name,
      short_name: university.short_name,
      city: university.city,
      sector: university.sector,
      website_url: university.website_url,
    },
    program: {
      snies_code: snies || extracted.sniesInDoc || `EXT-${slug.toUpperCase()}`,
      name: progName || extracted.detectedProgName || `Programa (${slug})`,
      modality: 'Presencial',
      campus: campus || university.city,
      semesters: extracted.semesters,
      total_credits: extracted.totalCredits,
      curriculum_url: extracted.resolvedUrl,
    },
    courses: extracted.courses,
  };

  const outJsonPath = savePath ?? join(__dirname, 'data', `extracted_${slug}.json`);
  writeFileSync(outJsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

  const res = importProgramFromPayload(db, payload, { strict: false });
  return {
    sourceType: extracted.sourceType,
    university: university.short_name,
    programId: res.programId,
    programName: payload.program.name,
    summary: res.validation.summary,
    jsonPath: outJsonPath,
  };
}

// CLI: node fetch_malla.mjs <url> [--uni "Nombre"] [--prog "Carrera"] [--snies "1234"] [--campus "Ciudad"] [--country "CO"] [--db pensums.db] [--save data/out.json]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const url = args.find((a) => !a.startsWith('--'));
  if (!url) {
    console.error('Uso: node fetch_malla.mjs <url> [--uni "Universidad"] [--prog "Carrera"] [--snies "codigo"] [--campus "Ciudad"] [--db pensums.db]');
    process.exit(1);
  }

  const getFlag = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 ? args[idx + 1] : undefined;
  };

  const uniQuery = getFlag('--uni');
  const progName = getFlag('--prog');
  const sniesFlag = getFlag('--snies');
  const campus = getFlag('--campus');
  const country = getFlag('--country') ?? 'CO';
  const dbPath = getFlag('--db') ?? join(__dirname, 'pensums.db');
  const savePath = getFlag('--save');

  console.log(`Analizando ${url}...`);
  const extracted = await fetchUniversalMalla(url, { snies: sniesFlag, prog: progName });

  if (extracted.courses.length === 0) {
    console.error(`No se pudieron detectar materias automáticamente en ${extracted.resolvedUrl} (tipo: ${extracted.sourceType}).`);
    process.exit(2);
  }

  const db = openDatabase(dbPath);
  try {
    const university = extracted.university ?? resolveUniversityFromDb(db, { uniQuery, url: extracted.resolvedUrl, country });
    const slug = new URL(extracted.resolvedUrl).pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(-30) || 'programa';
    const payload = {
      university: {
        snies_code: university.snies_code ?? undefined,
        ror_id: university.ror_id ?? undefined,
        country_code: university.country_code ?? country,
        name: university.name,
        short_name: university.short_name,
        city: university.city,
        sector: university.sector,
        website_url: university.website_url,
      },
      program: {
        snies_code: sniesFlag ?? extracted.sniesInDoc ?? `EXT-${slug.toUpperCase()}`,
        name: progName ?? extracted.pageTitle ?? `Programa (${slug})`,
        modality: 'Presencial',
        campus: campus ?? university.city,
        semesters: extracted.semesters,
        total_credits: extracted.totalCredits,
        curriculum_url: extracted.resolvedUrl,
      },
      courses: extracted.courses,
    };

    const outJsonPath = savePath ?? join(__dirname, 'data', `extracted_${slug}.json`);
    writeFileSync(outJsonPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');

    const res = importProgramFromPayload(db, payload, { strict: false });
    console.log(`Listo [${extracted.sourceType}] -> ${university.short_name} · ${payload.program.name}`);
    console.log(`Guardado: ${res.validation.summary.courseCount} materias, ${res.validation.summary.totalCredits} créditos, ${res.validation.summary.semestersCovered} semestres.`);
    console.log(`JSON: ${outJsonPath}`);
  } finally {
    db.close();
  }
}
