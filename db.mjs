import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(__dirname, 'schema.sql');

/**
 * Opens (or creates) the SQLite database and ensures the schema is applied.
 * @param {string} dbPath
 * @returns {DatabaseSync}
 */
export function openDatabase(dbPath = join(__dirname, 'pensums.db')) {
  const db = new DatabaseSync(dbPath);
  const schema = readFileSync(SCHEMA_PATH, 'utf8');
  db.exec(schema);

  // Migrate existing DBs that were created before newer columns existed
  const uniCols = db.prepare('PRAGMA table_info(universities)').all();
  if (!uniCols.some((c) => c.name === 'ror_id')) {
    db.exec('ALTER TABLE universities ADD COLUMN ror_id TEXT');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_universities_ror_id ON universities(ror_id)');
  }
  if (!uniCols.some((c) => c.name === 'country_code')) {
    db.exec("ALTER TABLE universities ADD COLUMN country_code TEXT NOT NULL DEFAULT 'CO'");
  }
  const progCols = db.prepare('PRAGMA table_info(programs)').all();
  const progMigrations = [
    ['campus', 'ALTER TABLE programs ADD COLUMN campus TEXT'],
    ['tuition_per_semester', 'ALTER TABLE programs ADD COLUMN tuition_per_semester INTEGER'],
    ['tuition_currency', "ALTER TABLE programs ADD COLUMN tuition_currency TEXT DEFAULT 'COP'"],
    ['tuition_year', 'ALTER TABLE programs ADD COLUMN tuition_year INTEGER'],
    ['tuition_notes', 'ALTER TABLE programs ADD COLUMN tuition_notes TEXT'],
    ['tuition_url', 'ALTER TABLE programs ADD COLUMN tuition_url TEXT'],
  ];
  for (const [col, sql] of progMigrations) {
    if (!progCols.some((c) => c.name === col)) {
      db.exec(sql);
    }
  }
  return db;
}

/**
 * Inserts or updates a university by snies_code and returns its row id.
 */
export function upsertUniversity(db, uni) {
  if (uni.ror_id) {
    const existing = db.prepare('SELECT id FROM universities WHERE ror_id = ?').get(uni.ror_id);
    if (existing) {
      db.prepare(`
        UPDATE universities SET
          snies_code = COALESCE(snies_code, ?),
          country_code = ?,
          name = ?,
          short_name = ?,
          city = ?,
          sector = ?,
          website_url = ?
        WHERE id = ?
      `).run(
        uni.snies_code ?? null,
        uni.country_code ?? 'CO',
        uni.name,
        uni.short_name,
        uni.city,
        uni.sector,
        uni.website_url ?? null,
        existing.id
      );
      return existing.id;
    }
  }

  const stmt = db.prepare(`
    INSERT INTO universities (snies_code, ror_id, country_code, name, short_name, city, sector, website_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(snies_code) DO UPDATE SET
      ror_id = COALESCE(excluded.ror_id, universities.ror_id),
      country_code = excluded.country_code,
      name = excluded.name,
      short_name = excluded.short_name,
      city = excluded.city,
      sector = excluded.sector,
      website_url = excluded.website_url
    RETURNING id
  `);
  const row = stmt.get(
    uni.snies_code,
    uni.ror_id ?? null,
    uni.country_code ?? 'CO',
    uni.name,
    uni.short_name,
    uni.city,
    uni.sector,
    uni.website_url ?? null
  );
  return row.id;
}

/**
 * Inserts or updates a global university by ror_id (e.g. from ROR or OpenAlex) and returns its row id.
 */
export function upsertUniversityByRor(db, uni) {
  const stmt = db.prepare(`
    INSERT INTO universities (ror_id, country_code, name, short_name, city, sector, website_url)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ror_id) DO UPDATE SET
      country_code = excluded.country_code,
      name = excluded.name,
      short_name = excluded.short_name,
      city = excluded.city,
      website_url = excluded.website_url
    RETURNING id
  `);
  const row = stmt.get(
    uni.ror_id,
    uni.country_code ?? 'CO',
    uni.name,
    uni.short_name,
    uni.city,
    uni.sector ?? 'No especificado',
    uni.website_url ?? null
  );
  return row.id;
}

/**
 * Inserts or updates a program by snies_code and returns its row id.
 */
export function upsertProgram(db, universityId, prog) {
  const stmt = db.prepare(`
    INSERT INTO programs (
      university_id, snies_code, name, degree_title, modality, campus,
      semesters, total_credits, curriculum_url,
      tuition_per_semester, tuition_currency, tuition_year, tuition_notes, tuition_url,
      updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(snies_code) DO UPDATE SET
      university_id = excluded.university_id,
      name = excluded.name,
      degree_title = excluded.degree_title,
      modality = excluded.modality,
      campus = excluded.campus,
      semesters = excluded.semesters,
      total_credits = excluded.total_credits,
      curriculum_url = excluded.curriculum_url,
      tuition_per_semester = excluded.tuition_per_semester,
      tuition_currency = excluded.tuition_currency,
      tuition_year = excluded.tuition_year,
      tuition_notes = excluded.tuition_notes,
      tuition_url = excluded.tuition_url,
      updated_at = datetime('now')
    RETURNING id
  `);
  const row = stmt.get(
    universityId,
    prog.snies_code,
    prog.name,
    prog.degree_title ?? null,
    prog.modality ?? 'Presencial',
    prog.campus ?? null,
    prog.semesters,
    prog.total_credits,
    prog.curriculum_url ?? null,
    prog.tuition_per_semester ?? null,
    prog.tuition_currency ?? 'COP',
    prog.tuition_year ?? null,
    prog.tuition_notes ?? null,
    prog.tuition_url ?? null
  );
  return row.id;
}

/**
 * Replaces courses for a program and inserts their prerequisites.
 */
export function replaceProgramCourses(db, programId, courses) {
  db.prepare('DELETE FROM courses WHERE program_id = ?').run(programId);

  const insertCourse = db.prepare(`
    INSERT INTO courses (program_id, code, name, semester, credits, component, is_elective)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    RETURNING id
  `);

  const codeToId = new Map();
  for (const c of courses) {
    const row = insertCourse.get(
      programId,
      c.code ?? null,
      c.name,
      c.semester,
      c.credits ?? 0,
      c.component ?? null,
      c.is_elective ? 1 : 0
    );
    if (c.code) {
      codeToId.set(c.code, row.id);
    }
  }

  const insertPrereq = db.prepare(`
    INSERT OR IGNORE INTO prerequisites (course_id, prerequisite_course_id)
    VALUES (?, ?)
  `);

  for (const c of courses) {
    if (!c.code || !c.prerequisites?.length) continue;
    const courseId = codeToId.get(c.code);
    for (const prereqCode of c.prerequisites) {
      const prereqId = codeToId.get(prereqCode);
      if (courseId && prereqId) {
        insertPrereq.run(courseId, prereqId);
      }
    }
  }
}
