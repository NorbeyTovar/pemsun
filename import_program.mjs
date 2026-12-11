import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { openDatabase, upsertUniversity, upsertUniversityByRor, upsertProgram, replaceProgramCourses } from './db.mjs';

/**
 * Validates a normalized university + program + courses payload before DB ingestion.
 * @param {object} payload
 * @returns {{ errors: string[], warnings: string[], summary: { courseCount: number, totalCredits: number, semestersCovered: number } }}
 */
export function validateProgramPayload(payload) {
  const errors = [];
  const warnings = [];

  if (!payload || typeof payload !== 'object') {
    return {
      errors: ['El payload debe ser un objeto JSON válido.'],
      warnings,
      summary: { courseCount: 0, totalCredits: 0, semestersCovered: 0 },
    };
  }

  const { university, program, courses } = payload;

  if ((!university?.snies_code && !university?.ror_id) || !university?.name || !university?.short_name || !university?.city || !university?.sector) {
    errors.push('Faltan campos obligatorios en university (snies_code o ror_id, name, short_name, city, sector).');
  } else if (!['Pública', 'Privada', 'No especificado'].includes(university.sector)) {
    errors.push(`Sector inválido en university: "${university.sector}". Debe ser "Pública", "Privada" o "No especificado".`);
  }

  if (!program?.snies_code || !program?.name || !Number.isInteger(program?.semesters) || program.semesters < 1) {
    errors.push('Faltan campos obligatorios o inválidos en program (snies_code, name, semesters >= 1).');
  }
  if (!Number.isInteger(program?.total_credits) || program.total_credits < 1) {
    errors.push('program.total_credits debe ser un entero positivo.');
  }

  if (!Array.isArray(courses) || courses.length === 0) {
    errors.push('courses debe ser un arreglo no vacío.');
    return {
      errors,
      warnings,
      summary: { courseCount: 0, totalCredits: 0, semestersCovered: 0 },
    };
  }

  const codeMap = new Map();
  const semesters = new Set();
  let totalCredits = 0;

  for (let i = 0; i < courses.length; i++) {
    const c = courses[i];
    const label = c.code ? `${c.code} (${c.name ?? 'sin nombre'})` : `índice ${i}`;

    if (!c.name || typeof c.name !== 'string') {
      errors.push(`Materia en ${label} no tiene nombre válido.`);
    }
    if (!Number.isInteger(c.semester) || c.semester < 0 || (program?.semesters && c.semester > program.semesters)) {
      errors.push(`Materia ${label} tiene semestre inválido: ${c.semester}.`);
    } else if (c.semester > 0) {
      semesters.add(c.semester);
    }
    if (!Number.isInteger(c.credits) || c.credits < 0) {
      errors.push(`Materia ${label} tiene créditos inválidos: ${c.credits}.`);
    } else {
      totalCredits += c.credits;
    }

    if (c.code) {
      if (codeMap.has(c.code)) {
        errors.push(`Código de materia duplicado: "${c.code}".`);
      } else {
        codeMap.set(c.code, c);
      }
    }
  }

  // Validate prerequisites exist and point to earlier semesters
  for (const c of courses) {
    if (!Array.isArray(c.prerequisites) || c.prerequisites.length === 0) continue;
    if (!c.code) {
      errors.push(`La materia "${c.name}" define prerrequisitos pero no tiene código.`);
      continue;
    }
    for (const prereqCode of c.prerequisites) {
      const prereq = codeMap.get(prereqCode);
      if (!prereq) {
        errors.push(`Materia ${c.code} referencia un prerrequisito inexistente: "${prereqCode}".`);
        continue;
      }
      if (prereq.code === c.code) {
        errors.push(`Materia ${c.code} se referencia a sí misma como prerrequisito.`);
      } else if (prereq.semester >= c.semester) {
        errors.push(
          `Prerrequisito en semestre inválido: ${c.code} (sem ${c.semester}) depende de ${prereq.code} (sem ${prereq.semester}).`
        );
      }
    }
  }

  // Detect cycles in prerequisite graph
  const visiting = new Set();
  const visited = new Set();
  function hasCycle(code) {
    if (visiting.has(code)) return true;
    if (visited.has(code)) return false;
    visiting.add(code);
    const course = codeMap.get(code);
    for (const prereqCode of course?.prerequisites ?? []) {
      if (codeMap.has(prereqCode) && hasCycle(prereqCode)) {
        return true;
      }
    }
    visiting.delete(code);
    visited.add(code);
    return false;
  }

  for (const code of codeMap.keys()) {
    if (hasCycle(code)) {
      errors.push(`Se detectó un ciclo en los prerrequisitos que involucra la materia ${code}.`);
      break;
    }
  }

  if (Number.isInteger(program?.total_credits) && totalCredits !== program.total_credits) {
    warnings.push(
      `La suma de créditos de las materias (${totalCredits}) difiere de program.total_credits (${program.total_credits}).`
    );
  }

  if (Number.isInteger(program?.semesters) && semesters.size > 0 && semesters.size < program.semesters) {
    warnings.push(
      `Solo hay materias en ${semesters.size} de los ${program.semesters} semestres declarados.`
    );
  }

  return {
    errors,
    warnings,
    summary: {
      courseCount: courses.length,
      totalCredits,
      semestersCovered: semesters.size,
    },
  };
}

/**
 * Validates and imports a program payload into SQLite inside a transaction.
 */
export function importProgramFromPayload(db, payload, { strict = false } = {}) {
  const validation = validateProgramPayload(payload);
  if (validation.errors.length > 0) {
    throw new Error(`Errores de validación:\n- ${validation.errors.join('\n- ')}`);
  }
  if (strict && validation.warnings.length > 0) {
    throw new Error(`Advertencias en modo estricto:\n- ${validation.warnings.join('\n- ')}`);
  }

  db.exec('BEGIN');
  try {
    const universityId = payload.university.snies_code
      ? upsertUniversity(db, payload.university)
      : upsertUniversityByRor(db, payload.university);
    const programId = upsertProgram(db, universityId, payload.program);
    replaceProgramCourses(db, programId, payload.courses);
    db.exec('COMMIT');
    return { universityId, programId, validation };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * Reads a JSON file and imports its program payload into SQLite.
 */
export function importProgramFromFile(db, filePath, options = {}) {
  const raw = readFileSync(filePath, 'utf8');
  const payload = JSON.parse(raw);
  return importProgramFromPayload(db, payload, options);
}

// CLI entrypoint: node import_program.mjs <jsonPath> [--db <dbPath>] [--strict]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const jsonPath = args.find((a) => !a.startsWith('--'));
  if (!jsonPath) {
    console.error('Uso: node import_program.mjs <ruta-json> [--db <ruta-db>] [--strict]');
    process.exit(1);
  }

  const dbFlagIdx = args.indexOf('--db');
  const dbPath = dbFlagIdx !== -1 ? args[dbFlagIdx + 1] : undefined;
  const strict = args.includes('--strict');

  const db = openDatabase(dbPath);
  try {
    const { programId, validation } = importProgramFromFile(db, jsonPath, { strict });
    console.log(
      `Programa importado (id=${programId}): ${validation.summary.courseCount} materias, ${validation.summary.totalCredits} créditos, ${validation.summary.semestersCovered} semestres.`
    );
    if (validation.warnings.length > 0) {
      console.warn('Advertencias:\n- ' + validation.warnings.join('\n- '));
    }
  } finally {
    db.close();
  }
}
