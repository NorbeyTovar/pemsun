import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db.mjs';
import { importProgramFromFile, importProgramFromPayload, validateProgramPayload } from '../import_program.mjs';
import { saveGlobalUniversities } from '../sync_universities_openalex.mjs';
import { importSouthAmericaDataset } from '../import_south_america.mjs';
import { normalizeSniesIesRow, saveColombianIes } from '../sync_colombia_snies.mjs';
import { parsePujHtml } from '../extract_puj_program.mjs';
import { parseCoursesFromText, parseGenericHtmlMalla, extractSemesterCreditsFromHtml } from '../fetch_malla.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UNAL_JSON = join(__dirname, '..', 'data', 'unal_sistemas.json');
const UNIMINUTO_JSON = join(__dirname, '..', 'data', 'uniminuto_administracion.json');
const UNIMINUTO_SIS_JSON = join(__dirname, '..', 'data', 'uniminuto_sistemas_bogota.json');
const PUJ_JSON = join(__dirname, '..', 'data', 'puj_sistemas.json');
const UNIANDES_JSON = join(__dirname, '..', 'data', 'uniandes_sistemas.json');
const UNIANDES_ADMI_JSON = join(__dirname, '..', 'data', 'uniandes_administracion.json');
const UNIANDES_DCHO_JSON = join(__dirname, '..', 'data', 'uniandes_derecho.json');
const UNIANDES_DATA_JSON = join(__dirname, '..', 'data', 'uniandes_ciencia_datos.json');
const UNAL_ADMI_JSON = join(__dirname, '..', 'data', 'unal_palmira_admin.json');
const UNAL_IAMB_JSON = join(__dirname, '..', 'data', 'unal_palmira_ambiental.json');
const UNAL_DIND_JSON = join(__dirname, '..', 'data', 'unal_palmira_diseno.json');
const UCM_JSON = join(__dirname, '..', 'data', 'ucm_ade.json');

test('importa el pensum completo de UNAL Sistemas (165 créditos, 10 semestres) en modo estricto', () => {
  const db = openDatabase(':memory:');
  try {
    const { universityId, programId, validation } = importProgramFromFile(db, UNAL_JSON, { strict: true });

    assert.ok(universityId > 0);
    assert.ok(programId > 0);
    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 0);
    assert.equal(validation.summary.semestersCovered, 10);
    assert.equal(validation.summary.totalCredits, 165);

    const dbSummary = db.prepare(`
      SELECT
        COUNT(*) AS total_courses,
        SUM(credits) AS total_credits,
        COUNT(DISTINCT semester) AS semesters
      FROM courses
      WHERE program_id = ?
    `).get(programId);

    assert.equal(dbSummary.total_courses, validation.summary.courseCount);
    assert.equal(dbSummary.total_credits, 165);
    assert.equal(dbSummary.semesters, 10);

    // Verifica en SQLite que todo prerrequisito pertenezca a un semestre anterior
    const invalidPrereqs = db.prepare(`
      SELECT c.code AS course, c.semester AS c_sem, p.code AS prereq, p.semester AS p_sem
      FROM prerequisites pr
      JOIN courses c ON c.id = pr.course_id
      JOIN courses p ON p.id = pr.prerequisite_course_id
      WHERE c.program_id = ? AND p.semester >= c.semester
    `).all(programId);

    assert.equal(invalidPrereqs.length, 0);
  } finally {
    db.close();
  }
});

