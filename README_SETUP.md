# Vacaciones Logística — PWA con Login Obligatorio (Supabase Auth)

## Qué incluye esta versión
1. **Login obligatorio**: la app siempre solicita email y contraseña vía **Supabase Auth** (sin modo local).
2. **Inicio sin datos**: arranca vacía y se alimenta al usar **Importar planilla** (Excel/CSV), creando el ciclo con el año indicado o detectado.
3. **Orden alfabético por sector**: los empleados se mantienen siempre ordenados alfabéticamente dentro de su grupo/sector (`JEFES`, `EDITORIAL`, `LIBRERIAS`).
4. **Feriados**: se pueden cargar desde **Importar planilla** (hoja `Feriados` de Excel o tabla `Fecha` / `Motivo`) o desde el botón **Cargar desde web** en la pestaña Feriados (`api.argentinadatos.com/v1/feriados/{año}`), con enlaces oficiales a:
   - https://www.argentina.gob.ar/feriados
   - https://feriadosargentina.com.ar/

## Precargar Supabase para Play Store / Capacitor
Editá `getDefaultConfig()` dentro de `db.js` con tus datos:
```js
return {
  provider: 'supabase',
  supabaseUrl: 'https://TU-PROYECTO.supabase.co',
  supabaseAnonKey: 'sb_publishable_TU_CLAVE',
  supabaseTable: 'planner_state',
  supabaseRowId: 'principal',
  requireAuth: true
};
```
 
