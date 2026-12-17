PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS universities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snies_code TEXT UNIQUE,
    ror_id TEXT UNIQUE,
    country_code TEXT NOT NULL DEFAULT 'CO',
    name TEXT NOT NULL,
    short_name TEXT NOT NULL,
    city TEXT NOT NULL,
    sector TEXT CHECK (sector IN ('Pública', 'Privada', 'No especificado')) NOT NULL DEFAULT 'No especificado',
    website_url TEXT
);

CREATE TABLE IF NOT EXISTS programs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    university_id INTEGER NOT NULL,
    snies_code TEXT UNIQUE,
    name TEXT NOT NULL,
    degree_title TEXT,
    modality TEXT DEFAULT 'Presencial',
    campus TEXT,
    semesters INTEGER NOT NULL,
    total_credits INTEGER NOT NULL,
    curriculum_url TEXT,
    tuition_per_semester INTEGER,
    tuition_currency TEXT DEFAULT 'COP',
    tuition_year INTEGER,
    tuition_notes TEXT,
    tuition_url TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    FOREIGN KEY (university_id) REFERENCES universities(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    program_id INTEGER NOT NULL,
    code TEXT,
    name TEXT NOT NULL,
    semester INTEGER NOT NULL,
    credits INTEGER NOT NULL DEFAULT 0,
    component TEXT,
    is_elective INTEGER NOT NULL DEFAULT 0 CHECK (is_elective IN (0, 1)),
    FOREIGN KEY (program_id) REFERENCES programs(id) ON DELETE CASCADE,
    UNIQUE (program_id, code, name, semester)
);

CREATE TABLE IF NOT EXISTS prerequisites (
    course_id INTEGER NOT NULL,
    prerequisite_course_id INTEGER NOT NULL,
    PRIMARY KEY (course_id, prerequisite_course_id),
    FOREIGN KEY (course_id) REFERENCES courses(id) ON DELETE CASCADE,
    FOREIGN KEY (prerequisite_course_id) REFERENCES courses(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_programs_university ON programs(university_id);
CREATE INDEX IF NOT EXISTS idx_courses_program_semester ON courses(program_id, semester);
