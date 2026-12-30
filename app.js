/* Planificador de Vacaciones - Lógica principal (app.js) */
let state = window.DB.createEmptySeed();
let dbCycles = {}; // { "2027": { plannerConfig, employees, holidays, updatedAt }, ... }
let activeCycleYear = null; // null = inicio vacío (sin ciclo cargado)
let activeTab = 'consolidado';
let searchQuery = '';
let sectorFilter = 'TODOS';
let editingEmployeeId = null;
let editingHolidayId = null;
let pendingDeleteAction = null;
let parsedImportData = { employees: [], holidays: [], detectedYear: null, periodCols: [] };
let syncPollTimer = null;
let isSyncing = false;

const GROUP_ORDER = { JEFES: 0, EDITORIAL: 1, LIBRERIAS: 2 };

function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }
function defaultPlannerConfig() { return deepClone(window.DB.createEmptySeed().plannerConfig); }

function sortEmployeesBySectorAndName() {
  if (!Array.isArray(state.employees)) return;
  state.employees.sort((a, b) => {
    const ga = GROUP_ORDER[a.grupo] ?? 9;
    const gb = GROUP_ORDER[b.grupo] ?? 9;
    if (ga !== gb) return ga - gb;
    const sa = String(a.sector || '').localeCompare(String(b.sector || ''), 'es', { sensitivity: 'base' });
    if (sa !== 0) return sa;
    return String(a.empleado || '').localeCompare(String(b.empleado || ''), 'es', { sensitivity: 'base' });
  });
}

// =========================================================================
// Gestión de Ciclos por Año (siempre inicia vacío; carga/genera/importa bajo demanda)
// =========================================================================
function normalizeRemoteStore(raw) {
  if (!raw || typeof raw !== 'object') return {};
  if (raw.cycles && typeof raw.cycles === 'object' && !Array.isArray(raw.cycles)) {
    const out = {};
    for (const [k, v] of Object.entries(raw.cycles)) {
      if (v && typeof v === 'object') {
        const yr = Number(k) || (v.plannerConfig && Number(v.plannerConfig.year)) || 2027;
        out[String(yr)] = {
          ...window.DB.createEmptySeed(yr),
          ...v,
          employees: Array.isArray(v.employees) ? v.employees : [],
          holidays: Array.isArray(v.holidays) ? v.holidays : [],
          updatedAt: v.updatedAt || raw.updatedAt || ''
        };
      }
    }
    return out;
  }
  // Compatibilidad con formato antiguo (un solo ciclo plano)
  if (Array.isArray(raw.employees) || Array.isArray(raw.holidays)) {
    const emps = Array.isArray(raw.employees) ? raw.employees : [];
    const hols = Array.isArray(raw.holidays) ? raw.holidays : [];
    if (!emps.length && !hols.length) return {};
    const yr = (raw.plannerConfig && Number(raw.plannerConfig.year)) || 2027;
    return {
      [String(yr)]: {
        ...window.DB.createEmptySeed(yr),
        plannerConfig: raw.plannerConfig || window.DB.createEmptySeed(yr).plannerConfig,
        employees: emps,
        holidays: hols,
        updatedAt: raw.updatedAt || ''
      }
    };
  }
  return {};
}

function buildRemotePayload() {
  const nowIso = new Date().toISOString();
  const payload = {
    updatedAt: nowIso,
    cycles: dbCycles
  };
  return payload;
}

function renderSavedCycleSelect() {
  const sel = document.getElementById('saved-cycle-select');
  if (!sel) return;
  const years = Object.keys(dbCycles).sort((a, b) => Number(a) - Number(b));
  let opts = `<option value="">— Seleccionar ciclo (${years.length}) —</option>`;
  for (const yr of years) {
    const c = dbCycles[yr];
    const ec = Array.isArray(c.employees) ? c.employees.length : 0;
    const hc = Array.isArray(c.holidays) ? c.holidays.length : 0;
    opts += `<option value="${escapeHtml(yr)}">Ciclo ${escapeHtml(yr)} (${ec} emp. · ${hc} fer.)</option>`;
  }
  sel.innerHTML = opts;
  sel.value = activeCycleYear && dbCycles[String(activeCycleYear)] ? String(activeCycleYear) : '';
}

function loadCycleIntoUI(year, notify = true) {
  const key = String(year);
  if (!dbCycles[key]) {
    activeCycleYear = null;
    state = window.DB.createEmptySeed(Number(year) || getPlannerBounds().year);
    renderAll();
    return false;
  }
  activeCycleYear = Number(year);
  state = deepClone(dbCycles[key]);
  if (!state.plannerConfig) state.plannerConfig = window.DB.createEmptySeed(activeCycleYear).plannerConfig;
  sortEmployeesBySectorAndName();
  renderAll();
  if (notify) showToast(`Ciclo ${key} cargado`);
  return true;
}

async function generateNewCycle(year) {
  const yr = Number(year) || getPlannerBounds().year;
  const key = String(yr);
  if (dbCycles[key]) {
    loadCycleIntoUI(yr, true);
    return;
  }
  const nowIso = new Date().toISOString();
  dbCycles[key] = { ...window.DB.createEmptySeed(yr), updatedAt: nowIso };
  activeCycleYear = yr;
  state = deepClone(dbCycles[key]);
  renderAll();
  await persistState();
  showToast(`Ciclo ${yr} creado y guardado en la base`);
}

function ensureActiveCycleBeforeEdit(year) {
  if (activeCycleYear) return true;
  const yr = Number(year) || getPlannerBounds().year;
  const key = String(yr);
  if (!dbCycles[key]) {
    dbCycles[key] = { ...window.DB.createEmptySeed(yr), updatedAt: new Date().toISOString() };
  }
  activeCycleYear = yr;
  return true;
}

// =========================================================================
// Autenticación (Supabase Auth o Usuario Master local)
// =========================================================================
function updateAuthUI() {
  const cfg = window.DB.getConfig();
  const session = window.DB.getSession();
  const isLoggedIn = Boolean(session && session.access_token);

  document.getElementById('auth-screen').classList.toggle('hidden', isLoggedIn);
  document.getElementById('app-shell').classList.toggle('hidden', !isLoggedIn);

  const userChip = document.getElementById('user-session-chip');
  const userEmailEl = document.getElementById('user-session-email');
  if (isLoggedIn && session.user && session.user.email) {
    userChip.classList.remove('hidden');
    userEmailEl.textContent = session.mode === 'master' ? `${session.user.email} (Master)` : session.user.email;
  } else {
    userChip.classList.add('hidden');
    userEmailEl.textContent = '';
  }

  const hostHint = document.getElementById('auth-project-hint');
  if (hostHint) {
    if (cfg.provider === 'local') hostHint.textContent = 'Modo actual: Base local (ingresá con usuario Master)';
    else if (cfg.provider === 'firebase') hostHint.textContent = cfg.firebaseProjectId ? `Firebase: ${cfg.firebaseProjectId}` : 'Firebase sin configurar';
    else hostHint.textContent = cfg.supabaseUrl ? `Supabase: ${cfg.supabaseUrl.replace(/^https?:\/\//, '')}` : 'Supabase sin configurar (podés entrar con Master)';
  }
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  const email = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const errEl = document.getElementById('auth-error');
  const btn = document.getElementById('auth-submit-btn');

  errEl.classList.add('hidden');
  errEl.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Ingresando...';

  try {
    const sess = await window.DB.signIn(email, password);
    document.getElementById('auth-password').value = '';
    updateAuthUI();
    await refreshFromCloud(false);
    startPollingIfCloud();
    showToast(sess.mode === 'master' ? 'Sesión iniciada como Master' : 'Sesión iniciada');
  } catch (err) {
    errEl.textContent = err.message || 'No se pudo iniciar sesión.';
    errEl.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Ingresar';
  }
}

async function handleLogout() {
  clearInterval(syncPollTimer);
  await window.DB.signOut();
  dbCycles = {};
  activeCycleYear = null;
  state = window.DB.createEmptySeed();
  renderAll();
  updateAuthUI();
  showToast('Sesión cerrada');
}

// =========================================================================
// Sincronización con base de datos (Local / Supabase / Firebase)
// =========================================================================
function setSyncBadge(status, label, detail = '') {
  const badge = document.getElementById('sync-status-badge');
  if (!badge) return;
  const styles = {
    local: 'bg-slate-100 text-slate-600 border-slate-200',
    syncing: 'bg-blue-50 text-blue-700 border-blue-200',
    synced: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    error: 'bg-red-50 text-red-700 border-red-200'
  };
  const dots = {
    local: 'bg-slate-400',
    syncing: 'bg-blue-500 animate-pulse',
    synced: 'bg-emerald-500',
    error: 'bg-red-500'
  };
  badge.className = `inline-flex items-center gap-1.5 text-[11px] font-semibold px-2.5 py-0.5 rounded-full border cursor-pointer transition-colors ${styles[status] || styles.local}`;
  badge.title = detail || 'Clic para configurar base de datos';
  badge.innerHTML = `<span class="w-1.5 h-1.5 rounded-full ${dots[status] || dots.local}"></span>${escapeHtml(label)}`;
}

function startPollingIfCloud() {
  clearInterval(syncPollTimer);
  const cfg = window.DB.getConfig();
  if (cfg.provider === 'local') return;
  if (!window.DB.getSession()) return;
  if (cfg.provider === 'supabase' && !cfg.supabaseUrl) return;
  if (cfg.provider === 'firebase' && !cfg.firebaseProjectId) return;
  syncPollTimer = setInterval(() => refreshFromCloud(true), 25000);
}

async function refreshFromCloud(silent = false) {
  const cfg = window.DB.getConfig();
  if (!window.DB.getSession()) {
    updateAuthUI();
    return;
  }
  if (isSyncing) return;
  isSyncing = true;
  if (!silent && cfg.provider !== 'local') setSyncBadge('syncing', 'Consultando ciclos...');
  try {
    const res = await window.DB.load();
    const remoteCycles = normalizeRemoteStore(res.data);
    dbCycles = remoteCycles;

    if (activeCycleYear && dbCycles[String(activeCycleYear)]) {
      const rem = dbCycles[String(activeCycleYear)];
      const localTs = state.updatedAt || '';
      const remoteTs = rem.updatedAt || '';
      if (!silent || (remoteTs && remoteTs > localTs)) {
        state = deepClone(rem);
        if (!state.plannerConfig) state.plannerConfig = window.DB.createEmptySeed(activeCycleYear).plannerConfig;
        sortEmployeesBySectorAndName();
        if (silent && remoteTs > localTs) showToast('Datos actualizados desde otro dispositivo');
      }
    } else if (!silent) {
      // Al iniciar sesión siempre arranca vacío hasta que se cargue, genere o importe un ciclo
      activeCycleYear = null;
      state = window.DB.createEmptySeed(state.plannerConfig ? state.plannerConfig.year : undefined);
    }

    renderAll();
    const cycleCount = Object.keys(dbCycles).length;
    if (res.source === 'local') {
      setSyncBadge('local', window.DB.isMasterSession() ? 'Local (Master)' : 'Base local', `${cycleCount} ciclo(s) guardado(s)`);
    } else {
      setSyncBadge('synced', cfg.provider === 'supabase' ? 'Supabase ✓' : 'Firestore ✓', `${cycleCount} ciclo(s) guardado(s) · ${new Date().toLocaleTimeString('es-AR')}`);
    }
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED') {
      updateAuthUI();
      return;
    }
    setSyncBadge('error', 'Sin conexión DB', err.message || 'Error al sincronizar');
    if (!silent) showToast(err.message || 'No se pudo conectar a la nube', true);
  } finally {
    isSyncing = false;
  }
}

async function persistState() {
  sortEmployeesBySectorAndName();
  const nowIso = new Date().toISOString();
  if (activeCycleYear) {
    state.updatedAt = nowIso;
    dbCycles[String(activeCycleYear)] = deepClone(state);
  }
  const payload = buildRemotePayload();
  renderSavedCycleSelect();

  const cfg = window.DB.getConfig();
  if (!window.DB.getSession()) {
    updateAuthUI();
    return;
  }
  if (cfg.provider === 'local') {
    await window.DB.save(payload);
    setSyncBadge('local', window.DB.isMasterSession() ? 'Local (Master)' : 'Base local');
    return;
  }
  setSyncBadge('syncing', 'Guardando...');
  try {
    const res = await window.DB.save(payload);
    if (activeCycleYear && dbCycles[String(activeCycleYear)]) {
      state.updatedAt = res.updatedAt;
      dbCycles[String(activeCycleYear)].updatedAt = res.updatedAt;
    }
    if (res.source === 'local') setSyncBadge('local', 'Local (Master)');
    else setSyncBadge('synced', cfg.provider === 'supabase' ? 'Supabase ✓' : 'Firestore ✓', `Guardado ${new Date().toLocaleTimeString('es-AR')}`);
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED') {
      updateAuthUI();
      showToast('Tu sesión expiró. Iniciá sesión nuevamente.', true);
      return;
    }
    setSyncBadge('error', 'Error al guardar', err.message);
    showToast(err.message || 'Falló el guardado en la nube', true);
  }
}

