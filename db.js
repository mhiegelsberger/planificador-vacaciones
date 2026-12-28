/* Planificador de Vacaciones - Capa de Base de Datos + Auth (db.js)
 * Soporta 3 proveedores:
 *   1. 'local'    -> localStorage en este navegador
 *   2. 'supabase' -> PostgREST API + Supabase Auth (email/contraseña, JWT)
 *   3. 'firebase' -> Firestore REST API
 * Además incluye un usuario MASTER local para ingresar sin depender de Supabase ni Firebase.
 */
(function (global) {
  const DB_CONFIG_KEY = 'planificador_vacaciones_db_config_v3';
  const SESSION_KEY = 'planificador_vacaciones_session_v2';
  const LOCAL_DATA_KEY = 'planificador_vacaciones_data_v3';

  function getMasterCredentials() {
    // Cambiá estas credenciales antes de publicar la app en Play Store
    return {
      email: 'master@local',
      password: 'master1234'
    };
  }

  function getInitialYear() {
    const now = new Date();
    return now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
  }

  function createEmptySeed(year) {
    const yr = Number(year) || getInitialYear();
    return {
      updatedAt: '',
      plannerConfig: {
        mode: 'year',
        year: yr,
        includePrevDec: true,
        customStart: `${yr - 1}-12-22`,
        customEnd: `${yr}-12-31`
      },
      employees: [],
      holidays: []
    };
  }

  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function safeGetItem(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  function safeSetItem(key, val) { try { localStorage.setItem(key, val); } catch (e) { /* sin almacenamiento */ } }
  function safeRemoveItem(key) { try { localStorage.removeItem(key); } catch (e) { /* sin almacenamiento */ } }

  function getDefaultConfig() {
    // Para Play Store / producción, podés precargar aquí tu Project URL y Publishable Key:
    return {
      provider: 'supabase', // 'local' | 'supabase' | 'firebase'
      supabaseUrl: 'https://wlxpxiefumqosnmfudnt.supabase.co',
      supabaseAnonKey: 'sb_publishable_L7eZWjpZGTAKtDeTLnOEYw_RRAEmGUf',
      supabaseTable: 'planner_state',
      supabaseRowId: 'principal',
      requireAuth: true,
      firebaseProjectId: '',
      firebaseApiKey: '',
      firebaseCollection: 'planner',
      firebaseDocId: 'vacaciones'
    };
  }

  function getConfig() {
    const raw = safeGetItem(DB_CONFIG_KEY);
    const defaults = getDefaultConfig();
    if (!raw) return defaults;
    try {
      const parsed = JSON.parse(raw);
      return { ...defaults, ...parsed };
    } catch (e) {
      return defaults;
    }
  }

  function saveConfig(cfg) {
    const merged = { ...getDefaultConfig(), ...cfg };
    safeSetItem(DB_CONFIG_KEY, JSON.stringify(merged));
    return merged;
  }

  // ---- Sesión (Supabase Auth o Usuario Master local) ----
  function getSession() {
    const raw = safeGetItem(SESSION_KEY);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  function isMasterSession() {
    const s = getSession();
    return Boolean(s && s.mode === 'master');
  }

  function isMasterMatch(email, password) {
    const master = getMasterCredentials();
    return String(email || '').trim().toLowerCase() === master.email.toLowerCase()
      && String(password || '') === master.password;
  }

  function signInMaster(email) {
    const session = {
      mode: 'master',
      access_token: 'master-local-session',
      refresh_token: '',
      expires_at: Math.floor(Date.now() / 1000) + 86400 * 30,
      user: {
        id: 'master',
        email: String(email || '').trim() || getMasterCredentials().email
      }
    };
    safeSetItem(SESSION_KEY, JSON.stringify(session));
    return session;
  }

  function saveSession(data) {
    if (!data || !data.access_token) {
      safeRemoveItem(SESSION_KEY);
      return null;
    }
    const expiresAt = data.expires_at
      ? data.expires_at
      : Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
    const session = {
      mode: 'supabase',
      access_token: data.access_token,
      refresh_token: data.refresh_token || '',
      expires_at: expiresAt,
      user: {
        id: (data.user && data.user.id) || '',
        email: (data.user && data.user.email) || ''
      }
    };
    safeSetItem(SESSION_KEY, JSON.stringify(session));
    return session;
  }

  function clearSession() {
    safeRemoveItem(SESSION_KEY);
  }

  function cleanUrl(u) {
    return String(u || '').trim().replace(/\/+$/, '');
  }

  function assertSafePublicKey(rawKey) {
    const key = String(rawKey || '').trim();
    if (key.startsWith('sb_secret_')) {
      throw new Error('No uses una Secret Key (sb_secret_...) en el navegador: usá la Publishable Key (sb_publishable_...) o legacy anon key (eyJ...).');
    }
    return key;
  }

  function buildSupabaseHeaders(rawKey, accessToken, extra = {}) {
    const key = assertSafePublicKey(rawKey);
    const headers = { 'apikey': key, ...extra };
    if (accessToken && accessToken !== 'master-local-session') {
      headers['Authorization'] = `Bearer ${accessToken}`;
    } else if (key.startsWith('eyJ')) {
      headers['Authorization'] = `Bearer ${key}`;
    }
    return headers;
  }

  async function signIn(email, password) {
    // 1. Verificar primero si es el usuario MASTER local (no depende de Supabase ni Firebase)
    if (isMasterMatch(email, password)) {
      return signInMaster(email);
    }

    const cfg = getConfig();
    if (cfg.provider === 'local') {
      throw new Error('En modo Local solo podés ingresar con el usuario Master.');
    }
    if (cfg.provider === 'firebase') {
      throw new Error('Con Firebase usá el usuario Master para ingresar y administrar la conexión.');
    }

    // 2. Autenticación contra Supabase Auth
    const base = cleanUrl(cfg.supabaseUrl);
    if (!base.startsWith('https://') || !cfg.supabaseAnonKey) {
      throw new Error('Configurá la Project URL y Publishable Key de Supabase, o ingresá con el usuario Master.');
    }
    const key = assertSafePublicKey(cfg.supabaseAnonKey);
    const res = await fetch(`${base}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email: String(email || '').trim(), password: String(password || '') })
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body.error_description || body.msg || body.error || `Error HTTP ${res.status}`;
      if (/invalid login credentials/i.test(msg)) {
        throw new Error('Email o contraseña incorrectos.');
      }
      if (/email not confirmed/i.test(msg)) {
        throw new Error('El email todavía no está confirmado en Supabase Auth.');
      }
      throw new Error(msg);
    }
    return saveSession(body);
  }

  async function refreshSession() {
    const session = getSession();
    if (session && session.mode === 'master') return session;
    const cfg = getConfig();
    if (!session || !session.refresh_token) return null;
    const base = cleanUrl(cfg.supabaseUrl);
    const key = assertSafePublicKey(cfg.supabaseAnonKey);
    const res = await fetch(`${base}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { 'apikey': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: session.refresh_token })
    });
    if (!res.ok) {
      clearSession();
      return null;
    }
    const body = await res.json().catch(() => null);
    return saveSession(body);
  }

  async function ensureValidAccessToken(cfg) {
    let session = getSession();
    if (session && session.mode === 'master') {
      return '';
    }
    if (!session) {
      if (cfg.requireAuth !== false) {
        const err = new Error('AUTH_REQUIRED');
        err.code = 'AUTH_REQUIRED';
        throw err;
      }
      return '';
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (session.expires_at && session.expires_at - nowSec < 60) {
      session = await refreshSession();
      if (!session && cfg.requireAuth !== false) {
        const err = new Error('AUTH_REQUIRED');
        err.code = 'AUTH_REQUIRED';
        throw err;
      }
    }
    return session ? session.access_token : '';
  }

  async function signOut() {
    const cfg = getConfig();
    const session = getSession();
    clearSession();
    if (session && session.mode === 'supabase' && session.access_token && cfg.supabaseUrl && cfg.supabaseAnonKey) {
      try {
        const base = cleanUrl(cfg.supabaseUrl);
        const key = assertSafePublicKey(cfg.supabaseAnonKey);
        await fetch(`${base}/auth/v1/logout`, {
          method: 'POST',
          headers: buildSupabaseHeaders(key, session.access_token)
        });
      } catch (e) { /* cierre local ya realizado */ }
    }
  }

  // ---- Almacenamiento local ----
  function loadLocal() {
    const raw = safeGetItem(LOCAL_DATA_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.employees) && Array.isArray(parsed.holidays)) {
          if (!parsed.plannerConfig) parsed.plannerConfig = clone(createEmptySeed().plannerConfig);
          return parsed;
        }
      } catch (e) { /* ignorar */ }
    }
    return createEmptySeed();
  }

  // ---- Supabase PostgREST ----
  async function supabaseLoad(cfg) {
    const base = cleanUrl(cfg.supabaseUrl);
    if (!base.startsWith('https://') || !cfg.supabaseAnonKey) {
      throw new Error('Configurá una URL https:// y la Publishable Key de Supabase.');
    }
    const token = await ensureValidAccessToken(cfg);
    const table = encodeURIComponent(cfg.supabaseTable || 'planner_state');
    const rowId = encodeURIComponent(cfg.supabaseRowId || 'principal');
    const url = `${base}/rest/v1/${table}?id=eq.${rowId}&select=id,payload,updated_at`;
    const res = await fetch(url, {
      method: 'GET',
      headers: buildSupabaseHeaders(cfg.supabaseAnonKey, token, { 'Accept': 'application/json' })
    });
    if (res.status === 401 && cfg.requireAuth !== false && !isMasterSession()) {
      const refreshed = await refreshSession();
      if (!refreshed) {
        const err = new Error('AUTH_REQUIRED');
        err.code = 'AUTH_REQUIRED';
        throw err;
      }
      return supabaseLoad(cfg);
    }
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Supabase respondió HTTP ${res.status}. ${errTxt ? errTxt.slice(0, 160) : 'Verificá tabla, permisos GRANT y políticas RLS.'}`);
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0].payload) return null;
    const payload = rows[0].payload;
    return {
      ...createEmptySeed(),
      ...payload,
      employees: Array.isArray(payload.employees) ? payload.employees : [],
      holidays: Array.isArray(payload.holidays) ? payload.holidays : [],
      updatedAt: rows[0].updated_at || payload.updatedAt || new Date().toISOString()
    };
  }

  async function supabaseSave(cfg, stateObj) {
    const base = cleanUrl(cfg.supabaseUrl);
    if (!base.startsWith('https://') || !cfg.supabaseAnonKey) {
      throw new Error('Configurá una URL https:// y la Publishable Key de Supabase.');
    }
    const token = await ensureValidAccessToken(cfg);
    const table = encodeURIComponent(cfg.supabaseTable || 'planner_state');
    const url = `${base}/rest/v1/${table}?on_conflict=id`;
    const nowIso = new Date().toISOString();
    const body = [{
      id: cfg.supabaseRowId || 'principal',
      payload: { ...stateObj, updatedAt: nowIso },
      updated_at: nowIso
    }];
    const res = await fetch(url, {
      method: 'POST',
      headers: buildSupabaseHeaders(cfg.supabaseAnonKey, token, {
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=representation'
      }),
      body: JSON.stringify(body)
    });
    if (res.status === 401 && cfg.requireAuth !== false && !isMasterSession()) {
      const refreshed = await refreshSession();
      if (!refreshed) {
        const err = new Error('AUTH_REQUIRED');
        err.code = 'AUTH_REQUIRED';
        throw err;
      }
      return supabaseSave(cfg, stateObj);
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Error al guardar en Supabase (HTTP ${res.status}) ${txt.slice(0, 160)}`);
    }
    return nowIso;
  }

  // ---- Firebase Firestore REST ----
  async function firebaseLoad(cfg) {
    const project = String(cfg.firebaseProjectId || '').trim();
    if (!project) throw new Error('Ingresá el Project ID de Firebase.');
    const col = encodeURIComponent(cfg.firebaseCollection || 'planner');
    const docId = encodeURIComponent(cfg.firebaseDocId || 'vacaciones');
    const keyParam = cfg.firebaseApiKey ? `?key=${encodeURIComponent(cfg.firebaseApiKey.trim())}` : '';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${col}/${docId}${keyParam}`;
    const res = await fetch(url, { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Firestore respondió HTTP ${res.status}.`);
    const doc = await res.json();
    const jsonStr = doc && doc.fields && doc.fields.payloadJson && doc.fields.payloadJson.stringValue;
    const upd = (doc && doc.fields && doc.fields.updatedAt && doc.fields.updatedAt.stringValue) || doc.updateTime;
    if (!jsonStr) return null;
    const payload = JSON.parse(jsonStr);
    return {
      ...createEmptySeed(),
      ...payload,
      employees: Array.isArray(payload.employees) ? payload.employees : [],
      holidays: Array.isArray(payload.holidays) ? payload.holidays : [],
      updatedAt: upd || payload.updatedAt || new Date().toISOString()
    };
  }

  async function firebaseSave(cfg, stateObj) {
    const project = String(cfg.firebaseProjectId || '').trim();
    if (!project) throw new Error('Ingresá el Project ID de Firebase.');
    const col = encodeURIComponent(cfg.firebaseCollection || 'planner');
    const docId = encodeURIComponent(cfg.firebaseDocId || 'vacaciones');
    const keyParam = cfg.firebaseApiKey ? `?key=${encodeURIComponent(cfg.firebaseApiKey.trim())}` : '';
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${col}/${docId}${keyParam}`;
    const nowIso = new Date().toISOString();
    const payload = { ...stateObj, updatedAt: nowIso };
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          payloadJson: { stringValue: JSON.stringify(payload) },
          updatedAt: { stringValue: nowIso }
        }
      })
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Error al guardar en Firestore (HTTP ${res.status}) ${txt.slice(0, 140)}`);
    }
    return nowIso;
  }

  async function load() {
    const cfg = getConfig();
    if (isMasterSession() && (cfg.provider === 'local' || !cfg.supabaseUrl && cfg.provider === 'supabase' || !cfg.firebaseProjectId && cfg.provider === 'firebase')) {
      return { data: loadLocal(), source: 'local', initializedRemote: false };
    }
    if (cfg.provider === 'supabase') {
      const remote = await supabaseLoad(cfg);
      if (remote) {
        safeSetItem(LOCAL_DATA_KEY, JSON.stringify(remote));
        return { data: remote, source: 'supabase', initializedRemote: false };
      }
      return { data: createEmptySeed(), source: 'supabase', initializedRemote: true };
    }
    if (cfg.provider === 'firebase') {
      const remote = await firebaseLoad(cfg);
      if (remote) {
        safeSetItem(LOCAL_DATA_KEY, JSON.stringify(remote));
        return { data: remote, source: 'firebase', initializedRemote: false };
      }
      return { data: createEmptySeed(), source: 'firebase', initializedRemote: true };
    }
    return { data: loadLocal(), source: 'local', initializedRemote: false };
  }

  async function save(stateObj) {
    const cfg = getConfig();
    const nowIso = new Date().toISOString();
    const nextState = { ...stateObj, updatedAt: nowIso };
    safeSetItem(LOCAL_DATA_KEY, JSON.stringify(nextState));

    if (cfg.provider === 'local') {
      return { source: 'local', updatedAt: nowIso };
    }
    if (isMasterSession() && (cfg.provider === 'supabase' && !cfg.supabaseUrl || cfg.provider === 'firebase' && !cfg.firebaseProjectId)) {
      return { source: 'local', updatedAt: nowIso };
    }
    if (cfg.provider === 'supabase') {
      return { source: 'supabase', updatedAt: await supabaseSave(cfg, nextState) };
    }
    if (cfg.provider === 'firebase') {
      return { source: 'firebase', updatedAt: await firebaseSave(cfg, nextState) };
    }
    return { source: 'local', updatedAt: nowIso };
  }

  global.DB = {
    getConfig,
    saveConfig,
    getDefaultConfig,
    getMasterCredentials,
    getSeedData: () => createEmptySeed(),
    createEmptySeed,
    getSession,
    isMasterSession,
    signIn,
    signOut,
    refreshSession,
    load,
    save
  };
})(window);
