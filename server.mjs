import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.mjs';
import { importMallaFromUrl } from './fetch_malla.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number.parseInt(process.env.PORT ?? '3000', 10);
const CSS_PATH = join(__dirname, 'estilo-cadit.css');
const WORLD_MAP_PATH = join(__dirname, 'data', 'world_countries.json');
const WORLD_MAP_JSON = existsSync(WORLD_MAP_PATH) ? readFileSync(WORLD_MAP_PATH, 'utf8') : '{"features":[]}';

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
             p.semesters, p.total_credits, p.curriculum_url,
             p.tuition_per_semester, p.tuition_currency, p.tuition_year, p.tuition_notes, p.tuition_url,
             p.updated_at,
             u.short_name AS university_short_name, u.name AS university_name,
             ${hasCountryCode ? 'u.country_code' : "'CO' AS country_code"},
             (SELECT COUNT(*) FROM courses c WHERE c.program_id = p.id) AS course_count
      FROM programs p
      JOIN universities u ON u.id = p.university_id
      ORDER BY course_count DESC, u.short_name, p.name
    `).all();

    const courses = db.prepare(`
      SELECT c.id, c.program_id, c.code, c.name, c.semester, c.credits, c.component, c.is_elective,
             GROUP_CONCAT(pc.name, ' | ') AS prerequisites,
             GROUP_CONCAT(pr.prerequisite_course_id, ',') AS prerequisite_ids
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
  <title>Pensums Universitarios · Estilo CADIT</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;600&family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Serif:wght@600;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/estilo-cadit.css" />
