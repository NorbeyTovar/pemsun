import http from 'node:http';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);

const DB_FILES = {
  local: join(__dirname, 'pensums.db'),
  global: join(__dirname, 'pensums_global.db'),
};

function readDbSnapshot(dbKey) {
  const dbPath = DB_FILES[dbKey] ?? DB_FILES.local;
  if (!existsSync(dbPath)) {
    return { dbKey, exists: false, universities: [], programs: [], courses: [] };
  }

  const db = openDatabase(dbPath);
  try {
    const rawUniversities = db.prepare(`
      SELECT *
      FROM universities
      ORDER BY name
    `).all();
    const universities = rawUniversities.map((u) => ({
      ...u,
      ror_id: u.ror_id ?? null,
      country_code: u.country_code ?? 'CO',
    }));

    const hasCountryCode = rawUniversities.length === 0 || 'country_code' in rawUniversities[0];
    const programs = db.prepare(`
      SELECT p.id, p.university_id, p.snies_code, p.name, p.degree_title, p.modality, p.campus,
             p.semesters, p.total_credits, p.curriculum_url, p.updated_at,
             u.short_name AS university_short_name, u.name AS university_name,
             ${hasCountryCode ? 'u.country_code' : "'CO' AS country_code"}
      FROM programs p
      JOIN universities u ON u.id = p.university_id
      ORDER BY u.short_name, p.name
    `).all();

    const courses = db.prepare(`
      SELECT c.id, c.program_id, c.code, c.name, c.semester, c.credits, c.component, c.is_elective,
             GROUP_CONCAT(pc.name, ' | ') AS prerequisites
      FROM courses c
      LEFT JOIN prerequisites pr ON pr.course_id = c.id
      LEFT JOIN courses pc ON pc.id = pr.prerequisite_course_id
      GROUP BY c.id
      ORDER BY c.program_id, c.semester, c.component, c.code, c.id
    `).all();

    return { dbKey, exists: true, universities, programs, courses };
  } finally {
    db.close();
  }
}