// =========================================================================
// Utilidades de fecha y macro DiferenciaFechas
// =========================================================================
function parseISODate(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const parts = iso.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return null;
  const d = new Date(parts[0], parts[1] - 1, parts[2]);
  if (d.getFullYear() !== parts[0] || d.getMonth() !== parts[1] - 1 || d.getDate() !== parts[2]) return null;
  return d;
}
function toISODate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function formatDateAR(iso) {
  const d = parseISODate(iso);
  if (!d) return '—';
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}
function addDays(iso, days) {
  const d = parseISODate(iso);
  if (!d) return '';
  d.setDate(d.getDate() + days);
  return toISODate(d);
}
function diffDays(isoStart, isoEnd) {
  const a = parseISODate(isoStart), b = parseISODate(isoEnd);
  if (!a || !b) return 0;
  return Math.round((Date.UTC(b.getFullYear(), b.getMonth(), b.getDate()) - Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())) / 86400000);
}
function diferenciaFechas(fecha1ISO, fecha2Date = new Date()) {
  const f1 = parseISODate(fecha1ISO);
  if (!f1) return { years: 0, months: 0, days: 0, text: '—' };
  const f2 = new Date(fecha2Date.getFullYear(), fecha2Date.getMonth(), fecha2Date.getDate());
  if (f1 > f2) return { years: 0, months: 0, days: 0, text: '0 años, 0 meses, 0 días' };
  let anios = f2.getFullYear() - f1.getFullYear();
  if (new Date(f2.getFullYear(), f1.getMonth(), f1.getDate()) > f2) anios -= 1;
  let meses = f2.getMonth() - f1.getMonth();
  if (f2.getDate() < f1.getDate()) meses -= 1;
  if (meses < 0) meses += 12;
  let refDate = new Date(f2.getFullYear(), f2.getMonth(), f1.getDate());
  if (refDate > f2) refDate = new Date(f2.getFullYear(), f2.getMonth() - 1, f1.getDate());
  const dias = Math.max(0, Math.round((Date.UTC(f2.getFullYear(), f2.getMonth(), f2.getDate()) - Date.UTC(refDate.getFullYear(), refDate.getMonth(), refDate.getDate())) / 86400000));
  return { years: anios, months: meses, days: dias, text: `${anios} años, ${meses} meses, ${dias} días` };
}

function getPlannerBounds() {
  const cfg = state.plannerConfig || defaultPlannerConfig();
  if (cfg.mode === 'custom' && parseISODate(cfg.customStart) && parseISODate(cfg.customEnd) && cfg.customEnd >= cfg.customStart) {
    const startISO = cfg.customStart, endISO = cfg.customEnd;
    const totalDays = diffDays(startISO, endISO);
    const s1End = totalDays > 1 ? addDays(startISO, Math.floor(totalDays / 2)) : endISO;
    const s2Start = totalDays > 1 ? addDays(s1End, 1) : startISO;
    return { mode: 'custom', year: parseISODate(endISO).getFullYear(), fullStart: startISO, fullEnd: endISO, sem1Start: startISO, sem1End: s1End, sem2Start: s2Start, sem2End: endISO, sem1Label: `${formatDateAR(startISO)} al ${formatDateAR(s1End)}`, sem2Label: `${formatDateAR(s2Start)} al ${formatDateAR(endISO)}`, cycleLabel: `${formatDateAR(startISO)} – ${formatDateAR(endISO)}` };
  }
  const yr = Number(cfg.year) || 2027;
  const sem1Start = cfg.includePrevDec !== false ? `${yr - 1}-12-22` : `${yr}-01-01`;
  return { mode: 'year', year: yr, fullStart: sem1Start, fullEnd: `${yr}-12-31`, sem1Start, sem1End: `${yr}-06-30`, sem2Start: `${yr}-07-01`, sem2End: `${yr}-12-31`, sem1Label: `${formatDateAR(sem1Start)} al ${formatDateAR(`${yr}-06-30`)}`, sem2Label: `${formatDateAR(`${yr}-07-01`)} al ${formatDateAR(`${yr}-12-31`)}`, cycleLabel: `Ciclo ${yr}` };
}

function computeEmployeeMetrics(emp) {
  const totalDias = (Number(emp.pend2026) || 0) + (Number(emp.pend2025) || 0);
  const ant = diferenciaFechas(emp.ingreso, new Date());
  let usedAccum = 0;
  const computedPeriods = [];
  const periods = Array.isArray(emp.periods) ? emp.periods : [];
  for (let i = 0; i < 5; i++) {
    const p = periods[i] || { inicio: '', fin: '' };
    const hasDates = Boolean(p.inicio && p.fin && parseISODate(p.inicio) && parseISODate(p.fin) && p.fin >= p.inicio);
    const reintegro = hasDates ? addDays(p.fin, 1) : '';
    const dias = hasDates ? diffDays(p.inicio, reintegro) : 0;
    usedAccum += dias;
    computedPeriods.push({ index: i + 1, inicio: p.inicio || '', fin: p.fin || '', reintegro, dias, totalPend: totalDias - usedAccum, hasDates });
  }
  return { ant, totalDias, diasAsignados: usedAccum, diasPendientes: totalDias - usedAccum, periods: computedPeriods };
}

