import { openDatabase, upsertUniversity, upsertProgram, replaceProgramCourses } from './db.mjs';

const PROTOTYPE_DATA = [
  {
    university: {
      snies_code: '1101',
      name: 'Universidad Nacional de Colombia',
      short_name: 'UNAL',
      city: 'Bogotá D.C.',
      sector: 'Pública',
      website_url: 'https://unal.edu.co',
    },
    program: {
      snies_code: '20',
      name: 'Ingeniería de Sistemas y Computación',
      degree_title: 'Ingeniero(a) de Sistemas y Computación',
      modality: 'Presencial',
      semesters: 10,
      total_credits: 165,
      curriculum_url: 'https://ingenieria.bogota.unal.edu.co/es/formacion/pregrado/ingenieria-de-sistemas-y-computacion.html',
    },
    courses: [
      { code: '1000004', name: 'Cálculo Diferencial', semester: 1, credits: 4, component: 'Fundamentación' },
      { code: '2015734', name: 'Programación de Computadores', semester: 1, credits: 3, component: 'Disciplinar' },
      { code: '1000003', name: 'Álgebra Lineal', semester: 2, credits: 4, component: 'Fundamentación', prerequisites: ['1000004'] },
      { code: '2016375', name: 'Programación Orientada a Objetos', semester: 2, credits: 3, component: 'Disciplinar', prerequisites: ['2015734'] },
      { code: '2016699', name: 'Estructuras de Datos', semester: 3, credits: 3, component: 'Disciplinar', prerequisites: ['2016375'] },
      { code: '2016353', name: 'Bases de Datos', semester: 4, credits: 3, component: 'Disciplinar', prerequisites: ['2016699'] },
      { code: '2016703', name: 'Ingeniería de Software I', semester: 5, credits: 3, component: 'Disciplinar', prerequisites: ['2016353'] },
    ],
  },
  {
    university: {
      snies_code: '1813',
      name: 'Universidad de los Andes',
      short_name: 'Uniandes',
      city: 'Bogotá D.C.',
      sector: 'Privada',
      website_url: 'https://uniandes.edu.co',
    },
    program: {
      snies_code: '1546',
      name: 'Ingeniería de Sistemas y Computación',
      degree_title: 'Ingeniero(a) de Sistemas y Computación',
      modality: 'Presencial',
      semesters: 8,
      total_credits: 136,
      curriculum_url: 'https://sistemas.uniandes.edu.co/es/isis-pregrado',
    },
    courses: [
      { code: 'ISIS-1221', name: 'Introducción a la Programación', semester: 1, credits: 3, component: 'Básico' },
      { code: 'MATE-1203', name: 'Cálculo Diferencial', semester: 1, credits: 3, component: 'Ciencias Básicas' },
      { code: 'ISIS-1226', name: 'Diseño y Programación Orientada a Objetos', semester: 2, credits: 3, component: 'Básico', prerequisites: ['ISIS-1221'] },
      { code: 'ISIS-1225', name: 'Estructuras de Datos y Algoritmos', semester: 3, credits: 3, component: 'Disciplinar', prerequisites: ['ISIS-1226'] },
      { code: 'ISIS-2304', name: 'Sistemas Transaccionales', semester: 4, credits: 3, component: 'Disciplinar', prerequisites: ['ISIS-1225'] },
      { code: 'ISIS-2603', name: 'Desarrollo de Software en Equipo', semester: 5, credits: 3, component: 'Disciplinar', prerequisites: ['ISIS-1226'] },
    ],
  },
  {
    university: {
      snies_code: '1701',
      name: 'Pontificia Universidad Javeriana',
      short_name: 'PUJ',
      city: 'Bogotá D.C.',
      sector: 'Privada',
      website_url: 'https://www.javeriana.edu.co',
    },
    program: {
      snies_code: '947',
      name: 'Ingeniería de Sistemas',
      degree_title: 'Ingeniero(a) de Sistemas',
      modality: 'Presencial',
      semesters: 9,
      total_credits: 152,
      curriculum_url: 'https://www.javeriana.edu.co/carrera-ingenieria-de-sistemas',
    },
    courses: [
      { code: 'IS-101', name: 'Introducción a la Ingeniería de Sistemas', semester: 1, credits: 2, component: 'Núcleo' },
      { code: 'IS-102', name: 'Pensamiento Algorítmico', semester: 1, credits: 3, component: 'Núcleo' },
      { code: 'IS-201', name: 'Programación Avanzada', semester: 2, credits: 3, component: 'Núcleo', prerequisites: ['IS-102'] },
      { code: 'IS-301', name: 'Estructuras de Datos', semester: 3, credits: 3, component: 'Núcleo', prerequisites: ['IS-201'] },
      { code: 'IS-401', name: 'Bases de Datos', semester: 4, credits: 3, component: 'Núcleo', prerequisites: ['IS-301'] },
      { code: 'IS-501', name: 'Ingeniería de Software', semester: 5, credits: 3, component: 'Núcleo', prerequisites: ['IS-401'] },
    ],
  },
];

const db = openDatabase();

db.exec('BEGIN');
try {
  for (const entry of PROTOTYPE_DATA) {
    const universityId = upsertUniversity(db, entry.university);
    const programId = upsertProgram(db, universityId, entry.program);
    replaceProgramCourses(db, programId, entry.courses);
  }
  db.exec('COMMIT');
  console.log('Base de datos pensums.db inicializada con éxito.');
} catch (err) {
  db.exec('ROLLBACK');
  throw err;
} finally {
  db.close();
}
