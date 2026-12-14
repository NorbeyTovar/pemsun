import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db.mjs';
import { importProgramFromFile, importProgramFromPayload, validateProgramPayload } from '../import_program.mjs';
import { saveGlobalUniversities } from '../sync_universities_openalex.mjs';
import { importSouthAmericaDataset } from '../import_south_america.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UNAL_JSON = join(__dirname, '..', 'data', 'unal_sistemas.json');
const UNIMINUTO_JSON = join(__dirname, '..', 'data', 'uniminuto_administracion.json');
const UNIMINUTO_SIS_JSON = join(__dirname, '..', 'data', 'uniminuto_sistemas_bogota.json');
const PUJ_JSON = join(__dirname, '..', 'data', 'puj_sistemas.json');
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
