import { openDatabase } from './db.mjs';

const filter = process.argv[2]?.trim() ?? '';
const db = openDatabase();

const summary = db.prepare(`
  SELECT
    u.short_name AS universidad,
    u.sector,
    p.name AS programa,
    p.semesters AS semestres,
    p.total_credits AS creditos_totales,
    COUNT(c.id) AS materias_cargadas
  FROM programs p
  JOIN universities u ON u.id = p.university_id
  LEFT JOIN courses c ON c.program_id = p.id
  WHERE (? = '' OR LOWER(u.short_name) = LOWER(?) OR LOWER(u.name) LIKE '%' || LOWER(?) || '%')
  GROUP BY p.id
  ORDER BY u.short_name
`).all(filter, filter, filter);

console.log('\n=== Resumen de Programas en SQLite ===');
console.table(summary);

const courses = db.prepare(`
  SELECT
    u.short_name AS universidad,
    c.semester AS sem,
    c.code AS codigo,
    c.component AS componente,
    c.name AS materia,
    c.credits AS creditos,
    c.is_elective AS electiva,
    GROUP_CONCAT(pc.name, ', ') AS prerrequisitos
  FROM courses c
  JOIN programs p ON p.id = c.program_id
  JOIN universities u ON u.id = p.university_id
  LEFT JOIN prerequisites pr ON pr.course_id = c.id
  LEFT JOIN courses pc ON pc.id = pr.prerequisite_course_id
  WHERE (? = '' OR LOWER(u.short_name) = LOWER(?) OR LOWER(u.name) LIKE '%' || LOWER(?) || '%')
  GROUP BY c.id
  ORDER BY u.short_name, c.semester, c.component, c.code, c.id
`).all(filter, filter, filter);

console.log('\n=== Materias, Créditos y Prerrequisitos ===');
console.table(courses);

db.close();
