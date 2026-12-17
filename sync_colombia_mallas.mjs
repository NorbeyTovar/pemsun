import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openDatabase } from './db.mjs';
import { importProgramFromFile, importProgramFromPayload } from './import_program.mjs';
import { extractPujProgram } from './extract_puj_program.mjs';
import { extractUnalMalla } from './extract_unal_mallas.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PUJ_PROGRAMS = [
  { slug: 'carrera-administracion-de-empresas', sniesCode: '943', name: 'Administración de Empresas', degreeTitle: 'Administrador(a) de Empresas', codePrefix: 'PUJ-ADM' },
  { slug: 'carrera-derecho', sniesCode: '954', name: 'Derecho', degreeTitle: 'Abogado(a)', codePrefix: 'PUJ-DER' },
  { slug: 'carrera-ingenieria-industrial', sniesCode: '946', name: 'Ingeniería Industrial', degreeTitle: 'Ingeniero(a) Industrial', codePrefix: 'PUJ-IND' },
  { slug: 'carrera-economia', sniesCode: '941', name: 'Economía', degreeTitle: 'Economista', codePrefix: 'PUJ-ECO' },
];

const UNAL_TARGETS = [
  { slug: 'admin_empresas', sniesCode: '1104-ADMI', name: 'Administración de Empresas', degreeTitle: 'Administrador(a) de Empresas', outFile: 'unal_palmira_admin.json' },
  { slug: 'ing_ambiental', sniesCode: '1104-IAMB', name: 'Ingeniería Ambiental', degreeTitle: 'Ingeniero(a) Ambiental', outFile: 'unal_palmira_ambiental.json' },
  { slug: 'dis_industrial', sniesCode: '1104-DIND', name: 'Diseño Industrial', degreeTitle: 'Diseñador(a) Industrial', outFile: 'unal_palmira_diseno.json' },
];

const LOCAL_JSONS = [
  { file: 'data/puj_sistemas.json', strict: true },
  { file: 'data/uniminuto_administracion.json', strict: true },
  { file: 'data/uniminuto_sistemas_bogota.json', strict: true },
  { file: 'data/uniandes_sistemas.json', strict: true },
  { file: 'data/uniandes_administracion.json', strict: false },
  { file: 'data/uniandes_derecho.json', strict: true },
  { file: 'data/uniandes_ciencia_datos.json', strict: true },
];

export async function syncColombiaMallas(dbPath = join(__dirname, 'pensums.db')) {
  const db = openDatabase(dbPath);
  const summary = [];

  try {
    // 1. Verified local Colombian JSONs
    for (const item of LOCAL_JSONS) {
      const res = importProgramFromFile(db, join(__dirname, item.file), { strict: item.strict });
      summary.push({
        fuente: 'JSON local',
        programa: item.file,
        materias: res.validation.summary.courseCount,
        creditos: res.validation.summary.totalCredits,
      });
    }

    // 2. Live HTML extraction: UNAL Palmira
    for (const t of UNAL_TARGETS) {
      await extractUnalMalla(t);
      const res = importProgramFromFile(db, join(__dirname, 'data', t.outFile), { strict: true });
      summary.push({
        fuente: 'UNAL HTML',
        programa: t.name,
        materias: res.validation.summary.courseCount,
        creditos: res.validation.summary.totalCredits,
      });
    }

    // 3. Live HTML extraction: PUJ Bogotá
    for (const p of PUJ_PROGRAMS) {
      const payload = await extractPujProgram(p);
      const res = importProgramFromPayload(db, payload, { strict: true });
      summary.push({
        fuente: 'PUJ HTML',
        programa: `PUJ · ${p.name}`,
        materias: res.validation.summary.courseCount,
        creditos: res.validation.summary.totalCredits,
      });
    }
  } finally {
    db.close();
  }

  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dbFlagIdx = process.argv.indexOf('--db');
  const dbPath = dbFlagIdx !== -1 ? process.argv[dbFlagIdx + 1] : join(__dirname, 'pensums.db');
  console.log(`Sincronizando mallas nacionales -> ${dbPath}...`);
  const summary = await syncColombiaMallas(dbPath);
  console.table(summary);
}