</head>
<body>
  <aside class="lateral" id="lateral">
    <div class="marca">
      <div>
        <p class="marca-titulo">Pensums</p>
        <p class="contexto" id="contexto-db">COLOMBIA · SQLITE</p>
      </div>
      <button class="btn-menu-movil" type="button" onclick="toggleMenu()">Programas ▾</button>
    </div>
    <nav aria-label="Programas cargados">
      <div id="program-list"></div>
    </nav>
  </aside>

  <div class="contenido">
    <header class="barra">
      <div class="buscar">
        <input id="search" type="search" placeholder="Buscar universidad, carrera o ciudad..." oninput="renderSidebar()" />
      </div>
      <div class="tabs-modulos" role="tablist" aria-label="Base de datos">
        <button class="btn-modulo activa" id="btn-local" type="button" onclick="loadDb('local')">Colombia (pensums.db)</button>
        <button class="btn-modulo" id="btn-global" type="button" onclick="loadDb('global')">Global CO + ES (pensums_global.db)</button>
      </div>
      <span class="corte" id="corte">Actualizando...</span>
    </header>

    <main>
      <div class="kpis" id="kpis"></div>
      <div id="main-content"></div>
    </main>
  </div>

  <script>
    let state = {
      db: 'local',
      data: null,
      worldFeatures: null,
      selectedProgramId: null,
      viewTab: 'malla',
      courseQuery: '',
      courseType: 'all',
      selectedGroup: 'all',
      selectedCourseId: null,
      countryFilter: 'ALL',
      selectedMapCountry: null,
      mapMode: '3d',
      globe: { lon: -66, lat: -8, zoom: 1, autoRotate: true },
    };

    let globeAnimId = null;
    let globeHitPaths = [];

    function toggleMenu() {
      document.getElementById('lateral').classList.toggle('menu-abierto');
    }

    async function loadDb(dbKey) {
      state.db = dbKey;
      state.courseQuery = '';
      state.courseType = 'all';
      state.selectedGroup = 'all';
      state.selectedCourseId = null;
      state.countryFilter = 'ALL';
      document.getElementById('btn-local').classList.toggle('activa', dbKey === 'local');
      document.getElementById('btn-global').classList.toggle('activa', dbKey === 'global');
      document.getElementById('contexto-db').textContent =
        dbKey === 'local' ? 'COLOMBIA · PENSUMS.DB' : 'GLOBAL CO + ES · SQLITE';
      const res = await fetch('/api/data?db=' + encodeURIComponent(dbKey));
      state.data = await res.json();
      state.selectedProgramId = state.data.programs[0]?.id ?? null;
      state.selectedMapCountry = state.data.programs[0]?.country_code ?? state.data.universities[0]?.country_code ?? 'CO';
      renderAll();
    }

    function renderAll() {
      renderKpis();
      renderSidebar();
      renderMain();
      document.getElementById('corte').textContent =
        state.data.programs.length + ' programas · ' + state.data.courses.length + ' materias';
    }

    function renderKpis() {
      const { universities, programs, courses } = state.data;
      const countries = new Set(universities.map(u => u.country_code)).size;
      const cards = [
        { kicker: 'Instituciones', badge: 'Directorio', badgeCls: 'badge-primary', val: universities.length, hero: true, sub: 'Universidades registradas' },
        { kicker: 'Ofertas académicas', badge: 'Mallas', badgeCls: 'badge-gold', val: programs.length, hero: false, sub: 'Programas con pensum' },
        { kicker: 'Plan de estudios', badge: 'Total', badgeCls: 'badge-primary', val: courses.length, hero: false, sub: 'Asignaturas cargadas' },
        { kicker: 'Cobertura', badge: 'ISO', badgeCls: 'badge-primary', val: countries, hero: false, sub: 'Países en esta base' },
      ];
      document.getElementById('kpis').innerHTML = cards.map(c =>
        '<div class="kpi-card">' +
          '<div class="kpi-card-header">' +
            '<span class="kpi-card-kicker">' + c.kicker + '</span>' +
            '<span class="kpi-badge ' + c.badgeCls + '">' + c.badge + '</span>' +
          '</div>' +
          '<div class="kpi-card-val ' + (c.hero ? 'val-hero' : '') + '">' + c.val + '</div>' +
          '<p class="kpi-card-sub">' + c.sub + '</p>' +
        '</div>'
      ).join('');
    }

    function renderSidebar() {
      const q = document.getElementById('search').value.trim().toLowerCase();
      const programs = state.data.programs.filter(p =>
        !q ||
        p.name.toLowerCase().includes(q) ||
        p.university_short_name.toLowerCase().includes(q) ||
        p.university_name.toLowerCase().includes(q) ||
        (p.campus && p.campus.toLowerCase().includes(q))
      );
      const list = document.getElementById('program-list');
      if (programs.length === 0) {
        list.innerHTML = '<p class="nav-prog-sub" style="padding:8px">Sin resultados para el filtro.</p>';
        return;
      }

      const byUni = new Map();
      for (const p of programs) {
        const key = p.university_short_name + '|' + p.country_code;
        if (!byUni.has(key)) {
          byUni.set(key, { shortName: p.university_short_name, country: p.country_code, items: [] });
        }
        byUni.get(key).items.push(p);
      }

      let html = '';
      for (const group of byUni.values()) {
        html += '<div class="nav-grupo">' +
          '<div class="nav-grupo-titulo">' +
            '<span>' + escapeHtml(group.shortName) + '</span>' +
            '<span class="nav-pais">' + escapeHtml(group.country) + '</span>' +
          '</div>' +
          group.items.map(p =>
            '<button type="button" class="nav-prog ' + (p.id === state.selectedProgramId ? 'activa' : '') + '" onclick="selectProgram(' + p.id + ')">' +
              '<span>' + escapeHtml(p.name) + '</span>' +
              '<span class="nav-prog-sub">' + (p.campus ? escapeHtml(p.campus) + ' · ' : '') + (p.total_credits > 0 ? p.total_credits + ' cr · ' : '') + (p.course_count > 0 ? p.course_count + ' mat.' : 'Catálogo') + '</span>' +
            '</button>'
          ).join('') +
        '</div>';
      }
      list.innerHTML = html;
    }

    function selectProgram(id) {
      state.selectedProgramId = id;
      state.viewTab = 'malla';
      state.courseQuery = '';
      state.courseType = 'all';
      state.selectedGroup = 'all';
      state.selectedCourseId = null;
      document.getElementById('lateral').classList.remove('menu-abierto');
      renderSidebar();
      renderMain();
    }

    async function setViewTab(tab) {
      state.viewTab = tab;
      if (tab !== 'mapa' && globeAnimId) {
        cancelAnimationFrame(globeAnimId);
        globeAnimId = null;
      }
      if (tab === 'mapa' && !state.worldFeatures) {
        const res = await fetch('/api/world-map');
        const json = await res.json();
        state.worldFeatures = json.features || [];
      }
      renderMain();
    }

    function setMapMode(mode) {
      state.mapMode = mode;
      if (mode !== '3d' && globeAnimId) {
        cancelAnimationFrame(globeAnimId);
        globeAnimId = null;
      }
      renderMain();
    }

    function setCourseFilter(patch) {
      Object.assign(state, patch);
      renderMain();
      const input = document.getElementById('malla-buscar');
      if (input && 'courseQuery' in patch) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }

    function toggleCourseSelection(courseId) {
      state.selectedCourseId = state.selectedCourseId === courseId ? null : courseId;
      renderMain();
    }

    function renderMain() {
      const main = document.getElementById('main-content');
      let html = '<div class="vista-tabs">' +
        '<div class="tabs-modulos">' +
          '<button type="button" class="btn-modulo ' + (state.viewTab === 'malla' ? 'activa' : '') + '" onclick="setViewTab(\\'malla\\')">Malla curricular</button>' +
          '<button type="button" class="btn-modulo ' + (state.viewTab === 'mapa' ? 'activa' : '') + '" onclick="setViewTab(\\'mapa\\')">Mapa mundial</button>' +
          '<button type="button" class="btn-modulo ' + (state.viewTab === 'directorio' ? 'activa' : '') + '" onclick="setViewTab(\\'directorio\\')">Directorio (' + state.data.universities.length + ')</button>' +
          '<button type="button" class="btn-modulo ' + (state.viewTab === 'importar' ? 'activa' : '') + '" onclick="setViewTab(\\'importar\\')">+ Importar malla</button>' +
        '</div>' +
        (state.viewTab === 'malla' ? '<span class="ayuda-prereq">Tip: haz clic en una materia para resaltar sus prerrequisitos</span>' : '') +
      '</div>';

      if (state.viewTab === 'importar') {
        html += renderImportForm();
        main.innerHTML = html;
        return;
      }

      if (state.viewTab === 'mapa') {
        html += renderWorldMap();
        main.innerHTML = html;
        if (state.mapMode === '3d') initGlobe3D();
        return;
      }

      if (state.viewTab === 'directorio') {
        html += renderDirectory();
        main.innerHTML = html;
        return;
      }

      const prog = state.data.programs.find(p => p.id === state.selectedProgramId);
      if (!prog) {
        main.innerHTML = html + '<p style="color:var(--suave)">Selecciona un programa en el menú lateral para ver su malla.</p>';
        return;
      }

      const allCourses = state.data.courses.filter(c => c.program_id === prog.id);
      const hasSemesters = allCourses.some(c => c.semester > 0);
      const mandatoryCredits = allCourses.filter(c => !c.is_elective).reduce((a, b) => a + b.credits, 0);
      const electiveCredits = allCourses.filter(c => c.is_elective).reduce((a, b) => a + b.credits, 0);
      const sumCredits = mandatoryCredits + electiveCredits;

      html += '<section class="encabezado">' +
        '<div class="encabezado-row">' +
          '<div>' +
            '<h1>' + escapeHtml(prog.name) + '</h1>' +
            '<p>' + escapeHtml(prog.university_name) + ' (' + escapeHtml(prog.country_code) + ')</p>' +
          '</div>' +
          (prog.curriculum_url
            ? '<a class="btn-fuente-oficial" href="' + escapeHtml(prog.curriculum_url) + '" target="_blank" rel="noreferrer">Ver pensum oficial ↗</a>'
            : '') +
        '</div>' +
      '</section>';

      html += '<div class="chips-barra">' +
        '<span class="chip-filtro">Código: <strong>' + escapeHtml(prog.snies_code || 'N/A') + '</strong></span>' +
        (prog.campus ? '<span class="chip-filtro">Sede / Ciudad: <strong>' + escapeHtml(prog.campus) + '</strong></span>' : '') +
        '<span class="chip-filtro">Modalidad: <strong>' + escapeHtml(prog.modality) + '</strong></span>' +
        '<span class="chip-filtro">Periodos: <strong>' + prog.semesters + '</strong></span>' +
        (prog.total_credits > 0
          ? '<span class="chip-filtro">Créditos plan: <strong>' + prog.total_credits + '</strong>' +
              (sumCredits > 0 && sumCredits !== prog.total_credits
                ? ' (' + mandatoryCredits + ' obligatorios + ' + electiveCredits + ' catálogo optativas)'
                : (sumCredits === prog.total_credits ? ' (completos)' : '')) +
            '</span>'
          : '') +
        '<span class="chip-filtro">Materias: <strong>' + allCourses.length + '</strong></span>' +
        (prog.tuition_per_semester
          ? '<span class="chip-filtro">Matrícula semestre' + (prog.tuition_year ? ' (' + prog.tuition_year + ')' : '') + ': <strong>$' + Number(prog.tuition_per_semester).toLocaleString('es-CO') + ' ' + escapeHtml(prog.tuition_currency || 'COP') + '</strong>' +
            (prog.tuition_url ? ' · <a href="' + escapeHtml(prog.tuition_url) + '" target="_blank" rel="noreferrer">Derechos pecuniarios ↗</a>' : '') +
            '</span>'
          : '') +
        (prog.curriculum_url ? '<span class="chip-filtro"><a href="' + escapeHtml(prog.curriculum_url) + '" target="_blank" rel="noreferrer">Fuente oficial ↗</a></span>' : '') +
      '</div>' +
      (prog.tuition_notes ? '<p class="ayuda-prereq" style="margin:-10px 0 16px"><strong>Derechos pecuniarios:</strong> ' + escapeHtml(prog.tuition_notes) + '</p>' : '');

      if (allCourses.length === 0) {
        html += '<div class="panel" style="max-width:720px">' +
          '<div class="panel-head"><h2>Programa en catálogo oficial</h2><span class="kpi-badge badge-gold">Solo ficha</span></div>' +
          '<p style="margin:0;color:var(--suave)">Este programa ya cuenta con código SNIES, duración, créditos y derechos pecuniarios oficiales, pero aún no tiene extraídas sus materias individuales.</p>' +
        '</div>';
        main.innerHTML = html;
        return;
      }

      // Build group names for quick navigation
      const allGroupNames = [];
      for (const c of allCourses) {
        const key = hasSemesters ? ('Periodo / Curso ' + c.semester) : (c.component || 'General');
        if (!allGroupNames.includes(key)) allGroupNames.push(key);
      }

      html += '<div class="malla-toolbar">' +
        '<div class="malla-toolbar-row">' +
          '<input id="malla-buscar" class="malla-buscar" type="search" value="' + escapeHtml(state.courseQuery) + '" placeholder="Buscar materia o código dentro de este pensum..." oninput="setCourseFilter({ courseQuery: this.value })" />' +
          '<div class="tabs-modulos">' +
            '<button type="button" class="btn-modulo ' + (state.courseType === 'all' ? 'activa' : '') + '" onclick="setCourseFilter({ courseType: \\'all\\' })">Todas (' + allCourses.length + ')</button>' +
            '<button type="button" class="btn-modulo ' + (state.courseType === 'mandatory' ? 'activa' : '') + '" onclick="setCourseFilter({ courseType: \\'mandatory\\' })">Obligatorias</button>' +
            '<button type="button" class="btn-modulo ' + (state.courseType === 'elective' ? 'activa' : '') + '" onclick="setCourseFilter({ courseType: \\'elective\\' })">Electivas</button>' +
          '</div>' +
        '</div>' +
        '<div class="grupo-pills">' +
          '<button type="button" class="pill-nav ' + (state.selectedGroup === 'all' ? 'activa' : '') + '" onclick="setCourseFilter({ selectedGroup: \\'all\\' })">Ver todos</button>' +
          allGroupNames.map(g =>
            '<button type="button" class="pill-nav ' + (state.selectedGroup === g ? 'activa' : '') + '" onclick="setCourseFilter({ selectedGroup: ' + escapeHtml(JSON.stringify(g)) + ' })">' + escapeHtml(g) + '</button>'
          ).join('') +
        '</div>' +
      '</div>';

      // Prerequisite relations for highlight
      const relatedIds = new Set();
      if (state.selectedCourseId !== null) {
        const selected = allCourses.find(c => c.id === state.selectedCourseId);
        if (selected && selected.prerequisite_ids) {
          for (const pid of String(selected.prerequisite_ids).split(',')) {
            if (pid) relatedIds.add(Number(pid));
          }
        }
        for (const c of allCourses) {
          if (c.prerequisite_ids && String(c.prerequisite_ids).split(',').map(Number).includes(state.selectedCourseId)) {
            relatedIds.add(c.id);
          }
        }
      }

      const cq = state.courseQuery.trim().toLowerCase();
      const filteredCourses = allCourses.filter(c => {
        const key = hasSemesters ? ('Periodo / Curso ' + c.semester) : (c.component || 'General');
        if (state.selectedGroup !== 'all' && key !== state.selectedGroup) return false;
        if (state.courseType === 'mandatory' && c.is_elective) return false;
        if (state.courseType === 'elective' && !c.is_elective) return false;
        if (cq && !c.name.toLowerCase().includes(cq) && !(c.code && c.code.toLowerCase().includes(cq))) return false;
        return true;
      });

      const groups = new Map();
      for (const c of filteredCourses) {
        const key = hasSemesters ? ('Periodo / Curso ' + c.semester) : (c.component || 'General');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(c);
      }

      if (groups.size === 0) {
        html += '<p style="color:var(--suave)">No hay materias que coincidan con el filtro actual.</p>';
      } else {
        html += '<div class="rejilla">';
        for (const [groupName, items] of groups.entries()) {
          const groupCredits = items.reduce((a, b) => a + b.credits, 0);
          html += '<article class="panel">' +
            '<div class="panel-head">' +
              '<h2>' + escapeHtml(groupName) + '</h2>' +
              (groupCredits > 0 ? '<span class="kpi-badge badge-primary">' + groupCredits + ' cr</span>' : '') +
            '</div>' +
            items.map(c => {
              let cls = 'materia clicable';
              if (state.selectedCourseId !== null) {
                if (c.id === state.selectedCourseId) cls += ' seleccionada';
                else if (relatedIds.has(c.id)) cls += ' relacionada';
                else cls += ' atenuada';
              }
              return '<div class="' + cls + '" onclick="toggleCourseSelection(' + c.id + ')">' +
                '<div class="materia-top">' +
                  '<span>' + escapeHtml(c.name) + '</span>' +
                  (c.credits > 0 ? '<span class="materia-cr">' + c.credits + ' cr</span>' : '') +
                '</div>' +
                '<div class="materia-meta">' +
                  (c.code ? '<span>#' + escapeHtml(c.code) + '</span>' : '') +
                  (c.component ? '<span>' + escapeHtml(c.component) + '</span>' : '') +
                  (c.is_elective ? '<span class="badge-sem sem-medio">Electiva</span>' : '') +
                '</div>' +
                (c.prerequisites ? '<div class="materia-prereq">Requiere: ' + escapeHtml(c.prerequisites) + '</div>' : '') +
              '</div>';
            }).join('') +
          '</article>';
        }
        html += '</div>';
      }

      main.innerHTML = html;
    }

    function geoToSvgPath(geometry) {
      const ringToPath = (ring) => ring.map((pt, idx) => {
        const x = ((pt[0] + 180) * (1000 / 360)).toFixed(1);
        const y = ((90 - pt[1]) * (500 / 180)).toFixed(1);
        return (idx === 0 ? 'M' : 'L') + x + ' ' + y;
      }).join(' ') + ' Z';

      if (geometry.type === 'Polygon') {
        return geometry.coordinates.map(ringToPath).join(' ');
      }
      if (geometry.type === 'MultiPolygon') {
        return geometry.coordinates.map(poly => poly.map(ringToPath).join(' ')).join(' ');
      }
      return '';
    }

    function selectMapCountry(iso) {
      state.selectedMapCountry = iso;
      if (iso === 'ES') {
        state.globe.lon = -4;
        state.globe.lat = 40;
      } else if (iso === 'CO') {
        state.globe.lon = -74;
        state.globe.lat = 4;
      }
      renderMain();
    }

    function showMapTooltip(evt, iso, name) {
      const tip = document.getElementById('mapa-tooltip');
      if (!tip) return;
      const stats = getCountryStats();
      const st = stats.get(iso);
      const detail = st
        ? st.unis.length + ' universidad(es) · ' + st.progs.length + ' oferta(s)'
        : 'Sin datos cargados';
      tip.innerHTML = '<strong>' + escapeHtml(name) + ' (' + escapeHtml(iso) + ')</strong><br>' + detail;
      tip.hidden = false;
      const wrap = tip.parentElement.getBoundingClientRect();
      tip.style.left = Math.min(evt.clientX - wrap.left + 12, wrap.width - 190) + 'px';
      tip.style.top = Math.max(evt.clientY - wrap.top - 36, 8) + 'px';
    }

    function hideMapTooltip() {
      const tip = document.getElementById('mapa-tooltip');
      if (tip) tip.hidden = true;
    }

    function getCountryStats() {
      const map = new Map();
      for (const u of state.data.universities) {
        if (!map.has(u.country_code)) map.set(u.country_code, { unis: [], progs: [] });
        map.get(u.country_code).unis.push(u);
      }
      for (const p of state.data.programs) {
        if (!map.has(p.country_code)) map.set(p.country_code, { unis: [], progs: [] });
        map.get(p.country_code).progs.push(p);
      }
      return map;
    }

    function renderWorldMap() {
      const stats = getCountryStats();
      const loadedCodes = [...stats.keys()];
      const activeIso = state.selectedMapCountry || loadedCodes[0] || 'CO';
      const features = state.worldFeatures || [];

      const pathsHtml = features.map(f => {
        const st = stats.get(f.iso);
        let cls = 'pais-path';
        if (f.iso === activeIso) cls += ' seleccionado';
        else if (st && st.progs.length > 0) cls += ' con-mallas';
        else if (st && st.unis.length > 0) cls += ' con-unis';
        return '<path class="' + cls + '" d="' + geoToSvgPath(f.geometry) + '"' +
          ' onclick="selectMapCountry(\\'' + escapeHtml(f.iso) + '\\')"' +
          ' onmousemove="showMapTooltip(event, \\'' + escapeHtml(f.iso) + '\\', ' + escapeHtml(JSON.stringify(f.name)) + ')"' +
          ' onmouseleave="hideMapTooltip()"></path>';
      }).join('');

      const activeFeature = features.find(f => f.iso === activeIso);
      const activeName = activeFeature ? activeFeature.name : activeIso;
      const activeStats = stats.get(activeIso) || { unis: [], progs: [] };

      const mapBodyHtml = state.mapMode === '3d'
        ? '<div class="mapa-3d-wrap">' +
            '<div id="mapa-tooltip" class="mapa-tooltip" hidden></div>' +
            '<canvas id="globe-canvas" class="mapa-3d-canvas" width="560" height="560" aria-label="Globo terráqueo 3D interactivo"></canvas>' +
            '<div class="mapa-3d-controles">' +
              '<button type="button" class="btn-3d-ctrl" onclick="zoomGlobe(0.2)" title="Acercar">+</button>' +
              '<button type="button" class="btn-3d-ctrl" onclick="zoomGlobe(-0.2)" title="Alejar">−</button>' +
              '<button type="button" class="btn-3d-ctrl" onclick="resetGlobe()" title="Centrar en América">América</button>' +
              '<button type="button" id="btn-autorotate" class="btn-3d-ctrl ' + (state.globe.autoRotate ? 'activo' : '') + '" onclick="toggleAutoRotate()">Auto-rotar</button>' +
            '</div>' +
          '</div>'
        : '<div class="mapa-svg-wrap">' +
            '<div id="mapa-tooltip" class="mapa-tooltip" hidden></div>' +
            '<svg class="mapa-svg" viewBox="0 0 1000 500" role="img" aria-label="Mapa mundial de universidades y ofertas académicas">' +
              pathsHtml +
            '</svg>' +
          '</div>';

      return '<div class="grupo-pills" style="margin-bottom:14px">' +
          loadedCodes.map(code => {
            const st = stats.get(code);
            const feat = features.find(f => f.iso === code);
            const label = (feat ? feat.name : code) + ' (' + st.progs.length + ' mallas / ' + st.unis.length + ' u.)';
            return '<button type="button" class="pill-nav ' + (code === activeIso ? 'activa' : '') + '" onclick="selectMapCountry(\\'' + escapeHtml(code) + '\\')">' + escapeHtml(label) + '</button>';
          }).join('') +
        '</div>' +
        '<div class="mapa-layout">' +
          '<div class="mapa-card">' +
            '<div class="mapa-header-bar">' +
              '<div class="mapa-leyenda" style="margin-bottom:0">' +
                '<span class="leyenda-item"><span class="leyenda-dot" style="background:var(--amarillo)"></span> Seleccionado</span>' +
                '<span class="leyenda-item"><span class="leyenda-dot" style="background:var(--azul)"></span> Con ofertas / mallas</span>' +
                '<span class="leyenda-item"><span class="leyenda-dot" style="background:#60A5FA"></span> Solo directorio</span>' +
                '<span class="leyenda-item"><span class="leyenda-dot" style="background:#E2E8F0"></span> Sin datos</span>' +
              '</div>' +
              '<div class="tabs-modulos">' +
                '<button type="button" class="btn-modulo ' + (state.mapMode === '3d' ? 'activa' : '') + '" onclick="setMapMode(\\'3d\\')">3D Globo</button>' +
                '<button type="button" class="btn-modulo ' + (state.mapMode === '2d' ? 'activa' : '') + '" onclick="setMapMode(\\'2d\\')">2D Plano</button>' +
              '</div>' +
            '</div>' +
            mapBodyHtml +
          '</div>' +
          '<aside class="mapa-card">' +
            '<div class="panel-head">' +
              '<h2>' + escapeHtml(activeName) + ' (' + escapeHtml(activeIso) + ')</h2>' +
              '<span class="kpi-badge badge-gold">' + activeStats.progs.length + ' oferta(s)</span>' +
            '</div>' +
            (activeStats.progs.length > 0
              ? '<p class="kpi-card-sub" style="margin:0 0 10px">Haz clic en una oferta para abrir su malla curricular:</p>' +
                activeStats.progs.map(p =>
                  '<div class="oferta-card" onclick="selectProgram(' + p.id + ')">' +
                    '<div class="oferta-titulo">' + escapeHtml(p.university_short_name) + ' · ' + escapeHtml(p.name) + '</div>' +
                    '<div class="oferta-meta">' + (p.campus ? escapeHtml(p.campus) + ' · ' : '') + escapeHtml(p.modality) + ' · ' + p.total_credits + ' créditos</div>' +
                    (p.curriculum_url
                      ? '<a class="oferta-link" href="' + escapeHtml(p.curriculum_url) + '" target="_blank" rel="noreferrer" onclick="event.stopPropagation()">Ver pensum oficial ↗</a>'
                      : '') +
                  '</div>'
                ).join('')
              : '<p class="kpi-card-sub" style="margin:0 0 12px">Aún no hay mallas curriculares cargadas para este país.</p>') +
            (activeStats.unis.length > 0
              ? '<h3 style="font-size:12px;text-transform:uppercase;color:var(--suave);margin:14px 0 8px">Universidades (' + activeStats.unis.length + ')</h3>' +
                '<div style="max-height:240px;overflow:auto;font-size:12.5px">' +
                  activeStats.unis.map(u =>
                    '<div style="padding:5px 0;border-bottom:1px solid var(--borde);display:flex;justify-content:space-between;gap:8px">' +
                      '<span><strong>' + escapeHtml(u.short_name) + '</strong> · ' + escapeHtml(u.city) + '</span>' +
                      (u.website_url ? '<a href="' + escapeHtml(u.website_url) + '" target="_blank" rel="noreferrer">Web ↗</a>' : '') +
                    '</div>'
                  ).join('') +
                '</div>'
              : '') +
          '</aside>' +
        '</div>';
    }

    function zoomGlobe(delta) {
      state.globe.zoom = Math.min(2.6, Math.max(0.75, state.globe.zoom + delta));
      drawGlobe3D();
    }

    function resetGlobe() {
      state.globe.lon = -66;
      state.globe.lat = -8;
      state.globe.zoom = 1;
      drawGlobe3D();
    }

    function toggleAutoRotate() {
      state.globe.autoRotate = !state.globe.autoRotate;
      const btn = document.getElementById('btn-autorotate');
      if (btn) btn.classList.toggle('activo', state.globe.autoRotate);
    }

    function projectPoint3D(lonDeg, latDeg, rotLonRad, cosRotLat, sinRotLat) {
      const phi = latDeg * (Math.PI / 180);
      const dLam = lonDeg * (Math.PI / 180) - rotLonRad;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);
      const x = cosPhi * Math.sin(dLam);
      const y = cosRotLat * sinPhi - sinRotLat * cosPhi * Math.cos(dLam);
      const z = sinRotLat * sinPhi + cosRotLat * cosPhi * Math.cos(dLam);
      return [x, y, z];
    }

    function clipRingFront3D(pts) {
      if (pts.length < 3) return [];
      const out = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const aIn = a[2] >= 0;
        const bIn = b[2] >= 0;
        if (aIn && bIn) {
          out.push(b);
        } else if (aIn && !bIn) {
          const t = a[2] / (a[2] - b[2]);
          const ix = a[0] + t * (b[0] - a[0]);
          const iy = a[1] + t * (b[1] - a[1]);
          const len = Math.hypot(ix, iy) || 1;
          out.push([ix / len, iy / len, 0]);
        } else if (!aIn && bIn) {
          const t = a[2] / (a[2] - b[2]);
          const ix = a[0] + t * (b[0] - a[0]);
          const iy = a[1] + t * (b[1] - a[1]);
          const len = Math.hypot(ix, iy) || 1;
          out.push([ix / len, iy / len, 0]);
          out.push(b);
        }
      }
      return out;
    }

    function drawGlobe3D() {
      const canvas = document.getElementById('globe-canvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      const W = canvas.width;
      const H = canvas.height;
      const cx = W / 2;
      const cy = H / 2;
      const R = 230 * state.globe.zoom;

      ctx.clearRect(0, 0, W, H);

      // Sphere ocean with subtle 3D shading
      const grad = ctx.createRadialGradient(cx - R * 0.28, cy - R * 0.28, R * 0.1, cx, cy, R);
      grad.addColorStop(0, '#FFFFFF');
      grad.addColorStop(0.55, '#E0F2FE');
      grad.addColorStop(1, '#BAE6FD');
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#94A3B8';
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.clip();

      const rotLonRad = state.globe.lon * (Math.PI / 180);
      const rotLatRad = state.globe.lat * (Math.PI / 180);
      const cosRotLat = Math.cos(rotLatRad);
      const sinRotLat = Math.sin(rotLatRad);

      // Graticule every 30 deg
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
      ctx.lineWidth = 0.7;
      for (let lon = -150; lon <= 180; lon += 30) {
        ctx.beginPath();
        let started = false;
        for (let lat = -85; lat <= 85; lat += 5) {
          const [x, y, z] = projectPoint3D(lon, lat, rotLonRad, cosRotLat, sinRotLat);
          if (z >= 0) {
            const px = cx + x * R;
            const py = cy - y * R;
            if (!started) { ctx.moveTo(px, py); started = true; }
            else ctx.lineTo(px, py);
          } else {
            started = false;
          }
        }
        ctx.stroke();
      }
      for (let lat = -60; lat <= 60; lat += 30) {
        ctx.beginPath();
        let started = false;
        for (let lon = -180; lon <= 180; lon += 5) {
          const [x, y, z] = projectPoint3D(lon, lat, rotLonRad, cosRotLat, sinRotLat);
          if (z >= 0) {
            const px = cx + x * R;
            const py = cy - y * R;
            if (!started) { ctx.moveTo(px, py); started = true; }
            else ctx.lineTo(px, py);
          } else {
            started = false;
          }
        }
        ctx.stroke();
      }

      const stats = getCountryStats();
      const loadedCodes = [...stats.keys()];
      const activeIso = state.selectedMapCountry || loadedCodes[0] || 'CO';
      const features = state.worldFeatures || [];
      globeHitPaths = [];

      for (const f of features) {
        const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
        const path = new Path2D();
        let hasVisible = false;

        for (const poly of polys) {
          for (const ring of poly) {
            const pts3d = ring.map(pt => projectPoint3D(pt[0], pt[1], rotLonRad, cosRotLat, sinRotLat));
            const clipped = clipRingFront3D(pts3d);
            if (clipped.length < 3) continue;
            hasVisible = true;
            clipped.forEach((p, idx) => {
              const px = cx + p[0] * R;
              const py = cy - p[1] * R;
              if (idx === 0) path.moveTo(px, py);
              else path.lineTo(px, py);
            });
            path.closePath();
          }
        }

        if (!hasVisible) continue;
        const st = stats.get(f.iso);
        let fill = '#CBD5E1';
        if (f.iso === activeIso) fill = '#FFCC00';
        else if (st && st.progs.length > 0) fill = '#004E98';
        else if (st && st.unis.length > 0) fill = '#60A5FA';

        ctx.fillStyle = fill;
        ctx.fill(path);
        ctx.strokeStyle = f.iso === activeIso ? '#283044' : '#FFFFFF';
        ctx.lineWidth = f.iso === activeIso ? 1.2 : 0.6;
        ctx.stroke(path);

        globeHitPaths.push({ iso: f.iso, name: f.name, path });
      }

      ctx.restore();
    }

    function initGlobe3D() {
      const canvas = document.getElementById('globe-canvas');
      if (!canvas) return;
      let dragging = false;
      let moved = false;
      let lastX = 0;
      let lastY = 0;

      const getCanvasPos = (evt) => {
        const rect = canvas.getBoundingClientRect();
        return [
          (evt.clientX - rect.left) * (canvas.width / rect.width),
          (evt.clientY - rect.top) * (canvas.height / rect.height),
        ];
      };

      canvas.onpointerdown = (evt) => {
        dragging = true;
        moved = false;
        lastX = evt.clientX;
        lastY = evt.clientY;
        canvas.setPointerCapture(evt.pointerId);
      };

      canvas.onpointermove = (evt) => {
        if (dragging) {
          const dx = evt.clientX - lastX;
          const dy = evt.clientY - lastY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved = true;
          lastX = evt.clientX;
          lastY = evt.clientY;
          state.globe.lon -= dx * 0.38 / state.globe.zoom;
          state.globe.lat = Math.max(-80, Math.min(80, state.globe.lat + dy * 0.38 / state.globe.zoom));
          drawGlobe3D();
          hideMapTooltip();
          return;
        }
        const [mx, my] = getCanvasPos(evt);
        const ctx = canvas.getContext('2d');
        const hit = globeHitPaths.find(item => ctx.isPointInPath(item.path, mx, my));
        if (hit) {
          canvas.style.cursor = 'pointer';
          showMapTooltip(evt, hit.iso, hit.name);
        } else {
          canvas.style.cursor = 'grab';
          hideMapTooltip();
        }
      };

      canvas.onpointerup = (evt) => {
        if (dragging && !moved) {
          const [mx, my] = getCanvasPos(evt);
          const ctx = canvas.getContext('2d');
          const hit = globeHitPaths.find(item => ctx.isPointInPath(item.path, mx, my));
          if (hit) selectMapCountry(hit.iso);
        }
        dragging = false;
      };

      canvas.onpointerleave = () => {
        dragging = false;
        hideMapTooltip();
      };

      canvas.onwheel = (evt) => {
        evt.preventDefault();
        zoomGlobe(evt.deltaY < 0 ? 0.14 : -0.14);
      };

      drawGlobe3D();

      if (globeAnimId) cancelAnimationFrame(globeAnimId);
      const tick = () => {
        if (state.viewTab !== 'mapa' || state.mapMode !== '3d') {
          globeAnimId = null;
          return;
        }
        if (state.globe.autoRotate && !dragging) {
          state.globe.lon += 0.18;
          drawGlobe3D();
        }
        globeAnimId = requestAnimationFrame(tick);
      };
      globeAnimId = requestAnimationFrame(tick);
    }

    function renderImportForm() {
      const uniOptions = state.data.universities
        .map(u => '<option value="' + escapeHtml(u.short_name) + '">' + escapeHtml(u.name) + ' (' + escapeHtml(u.country_code) + ')</option>')
        .join('');

      return '<div class="import-card">' +
          '<h2 style="margin:0 0 6px;color:var(--marino)">Importar malla con solo la URL</h2>' +
          '<p style="margin:0;color:var(--suave);font-size:13px">Pega la URL de la página web (HTML) o el PDF oficial del pensum. El aplicativo detecta automáticamente la universidad, carrera, SNIES, país, materias y créditos.</p>' +
          '<form id="import-form" onsubmit="submitImportForm(event)">' +
            '<div class="form-grid">' +
              '<div class="form-field full">' +
                '<label for="imp-url">URL de la página web de la carrera (o PDF directo) *</label>' +
                '<input id="imp-url" type="url" required placeholder="https://usantotomas.edu.co/arquitectura" />' +
              '</div>' +
              '<div class="form-field full">' +
                '<label for="imp-pdf-url">URL del PDF de apoyo (opcional)</label>' +
                '<input id="imp-pdf-url" type="url" placeholder="https://.../plan-de-estudios.pdf (si la web no enlaza el PDF o quieres forzar uno)" />' +
              '</div>' +
              '<div class="form-field">' +
                '<label for="imp-target">Guardar en</label>' +
                '<select id="imp-target">' +
                  '<option value="local">Colombia (pensums.db)</option>' +
                  '<option value="global">Global (pensums_global.db)</option>' +
                  '<option value="both" selected>Ambas bases</option>' +
                '</select>' +
              '</div>' +
            '</div>' +
            '<details style="margin-top:14px">' +
              '<summary style="cursor:pointer;font-size:12.5px;font-weight:600;color:var(--azul)">Ajustes manuales (opcional — se detectan automáticamente)</summary>' +
              '<div class="form-grid" style="margin-top:10px">' +
                '<div class="form-field">' +
                  '<label for="imp-uni">Universidad</label>' +
                  '<input id="imp-uni" list="uni-datalist" placeholder="Auto por dominio o nombre..." />' +
                  '<datalist id="uni-datalist">' + uniOptions + '</datalist>' +
                '</div>' +
                '<div class="form-field">' +
                  '<label for="imp-prog">Nombre del programa</label>' +
                  '<input id="imp-prog" type="text" placeholder="Auto desde título / PDF..." />' +
                '</div>' +
                '<div class="form-field">' +
                  '<label for="imp-snies">Código SNIES / Externo</label>' +
                  '<input id="imp-snies" type="text" placeholder="Auto si aparece en el documento..." />' +
                '</div>' +
                '<div class="form-field">' +
                  '<label for="imp-campus">Sede / Ciudad</label>' +
                  '<input id="imp-campus" type="text" placeholder="Auto desde la universidad..." />' +
                '</div>' +
                '<div class="form-field">' +
                  '<label for="imp-country">País (ISO)</label>' +
                  '<input id="imp-country" type="text" placeholder="Auto (.co, .es, etc.)" maxlength="2" />' +
                '</div>' +
              '</div>' +
            '</details>' +
            '<div class="form-actions">' +
              '<button id="imp-btn" type="submit" class="btn-primario">Descargar e importar malla</button>' +
              '<span style="font-size:12px;color:var(--suave)">Soporta HTML (PUJ, UCM, tablas) y PDFs con texto.</span>' +
            '</div>' +
          '</form>' +
          '<div id="imp-status"></div>' +
        '</div>';
    }

    async function submitImportForm(evt) {
      evt.preventDefault();
      const btn = document.getElementById('imp-btn');
      const statusEl = document.getElementById('imp-status');
      btn.disabled = true;
      btn.textContent = 'Extrayendo malla...';
      statusEl.innerHTML = '';

      const target = document.getElementById('imp-target').value;
      const body = {
        url: document.getElementById('imp-url').value.trim(),
        pdfUrl: document.getElementById('imp-pdf-url').value.trim() || undefined,
        uniQuery: document.getElementById('imp-uni').value.trim() || undefined,
        progName: document.getElementById('imp-prog').value.trim() || undefined,
        snies: document.getElementById('imp-snies').value.trim() || undefined,
        campus: document.getElementById('imp-campus').value.trim() || undefined,
        country: document.getElementById('imp-country').value.trim().toUpperCase() || undefined,
        target,
      };

      try {
        const res = await fetch('/api/import-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'Error al importar');

        const activeDb = target === 'global' ? 'global' : state.db;
        await loadDb(activeDb);
        state.viewTab = 'importar';
        renderMain();
        document.getElementById('imp-status').innerHTML =
          '<div class="alert-box alert-ok">' +
            '<strong>¡Malla importada!</strong> ' + escapeHtml(json.university) + ' · ' + escapeHtml(json.programName) +
            ' (' + json.summary.courseCount + ' materias, ' + json.summary.totalCredits + ' créditos, origen: ' + escapeHtml(json.sourceType) + '). ' +
            '<button type="button" class="pill-nav activa" style="margin-left:8px" onclick="selectProgram(' + json.programId + ')">Ver malla importada →</button>' +
          '</div>';
      } catch (err) {
        statusEl.innerHTML = '<div class="alert-box alert-err"><strong>No se pudo importar:</strong> ' + escapeHtml(err.message) + '</div>';
      } finally {
        const b = document.getElementById('imp-btn');
        if (b) {
          b.disabled = false;
          b.textContent = 'Descargar e importar malla';
        }
      }
    }

    function renderDirectory() {
      const countries = ['ALL', ...new Set(state.data.universities.map(u => u.country_code))];
      const progCountByUni = new Map();
      for (const p of state.data.programs) {
        progCountByUni.set(p.university_id, (progCountByUni.get(p.university_id) || 0) + 1);
      }

      const unis = state.data.universities.filter(u => state.countryFilter === 'ALL' || u.country_code === state.countryFilter);

      return '<div class="grupo-pills" style="margin-bottom:14px">' +
          countries.map(c =>
            '<button type="button" class="pill-nav ' + (state.countryFilter === c ? 'activa' : '') + '" onclick="setCourseFilter({ countryFilter: \\'' + c + '\\' })">' + (c === 'ALL' ? 'Todos los países' : c) + '</button>'
          ).join('') +
        '</div>' +
        '<div class="tabla"><table><thead><tr><th>País</th><th>Sigla</th><th>Universidad</th><th>Ciudad</th><th>Estado</th><th>Web</th></tr></thead><tbody>' +
        unis.map(u => {
          const count = progCountByUni.get(u.id) || 0;
          return '<tr><td>' + escapeHtml(u.country_code) + '</td><td><strong>' + escapeHtml(u.short_name) + '</strong></td><td>' + escapeHtml(u.name) + '</td><td>' + escapeHtml(u.city) + '</td><td>' +
            (count > 0 ? '<span class="kpi-badge badge-gold">' + count + ' malla(s)</span>' : '<span style="color:var(--suave)">Solo directorio</span>') +
            '</td><td>' + (u.website_url ? '<a href="' + escapeHtml(u.website_url) + '" target="_blank" rel="noreferrer">Sitio ↗</a>' : '-') +
            '</td></tr>';
        }).join('') +
        '</tbody></table></div>';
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  if (url.pathname === '/estilo-cadit.css') {
    const css = readFileSync(CSS_PATH, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    res.end(css);
    return;
  }

  if (url.pathname === '/api/world-map') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(WORLD_MAP_JSON);
    return;
  }

  if (url.pathname === '/api/import-url' && req.method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!body.url) throw new Error('Debes indicar una URL.');
      const targets = body.target === 'both' ? ['local', 'global'] : [body.target === 'global' ? 'global' : 'local'];
      let lastResult = null;
      for (const t of targets) {
        const db = openDatabase(DB_FILES[t]);
        try {
          lastResult = await importMallaFromUrl(db, body.url, body);
        } finally {
          db.close();
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(lastResult));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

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