function getHolidayMap() {
  const map = new Map();
  for (const h of state.holidays) if (h.fecha) map.set(h.fecha, h.motivo || 'Feriado');
  return map;
}
function isEmployeeOnVacation(emp, isoDate) {
  const periods = emp.periods || [];
  for (let i = 0; i < periods.length; i++) {
    const p = periods[i];
    if (p && p.inicio && p.fin && isoDate >= p.inicio && isoDate <= p.fin) return { onVacation: true, periodIndex: i + 1, inicio: p.inicio, fin: p.fin };
  }
  return { onVacation: false };
}
function getGroupStyle(grupo) {
  if (grupo === 'JEFES') return { label: 'JEFES', badge: 'bg-red-100 text-red-800 border-red-200', dot: 'bg-red-500', cellClass: 'vac-jefes', rowHeaderBg: 'bg-red-50 text-red-900' };
  if (grupo === 'EDITORIAL') return { label: 'EDITORIAL', badge: 'bg-blue-100 text-blue-800 border-blue-200', dot: 'bg-[#0070c0]', cellClass: 'vac-editorial', rowHeaderBg: 'bg-blue-50 text-blue-900' };
  return { label: 'LIBRERÍAS', badge: 'bg-lime-100 text-lime-800 border-lime-200', dot: 'bg-[#92d050]', cellClass: 'vac-librerias', rowHeaderBg: 'bg-lime-50 text-lime-900' };
}
function inferGroup(cargo, sector) {
  const c = String(cargo || '').toLowerCase(), s = String(sector || '').toLowerCase();
  if (c.includes('jefe') || c.includes('gerente') || s.includes('jefe')) return 'JEFES';
  if (s.includes('editorial')) return 'EDITORIAL';
  return 'LIBRERIAS';
}
function escapeHtml(str) { return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function normalizeText(str) { return String(str ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
function getFilteredEmployees() {
  sortEmployeesBySectorAndName();
  const q = searchQuery.trim().toLowerCase();
  return state.employees.filter(emp => (sectorFilter === 'TODOS' || emp.grupo === sectorFilter) && (!q || emp.empleado.toLowerCase().includes(q) || emp.cargo.toLowerCase().includes(q) || emp.sector.toLowerCase().includes(q)));
}

// =========================================================================
// Renderizado principal
// =========================================================================
function renderPlannerControls() {
  const cfg = state.plannerConfig || defaultPlannerConfig(), bounds = getPlannerBounds();
  const badgeEl = document.getElementById('planner-cycle-badge');
  if (activeCycleYear) {
    badgeEl.textContent = bounds.cycleLabel;
    badgeEl.className = 'text-xs font-semibold px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200';
  } else {
    badgeEl.textContent = `Sin ciclo cargado (${bounds.year})`;
    badgeEl.className = 'text-xs font-semibold px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200';
  }
  renderSavedCycleSelect();
  document.getElementById('planner-mode').value = cfg.mode || 'year';
  const isCustom = cfg.mode === 'custom';
  document.getElementById('planner-year-wrap').classList.toggle('hidden', isCustom);
  document.getElementById('planner-prevdec-wrap').classList.toggle('hidden', isCustom);
  document.getElementById('planner-custom-wrap').classList.toggle('hidden', !isCustom);
  const yi = document.getElementById('planner-year-input'); if (document.activeElement !== yi) yi.value = cfg.year || 2027;
  document.getElementById('planner-prevdec').checked = cfg.includePrevDec !== false;
  const cs = document.getElementById('planner-custom-start'); if (document.activeElement !== cs) cs.value = cfg.customStart || bounds.fullStart;
  const ce = document.getElementById('planner-custom-end'); if (document.activeElement !== ce) ce.value = cfg.customEnd || bounds.fullEnd;
  document.getElementById('sem1-range-label').textContent = `(${bounds.sem1Label})`;
  document.getElementById('sem2-range-label').textContent = `(${bounds.sem2Label})`;
  document.getElementById('tab-feriados-btn').textContent = `Feriados (${bounds.year})`;
  document.getElementById('feriados-title').textContent = `Feriados (${state.holidays.length} cargados)`;
}

function overlapDaysInclusive(aStart, aEnd, bStart, bEnd) {
  if (!aStart || !aEnd || !bStart || !bEnd) return 0;
  const s = aStart > bStart ? aStart : bStart;
  const e = aEnd < bEnd ? aEnd : bEnd;
  if (e < s) return 0;
  return diffDays(s, e) + 1;
}

function renderKPIs() {
  const bounds = getPlannerBounds();
  const now = new Date();
  const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  let totalDisp = 0, totalAsig = 0, totalPend = 0;
  let asigS1 = 0, asigS2 = 0;
  let porGozarS1 = 0, porGozarS2 = 0;
  for (const emp of state.employees) {
    const m = computeEmployeeMetrics(emp);
    totalDisp += m.totalDias;
    totalAsig += m.diasAsignados;
    totalPend += m.diasPendientes;
    for (const p of m.periods) {
      if (!p.hasDates) continue;
      asigS1 += overlapDaysInclusive(p.inicio, p.fin, bounds.sem1Start, bounds.sem1End);
      asigS2 += overlapDaysInclusive(p.inicio, p.fin, bounds.sem2Start, bounds.sem2End);
      const s1FutStart = bounds.sem1Start > todayISO ? bounds.sem1Start : todayISO;
      const s2FutStart = bounds.sem2Start > todayISO ? bounds.sem2Start : todayISO;
      porGozarS1 += overlapDaysInclusive(p.inicio, p.fin, s1FutStart, bounds.sem1End);
      porGozarS2 += overlapDaysInclusive(p.inicio, p.fin, s2FutStart, bounds.sem2End);
    }
  }
  const pctAsig = totalDisp > 0 ? Math.round((totalAsig / totalDisp) * 100) : 0;
  const pctPend = totalDisp > 0 ? Math.round((totalPend / totalDisp) * 100) : 0;
  const pctAsigS1 = totalAsig > 0 ? Math.round((asigS1 / totalAsig) * 100) : 0;
  const pctAsigS2 = totalAsig > 0 ? Math.round((asigS2 / totalAsig) * 100) : 0;
  const totalPorGozar = porGozarS1 + porGozarS2;
  const pctGozarS1 = totalPorGozar > 0 ? Math.round((porGozarS1 / totalPorGozar) * 100) : 0;
  const pctGozarS2 = totalPorGozar > 0 ? Math.round((porGozarS2 / totalPorGozar) * 100) : 0;

  document.getElementById('kpi-empleados').textContent = state.employees.length;
  document.getElementById('kpi-disponibles').textContent = `${totalDisp} d`;
  document.getElementById('kpi-asignados').textContent = `${totalAsig} d`;
  document.getElementById('kpi-asignados-sub').textContent = `${pctAsig}% del total`;
  const asigSemEl = document.getElementById('kpi-asignados-sem');
  if (asigSemEl) asigSemEl.textContent = `S1: ${asigS1} d (${pctAsigS1}%) · S2: ${asigS2} d (${pctAsigS2}%)`;
  document.getElementById('kpi-pendientes').textContent = `${totalPend} d`;
  const pendSubEl = document.getElementById('kpi-pendientes-sub');
  if (pendSubEl) pendSubEl.textContent = `${pctPend}% sin asignar`;
  const pendSemEl = document.getElementById('kpi-pendientes-sem');
  if (pendSemEl) pendSemEl.textContent = `Por gozar · S1: ${porGozarS1} d (${pctGozarS1}%) · S2: ${porGozarS2} d (${pctGozarS2}%)`;
}

function renderTabs() {
  document.querySelectorAll('.tab-btn').forEach(btn => { const a = btn.dataset.tab === activeTab; btn.classList.toggle('active', a); btn.classList.toggle('text-slate-600', !a); });
  ['consolidado', 'sem1', 'sem2', 'feriados'].forEach(t => document.getElementById(`panel-${t}`).classList.toggle('hidden', activeTab !== t));
  const printBtn = document.getElementById('btn-print');
  if (printBtn) {
    printBtn.textContent = (activeTab === 'sem1' || activeTab === 'sem2')
      ? 'Imprimir A4 (varias hojas)'
      : 'Imprimir A4';
  }
}

function renderConsolidado() {
  const tbody = document.getElementById('consolidado-tbody'), filtered = getFilteredEmployees();
  if (!activeCycleYear) {
    const yr = getPlannerBounds().year;
    const existsInDb = Boolean(dbCycles[String(yr)]);
    const savedYears = Object.keys(dbCycles).sort((a, b) => Number(a) - Number(b));
    tbody.innerHTML = `<tr><td colspan="30" class="py-14 px-6 text-center text-slate-500 text-sm">
      <p class="font-bold text-slate-800 text-base mb-1">${existsInDb ? `El ciclo ${yr} está guardado en la base` : `No hay un ciclo guardado para ${yr}`}</p>
      <p class="text-xs text-slate-500 mb-4 max-w-md mx-auto">${existsInDb
        ? `Tocá <strong>Cargar ciclo ${yr}</strong> para consultarlo o editarlo.`
        : `Podés generar un ciclo vacío para ${yr} o importar una planilla Excel/CSV y guardarlo en la base para consultarlo o editarlo después.`}</p>
      <div class="inline-flex flex-wrap justify-center gap-2">
        ${existsInDb
          ? `<button id="empty-load-cycle-btn" type="button" class="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold">Cargar ciclo ${yr}</button>`
          : `<button id="empty-create-cycle-btn" type="button" class="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold">+ Generar ciclo ${yr}</button>`}
        <button id="empty-import-btn" type="button" class="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold">Importar planilla</button>
      </div>
      ${savedYears.length ? `<p class="text-[11px] text-slate-400 mt-4">Ciclos disponibles en la base: <strong>${savedYears.join(', ')}</strong> (elegilos en "Ciclos guardados" arriba).</p>` : ''}
    </td></tr>`;
    const lb = document.getElementById('empty-load-cycle-btn'); if (lb) lb.addEventListener('click', () => loadCycleIntoUI(yr, true));
    const cb = document.getElementById('empty-create-cycle-btn'); if (cb) cb.addEventListener('click', () => generateNewCycle(yr));
    const ib = document.getElementById('empty-import-btn'); if (ib) ib.addEventListener('click', () => openImportModal('auto'));
    return;
  }
  if (!state.employees.length) {
    tbody.innerHTML = `<tr><td colspan="30" class="py-12 px-6 text-center text-slate-500 text-sm">
      <p class="font-semibold text-slate-700 mb-1">Ciclo ${activeCycleYear} vacío</p>
      <p class="text-xs text-slate-500 mb-3">Importá una planilla Excel/CSV o agregá empleados manualmente.</p>
      <div class="inline-flex gap-2">
        <button id="empty-import-btn" type="button" class="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold">Importar planilla</button>
        <button id="empty-add-emp-btn" type="button" class="px-3.5 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold">+ Nuevo empleado</button>
      </div>
    </td></tr>`;
    const ib = document.getElementById('empty-import-btn'); if (ib) ib.addEventListener('click', () => openImportModal('auto'));
    const ab = document.getElementById('empty-add-emp-btn'); if (ab) ab.addEventListener('click', () => openEmployeeModal(null));
    return;
  }
  if (!filtered.length) { tbody.innerHTML = `<tr><td colspan="30" class="py-10 text-center text-slate-500 text-sm">No se encontraron empleados con esos filtros.</td></tr>`; return; }
  tbody.innerHTML = filtered.map(emp => {
    const m = computeEmployeeMetrics(emp), gs = getGroupStyle(emp.grupo);
    const pendBadge = m.diasPendientes < 0 ? 'bg-red-100 text-red-700 font-bold' : (m.diasPendientes === 0 ? 'bg-emerald-100 text-emerald-700 font-semibold' : 'bg-amber-50 text-amber-800 font-semibold');
    const periodCells = m.periods.map(p => !p.hasDates
      ? `<td class="px-2 py-2 text-center text-slate-300 border-l border-slate-200">—</td><td class="px-2 py-2 text-center text-slate-300">—</td><td class="px-2 py-2 text-center text-slate-300">—</td><td class="px-2 py-2 text-center text-slate-300">0</td>`
      : `<td class="px-2 py-2 text-center text-slate-700 whitespace-nowrap border-l border-slate-200">${formatDateAR(p.inicio)}</td><td class="px-2 py-2 text-center text-slate-700 whitespace-nowrap">${formatDateAR(p.fin)}</td><td class="px-2 py-2 text-center text-slate-500 whitespace-nowrap">${formatDateAR(p.reintegro)}</td><td class="px-2 py-2 text-center font-semibold text-slate-900">${p.dias}</td>`).join('');
    return `<tr class="hover:bg-slate-50 transition-colors border-b border-slate-200 text-xs">
      <td class="sticky-col-left px-3 py-2.5 font-semibold text-slate-900 border-r border-slate-200 whitespace-nowrap min-w-[230px]"><div class="flex items-center justify-between gap-2"><div class="flex items-center gap-2"><span class="w-2.5 h-2.5 rounded-full ${gs.dot} shrink-0"></span><span>${escapeHtml(emp.empleado)}</span></div><button data-action="edit-emp" data-id="${emp.id}" class="text-xs px-2 py-0.5 rounded bg-slate-100 hover:bg-blue-100 hover:text-blue-700 text-slate-600 shrink-0">Editar</button></div></td>
      <td class="px-2.5 py-2 text-slate-600 whitespace-nowrap">${escapeHtml(emp.cargo)}</td>
      <td class="px-2.5 py-2 whitespace-nowrap"><span class="inline-flex items-center px-2 py-0.5 rounded-full border text-[11px] font-medium ${gs.badge}">${escapeHtml(emp.sector)}</span></td>
      <td class="px-2.5 py-2 text-center text-slate-600 whitespace-nowrap">${formatDateAR(emp.ingreso)}</td>
      <td class="px-2.5 py-2 text-center font-medium text-slate-800 whitespace-nowrap cursor-help" title="${escapeHtml(m.ant.text)}">${m.ant.years} años</td>
      <td class="px-2 py-2 text-right text-slate-700 tabular-nums">${emp.pend2026}</td>
      <td class="px-2 py-2 text-right text-slate-700 tabular-nums">${emp.pend2025}</td>
      <td class="px-2 py-2 text-right font-bold text-slate-900 tabular-nums bg-slate-50">${m.totalDias}</td>
      <td class="px-2 py-2 text-right font-semibold text-blue-700 tabular-nums bg-blue-50/40">${m.diasAsignados}</td>
      <td class="px-2 py-2 text-center tabular-nums"><span class="inline-block px-2 py-0.5 rounded-md ${pendBadge}">${m.diasPendientes}</span></td>
      ${periodCells}
    </tr>`;
  }).join('');
  tbody.querySelectorAll('button[data-action="edit-emp"]').forEach(btn => btn.addEventListener('click', () => openEmployeeModal(Number(btn.dataset.id))));
}

function generateDateRange(startISO, endISO) {
  const start = parseISODate(startISO), end = parseISODate(endISO);
  if (!start || !end || end < start) return [];
  const dates = [], cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  let guard = 0;
  while (cur <= end && guard < 420) { dates.push(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate())); cur.setDate(cur.getDate() + 1); guard += 1; }
  return dates;
}
const MONTH_NAMES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const DAY_LETTERS = ['D', 'L', 'M', 'M', 'J', 'V', 'S'];

function renderGantt(containerId, startISO, endISO) {
  const container = document.getElementById(containerId), dates = generateDateRange(startISO, endISO);
  if (!dates.length) { container.innerHTML = `<div class="p-8 text-center text-sm text-slate-500">Rango de fechas inválido.</div>`; return; }
  const holidayMap = getHolidayMap(), todayISO = toISODate(new Date()), filtered = getFilteredEmployees(), months = [];
  for (const d of dates) {
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    if (!months.length || months[months.length - 1].key !== key) months.push({ key, label: `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`, count: 1 });
    else months[months.length - 1].count += 1;
  }
  const dailyCounts = dates.map(() => 0);
  const monthHeaderRow = months.map(m => `<th colspan="${m.count}" class="px-1 py-1.5 text-xs font-bold text-slate-800 bg-slate-100 border-b border-r border-slate-300 border-l-2 border-l-slate-500 text-center whitespace-nowrap">${m.label}</th>`).join('');
  const dowHeaderRow = dates.map((d, i) => `<th class="gantt-hdr-day ${(d.getDay()===0||d.getDay()===6)?'weekend':''} ${(i>0&&d.getDate()===1)?'month-start':''} ${holidayMap.has(toISODate(d))?'holiday-hdr':''} ${toISODate(d)===todayISO?'today-col':''}">${DAY_LETTERS[d.getDay()]}</th>`).join('');
  const numHeaderRow = dates.map((d, i) => `<th class="gantt-hdr-day ${(d.getDay()===0||d.getDay()===6)?'weekend':''} ${(i>0&&d.getDate()===1)?'month-start':''} ${holidayMap.has(toISODate(d))?'holiday-hdr':''} ${toISODate(d)===todayISO?'today-col':''}">${d.getDate()}</th>`).join('');
  let bodyRows = '';
  for (const grp of ['JEFES', 'EDITORIAL', 'LIBRERIAS']) {
    const grpEmps = filtered.filter(e => e.grupo === grp);
    if (!grpEmps.length) continue;
    const gs = getGroupStyle(grp);
    bodyRows += `<tr><td class="sticky-col-left px-3 py-1 text-[10px] font-bold uppercase tracking-wider border-b border-r border-slate-300 ${gs.rowHeaderBg}">${gs.label} (${grpEmps.length})</td><td colspan="${dates.length}" class="h-5 border-b border-slate-200 ${gs.rowHeaderBg} opacity-75"></td></tr>`;
    for (const emp of grpEmps) {
      const m = computeEmployeeMetrics(emp);
      const dayCells = dates.map((d, idx) => {
        const iso = toISODate(d), vac = isEmployeeOnVacation(emp, iso), isHol = holidayMap.has(iso);
        if (vac.onVacation) dailyCounts[idx] += 1;
        let tip = `${emp.empleado} • ${formatDateAR(iso)}`;
        if (vac.onVacation) tip += `\nVacaciones (P${vac.periodIndex}): ${formatDateAR(vac.inicio)} al ${formatDateAR(vac.fin)}`;
        if (isHol) tip += `\nFeriado: ${holidayMap.get(iso)}`;
        return `<td class="gantt-cell clickable-day ${(d.getDay()===0||d.getDay()===6)?'weekend':''} ${(idx>0&&d.getDate()===1)?'month-start':''} ${isHol?'holiday-cell':''} ${vac.onVacation?gs.cellClass:''} ${iso===todayISO?'today-col':''}" data-action="edit-emp" data-id="${emp.id}" title="${escapeHtml(tip)}"></td>`;
      }).join('');
      bodyRows += `<tr class="hover:bg-slate-50/70"><td class="sticky-col-left px-3 py-1 text-[11px] font-medium text-slate-800 border-b border-r border-slate-300 whitespace-nowrap cursor-pointer hover:text-blue-700" data-action="edit-emp" data-id="${emp.id}"><div class="flex items-center justify-between gap-2 min-w-[230px]"><span class="truncate max-w-[185px]">${escapeHtml(emp.empleado)}</span><span class="text-[10px] text-slate-400 tabular-nums shrink-0">${m.diasAsignados}/${m.totalDias}</span></div></td>${dayCells}</tr>`;
    }
  }
  if (!bodyRows) bodyRows = `<tr><td colspan="${dates.length + 1}" class="py-8 text-center text-slate-500 text-sm">Todavía no hay empleados cargados. Importá una planilla para ver el diagrama.</td></tr>`;
  else {
    bodyRows += `<tr><td class="sticky-col-left px-3 py-1.5 text-[11px] font-bold text-slate-700 bg-slate-100 border-t-2 border-slate-300 border-r border-slate-300">Ausentes por día</td>${dates.map((d, i) => { const c = dailyCounts[i]; return `<td class="gantt-cell ${(i>0&&d.getDate()===1)?'month-start':''} ${c>=3?'bg-red-100 text-red-700 font-bold':c===2?'bg-amber-50 text-amber-800 font-semibold':c===1?'bg-blue-50 text-blue-700 font-semibold':'bg-slate-50 text-slate-300'}">${c>0?c:''}</td>`; }).join('')}</tr>`;
  }
  container.innerHTML = `<table class="gantt-table w-max"><thead><tr><th rowspan="3" class="sticky-col-left-hdr px-3 py-2 text-left text-xs font-bold text-slate-700 bg-slate-100 border-b border-r border-slate-300 min-w-[230px]">Empleado / Mes</th>${monthHeaderRow}</tr><tr>${dowHeaderRow}</tr><tr>${numHeaderRow}</tr></thead><tbody>${bodyRows}</tbody></table>`;
  container.querySelectorAll('[data-action="edit-emp"]').forEach(el => el.addEventListener('click', () => openEmployeeModal(Number(el.dataset.id))));
}

function getHolidaysInRange(startISO, endISO) {
  return [...state.holidays]
    .filter(h => h.fecha && h.fecha >= startISO && h.fecha <= endISO)
    .sort((a, b) => a.fecha.localeCompare(b.fecha));
}

function renderSemesterHolidays(containerId, startISO, endISO, title) {
  const container = document.getElementById(containerId);
  if (!container) return;
  const list = getHolidaysInRange(startISO, endISO);
  const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  if (!list.length) {
    container.innerHTML = `<p class="text-xs font-semibold text-slate-700 mb-1">${escapeHtml(title)}</p><p class="text-xs text-slate-500">No hay feriados cargados dentro de este período.</p>`;
    return;
  }
  const rows = list.map(h => {
    const d = parseISODate(h.fecha);
    return `<tr class="border-b border-slate-200 text-xs">
      <td class="px-3 py-1.5 font-medium text-slate-900 tabular-nums whitespace-nowrap">${formatDateAR(h.fecha)}</td>
      <td class="px-3 py-1.5 text-slate-600 whitespace-nowrap">${d ? dayNames[d.getDay()] : '—'}</td>
      <td class="px-3 py-1.5 text-slate-800">${escapeHtml(h.motivo)}</td>
    </tr>`;
  }).join('');
  container.innerHTML = `<div class="max-w-xl">
    <p class="text-xs font-bold text-slate-800 mb-2">${escapeHtml(title)} (${list.length})</p>
    <div class="overflow-x-auto bg-white border border-slate-200 rounded-xl">
      <table class="w-full text-left border-collapse">
        <thead class="bg-amber-50 text-[10px] uppercase tracking-wider text-amber-900 border-b border-amber-200">
          <tr><th class="px-3 py-1.5">Fecha</th><th class="px-3 py-1.5">Día</th><th class="px-3 py-1.5">Motivo</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`;
}

function renderFeriados() {
  const tbody = document.getElementById('feriados-tbody'), sorted = [...state.holidays].sort((a, b) => a.fecha.localeCompare(b.fecha));
  if (!sorted.length) {
    tbody.innerHTML = `<tr><td colspan="4" class="py-8 text-center text-slate-500 text-sm">No hay feriados cargados. Usá <strong>Cargar desde web</strong>, <strong>Importar planilla</strong> o agregalos manualmente.</td></tr>`;
    return;
  }
  const bounds = getPlannerBounds(), dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  tbody.innerHTML = sorted.map(h => {
    const d = parseISODate(h.fecha), inRange = h.fecha >= bounds.fullStart && h.fecha <= bounds.fullEnd;
    return `<tr class="hover:bg-slate-50 border-b border-slate-200 text-sm ${inRange?'':'opacity-55'}"><td class="px-4 py-2.5 font-medium text-slate-900 tabular-nums whitespace-nowrap">${formatDateAR(h.fecha)}</td><td class="px-4 py-2.5 text-slate-600 whitespace-nowrap">${d?dayNames[d.getDay()]:'—'}</td><td class="px-4 py-2.5 text-slate-800">${escapeHtml(h.motivo)}${inRange?'':'<span class="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-500">Fuera del ciclo</span>'}</td><td class="px-4 py-2.5 text-right whitespace-nowrap space-x-2"><button data-action="edit-hol" data-id="${h.id}" class="text-xs px-2.5 py-1 rounded bg-slate-100 hover:bg-blue-100 text-slate-700">Editar</button><button data-action="del-hol" data-id="${h.id}" class="text-xs px-2.5 py-1 rounded bg-red-50 hover:bg-red-100 text-red-700">Eliminar</button></td></tr>`;
  }).join('');
  tbody.querySelectorAll('button[data-action="edit-hol"]').forEach(btn => btn.addEventListener('click', () => openHolidayModal(Number(btn.dataset.id))));
  tbody.querySelectorAll('button[data-action="del-hol"]').forEach(btn => btn.addEventListener('click', () => {
    const h = state.holidays.find(x => x.id === Number(btn.dataset.id));
    openConfirmModal('Eliminar feriado', `¿Eliminar "${h?h.motivo:''}" (${h?formatDateAR(h.fecha):''})?`, () => { state.holidays = state.holidays.filter(x => x.id !== Number(btn.dataset.id)); persistState(); renderAll(); showToast('Feriado eliminado'); });
  }));
}

function renderAll() {
  renderPlannerControls();
  renderKPIs();
  renderTabs();
  renderConsolidado();
  const bounds = getPlannerBounds();
  if (activeTab === 'sem1') {
    renderGantt('gantt-sem1-container', bounds.sem1Start, bounds.sem1End);
    renderSemesterHolidays('sem1-holidays-container', bounds.sem1Start, bounds.sem1End, 'Feriados del 1er Semestre');
  }
  if (activeTab === 'sem2') {
    renderGantt('gantt-sem2-container', bounds.sem2Start, bounds.sem2End);
    renderSemesterHolidays('sem2-holidays-container', bounds.sem2Start, bounds.sem2End, 'Feriados del 2do Semestre');
  }
  renderFeriados();
}

// =========================================================================
// Carga de feriados desde la web (Argentina)
// =========================================================================
async function fetchHolidaysFromWeb() {
  ensureActiveCycleBeforeEdit(getPlannerBounds().year);
  const yr = getPlannerBounds().year;
  const fb = document.getElementById('feriados-web-feedback');
  const btn = document.getElementById('btn-fetch-holidays-web');
  btn.disabled = true;
  btn.textContent = `Cargando ${yr}...`;
  fb.className = 'mx-5 mt-3 p-2.5 rounded-lg text-xs bg-blue-50 border border-blue-200 text-blue-700';
  fb.textContent = `Consultando feriados nacionales de Argentina para ${yr}...`;

  try {
    const res = await fetch(`https://api.argentinadatos.com/v1/feriados/${yr}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data) || !data.length) {
      throw new Error(`Todavía no hay feriados publicados para ${yr} en el feed público.`);
    }
    let added = 0, updated = 0;
    let nextId = state.holidays.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
    for (const item of data) {
      const fecha = parseFlexibleDate(item.fecha);
      const motivo = String(item.nombre || item.motivo || '').trim();
      if (!fecha || !motivo) continue;
      const existing = state.holidays.find(h => h.fecha === fecha);
      if (existing) { existing.motivo = motivo; updated++; }
      else { state.holidays.push({ id: nextId++, fecha, motivo }); added++; }
    }
    await persistState();
    renderAll();
    fb.className = 'mx-5 mt-3 p-2.5 rounded-lg text-xs bg-emerald-50 border border-emerald-200 text-emerald-700';
    fb.textContent = `Feriados ${yr} actualizados desde web: ${added} nuevos, ${updated} actualizados.`;
    showToast(`Feriados ${yr} cargados desde web`);
  } catch (err) {
    fb.className = 'mx-5 mt-3 p-2.5 rounded-lg text-xs bg-amber-50 border border-amber-200 text-amber-800';
    fb.innerHTML = `No se pudieron descargar automáticamente los feriados de ${yr} (${escapeHtml(err.message)}). Podés consultarlos en <a href="https://www.argentina.gob.ar/feriados" target="_blank" rel="noopener" class="underline font-semibold">argentina.gob.ar/feriados</a> o <a href="https://feriadosargentina.com.ar/" target="_blank" rel="noopener" class="underline font-semibold">feriadosargentina.com.ar</a> e importarlos con <strong>Importar planilla</strong>.`;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cargar desde web';
  }
}

// =========================================================================
// Modal Base de Datos (Local / Supabase / Firebase)
// =========================================================================
function toggleDbProviderFields() {
  const prov = document.getElementById('db-provider').value;
  document.getElementById('db-fields-local').classList.toggle('hidden', prov !== 'local');
  document.getElementById('db-fields-supabase').classList.toggle('hidden', prov !== 'supabase');
  document.getElementById('db-fields-firebase').classList.toggle('hidden', prov !== 'firebase');
}
function openDbModal() {
  const cfg = window.DB.getConfig();
  document.getElementById('db-provider').value = cfg.provider || 'local';
  document.getElementById('db-supa-url').value = cfg.supabaseUrl || '';
  document.getElementById('db-supa-key').value = cfg.supabaseAnonKey || '';
  document.getElementById('db-supa-table').value = cfg.supabaseTable || 'planner_state';
  document.getElementById('db-supa-row').value = cfg.supabaseRowId || 'principal';
  document.getElementById('db-supa-require-auth').checked = cfg.requireAuth !== false;
  document.getElementById('db-fb-project').value = cfg.firebaseProjectId || '';
  document.getElementById('db-fb-key').value = cfg.firebaseApiKey || '';
  document.getElementById('db-fb-col').value = cfg.firebaseCollection || 'planner';
  document.getElementById('db-fb-doc').value = cfg.firebaseDocId || 'vacaciones';
  document.getElementById('db-feedback').innerHTML = '';
  toggleDbProviderFields();
  document.getElementById('db-modal').classList.remove('hidden');
}
function closeDbModal() { document.getElementById('db-modal').classList.add('hidden'); }
function readDbFormConfig() {
  return {
    provider: document.getElementById('db-provider').value,
    supabaseUrl: document.getElementById('db-supa-url').value.trim(),
    supabaseAnonKey: document.getElementById('db-supa-key').value.trim(),
    supabaseTable: document.getElementById('db-supa-table').value.trim() || 'planner_state',
    supabaseRowId: document.getElementById('db-supa-row').value.trim() || 'principal',
    requireAuth: document.getElementById('db-supa-require-auth').checked,
    firebaseProjectId: document.getElementById('db-fb-project').value.trim(),
    firebaseApiKey: document.getElementById('db-fb-key').value.trim(),
    firebaseCollection: document.getElementById('db-fb-col').value.trim() || 'planner',
    firebaseDocId: document.getElementById('db-fb-doc').value.trim() || 'vacaciones'
  };
}
async function saveDbConfigAndConnect(e) {
  e.preventDefault();
  const cfg = readDbFormConfig(), fb = document.getElementById('db-feedback');
  window.DB.saveConfig(cfg);
  updateAuthUI();

  if (cfg.provider === 'local') {
    clearInterval(syncPollTimer);
    setSyncBadge('local', window.DB.isMasterSession() ? 'Local (Master)' : 'Base local');
    closeDbModal();
    showToast('Modo local activado');
    return;
  }
  if (!window.DB.getSession()) {
    closeDbModal();
    showToast('Conexión guardada. Ingresá con tu usuario o con Master.');
    return;
  }
  fb.innerHTML = `<div class="p-2.5 rounded-lg bg-blue-50 border border-blue-200 text-xs text-blue-700">Probando conexión...</div>`;
  try {
    const res = await window.DB.load();
    dbCycles = normalizeRemoteStore(res.data);
    activeCycleYear = null;
    state = window.DB.createEmptySeed(getPlannerBounds().year);
    renderAll();
    const n = Object.keys(dbCycles).length;
    fb.innerHTML = `<div class="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200 text-xs text-emerald-700">Conectado. ${n} ciclo(s) disponible(s) en la base.</div>`;
    updateAuthUI();
    setSyncBadge('synced', cfg.provider === 'supabase' ? 'Supabase ✓' : 'Firestore ✓');
    startPollingIfCloud();
    setTimeout(closeDbModal, 800);
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED') { closeDbModal(); updateAuthUI(); return; }
    setSyncBadge('error', 'Sin conexión DB', err.message);
    fb.innerHTML = `<div class="p-2.5 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">${escapeHtml(err.message)}</div>`;
  }
}

// =========================================================================
// Importador de Planilla (Empleados + 5 Períodos P1..P5 + Feriados)
// =========================================================================
const MONTH_MAP = {
  ene:1, jan:1, enero:1, january:1,
  feb:2, febrero:2, february:2,
  mar:3, marzo:3, march:3,
  abr:4, apr:4, abril:4, april:4,
  may:5, mayo:5,
  jun:6, junio:6, june:6,
  jul:7, julio:7, july:7,
  ago:8, aug:8, agosto:8, august:8,
  sep:9, sept:9, set:9, septiembre:9, setiembre:9, september:9,
  oct:10, octubre:10, october:10,
  nov:11, noviembre:11, november:11,
  dic:12, dec:12, diciembre:12, december:12
};

function parseFlexibleDate(rawVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '' || rawVal === 0 || rawVal === '0') return '';
  if (rawVal instanceof Date && !isNaN(rawVal.getTime())) return toISODate(rawVal);
  if (typeof rawVal === 'number' && rawVal > 1000 && rawVal < 100000) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.round(rawVal) * 86400000);
    return toISODate(new Date(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  }
  const s = String(rawVal).trim();
  if (!s || s === '0' || s === '-' || s === '—') return '';
  // Serial Excel guardado como texto (ej. "46391")
  if (/^\d{5}$/.test(s)) {
    const num = Number(s);
    if (num > 20000 && num < 80000) {
      const dt = new Date(Date.UTC(1899, 11, 30) + num * 86400000);
      return toISODate(new Date(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
    }
  }
  // YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) { const iso = `${m[1]}-${String(m[2]).padStart(2,'0')}-${String(m[3]).padStart(2,'0')}`; return parseISODate(iso) ? iso : ''; }
  // DD/MM/YYYY / DD-MM-YYYY / DD.MM.YYYY
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
  if (m) { let yr = Number(m[3]); if (yr < 100) yr += yr >= 50 ? 1900 : 2000; const iso = `${yr}-${String(m[2]).padStart(2,'0')}-${String(m[1]).padStart(2,'0')}`; return parseISODate(iso) ? iso : ''; }
  // 04-ene-2027 / 4 ene 27 / 15-feb-2027
  m = s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/^(\d{1,2})[\s\-/.]+([a-z]{3,10})\.?[\s\-/.]+(\d{2,4})/);
  if (m && MONTH_MAP[m[2]]) {
    let yr = Number(m[3]); if (yr < 100) yr += yr >= 50 ? 1900 : 2000;
    const iso = `${yr}-${String(MONTH_MAP[m[2]]).padStart(2,'0')}-${String(m[1]).padStart(2,'0')}`;
    return parseISODate(iso) ? iso : '';
  }
  return '';
}
function parseNumber(val) { if (typeof val === 'number') return Math.max(0, Math.round(val)); const n = Number(String(val ?? '').replace(/[^\d.-]/g, '')); return isNaN(n) ? 0 : Math.max(0, Math.round(n)); }
function detectDelimiter(text) { const fl = text.split(/\r?\n/).find(l => l.trim().length > 0) || ''; const t = (fl.match(/\t/g)||[]).length, s = (fl.match(/;/g)||[]).length, c = (fl.match(/,/g)||[]).length; return (t>=s && t>=c && t>0) ? '\t' : (s>=c && s>0 ? ';' : ','); }
function splitDelimitedLine(line, delimiter) { const res = []; let cur = '', iq = false; for (let i=0;i<line.length;i++){ const ch = line[i]; if(ch==='"'){ if(iq && line[i+1]==='"'){ cur+='"'; i++; } else iq=!iq; } else if(ch===delimiter && !iq){ res.push(cur.trim()); cur=''; } else cur+=ch; } res.push(cur.trim()); return res; }
function detectYearFromText(text) { const m = String(text || '').match(/\b(20\d{2})\b/); return m ? Number(m[1]) : null; }

function detectPeriodColumns(rawHeaders, normHeaders) {
  const usedIni = new Set();
  const usedFin = new Set();
  const periodCols = Array.from({ length: 5 }, () => ({ ini: -1, fin: -1, iniLabel: '', finLabel: '' }));

  // Paso 1: coincidencias exactas por alias para P1..P5
  const exactIniAliases = [
    ['inicio', 'inicio1', 'inicio 1', 'i1', 'p1 inicio', 'inicio p1', 'desde', 'desde1', 'desde 1', 'fecha inicio', 'fecha inicio 1', 'f inicio', 'f inicio 1', 'ini1', 'ini 1'],
    ['inicio2', 'inicio 2', 'i2', 'p2 inicio', 'inicio p2', 'desde2', 'desde 2', 'fecha inicio 2', 'fecha inicio2', 'f inicio 2', 'f inicio2', 'ini2', 'ini 2'],
    ['inicio3', 'inicio 3', 'i3', 'p3 inicio', 'inicio p3', 'desde3', 'desde 3', 'fecha inicio 3', 'fecha inicio3', 'f inicio 3', 'f inicio3', 'ini3', 'ini 3'],
    ['inicio4', 'inicio 4', 'i4', 'p4 inicio', 'inicio p4', 'desde4', 'desde 4', 'fecha inicio 4', 'fecha inicio4', 'f inicio 4', 'f inicio4', 'ini4', 'ini 4'],
    ['inicio5', 'inicio 5', 'i5', 'p5 inicio', 'inicio p5', 'desde5', 'desde 5', 'fecha inicio 5', 'fecha inicio5', 'f inicio 5', 'f inicio5', 'ini5', 'ini 5']
  ];
  const exactFinAliases = [
    ['fin', 'fin1', 'fin 1', 'f1', 'p1 fin', 'fin p1', 'hasta', 'hasta1', 'hasta 1', 'fecha fin', 'fecha fin 1', 'f fin', 'f fin 1', 'final', 'final1', 'final 1'],
    ['fin2', 'fin 2', 'f2', 'p2 fin', 'fin p2', 'hasta2', 'hasta 2', 'fecha fin 2', 'fecha fin2', 'f fin 2', 'f fin2', 'final2', 'final 2'],
    ['fin3', 'fin 3', 'f3', 'p3 fin', 'fin p3', 'hasta3', 'hasta 3', 'fecha fin 3', 'fecha fin3', 'f fin 3', 'f fin3', 'final3', 'final 3'],
    ['fin4', 'fin 4', 'f4', 'p4 fin', 'fin p4', 'hasta4', 'hasta 4', 'fecha fin 4', 'fecha fin4', 'f fin 4', 'f fin4', 'final4', 'final 4'],
    ['fin5', 'fin 5', 'f5', 'p5 fin', 'fin p5', 'hasta5', 'hasta 5', 'fecha fin 5', 'fecha fin5', 'f fin 5', 'f fin5', 'final5', 'final 5']
  ];

  const takeExact = (aliases, used) => {
    for (const a of aliases) {
      const idx = normHeaders.findIndex((h, i) => !used.has(i) && h === a);
      if (idx !== -1) { used.add(idx); return idx; }
    }
    return -1;
  };

  for (let p = 0; p < 5; p++) {
    const ini = takeExact(exactIniAliases[p], usedIni);
    const fin = takeExact(exactFinAliases[p], usedFin);
    if (ini !== -1) { periodCols[p].ini = ini; periodCols[p].iniLabel = String(rawHeaders[ini] || ''); }
    if (fin !== -1) { periodCols[p].fin = fin; periodCols[p].finLabel = String(rawHeaders[fin] || ''); }
  }

  // Paso 2: regex flexible para variantes como "Inicio P2", "Inicio (2)", "Fecha Inicio_2", "2° Inicio", etc.
  for (let p = 0; p < 5; p++) {
    const n = p + 1;
    if (periodCols[p].ini === -1) {
      const reIni = new RegExp(`(?:inicio|desde|ini)\\D{0,8}${n}(?!\\d)|(?:p|per|periodo)?\\s*${n}\\D{0,8}(?:inicio|desde|ini)`);
      const idx = normHeaders.findIndex((h, i) => !usedIni.has(i) && h && !h.includes('reintegro') && reIni.test(h));
      if (idx !== -1) { usedIni.add(idx); periodCols[p].ini = idx; periodCols[p].iniLabel = String(rawHeaders[idx] || ''); }
    }
    if (periodCols[p].fin === -1) {
      const reFin = new RegExp(`(?:fin|final|hasta)\\D{0,8}${n}(?!\\d)|(?:p|per|periodo)?\\s*${n}\\D{0,8}(?:fin|final|hasta)`);
      const idx = normHeaders.findIndex((h, i) => !usedFin.has(i) && h && !h.includes('reintegro') && !h.includes('inicio') && reFin.test(h));
      if (idx !== -1) { usedFin.add(idx); periodCols[p].fin = idx; periodCols[p].finLabel = String(rawHeaders[idx] || ''); }
    }
  }

  // Paso 3: columnas repetidas "Inicio" / "Fin" en orden (sin número en el encabezado)
  const extraInis = normHeaders.map((h, i) => ({ h, i })).filter(({ h, i }) => !usedIni.has(i) && /^(?:fecha\s+)?(?:inicio|desde|ini)(?:\s*\d*)?$/.test(h));
  const extraFins = normHeaders.map((h, i) => ({ h, i })).filter(({ h, i }) => !usedFin.has(i) && /^(?:fecha\s+)?(?:fin|final|hasta)(?:\s*\d*)?$/.test(h));
  let ei = 0, ef = 0;
  for (let p = 0; p < 5; p++) {
    if (periodCols[p].ini === -1 && ei < extraInis.length) {
      const idx = extraInis[ei++].i;
      usedIni.add(idx);
      periodCols[p].ini = idx;
      periodCols[p].iniLabel = String(rawHeaders[idx] || '');
    }
    if (periodCols[p].fin === -1 && ef < extraFins.length) {
      const idx = extraFins[ef++].i;
      usedFin.add(idx);
      periodCols[p].fin = idx;
      periodCols[p].finLabel = String(rawHeaders[idx] || '');
    }
  }

  return periodCols;
}

function autoAlignPeriodColumns(periodCols, dataRows, headerRowLen) {
  // Detectar el caso frecuente donde el encabezado tiene 4 columnas por período (I1;F1;R1;D1;...;;;;;)
  // pero los datos pegados desde Excel traen 5 columnas por período (Inicio;Fin;Reintegro;Dias;Total Pend.).
  const p1 = periodCols[0];
  const p2 = periodCols[1];
  if (!p1 || p1.ini === -1 || p1.fin !== p1.ini + 1) return { periodCols, autoShifted: false };
  if (!p2 || p2.ini !== p1.ini + 4) return { periodCols, autoShifted: false };

  const sample = dataRows.slice(0, 30);
  if (!sample.length) return { periodCols, autoShifted: false };

  const countDatesAt = colIdx => sample.reduce((acc, r) => acc + (parseFlexibleDate(r[colIdx]) ? 1 : 0), 0);
  const countNumsAt = colIdx => sample.reduce((acc, r) => {
    const v = String(r[colIdx] ?? '').trim();
    return acc + (/^\d+$/.test(v) ? 1 : 0);
  }, 0);

  const hasExtraCols = sample.some(r => r.length >= p1.ini + 22);
  const p2At4Dates = countDatesAt(p1.ini + 4);
  const p2At4Nums = countNumsAt(p1.ini + 4);
  const p2At5Dates = countDatesAt(p1.ini + 5);
  const p3At10Dates = countDatesAt(p1.ini + 10);

  if (hasExtraCols && p2At4Dates === 0 && (p2At5Dates > 0 || p3At10Dates > 0 || p2At4Nums >= 2)) {
    const shifted = Array.from({ length: 5 }, (_, p) => ({
      ini: p1.ini + p * 5,
      fin: p1.ini + p * 5 + 1,
      iniLabel: `Col ${p1.ini + p * 5 + 1} (auto)`,
      finLabel: `Col ${p1.ini + p * 5 + 2} (auto)`
    }));
    return { periodCols: shifted, autoShifted: true };
  }
  return { periodCols, autoShifted: false };
}

function mapMatrixToEmployees(matrix) {
  const rows = matrix.filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
  if (rows.length < 2) return { items: [], detectedYear: null, periodCols: [], error: 'Se necesitan encabezados y al menos una fila de datos.' };

  // Detectar la fila real de encabezados (por si hay una fila título o agrupador arriba)
  let headerRowIdx = 0;
  for (let r = 0; r < Math.min(5, rows.length - 1); r++) {
    const nh = rows[r].map(h => normalizeText(h));
    if (nh.some(h => h === 'empleado' || h.includes('empleado') || h === 'nombre')) {
      headerRowIdx = r;
      break;
    }
  }

  const rawHeaders = rows[headerRowIdx];
  const rh = rawHeaders.map(h => normalizeText(h));
  const fc = al => rh.findIndex(h => al.some(a => h === a || h.includes(a)));

  const iE = fc(['empleado','nombre','apellido']);
  const iC = fc(['cargo','puesto','rol']);
  const iS = fc(['sector','area','departamento']);
  const iI = fc(['ingreso','fecha ingreso','alta']);
  const iPV = fc(['pend vigente','vigente','dias pend 2026','pend 2026','dias pend 2027','pend 2027','dias pend']);
  const iPA = fc(['pend anterior','anterior','dias pend 2025','pend 2025']);

  if (iE === -1) return { items: [], detectedYear: null, periodCols: [], error: 'No se encontró la columna "Empleado".' };

  const rawPeriodCols = detectPeriodColumns(rawHeaders, rh);
  const dataRowsForAlign = rows.slice(headerRowIdx + 1);
  const aligned = autoAlignPeriodColumns(rawPeriodCols, dataRowsForAlign, rawHeaders.length);
  const periodCols = aligned.periodCols;
  const autoShiftedPeriods = aligned.autoShifted;
  const hasAnyPeriodCol = periodCols.some(pc => pc.ini !== -1 || pc.fin !== -1);

  let detectedYear = null;
  const items = [];
  for (let i = headerRowIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    const nom = String(r[iE] ?? '').trim();
    if (!nom) continue;
    const cargo = iC !== -1 ? String(r[iC] ?? '').trim() : '';
    const sector = iS !== -1 ? String(r[iS] ?? '').trim() : '';
    const periods = periodCols.map(pc => {
      const inicio = pc.ini !== -1 ? parseFlexibleDate(r[pc.ini]) : '';
      const fin = pc.fin !== -1 ? parseFlexibleDate(r[pc.fin]) : '';
      if (!detectedYear && inicio) detectedYear = Number(inicio.slice(0, 4));
      return { inicio, fin };
    });
    items.push({
      empleado: nom.toUpperCase(),
      cargo: cargo || 'Operario',
      sector: sector || 'General',
      grupo: inferGroup(cargo, sector),
      ingreso: iI !== -1 ? parseFlexibleDate(r[iI]) : '',
      pend2026: iPV !== -1 ? parseNumber(r[iPV]) : 0,
      pend2025: iPA !== -1 ? parseNumber(r[iPA]) : 0,
      periods,
      hasPeriodCols: hasAnyPeriodCol
    });
  }
  if (!detectedYear) detectedYear = detectYearFromText(rawHeaders.join(' '));
  return items.length ? { items, detectedYear, periodCols, autoShiftedPeriods, error: null } : { items: [], detectedYear: null, periodCols: [], autoShiftedPeriods: false, error: 'No se encontraron empleados válidos.' };
}

function mapMatrixToHolidays(matrix) {
  const rows = matrix.filter(r => Array.isArray(r) && r.some(c => String(c ?? '').trim() !== ''));
  if (rows.length < 2) return { items: [], detectedYear: null, error: 'Se necesitan encabezados (Fecha, Motivo) y al menos un feriado.' };
  const rh = rows[0].map(h => normalizeText(h));
  const fc = al => rh.findIndex(h => al.some(a => h === a || h.includes(a)));
  const iF = fc(['fecha','dia','date']);
  const iM = fc(['motivo','feriado','nombre','descripcion','detalle','festividad']);
  if (iF === -1) return { items: [], detectedYear: null, error: 'No se encontró la columna "Fecha".' };
  const items = [];
  for (let i=1;i<rows.length;i++){
    const r=rows[i], fecha=parseFlexibleDate(r[iF]);
    if(!fecha) continue;
    const motivo = iM!==-1 ? String(r[iM]??'').trim() : (String(r[iF+1]??'').trim() || 'Feriado');
    items.push({ fecha, motivo });
  }
  const detectedYear = items.length ? Number(items[0].fecha.slice(0, 4)) : null;
  return items.length ? { items, detectedYear, error: null } : { items: [], detectedYear: null, error: 'No se encontraron feriados válidos.' };
}

function renderImportPreview(employees, holidays, errorMsg = null, suggestedYear = null, periodCols = [], autoShifted = false) {
  const pw = document.getElementById('import-preview-wrap'), btn = document.getElementById('import-confirm-btn');
  if (suggestedYear && suggestedYear >= 2000 && suggestedYear <= 2100) {
    document.getElementById('import-year-input').value = suggestedYear;
  }
  if (errorMsg || (!employees.length && !holidays.length)) {
    parsedImportData = { employees: [], holidays: [], detectedYear: null };
    pw.innerHTML = `<div class="p-3 rounded-lg bg-red-50 border border-red-200 text-xs text-red-700">${escapeHtml(errorMsg || 'No se detectaron empleados ni feriados válidos.')}</div>`;
    btn.disabled = true; btn.classList.add('opacity-50','cursor-not-allowed');
    return;
  }
  parsedImportData = { employees, holidays, detectedYear: suggestedYear, periodCols: periodCols || [] };
  btn.disabled = false; btn.classList.remove('opacity-50','cursor-not-allowed');

  let totalPeriods = 0;
  for (const e of employees) {
    if (Array.isArray(e.periods)) totalPeriods += e.periods.filter(p => p.inicio && p.fin).length;
  }

  let html = '';
  if (employees.length) {
    html += `<div class="border border-slate-200 rounded-lg overflow-x-auto max-h-48 mb-2"><table class="w-full text-left border-collapse"><thead class="bg-slate-100 text-[10px] uppercase text-slate-600 border-b"><tr><th class="px-2.5 py-1.5">Empleado</th><th class="px-2 py-1.5">Cargo</th><th class="px-2 py-1.5">Sector</th><th class="px-2 py-1.5 text-center">Ingreso</th><th class="px-2 py-1.5 text-right">Pend. Vig.</th><th class="px-2 py-1.5 text-right">Pend. Ant.</th><th class="px-2 py-1.5 text-center">Períodos</th></tr></thead><tbody>${employees.slice(0,6).map(it=>{const cnt=(it.periods||[]).filter(p=>p.inicio&&p.fin).length; return `<tr class="border-b text-xs"><td class="px-2.5 py-1.5 font-medium">${escapeHtml(it.empleado)}</td><td class="px-2 py-1.5">${escapeHtml(it.cargo)}</td><td class="px-2 py-1.5">${escapeHtml(it.sector)}</td><td class="px-2 py-1.5 text-center">${it.ingreso?formatDateAR(it.ingreso):'—'}</td><td class="px-2 py-1.5 text-right">${it.pend2026}</td><td class="px-2 py-1.5 text-right">${it.pend2025}</td><td class="px-2 py-1.5 text-center font-semibold ${cnt>0?'text-blue-700':'text-slate-400'}" title="${escapeHtml((it.periods||[]).map((p,i)=>p.inicio&&p.fin?`P${i+1}: ${formatDateAR(p.inicio)}–${formatDateAR(p.fin)}`:null).filter(Boolean).join('\n'))}">${cnt}/5</td></tr>`;}).join('')}</tbody></table></div>`;
  }
  if (holidays.length) {
    html += `<div class="border border-amber-200 rounded-lg overflow-x-auto max-h-36 mb-2"><table class="w-full text-left border-collapse"><thead class="bg-amber-50 text-[10px] uppercase text-amber-900 border-b border-amber-200"><tr><th class="px-2.5 py-1.5">Fecha</th><th class="px-2.5 py-1.5">Feriado / Motivo</th></tr></thead><tbody>${holidays.slice(0,6).map(h=>`<tr class="border-b border-amber-100 text-xs"><td class="px-2.5 py-1.5 font-medium tabular-nums">${formatDateAR(h.fecha)}</td><td class="px-2.5 py-1.5">${escapeHtml(h.motivo)}</td></tr>`).join('')}</tbody></table></div>`;
  }
  const parts = [];
  if (employees.length) parts.push(`${employees.length} empleado(s) (${totalPeriods} período(s) de fechas)`);
  if (holidays.length) parts.push(`${holidays.length} feriado(s)`);
  html += `<p class="text-[11px] text-emerald-700 font-medium">${parts.join(' y ')} detectado(s). Se ordenarán alfabéticamente por sector.</p>`;
  if (employees.length && Array.isArray(periodCols) && periodCols.length) {
    const pLabels = periodCols.map((pc, idx) => (pc.ini !== -1 || pc.fin !== -1) ? `P${idx + 1} (${pc.iniLabel || '—'}/${pc.finLabel || '—'})` : null).filter(Boolean);
    html += `<p class="text-[10px] text-slate-500 mt-1">Columnas de períodos detectadas: ${pLabels.length ? escapeHtml(pLabels.join(' · ')) : 'ninguna (revisá los encabezados Inicio/Fin)'}</p>`;
    if (autoShifted) {
      html += `<p class="text-[10px] text-blue-700 font-medium mt-0.5">Se detectaron 5 columnas por período en los datos (con "Total Pend." intercalada) bajo encabezado de 4: se alinearon automáticamente P1–P5.</p>`;
    }
  }
  pw.innerHTML = html;
}

function handleImportText(txt) {
  const c = txt.replace(/^\uFEFF/,'').trim();
  if(!c){
    parsedImportData = { employees: [], holidays: [], detectedYear: null };
    document.getElementById('import-preview-wrap').innerHTML='';
    const b=document.getElementById('import-confirm-btn'); b.disabled=true; b.classList.add('opacity-50','cursor-not-allowed');
    return;
  }
  const d = detectDelimiter(c);
  const matrix = c.split(/\r?\n/).filter(l=>l.trim()).map(l=>splitDelimitedLine(l,d));
  const target = document.getElementById('import-target').value;

  if (target === 'holidays') { const r = mapMatrixToHolidays(matrix); renderImportPreview([], r.items, r.error, r.detectedYear); return; }
  if (target === 'employees') { const r = mapMatrixToEmployees(matrix); renderImportPreview(r.items, [], r.error, r.detectedYear, r.periodCols, r.autoShiftedPeriods); return; }
  const empRes = mapMatrixToEmployees(matrix);
  if (!empRes.error && empRes.items.length) { renderImportPreview(empRes.items, [], null, empRes.detectedYear, empRes.periodCols, empRes.autoShiftedPeriods); return; }
  const holRes = mapMatrixToHolidays(matrix);
  if (!holRes.error && holRes.items.length) { renderImportPreview([], holRes.items, null, holRes.detectedYear); return; }
  renderImportPreview([], [], empRes.error || holRes.error);
}

function handleImportFile(file) {
  if(!file) return;
  const lo = file.name.toLowerCase();
  const fileYear = detectYearFromText(file.name);
  const target = document.getElementById('import-target').value;

  if (lo.endsWith('.xlsx') || lo.endsWith('.xlsm') || lo.endsWith('.xls')) {
    if (typeof XLSX === 'undefined') { renderImportPreview([], [], 'Librería Excel no disponible.'); return; }
    const r = new FileReader();
    r.onload = ev => {
      try {
        const wb = XLSX.read(new Uint8Array(ev.target.result), { type: 'array', cellDates: true });
        let employees = [], holidays = [], yearFromData = null, periodCols = [], autoShifted = false;

        if (target !== 'holidays') {
          const empSheetName = wb.SheetNames.find(n => /consolidado|empleado|personal|nomina/i.test(normalizeText(n))) || wb.SheetNames[0];
          const empMatrix = XLSX.utils.sheet_to_json(wb.Sheets[empSheetName], { header: 1, raw: true, defval: '' });
          const empRes = mapMatrixToEmployees(empMatrix);
          if (!empRes.error) { employees = empRes.items; periodCols = empRes.periodCols || []; autoShifted = Boolean(empRes.autoShiftedPeriods); if (empRes.detectedYear) yearFromData = empRes.detectedYear; }
        }
        if (target !== 'employees') {
          const holSheetName = wb.SheetNames.find(n => /feriado|festivo|holiday/i.test(normalizeText(n))) || (target === 'holidays' ? wb.SheetNames[0] : null);
          if (holSheetName) {
            const holMatrix = XLSX.utils.sheet_to_json(wb.Sheets[holSheetName], { header: 1, raw: true, defval: '' });
            const holRes = mapMatrixToHolidays(holMatrix);
            if (!holRes.error) { holidays = holRes.items; if (!yearFromData && holRes.detectedYear) yearFromData = holRes.detectedYear; }
          }
        }
        renderImportPreview(employees, holidays, (!employees.length && !holidays.length) ? 'No se encontraron columnas válidas en el Excel.' : null, yearFromData || fileYear, periodCols, autoShifted);
      } catch (e) {
        renderImportPreview([], [], 'No se pudo leer el archivo Excel.');
      }
    };
    r.readAsArrayBuffer(file);
  } else {
    const r = new FileReader();
    r.onload = ev => {
      const t = String(ev.target.result || '');
      document.getElementById('import-paste-area').value = t;
      handleImportText(t);
      if (fileYear && !parsedImportData.detectedYear) document.getElementById('import-year-input').value = fileYear;
    };
    r.readAsText(file, 'utf-8');
  }
}

function openImportModal(defaultTarget = 'auto') {
  parsedImportData = { employees: [], holidays: [], detectedYear: null };
  document.getElementById('import-target').value = defaultTarget;
  document.getElementById('import-year-input').value = getPlannerBounds().year;
  document.getElementById('import-paste-area').value = '';
  document.getElementById('import-file-input').value = '';
  document.getElementById('import-preview-wrap').innerHTML = '';
  const b = document.getElementById('import-confirm-btn');
  b.disabled = true; b.classList.add('opacity-50','cursor-not-allowed');
  document.getElementById('import-modal').classList.remove('hidden');
}
function closeImportModal() { document.getElementById('import-modal').classList.add('hidden'); parsedImportData = { employees: [], holidays: [], detectedYear: null }; }

function applyImport() {
  const { employees, holidays } = parsedImportData;
  if (!employees.length && !holidays.length) return;
  const mode = document.querySelector('input[name="import-mode"]:checked')?.value || 'merge';
  const targetYear = Number(document.getElementById('import-year-input').value) || getPlannerBounds().year;

  if (activeCycleYear !== targetYear) {
    activeCycleYear = targetYear;
    if (dbCycles[String(targetYear)]) {
      state = deepClone(dbCycles[String(targetYear)]);
    } else {
      state = window.DB.createEmptySeed(targetYear);
    }
  }
  if (!state.plannerConfig) state.plannerConfig = window.DB.createEmptySeed(targetYear).plannerConfig;
  state.plannerConfig.mode = 'year';
  state.plannerConfig.year = targetYear;
  state.plannerConfig.customStart = `${targetYear - 1}-12-22`;
  state.plannerConfig.customEnd = `${targetYear}-12-31`;

  const msgs = [];
  if (employees.length) {
    const cleanPeriods = arr => Array.from({ length: 5 }, (_, i) => {
      const p = (arr && arr[i]) || {};
      return { inicio: p.inicio || '', fin: p.fin || '' };
    });
    if (mode === 'replace') {
      state.employees = employees.map((it, idx) => ({
        id: idx + 1,
        empleado: it.empleado,
        cargo: it.cargo,
        sector: it.sector,
        grupo: it.grupo,
        ingreso: it.ingreso,
        pend2026: it.pend2026,
        pend2025: it.pend2025,
        periods: cleanPeriods(it.periods)
      }));
      msgs.push(`${employees.length} empleados reemplazados`);
    } else {
      let add = 0, upd = 0, nextId = state.employees.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
      for (const it of employees) {
        const ex = state.employees.find(e => normalizeText(e.empleado) === normalizeText(it.empleado));
        const hasImportedDates = Array.isArray(it.periods) && it.periods.some(p => p.inicio && p.fin);
        if (ex) {
          ex.cargo = it.cargo;
          ex.sector = it.sector;
          ex.grupo = it.grupo;
          if (it.ingreso) ex.ingreso = it.ingreso;
          ex.pend2026 = it.pend2026;
          ex.pend2025 = it.pend2025;
          if (hasImportedDates || it.hasPeriodCols) ex.periods = cleanPeriods(it.periods);
          upd++;
        } else {
          state.employees.push({
            id: nextId++,
            empleado: it.empleado,
            cargo: it.cargo,
            sector: it.sector,
            grupo: it.grupo,
            ingreso: it.ingreso,
            pend2026: it.pend2026,
            pend2025: it.pend2025,
            periods: cleanPeriods(it.periods)
          });
          add++;
        }
      }
      msgs.push(`${upd} act., ${add} nuevos`);
    }
    sortEmployeesBySectorAndName();
  }
  if (holidays.length) {
    if (mode === 'replace') {
      state.holidays = holidays.map((h, idx) => ({ id: idx + 1, fecha: h.fecha, motivo: h.motivo }));
    } else {
      let nextHolId = state.holidays.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
      for (const h of holidays) {
        const ex = state.holidays.find(x => x.fecha === h.fecha);
        if (ex) ex.motivo = h.motivo;
        else state.holidays.push({ id: nextHolId++, fecha: h.fecha, motivo: h.motivo });
      }
    }
    msgs.push(`${holidays.length} feriados`);
  }

  persistState();
  closeImportModal();
  renderAll();
  showToast(`Ciclo ${targetYear}: ${msgs.join(' · ')}`);
}

// =========================================================================
// Modales Empleado / Feriado / Confirmación / Export
// =========================================================================
function openEmployeeModal(empId = null) {
  editingEmployeeId = empId;
  const isNew = empId === null;
  const emp = isNew ? { empleado:'', cargo:'Operario', sector:'Editorial', grupo:'EDITORIAL', ingreso:toISODate(new Date()), pend2026:14, pend2025:0, periods:Array.from({length:5},()=>({inicio:'',fin:''})) } : state.employees.find(e=>e.id===empId);
  if (!emp) return;
  document.getElementById('emp-modal-title').textContent = isNew ? 'Agregar empleado' : `Editar: ${emp.empleado}`;
  document.getElementById('emp-nombre').value = emp.empleado;
  document.getElementById('emp-cargo').value = emp.cargo;
  document.getElementById('emp-sector').value = emp.sector;
  document.getElementById('emp-grupo').value = emp.grupo;
  document.getElementById('emp-ingreso').value = emp.ingreso;
  document.getElementById('emp-pend2026').value = emp.pend2026;
  document.getElementById('emp-pend2025').value = emp.pend2025;
  const pc = document.getElementById('emp-periods-fields');
  pc.innerHTML = Array.from({length:5}, (_,i) => { const p=(emp.periods&&emp.periods[i])||{inicio:'',fin:''}; return `<div class="grid grid-cols-12 gap-2 items-center bg-slate-50 border rounded-lg px-3 py-2"><div class="col-span-2 text-xs font-bold text-slate-600">P${i+1}</div><div class="col-span-4"><label class="block text-[10px] text-slate-500">Inicio</label><input type="date" id="emp-p${i}-ini" value="${p.inicio||''}" class="w-full text-xs border rounded px-2 py-1"></div><div class="col-span-4"><label class="block text-[10px] text-slate-500">Fin</label><input type="date" id="emp-p${i}-fin" value="${p.fin||''}" class="w-full text-xs border rounded px-2 py-1"></div><div class="col-span-2 text-right"><button type="button" data-clear-period="${i}" class="text-[11px] text-slate-400 hover:text-red-600">Limpiar</button></div></div>`; }).join('');
  pc.querySelectorAll('button[data-clear-period]').forEach(btn => btn.addEventListener('click', () => { const i=btn.dataset.clearPeriod; document.getElementById(`emp-p${i}-ini`).value=''; document.getElementById(`emp-p${i}-fin`).value=''; updateModalLiveSummary(); }));
  pc.querySelectorAll('input[type="date"]').forEach(inp => inp.addEventListener('input', updateModalLiveSummary));
  document.getElementById('emp-delete-btn').classList.toggle('hidden', isNew);
  updateModalLiveSummary();
  document.getElementById('employee-modal').classList.remove('hidden');
}
function updateModalLiveSummary() {
  const total = (Number(document.getElementById('emp-pend2026').value)||0) + (Number(document.getElementById('emp-pend2025').value)||0);
  let assigned = 0;
  for(let i=0;i<5;i++){ const ini=document.getElementById(`emp-p${i}-ini`)?.value, fin=document.getElementById(`emp-p${i}-fin`)?.value; if(ini&&fin&&fin>=ini) assigned+=diffDays(ini,addDays(fin,1)); }
  const ant = diferenciaFechas(document.getElementById('emp-ingreso').value, new Date()), pend = total - assigned;
  document.getElementById('emp-live-summary').innerHTML = `<span>Antigüedad: <strong>${escapeHtml(ant.text)}</strong></span><span>Total: <strong>${total} d</strong></span><span>Asignados: <strong>${assigned} d</strong></span><span class="${pend<0?'text-red-600 font-bold':'text-emerald-700 font-semibold'}">Saldo: ${pend} d</span>`;
}
function saveEmployeeFromModal(e) {
  e.preventDefault();
  ensureActiveCycleBeforeEdit(getPlannerBounds().year);
  const nombre = document.getElementById('emp-nombre').value.trim(); if(!nombre){ showToast('Ingresá el nombre', true); return; }
  const periods = [];
  for(let i=0;i<5;i++){ const ini=document.getElementById(`emp-p${i}-ini`).value, fin=document.getElementById(`emp-p${i}-fin`).value; if((ini&&!fin)||(!ini&&fin)){ showToast(`Completá P${i+1}`, true); return; } if(ini&&fin&&fin<ini){ showToast(`Fin de P${i+1} anterior a inicio`, true); return; } periods.push({inicio:ini,fin}); }
  const payload = { empleado:nombre.toUpperCase(), cargo:document.getElementById('emp-cargo').value.trim(), sector:document.getElementById('emp-sector').value.trim(), grupo:document.getElementById('emp-grupo').value, ingreso:document.getElementById('emp-ingreso').value, pend2026:Math.max(0,Number(document.getElementById('emp-pend2026').value)||0), pend2025:Math.max(0,Number(document.getElementById('emp-pend2025').value)||0), periods };
  if (editingEmployeeId===null){ state.employees.push({id:state.employees.reduce((m,x)=>Math.max(m,x.id||0),0)+1, ...payload}); showToast('Empleado agregado (ordenado por sector)'); }
  else { const idx=state.employees.findIndex(x=>x.id===editingEmployeeId); if(idx!==-1) state.employees[idx]={id:editingEmployeeId, ...payload}; showToast('Cambios guardados'); }
  sortEmployeesBySectorAndName();
  persistState(); closeEmployeeModal(); renderAll();
}
function closeEmployeeModal() { document.getElementById('employee-modal').classList.add('hidden'); editingEmployeeId=null; }
function openHolidayModal(holId=null) { editingHolidayId=holId; const h=holId===null?{fecha:`${getPlannerBounds().year}-01-01`,motivo:''}:state.holidays.find(x=>x.id===holId); if(!h) return; document.getElementById('hol-modal-title').textContent=holId===null?'Agregar feriado':'Editar feriado'; document.getElementById('hol-fecha').value=h.fecha; document.getElementById('hol-motivo').value=h.motivo; document.getElementById('holiday-modal').classList.remove('hidden'); }
function saveHolidayFromModal(e) { e.preventDefault(); ensureActiveCycleBeforeEdit(getPlannerBounds().year); const fecha=document.getElementById('hol-fecha').value, motivo=document.getElementById('hol-motivo').value.trim(); if(!fecha||!motivo) return; if(editingHolidayId===null) state.holidays.push({id:state.holidays.reduce((m,x)=>Math.max(m,x.id||0),0)+1,fecha,motivo}); else { const idx=state.holidays.findIndex(x=>x.id===editingHolidayId); if(idx!==-1) state.holidays[idx]={id:editingHolidayId,fecha,motivo}; } persistState(); closeHolidayModal(); renderAll(); showToast('Feriado guardado'); }
function closeHolidayModal() { document.getElementById('holiday-modal').classList.add('hidden'); editingHolidayId=null; }
function openConfirmModal(title, msg, onConfirm) { document.getElementById('confirm-title').textContent=title; document.getElementById('confirm-message').textContent=msg; pendingDeleteAction=onConfirm; document.getElementById('confirm-modal').classList.remove('hidden'); }
function closeConfirmModal() { document.getElementById('confirm-modal').classList.add('hidden'); pendingDeleteAction=null; }

function downloadFile(fn, content, mime) { const b=new Blob([content],{type:mime}), u=URL.createObjectURL(b), a=document.createElement('a'); a.href=u; a.download=fn; document.body.appendChild(a); a.click(); a.remove(); setTimeout(()=>URL.revokeObjectURL(u),1000); }
function exportCSV() { sortEmployeesBySectorAndName(); const h=['Empleado','Cargo','Sector','Ingreso','Antigüedad','Pend. Vigente','Pend. Anterior','Total','Asignados','Saldo','Inicio','Fin','Reintegro','Dias','Inicio2','Fin2','Reintegro2','Dias2','Inicio3','Fin3','Reintegro3','Dias3','Inicio4','Fin4','Reintegro4','Dias4','Inicio5','Fin5','Reintegro5','Dias5']; const e=v=>`"${String(v??'').replace(/"/g,'""')}"`; const ls=[h.map(e).join(';')]; for(const emp of state.employees){ const m=computeEmployeeMetrics(emp); const r=[emp.empleado,emp.cargo,emp.sector,formatDateAR(emp.ingreso),m.ant.years,emp.pend2026,emp.pend2025,m.totalDias,m.diasAsignados,m.diasPendientes]; for(const p of m.periods) r.push(p.inicio?formatDateAR(p.inicio):'',p.fin?formatDateAR(p.fin):'',p.reintegro?formatDateAR(p.reintegro):'',p.dias); ls.push(r.map(e).join(';')); } downloadFile(`Planificador_Vacaciones_${getPlannerBounds().year}.csv`,'\uFEFF'+ls.join('\r\n'),'text/csv;charset=utf-8;'); showToast('CSV exportado'); }
function exportJSON() { sortEmployeesBySectorAndName(); downloadFile('datos.json', JSON.stringify({...state, updatedAt:new Date().toISOString()}, null, 2), 'application/json'); showToast('datos.json descargado'); }
function importJSON(file) { if(!file) return; const r=new FileReader(); r.onload=ev=>{ try{ const p=JSON.parse(String(ev.target.result)); if(!Array.isArray(p.employees)||!Array.isArray(p.holidays)) throw new Error(); if(!p.plannerConfig) p.plannerConfig=defaultPlannerConfig(); state=p; sortEmployeesBySectorAndName(); persistState(); renderAll(); showToast('JSON cargado'); }catch(e){ showToast('JSON inválido', true); } }; r.readAsText(file); }

// =========================================================================
// Impresión A4 horizontal con márgenes estrechos
//   - Consolidado: tabla completa compacta en A4 horizontal
//   - Diagramas 1er / 2do Semestre: 1 hoja A4 horizontal por mes SIN achicar
// =========================================================================
function buildConsolidadoPrintHTML() {
  const bounds = getPlannerBounds();
  const filtered = getFilteredEmployees();
  const nowStr = new Date().toLocaleDateString('es-AR');

  let totalDisp = 0, totalAsig = 0, totalPend = 0;
  for (const emp of filtered) {
    const m = computeEmployeeMetrics(emp);
    totalDisp += m.totalDias; totalAsig += m.diasAsignados; totalPend += m.diasPendientes;
  }

  const rowsHtml = filtered.map(emp => {
    const m = computeEmployeeMetrics(emp);
    const grpClass = emp.grupo === 'JEFES' ? 'grp-jefes' : (emp.grupo === 'EDITORIAL' ? 'grp-editorial' : 'grp-librerias');
    const saldoClass = m.diasPendientes < 0 ? 'saldo-neg' : (m.diasPendientes === 0 ? 'saldo-ok' : 'saldo-pend');
    const pCells = m.periods.map(p => !p.hasDates
      ? `<td>—</td><td>—</td><td>—</td><td>0</td>`
      : `<td class="date-cell">${formatDateAR(p.inicio).slice(0,5)}/${p.inicio.slice(2,4)}</td><td class="date-cell">${formatDateAR(p.fin).slice(0,5)}/${p.fin.slice(2,4)}</td><td class="date-cell">${formatDateAR(p.reintegro).slice(0,5)}/${p.reintegro.slice(2,4)}</td><td class="bold-col">${p.dias}</td>`
    ).join('');
    return `<tr>
      <td class="emp-name ${grpClass}">${escapeHtml(emp.empleado)}</td>
      <td class="text-left-cell">${escapeHtml(emp.cargo)}</td>
      <td class="text-left-cell">${escapeHtml(emp.sector)}</td>
      <td class="date-cell">${emp.ingreso ? `${formatDateAR(emp.ingreso).slice(0,5)}/${emp.ingreso.slice(2,4)}` : '—'}</td>
      <td>${m.ant.years}</td>
      <td>${emp.pend2026}</td>
      <td>${emp.pend2025}</td>
      <td class="bold-col">${m.totalDias}</td>
      <td class="asig-col">${m.diasAsignados}</td>
      <td class="${saldoClass}">${m.diasPendientes}</td>
      ${pCells}
    </tr>`;
  }).join('');

  return `<div class="print-page">
    <div class="print-header">
      <div>
        <h2 class="print-title">Planificador de Vacaciones — Consolidado (${escapeHtml(bounds.cycleLabel)})</h2>
        <p class="print-subtitle">Empleados: ${filtered.length} · Total días: ${totalDisp} d · Asignados: ${totalAsig} d · Pendientes: ${totalPend} d</p>
      </div>
      <div class="print-meta">Impreso: ${nowStr} · A4 Horizontal</div>
    </div>
    <div class="print-legend">
      <span><span class="print-swatch" style="background:#ef4444"></span>Jefes</span>
      <span><span class="print-swatch" style="background:#0070c0"></span>Editorial</span>
      <span><span class="print-swatch" style="background:#92d050"></span>Librerías</span>
    </div>
    <table class="print-consolidado-table">
      <colgroup>
        <col style="width:13.0%"><col style="width:5.6%"><col style="width:4.8%"><col style="width:3.7%"><col style="width:2.0%">
        <col style="width:2.1%"><col style="width:2.1%"><col style="width:2.2%"><col style="width:2.2%"><col style="width:2.3%">
        ${Array.from({length:5}, () => '<col style="width:3.5%"><col style="width:3.5%"><col style="width:3.5%"><col style="width:1.5%">').join('')}
      </colgroup>
      <thead>
        <tr>
          <th rowspan="2">Empleado</th><th rowspan="2">Cargo</th><th rowspan="2">Sector</th><th rowspan="2">Ingreso</th><th rowspan="2">Ant.</th>
          <th rowspan="2">Vig.</th><th rowspan="2">Ant.</th><th rowspan="2">Tot.</th><th rowspan="2">Asig.</th><th rowspan="2">Saldo</th>
          <th colspan="4">Período 1</th><th colspan="4">Período 2</th><th colspan="4">Período 3</th><th colspan="4">Período 4</th><th colspan="4">Período 5</th>
        </tr>
        <tr>
          ${Array.from({length:5}, () => '<th>Ini</th><th>Fin</th><th>Rei</th><th>D</th>').join('')}
        </tr>
      </thead>
      <tbody>${rowsHtml || '<tr><td colspan="30">Sin empleados cargados.</td></tr>'}</tbody>
    </table>
  </div>`;
}

function buildSemesterHolidaysPrintHTML(startISO, endISO, title) {
  const list = getHolidaysInRange(startISO, endISO);
  if (!list.length) return '';
  const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const rows = list.map(h => {
    const d = parseISODate(h.fecha);
    return `<tr><td style="white-space:nowrap;font-weight:600;">${formatDateAR(h.fecha)}</td><td style="white-space:nowrap;">${d ? dayNames[d.getDay()] : '—'}</td><td>${escapeHtml(h.motivo)}</td></tr>`;
  }).join('');
  return `<div class="print-hol-box">
    <p class="print-hol-title">${escapeHtml(title)} (${list.length})</p>
    <table class="print-hol-table">
      <thead><tr><th>Fecha</th><th>Día</th><th>Motivo</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function buildGanttMultiPagePrintHTML(startISO, endISO, sectionLabel) {
  const bounds = getPlannerBounds();
  const dates = generateDateRange(startISO, endISO);
  if (!dates.length) return '<div class="print-page"><p>Rango de fechas inválido.</p></div>';

  // Agrupar por mes calendario: cada mes en 1 hoja A4 horizontal (máx. 31 columnas → tamaño real sin achicar)
  const monthChunks = [];
  for (const d of dates) {
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    if (!monthChunks.length || monthChunks[monthChunks.length - 1].key !== key) {
      monthChunks.push({ key, label: `${MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`, dates: [d] });
    } else {
      monthChunks[monthChunks.length - 1].dates.push(d);
    }
  }

  const holidayMap = getHolidayMap();
  const filtered = getFilteredEmployees();
  const nowStr = new Date().toLocaleDateString('es-AR');

  return monthChunks.map((chunk, pageIdx) => {
    const cdates = chunk.dates;
    const dailyCounts = cdates.map(() => 0);

    const dowRow = cdates.map(d => {
      const iso = toISODate(d);
      const cls = ['pg-hdr-day'];
      if (d.getDay() === 0 || d.getDay() === 6) cls.push('pg-weekend');
      if (holidayMap.has(iso)) cls.push('pg-holiday-hdr');
      return `<th class="${cls.join(' ')}">${DAY_LETTERS[d.getDay()]}</th>`;
    }).join('');

    const numRow = cdates.map(d => {
      const iso = toISODate(d);
      const cls = ['pg-hdr-day'];
      if (d.getDay() === 0 || d.getDay() === 6) cls.push('pg-weekend');
      if (holidayMap.has(iso)) cls.push('pg-holiday-hdr');
      return `<th class="${cls.join(' ')}">${d.getDate()}</th>`;
    }).join('');

    let bodyRows = '';
    for (const grp of ['JEFES', 'EDITORIAL', 'LIBRERIAS']) {
      const grpEmps = filtered.filter(e => e.grupo === grp);
      if (!grpEmps.length) continue;
      const gsLabel = grp === 'JEFES' ? 'JEFES' : (grp === 'EDITORIAL' ? 'EDITORIAL' : 'LIBRERÍAS');
      const grpBg = grp === 'JEFES' ? '#fee2e2;color:#7f1d1d' : (grp === 'EDITORIAL' ? '#dbeafe;color:#1e3a8a' : '#ecfccb;color:#365314');
      const vacCls = grp === 'JEFES' ? 'pg-vac-jefes' : (grp === 'EDITORIAL' ? 'pg-vac-editorial' : 'pg-vac-librerias');

      bodyRows += `<tr class="pg-grp-row"><td class="pg-emp-col" style="background:${grpBg} !important">${gsLabel} (${grpEmps.length})</td><td colspan="${cdates.length}" style="background:${grpBg} !important"></td></tr>`;
      for (const emp of grpEmps) {
        const m = computeEmployeeMetrics(emp);
        const cells = cdates.map((d, idx) => {
          const iso = toISODate(d);
          const vac = isEmployeeOnVacation(emp, iso);
          const isHol = holidayMap.has(iso);
          if (vac.onVacation) dailyCounts[idx] += 1;
          const cls = ['pg-day-col'];
          if (d.getDay() === 0 || d.getDay() === 6) cls.push('pg-weekend');
          if (isHol) cls.push('pg-holiday-cell');
          if (vac.onVacation) cls.push(vacCls);
          return `<td class="${cls.join(' ')}"></td>`;
        }).join('');
        bodyRows += `<tr><td class="pg-emp-col"><div style="display:flex;justify-content:space-between;gap:4px;"><span style="overflow:hidden;text-overflow:ellipsis;">${escapeHtml(emp.empleado)}</span><span style="color:#64748b;font-size:6.3pt;">${m.diasAsignados}/${m.totalDias}</span></div></td>${cells}</tr>`;
      }
    }

    const absRow = cdates.map((d, idx) => {
      const c = dailyCounts[idx];
      const st = c >= 3 ? 'background:#fee2e2 !important;color:#b91c1c;font-weight:700' : c === 2 ? 'background:#fef3c7 !important;color:#92400e;font-weight:700' : c === 1 ? 'background:#dbeafe !important;color:#1d4ed8;font-weight:700' : 'background:#f8fafc !important;color:#cbd5e1';
      return `<td class="pg-day-col" style="${st}">${c > 0 ? c : ''}</td>`;
    }).join('');
    bodyRows += `<tr><td class="pg-emp-col" style="background:#f1f5f9 !important;font-weight:700;">Ausentes por día</td>${absRow}</tr>`;

    return `<div class="print-page">
      <div class="print-header">
        <div>
          <h2 class="print-title">Planificador de Vacaciones — ${escapeHtml(sectionLabel)} (${escapeHtml(bounds.cycleLabel)})</h2>
          <p class="print-subtitle">Mes: <strong>${escapeHtml(chunk.label)}</strong> · Hoja ${pageIdx + 1} de ${monthChunks.length}</p>
        </div>
        <div class="print-meta">Impreso: ${nowStr} · A4 Horizontal (sin reducir)</div>
      </div>
      <div class="print-legend">
        <span><span class="print-swatch" style="background:#ef4444"></span>Jefes</span>
        <span><span class="print-swatch" style="background:#0070c0"></span>Editorial</span>
        <span><span class="print-swatch" style="background:#92d050"></span>Librerías</span>
        <span><span class="print-swatch" style="background:repeating-linear-gradient(45deg,#334155,#334155 2px,#e2e8f0 2px,#e2e8f0 4px)"></span>Feriado</span>
      </div>
      <table class="print-gantt-table">
        <thead>
          <tr><th rowspan="3" class="pg-emp-col pg-hdr-month">Empleado / Día</th><th colspan="${cdates.length}" class="pg-hdr-month">${escapeHtml(chunk.label)}</th></tr>
          <tr>${dowRow}</tr>
          <tr>${numRow}</tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
      ${pageIdx === monthChunks.length - 1 ? buildSemesterHolidaysPrintHTML(startISO, endISO, `Feriados del ${sectionLabel.replace('Diagrama ', '')}`) : ''}
    </div>`;
  }).join('');
}

function buildFeriadosPrintHTML() {
  const bounds = getPlannerBounds();
  const nowStr = new Date().toLocaleDateString('es-AR');
  const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
  const sorted = [...state.holidays].sort((a, b) => a.fecha.localeCompare(b.fecha));
  const rows = sorted.length
    ? sorted.map(h => {
        const d = parseISODate(h.fecha);
        return `<tr><td style="white-space:nowrap;font-weight:600;padding:4px 8px;">${formatDateAR(h.fecha)}</td><td style="white-space:nowrap;padding:4px 8px;">${d ? dayNames[d.getDay()] : '—'}</td><td style="padding:4px 8px;">${escapeHtml(h.motivo)}</td></tr>`;
      }).join('')
    : '<tr><td colspan="3" style="padding:8px;color:#64748b;text-align:center;">Sin feriados cargados para este ciclo.</td></tr>';
  return `<div class="print-page">
    <div class="print-header">
      <div>
        <h2 class="print-title">Planificador de Vacaciones — Feriados (${escapeHtml(bounds.cycleLabel)})</h2>
        <p class="print-subtitle">Total: <strong>${sorted.length}</strong> feriado(s) cargado(s)</p>
      </div>
      <div class="print-meta">Impreso: ${nowStr} · A4 Horizontal</div>
    </div>
    <table class="print-hol-table" style="width:100%;font-size:9pt;">
      <thead><tr><th style="text-align:left;padding:5px 8px;">Fecha</th><th style="text-align:left;padding:5px 8px;">Día</th><th style="text-align:left;padding:5px 8px;">Motivo</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function preparePrintForTab(tab) {
  const root = document.getElementById('print-root');
  if (!root) return;
  const bounds = getPlannerBounds();
  if (tab === 'sem1') {
    root.innerHTML = buildGanttMultiPagePrintHTML(bounds.sem1Start, bounds.sem1End, 'Diagrama 1er Semestre');
  } else if (tab === 'sem2') {
    root.innerHTML = buildGanttMultiPagePrintHTML(bounds.sem2Start, bounds.sem2End, 'Diagrama 2do Semestre');
  } else if (tab === 'feriados') {
    root.innerHTML = buildFeriadosPrintHTML();
  } else {
    root.innerHTML = buildConsolidadoPrintHTML();
  }
}

function triggerPrint(tab) {
  if (!activeCycleYear) {
    showToast('Primero cargá o generá un ciclo para imprimir', true);
    return;
  }
  preparePrintForTab(tab || activeTab);
  window.print();
}

let toastTimer = null;
function showToast(msg, isError = false) { const el=document.getElementById('toast'); el.textContent=msg; el.className=`fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg shadow-lg text-sm font-medium ${isError?'bg-red-600 text-white':'bg-slate-900 text-white'}`; el.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer=setTimeout(()=>el.classList.add('hidden'),2800); }

// =========================================================================
// Init
// =========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Auth (Supabase o Master local)
  document.getElementById('auth-form').addEventListener('submit', handleLoginSubmit);
  document.getElementById('auth-toggle-pwd').addEventListener('click', () => {
    const inp = document.getElementById('auth-password');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    document.getElementById('auth-toggle-pwd').textContent = isPwd ? 'Ocultar' : 'Mostrar';
  });
  document.getElementById('auth-open-db-btn').addEventListener('click', openDbModal);
  document.getElementById('btn-logout').addEventListener('click', handleLogout);

  // Planner selector
  document.getElementById('planner-mode').addEventListener('change', e => { state.plannerConfig.mode = e.target.value; persistState(); renderAll(); });
  const switchToYearView = y => {
    if (y < 2000 || y > 2100) return;
    if (dbCycles[String(y)]) {
      loadCycleIntoUI(y, true);
    } else {
      activeCycleYear = null;
      state = window.DB.createEmptySeed(y);
      renderAll();
    }
  };
  document.getElementById('saved-cycle-select').addEventListener('change', e => {
    const val = e.target.value;
    if (!val) {
      activeCycleYear = null;
      state = window.DB.createEmptySeed(getPlannerBounds().year);
      renderAll();
    } else {
      loadCycleIntoUI(Number(val), true);
    }
  });
  document.getElementById('btn-create-cycle').addEventListener('click', () => {
    const yr = getPlannerBounds().year;
    if (dbCycles[String(yr)]) {
      loadCycleIntoUI(yr, true);
      showToast(`El ciclo ${yr} ya existía y fue cargado`);
    } else {
      generateNewCycle(yr);
    }
  });
  document.getElementById('planner-year-input').addEventListener('change', e => switchToYearView(Number(e.target.value)));
  document.getElementById('planner-prev-year').addEventListener('click', () => switchToYearView((Number(getPlannerBounds().year)||2027)-1));
  document.getElementById('planner-next-year').addEventListener('click', () => switchToYearView((Number(getPlannerBounds().year)||2027)+1));
  document.getElementById('planner-prevdec').addEventListener('change', e => { state.plannerConfig.includePrevDec=e.target.checked; persistState(); renderAll(); });
  document.getElementById('planner-custom-start').addEventListener('change', e => { state.plannerConfig.customStart=e.target.value; persistState(); renderAll(); });
  document.getElementById('planner-custom-end').addEventListener('change', e => { state.plannerConfig.customEnd=e.target.value; persistState(); renderAll(); });

  // Tabs & filtros
  document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => { activeTab=btn.dataset.tab; renderAll(); }));
  document.getElementById('search-input').addEventListener('input', e => { searchQuery=e.target.value; renderAll(); });
  document.getElementById('sector-filter').addEventListener('change', e => { sectorFilter=e.target.value; renderAll(); });

  // Cabecera
  document.getElementById('sync-status-badge').addEventListener('click', openDbModal);
  document.getElementById('btn-db-config').addEventListener('click', openDbModal);
  document.getElementById('btn-add-emp').addEventListener('click', () => openEmployeeModal(null));
  document.getElementById('btn-import-sheet').addEventListener('click', () => openImportModal('auto'));
  document.getElementById('btn-import-holidays-sheet').addEventListener('click', () => openImportModal('holidays'));
  document.getElementById('btn-fetch-holidays-web').addEventListener('click', fetchHolidaysFromWeb);
  document.getElementById('btn-add-hol').addEventListener('click', () => openHolidayModal(null));
  document.getElementById('btn-print').addEventListener('click', () => triggerPrint(activeTab));
  const optionsBtn = document.getElementById('btn-options-menu');
  const optionsPanel = document.getElementById('options-menu-panel');
  if (optionsBtn && optionsPanel) {
    const closeOptionsMenu = () => {
      optionsPanel.classList.add('hidden');
      optionsBtn.setAttribute('aria-expanded', 'false');
    };
    optionsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = optionsPanel.classList.contains('hidden');
      optionsPanel.classList.toggle('hidden', !willOpen);
      optionsBtn.setAttribute('aria-expanded', String(willOpen));
    });
    optionsPanel.querySelectorAll('button, label').forEach(el => {
      el.addEventListener('click', () => closeOptionsMenu());
    });
    document.addEventListener('click', (e) => {
      if (!optionsPanel.classList.contains('hidden') && !optionsPanel.contains(e.target) && !optionsBtn.contains(e.target)) {
        closeOptionsMenu();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeOptionsMenu();
    });
  }
  window.addEventListener('beforeprint', () => preparePrintForTab(activeTab));
  window.addEventListener('afterprint', () => { const r = document.getElementById('print-root'); if (r) r.innerHTML = ''; });
  document.getElementById('btn-export-csv').addEventListener('click', exportCSV);
  document.getElementById('btn-export-json').addEventListener('click', exportJSON);
  document.getElementById('input-import-json').addEventListener('change', e => { importJSON(e.target.files[0]); e.target.value=''; });
  document.getElementById('btn-reset-data').addEventListener('click', () => {
    if (!activeCycleYear) { showToast('No hay ningún ciclo cargado para eliminar', true); return; }
    const yr = activeCycleYear;
    openConfirmModal(`Eliminar ciclo ${yr}`, `¿Eliminar el ciclo ${yr} guardado en la base de datos? Los demás años no se modifican.`, async () => {
      delete dbCycles[String(yr)];
      activeCycleYear = null;
      state = window.DB.createEmptySeed(yr);
      await persistState();
      renderAll();
      showToast(`Ciclo ${yr} eliminado`);
    });
  });

  // Modales
  document.getElementById('db-provider').addEventListener('change', toggleDbProviderFields);
  document.getElementById('db-form').addEventListener('submit', saveDbConfigAndConnect);
  document.getElementById('db-close-x').addEventListener('click', closeDbModal);
  document.getElementById('db-cancel-btn').addEventListener('click', closeDbModal);
  document.getElementById('db-sync-now-btn').addEventListener('click', async () => { await refreshFromCloud(false); });
  document.getElementById('import-close-x').addEventListener('click', closeImportModal);
  document.getElementById('import-cancel-btn').addEventListener('click', closeImportModal);
  document.getElementById('import-file-input').addEventListener('change', e => handleImportFile(e.target.files[0]));
  document.getElementById('import-paste-area').addEventListener('input', e => handleImportText(e.target.value));
  document.getElementById('import-target').addEventListener('change', () => {
    const txt = document.getElementById('import-paste-area').value;
    if (txt.trim()) handleImportText(txt);
  });
  document.getElementById('import-confirm-btn').addEventListener('click', applyImport);
  document.getElementById('employee-form').addEventListener('submit', saveEmployeeFromModal);
  document.getElementById('emp-cancel-btn').addEventListener('click', closeEmployeeModal);
  document.getElementById('emp-close-x').addEventListener('click', closeEmployeeModal);
  ['emp-ingreso','emp-pend2026','emp-pend2025'].forEach(id => document.getElementById(id).addEventListener('input', updateModalLiveSummary));
  document.getElementById('emp-delete-btn').addEventListener('click', () => {
    if (editingEmployeeId===null) return;
    const emp = state.employees.find(x=>x.id===editingEmployeeId);
    openConfirmModal('Eliminar empleado', `¿Eliminar a ${emp?emp.empleado:''}?`, () => { state.employees=state.employees.filter(x=>x.id!==editingEmployeeId); persistState(); closeEmployeeModal(); renderAll(); showToast('Empleado eliminado'); });
  });
  document.getElementById('holiday-form').addEventListener('submit', saveHolidayFromModal);
  document.getElementById('hol-cancel-btn').addEventListener('click', closeHolidayModal);
  document.getElementById('hol-close-x').addEventListener('click', closeHolidayModal);
  document.getElementById('confirm-cancel-btn').addEventListener('click', closeConfirmModal);
  document.getElementById('confirm-ok-btn').addEventListener('click', () => { if(typeof pendingDeleteAction==='function') pendingDeleteAction(); closeConfirmModal(); });

  renderAll();
  updateAuthUI();
  if (window.DB.getSession()) {
    await refreshFromCloud(false);
    startPollingIfCloud();
  }
});