test('es idempotente al re-importar el mismo programa real', () => {
  const db = openDatabase(':memory:');
  try {
    importProgramFromFile(db, UNAL_JSON, { strict: true });
    importProgramFromFile(db, UNAL_JSON, { strict: true });

    const counts = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM universities) AS universities,
        (SELECT COUNT(*) FROM programs) AS programs,
        (SELECT SUM(credits) FROM courses) AS credits
    `).get();

    assert.equal(counts.universities, 1);
    assert.equal(counts.programs, 1);
    assert.equal(counts.credits, 165);
  } finally {
    db.close();
  }
});

test('detecta prerrequisitos huérfanos, ciclos y códigos duplicados', () => {
  const base = {
    university: {
      snies_code: '9999',
      name: 'Universidad de Prueba',
      short_name: 'UPRUEBA',
      city: 'Medellín',
      sector: 'Privada',
    },
    program: {
      snies_code: '8888',
      name: 'Ingeniería de Prueba',
      semesters: 2,
      total_credits: 6,
    },
  };

  // 1. Prerrequisito inexistente
  const orphan = validateProgramPayload({
    ...base,
    courses: [
      { code: 'C1', name: 'Materia 1', semester: 1, credits: 3 },
      { code: 'C2', name: 'Materia 2', semester: 2, credits: 3, prerequisites: ['NO_EXISTE'] },
    ],
  });
  assert.ok(orphan.errors.some((e) => e.includes('prerrequisito inexistente')));

  // 2. Ciclo entre materias (y semestre inválido)
  const cycle = validateProgramPayload({
    ...base,
    courses: [
      { code: 'A', name: 'Materia A', semester: 1, credits: 3, prerequisites: ['B'] },
      { code: 'B', name: 'Materia B', semester: 2, credits: 3, prerequisites: ['A'] },
    ],
  });
  assert.ok(cycle.errors.some((e) => e.includes('ciclo')));

  // 3. Código duplicado
  const dup = validateProgramPayload({
    ...base,
    courses: [
      { code: 'C1', name: 'Materia 1', semester: 1, credits: 3 },
      { code: 'C1', name: 'Materia 1 Repetida', semester: 2, credits: 3 },
    ],
  });
  assert.ok(dup.errors.some((e) => e.includes('duplicado')));
});

test('advierte cuando la suma de créditos no coincide con total_credits y falla en modo estricto', () => {
  const db = openDatabase(':memory:');
  try {
    const payload = {
      university: {
        snies_code: '9999',
        name: 'Universidad de Prueba',
        short_name: 'UPRUEBA',
        city: 'Cali',
        sector: 'Pública',
      },
      program: {
        snies_code: '7777',
        name: 'Ingeniería de Prueba',
        semesters: 1,
        total_credits: 10,
      },
      courses: [
        { code: 'C1', name: 'Materia 1', semester: 1, credits: 3 },
      ],
    };

    assert.throws(
      () => importProgramFromPayload(db, payload, { strict: true }),
      /Advertencias en modo estricto/
    );

    const res = importProgramFromPayload(db, payload, { strict: false });
    assert.equal(res.validation.warnings.length, 1);
  } finally {
    db.close();
  }
});

test('importa el pensum oficial de UNIMINUTO Administración de Empresas (SNIES 90805, 147 créditos)', () => {
  const db = openDatabase(':memory:');
  try {
    const { universityId, programId, validation } = importProgramFromFile(db, UNIMINUTO_JSON, { strict: true });

    assert.ok(universityId > 0);
    assert.ok(programId > 0);
    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 0);
    assert.equal(validation.summary.courseCount, 59);
    assert.equal(validation.summary.totalCredits, 147);

    const components = db.prepare(`
      SELECT component, COUNT(*) AS materias, SUM(credits) AS creditos
      FROM courses
      WHERE program_id = ?
      GROUP BY component
      ORDER BY component
    `).all(programId);

    const byComp = Object.fromEntries(components.map((r) => [r.component, r.creditos]));
    assert.equal(byComp['Básico Profesional - General'], 16);
    assert.equal(byComp['Básico Profesional - Específico'], 31);
    assert.equal(byComp['Minuto de Dios'], 20);
    assert.equal(byComp['Profesional'], 61);
    assert.equal(byComp['Profesional Complementario'], 19);
  } finally {
    db.close();
  }
});

test('guarda universidades globales por ror_id sin duplicados', () => {
  const db = openDatabase(':memory:');
  try {
    const sample = [
      {
        ror_id: 'https://ror.org/059yx9a68',
        country_code: 'CO',
        name: 'National University of Colombia',
        short_name: 'UNAL',
        city: 'Bogotá',
        website_url: 'https://unal.edu.co',
      },
      {
        ror_id: 'https://ror.org/042nb2s44',
        country_code: 'US',
        name: 'Massachusetts Institute of Technology',
        short_name: 'MIT',
        city: 'Cambridge',
        website_url: 'https://web.mit.edu',
      },
    ];

    saveGlobalUniversities(db, sample);
    saveGlobalUniversities(db, sample);

    const rows = db.prepare('SELECT country_code, short_name, ror_id FROM universities ORDER BY country_code').all();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].country_code, 'CO');
    assert.equal(rows[1].country_code, 'US');
  } finally {
    db.close();
  }
});

test('importa el grado oficial de UCM ADE (España, 64 asignaturas, 4 cursos)', () => {
  const db = openDatabase(':memory:');
  try {
    const { universityId, programId, validation } = importProgramFromFile(db, UCM_JSON, { strict: false });

    assert.ok(universityId > 0);
    assert.ok(programId > 0);
    assert.equal(validation.errors.length, 0);
    assert.equal(validation.summary.courseCount, 64);
    assert.equal(validation.summary.semestersCovered, 4);
    assert.equal(validation.summary.totalCredits, 324);

    const uni = db.prepare('SELECT country_code, ror_id FROM universities WHERE id = ?').get(universityId);
    assert.equal(uni.country_code, 'ES');
    assert.equal(uni.ror_id, 'https://ror.org/02p0gd045');
  } finally {
    db.close();
  }
});

test('importa el pensum oficial de UNIMINUTO Ingeniería de Sistemas Bogotá (SNIES 110700, 144 créditos)', () => {
  const db = openDatabase(':memory:');
  try {
    const { programId, validation } = importProgramFromFile(db, UNIMINUTO_SIS_JSON, { strict: true });

    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 0);
    assert.equal(validation.summary.courseCount, 52);
    assert.equal(validation.summary.totalCredits, 144);

    const prog = db.prepare('SELECT campus, modality FROM programs WHERE id = ?').get(programId);
    assert.equal(prog.campus, 'Bogotá D.C.');
    assert.equal(prog.modality, 'A Distancia');
  } finally {
    db.close();
  }
});

test('importa el pensum completo de PUJ Ingeniería de Sistemas (SNIES 947, 138 créditos, 8 semestres)', () => {
  const db = openDatabase(':memory:');
  try {
    const { programId, validation } = importProgramFromFile(db, PUJ_JSON, { strict: true });

    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 0);
    assert.equal(validation.summary.courseCount, 52);
    assert.equal(validation.summary.totalCredits, 138);
    assert.equal(validation.summary.semestersCovered, 8);

    const prog = db.prepare('SELECT campus, semesters FROM programs WHERE id = ?').get(programId);
    assert.equal(prog.campus, 'Bogotá D.C.');
    assert.equal(prog.semesters, 8);
  } finally {
    db.close();
  }
});

test('cubre los 12 países de Suramérica con al menos un programa de Ingeniería de Sistemas / Computación', () => {
  const db = openDatabase(':memory:');
  try {
    importProgramFromFile(db, PUJ_JSON, { strict: true });
    importSouthAmericaDataset(db);

    const countries = db.prepare(`
      SELECT DISTINCT u.country_code
      FROM programs p
      JOIN universities u ON u.id = p.university_id
      ORDER BY u.country_code
    `).all().map((r) => r.country_code);

    assert.deepEqual(countries, ['AR', 'BO', 'BR', 'CL', 'CO', 'EC', 'GY', 'PE', 'PY', 'SR', 'UY', 'VE']);
  } finally {
    db.close();
  }
});

test('normaliza e importa IES oficiales de Colombia desde SNIES preservando siglas existentes', () => {
  const db = openDatabase(':memory:');
  try {
    importProgramFromFile(db, PUJ_JSON, { strict: true });
    const normalized = normalizeSniesIesRow({
      c_digo_instituci_n: '1701',
      nombre_instituci_n: 'PONTIFICIA UNIVERSIDAD JAVERIANA',
      sector: 'Privado',
      municipio_domicilio: 'Bogotá, D.C.',
      p_gina_web: 'www.javeriana.edu.co',
    });
    assert.equal(normalized.sector, 'Privada');
    assert.equal(normalized.website_url, 'https://www.javeriana.edu.co');

    const extra = normalizeSniesIesRow({
      c_digo_instituci_n: '1123',
      nombre_instituci_n: 'UNIVERSIDAD POPULAR DEL CESAR',
      sector: 'Oficial',
      municipio_domicilio: 'Aguachica',
      p_gina_web: 'www.unicesar.edu.co',
    });
    assert.equal(extra.sector, 'Pública');

    saveColombianIes(db, [normalized, extra]);
    const puj = db.prepare('SELECT short_name FROM universities WHERE snies_code = ?').get('1701');
    const upc = db.prepare('SELECT short_name, sector FROM universities WHERE snies_code = ?').get('1123');
    assert.equal(puj.short_name, 'PUJ');
    assert.equal(upc.short_name, 'UPC');
    assert.equal(upc.sector, 'Pública');
  } finally {
    db.close();
  }
});

test('importa el pensum completo 2026-20 de Uniandes ISIS (134 créditos, 8 semestres) con derechos pecuniarios', () => {
  const db = openDatabase(':memory:');
  try {
    const { programId, validation } = importProgramFromFile(db, UNIANDES_JSON, { strict: true });

    assert.equal(validation.errors.length, 0);
    assert.equal(validation.warnings.length, 0);
    assert.equal(validation.summary.courseCount, 53);
    assert.equal(validation.summary.totalCredits, 134);
    assert.equal(validation.summary.semestersCovered, 8);

    const prog = db.prepare('SELECT tuition_per_semester, tuition_currency, tuition_year FROM programs WHERE id = ?').get(programId);
    assert.equal(prog.tuition_per_semester, 28690000);
    assert.equal(prog.tuition_currency, 'COP');
    assert.equal(prog.tuition_year, 2027);
  } finally {
    db.close();
  }
});

test('importa Administración (134 cr), Derecho (159 cr) y Ciencia de Datos (124 cr) de Uniandes', () => {
  const db = openDatabase(':memory:');
  try {
    const admi = importProgramFromFile(db, UNIANDES_ADMI_JSON, { strict: false });
    assert.equal(admi.validation.errors.length, 0);
    assert.equal(admi.validation.summary.courseCount, 50);
    assert.equal(admi.validation.summary.semestersCovered, 8);

    const dcho = importProgramFromFile(db, UNIANDES_DCHO_JSON, { strict: true });
    assert.equal(dcho.validation.summary.courseCount, 49);
    assert.equal(dcho.validation.summary.totalCredits, 159);
    assert.equal(dcho.validation.summary.semestersCovered, 9);

    const data = importProgramFromFile(db, UNIANDES_DATA_JSON, { strict: true });
    assert.equal(data.validation.summary.courseCount, 41);
    assert.equal(data.validation.summary.totalCredits, 124);
    assert.equal(data.validation.summary.semestersCovered, 8);
  } finally {
    db.close();
  }
});

test('importa 3 pregrados oficiales de UNAL Palmira con prerrequisitos desde mallas interactivas', () => {
  const db = openDatabase(':memory:');
  try {
    const admi = importProgramFromFile(db, UNAL_ADMI_JSON, { strict: true });
    assert.equal(admi.validation.summary.courseCount, 53);
    assert.equal(admi.validation.summary.totalCredits, 160);
    assert.equal(admi.validation.summary.semestersCovered, 10);

    const iamb = importProgramFromFile(db, UNAL_IAMB_JSON, { strict: true });
    assert.equal(iamb.validation.summary.courseCount, 51);
    assert.equal(iamb.validation.summary.totalCredits, 161);

    const dind = importProgramFromFile(db, UNAL_DIND_JSON, { strict: true });
    assert.equal(dind.validation.summary.courseCount, 58);
    assert.equal(dind.validation.summary.totalCredits, 174);

    const prereqCount = db.prepare('SELECT COUNT(*) AS cnt FROM prerequisites').get().cnt;
    assert.ok(prereqCount >= 20);
  } finally {
    db.close();
  }
});

test('parsePujHtml extrae semestres, créditos exactos y electivas de una página PUJ', () => {
  const sampleHtml = `
    <div>Año 1</div>
    <div>Semestre 1</div>
    <div>Cálculo I</div>
    <div>Introducción</div>
    <div>Electiva I</div>
    <div>9</div><div>Créditos</div>
    <div>Semestre 2</div>
    <div>Cálculo II</div>
    <div>Microeconomía</div>
    <div>6</div><div>Créditos</div>
    /* css end */
  `;
  const payload = parsePujHtml(sampleHtml, {
    sniesCode: '999',
    name: 'Economía Prueba',
    url: 'https://www.javeriana.edu.co/carrera-economia',
    codePrefix: 'PUJ-ECO',
  });
  assert.equal(payload.program.semesters, 2);
  assert.equal(payload.program.total_credits, 15);
  assert.equal(payload.courses.length, 5);
  assert.equal(payload.courses[2].is_elective, true);
});

test('fetch_malla parsea tablas HTML genéricas y texto por semestres', () => {
  const htmlTable = `
    <table>
      <tr><th>Código</th><th>Asignatura</th><th>Créditos</th><th>Semestre</th></tr>
      <tr><td>SIS-101</td><td>Introducción a Sistemas</td><td>3</td><td>1</td></tr>
      <tr><td>MAT-102</td><td>Cálculo Diferencial</td><td>4</td><td>1</td></tr>
      <tr><td>SIS-201</td><td>Estructuras de Datos</td><td>3</td><td>2</td></tr>
      <tr><td>ELE-202</td><td>Electiva Profesional I</td><td>2</td><td>2</td></tr>
      <tr><td>SIS-301</td><td>Bases de Datos</td><td>3</td><td>3</td></tr>
    </table>
  `;
  const fromTable = parseGenericHtmlMalla(htmlTable);
  assert.equal(fromTable.length, 5);
  assert.equal(fromTable[0].code, 'SIS-101');
  assert.equal(fromTable[3].is_elective, true);

  const textPlan = `
    Semestre 1
    MAT101 Cálculo I 4 créditos
    PROG101 Programación Básica 3 créditos
    Semestre 2
    PROG201 Programación Orientada a Objetos 3
  `;
  const fromText = parseCoursesFromText(textPlan);
  assert.equal(fromText.length, 3);
  assert.equal(fromText[0].semester, 1);
  assert.equal(fromText[0].credits, 4);
  assert.equal(fromText[2].semester, 2);

  const eanText = `
    S Cr. 3 Cálculo Diferencial Nuclear
    C Cr. 3 Ingenium for a Better World Nuclear
    S Cr. 4 Ciudadano Global y Ético Transversal
    C Cr. 3 Electiva I Electiva
    S Cr. 3 Proyecto de Grado Req. grado
    Cr. 3 Cálculo Integral Nuclear Cr. 3 Física Mecánica Nuclear
    Cr. 3 Química General Nuclear Cr. 3 Álgebra Lineal Nuclear
    Cr. 3 Algoritmos y Programación Nuclear Cr. 2 Real Maths Transversal
    Semestre 1 Semestre 2
  `;
  const fromEan = parseCoursesFromText(eanText);
  assert.equal(fromEan.length, 11);
  assert.equal(fromEan[0].name, 'Cálculo Diferencial');
  assert.equal(fromEan[0].credits, 3);
  assert.equal(fromEan[3].is_elective, true);

  const ustaText = `
    PRIMER SEMESTRE
    - Fundamentos del proyecto I
    - Teoría e historia I: fundamentos
    de la arquitectura, el arte y el diseño
    - Expresión I
    SEGUNDO SEMESTRE
    - Fundamentos del proyecto II
    - Geometría descriptiva II
    - Optativa I
  `;
  const fromUsta = parseCoursesFromText(ustaText);
  assert.equal(fromUsta.length, 6);
  assert.equal(fromUsta[0].semester, 1);
  assert.equal(fromUsta[1].name, 'Teoría e historia I: fundamentos de la arquitectura, el arte y el diseño');
  assert.equal(fromUsta[3].semester, 2);
  assert.equal(fromUsta[5].is_elective, true);

  const ustaHtml = `
    <div class="timeline-event__summary">
      <h3 class="h5">I semestre</h3>
      <p><strong>17 Créditos académicos&nbsp;</strong></p>
    </div>
    <div class="timeline-event__summary">
      <h3 class="h5">VIII semestre</h3>
      <p><strong>18 Créditos académicos</strong></p>
    </div>
  `;
  const semCredits = extractSemesterCreditsFromHtml(ustaHtml);
  assert.deepEqual(semCredits, { 1: 17, 8: 18 });
});