const HTML_PAGE = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Visor de Pensums Universitarios</title>
  <style>
    :root {
      --bg: #0f172a;
      --panel: #1e293b;
      --card: #0b1220;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
      --accent-2: #818cf8;
      --green: #34d399;
      --amber: #fbbf24;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 16px 24px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
    }
    header h1 { margin: 0; font-size: 1.15rem; }
    .db-tabs { display: flex; gap: 8px; }
    .btn {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 8px 14px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 0.9rem;
    }
    .btn.active {
      background: var(--accent);
      color: #082f49;
      border-color: var(--accent);
      font-weight: 600;
    }
    .container { max-width: 1360px; margin: 0 auto; padding: 20px 24px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .kpi .label { color: var(--muted); font-size: 0.8rem; }
    .kpi .val { font-size: 1.6rem; font-weight: 700; margin-top: 4px; color: var(--accent); }
    .layout {
      display: grid;
      grid-template-columns: 320px 1fr;
      gap: 20px;
      align-items: start;
    }
    @media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
    .sidebar {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
    }
    .search {
      width: 100%;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--text);
      margin-bottom: 12px;
    }
    .prog-item {
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid transparent;
      cursor: pointer;
      margin-bottom: 6px;
      background: var(--card);
    }
    .prog-item:hover { border-color: var(--border); }
    .prog-item.active { border-color: var(--accent); background: #0c2238; }
    .prog-title { font-weight: 600; font-size: 0.92rem; }
    .prog-sub { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
    .main {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      min-height: 400px;
    }
    .meta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 10px 0 18px;
    }
    .pill {
      font-size: 0.78rem;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .pill strong { color: var(--text); }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 14px;
    }
    .group-col {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
    }
    .group-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 8px;
      margin-bottom: 10px;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
      font-size: 0.9rem;
      color: var(--accent-2);
    }
    .course {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 10px;
      margin-bottom: 8px;
      font-size: 0.84rem;
    }
    .course:last-child { margin-bottom: 0; }
    .course-top { display: flex; justify-content: space-between; gap: 8px; font-weight: 600; }
    .course-meta { color: var(--muted); font-size: 0.75rem; margin-top: 4px; display: flex; flex-wrap: wrap; gap: 6px; }
    .badge-el { color: var(--amber); }
    .prereq { color: var(--green); font-size: 0.75rem; margin-top: 4px; }
    .uni-table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 0.85rem; }
    .uni-table th, .uni-table td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    .uni-table th { color: var(--muted); font-weight: 600; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .section-title { margin: 22px 0 8px; font-size: 1rem; color: var(--muted); }
  </style>
</head>
<body>
  <header>
    <h1>Visor de Pensums Universitarios</h1>
    <div class="db-tabs">
      <button class="btn active" id="btn-local" onclick="loadDb('local')">Colombia (pensums.db)</button>
      <button class="btn" id="btn-global" onclick="loadDb('global')">Global CO + ES (pensums_global.db)</button>
    </div>
  </header>

  <div class="container">
    <div class="kpis" id="kpis"></div>
    <div class="layout">
      <aside class="sidebar">
        <input class="search" id="search" type="search" placeholder="Filtrar programa o universidad..." oninput="renderSidebar()" />
        <div id="program-list"></div>
      </aside>
      <main class="main" id="main"></main>
    </div>
  </div>

  <script>
    let state = { db: 'local', data: null, selectedProgramId: null };

    async function loadDb(dbKey) {
      state.db = dbKey;
      document.getElementById('btn-local').classList.toggle('active', dbKey === 'local');
      document.getElementById('btn-global').classList.toggle('active', dbKey === 'global');
      const res = await fetch('/api/data?db=' + encodeURIComponent(dbKey));
      state.data = await res.json();
      state.selectedProgramId = state.data.programs[0]?.id ?? null;
      renderAll();
    }

    function renderAll() {
      renderKpis();
      renderSidebar();
      renderMain();
    }

    function renderKpis() {
      const { universities, programs, courses } = state.data;
      const countries = new Set(universities.map(u => u.country_code)).size;
      document.getElementById('kpis').innerHTML = [
        ['Universidades', universities.length],
        ['Programas con malla', programs.length],
        ['Materias cargadas', courses.length],
        ['Países', countries],
      ].map(([label, val]) =>
        '<div class="kpi"><div class="label">' + label + '</div><div class="val">' + val + '</div></div>'
      ).join('');
    }

    function renderSidebar() {
      const q = document.getElementById('search').value.trim().toLowerCase();
      const programs = state.data.programs.filter(p =>
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.university_short_name.toLowerCase().includes(q) ||
        p.university_name.toLowerCase().includes(q)
      );
      const list = document.getElementById('program-list');
      if (programs.length === 0) {
        list.innerHTML = '<div class="prog-sub">No hay programas con malla que coincidan.</div>';
        return;
      }
      list.innerHTML = programs.map(p =>
        '<div class="prog-item ' + (p.id === state.selectedProgramId ? 'active' : '') + '" onclick="selectProgram(' + p.id + ')">' +
          '<div class="prog-title">' + escapeHtml(p.university_short_name) + ' · ' + escapeHtml(p.name) + '</div>' +
          '<div class="prog-sub">' + escapeHtml(p.country_code) + (p.campus ? ' · ' + escapeHtml(p.campus) : '') + ' · ' + p.total_credits + ' créditos · ' + p.modality + '</div>' +
        '</div>'
      ).join('');
    }

    function selectProgram(id) {
      state.selectedProgramId = id;
      renderSidebar();
      renderMain();
    }

    function renderMain() {
      const main = document.getElementById('main');
      const prog = state.data.programs.find(p => p.id === state.selectedProgramId);
      let html = '';

      if (prog) {
        const courses = state.data.courses.filter(c => c.program_id === prog.id);
        const sumCredits = courses.reduce((a, b) => a + b.credits, 0);
        const hasSemesters = courses.some(c => c.semester > 0);

        html += '<h2 style="margin:0">' + escapeHtml(prog.name) + '</h2>';
        html += '<div style="color:var(--muted);margin-top:4px">' + escapeHtml(prog.university_name) + ' (' + escapeHtml(prog.country_code) + ')</div>';
        html += '<div class="meta-row">' +
          '<span class="pill">Código: <strong>' + escapeHtml(prog.snies_code || 'N/A') + '</strong></span>' +
          (prog.campus ? '<span class="pill">Sede / Ciudad: <strong>' + escapeHtml(prog.campus) + '</strong></span>' : '') +
          '<span class="pill">Modalidad: <strong>' + escapeHtml(prog.modality) + '</strong></span>' +
          '<span class="pill">Periodos: <strong>' + prog.semesters + '</strong></span>' +
          '<span class="pill">Créditos plan: <strong>' + prog.total_credits + '</strong> (cargados: ' + sumCredits + ')</span>' +
          '<span class="pill">Materias: <strong>' + courses.length + '</strong></span>' +
          (prog.curriculum_url ? '<span class="pill"><a href="' + escapeHtml(prog.curriculum_url) + '" target="_blank" rel="noreferrer">Fuente oficial ↗</a></span>' : '') +
        '</div>';

        const groups = new Map();
        for (const c of courses) {
          const key = hasSemesters ? ('Periodo / Curso ' + c.semester) : (c.component || 'General');
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(c);
        }

        html += '<div class="grid">';
        for (const [groupName, items] of groups.entries()) {
          const groupCredits = items.reduce((a, b) => a + b.credits, 0);
          html += '<div class="group-col">' +
            '<div class="group-head"><span>' + escapeHtml(groupName) + '</span><span>' + groupCredits + ' cr</span></div>' +
            items.map(c =>
              '<div class="course">' +
                '<div class="course-top"><span>' + escapeHtml(c.name) + '</span><span>' + c.credits + ' cr</span></div>' +
                '<div class="course-meta">' +
                  (c.code ? '<span>#' + escapeHtml(c.code) + '</span>' : '') +
                  (c.component ? '<span>' + escapeHtml(c.component) + '</span>' : '') +
                  (c.is_elective ? '<span class="badge-el">★ Electiva</span>' : '') +
                '</div>' +
                (c.prerequisites ? '<div class="prereq">Prerreq: ' + escapeHtml(c.prerequisites) + '</div>' : '') +
              '</div>'
            ).join('') +
          '</div>';
        }
        html += '</div>';
      } else {
        html += '<p style="color:var(--muted)">Selecciona un programa para ver su malla.</p>';
      }

      html += '<h3 class="section-title">Todas las universidades en esta base (' + state.data.universities.length + ')</h3>';
      html += '<table class="uni-table"><thead><tr><th>País</th><th>Sigla</th><th>Universidad</th><th>Ciudad</th><th>Web</th></tr></thead><tbody>' +
        state.data.universities.map(u =>
          '<tr><td>' + escapeHtml(u.country_code) + '</td><td>' + escapeHtml(u.short_name) + '</td><td>' + escapeHtml(u.name) + '</td><td>' + escapeHtml(u.city) + '</td><td>' +
          (u.website_url ? '<a href="' + escapeHtml(u.website_url) + '" target="_blank" rel="noreferrer">Sitio ↗</a>' : '-') +
          '</td></tr>'
        ).join('') +
      '</tbody></table>';

      main.innerHTML = html;
    }

    function escapeHtml(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    loadDb('local');
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  if (url.pathname === '/api/data') {
    const dbKey = url.searchParams.get('db') === 'global' ? 'global' : 'local';
    const snapshot = readDbSnapshot(dbKey);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(snapshot));
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML_PAGE);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Visor web activo en http://localhost:${PORT}`);
});
