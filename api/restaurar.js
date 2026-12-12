// /api/restaurar.js — Restaurar una copia de seguridad (solo administradores)
//   POST {action:'listar'}                                   → copias guardadas en el servidor
//   POST {action:'restaurar', origen:'servidor', backup_id, modo, confirmar}
//   POST {action:'restaurar', origen:'archivo',  datos,     modo, confirmar}
//     modo 'recuperar'  → repone/actualiza lo de la copia, NO borra nada de lo actual
//     modo 'reemplazar' → deja la empresa exactamente como en la copia (borra el resto)
// Antes de tocar nada guarda una copia de seguridad del estado actual (tipo PRE-RESTAURAR).
// Requiere haber ejecutado paso-restaurar-funcion.sql en Supabase.
import crypto from 'crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.SUPA_URL
  || 'https://ljsbgdqqjiwjtjlbdrzn.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPA_SERVICE_KEY;
const JWT_SECRET = process.env.SUPABASE_JWT_SECRET;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const H = () => ({ apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY });
const LISTAS = ['clientes', 'creditos', 'cuotas', 'cobranzas', 'firmas'];

async function traerTodo(path) {
  const out = [];
  for (let desde = 0; ; desde += 1000) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      headers: { ...H(), Range: `${desde}-${desde + 999}`, 'Range-Unit': 'items' }
    });
    if (!r.ok) throw new Error(`Supabase ${r.status} en ${path.split('?')[0]}: ${(await r.text()).slice(0, 150)}`);
    const rows = await r.json();
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

async function copiaEmpresa(eid) {
  const [empresa, usuarios, clientes, creditos, cuotas, cobranzas, firmasTodas] = await Promise.all([
    traerTodo(`empresas?id=eq.${eid}&select=*`),
    traerTodo(`usuarios?empresa_id=eq.${eid}&select=*&order=created_at.asc`),
    traerTodo(`clientes?empresa_id=eq.${eid}&select=*&order=id.asc`),
    traerTodo(`creditos?empresa_id=eq.${eid}&select=*&order=id.asc`),
    traerTodo(`cuotas?empresa_id=eq.${eid}&select=*&order=id.asc`),
    traerTodo(`cobranzas?empresa_id=eq.${eid}&select=*&order=id.asc`),
    traerTodo('firmas?select=*&order=id.asc'),
  ]);
  const ids = new Set(creditos.map(c => String(c.id)));
  const firmas = firmasTodas.filter(f => ids.has(String(f.credito_id)));
  return { version: 1, generado: new Date().toISOString(), empresa_id: eid,
           empresas: empresa, usuarios, clientes, creditos, cuotas, cobranzas, firmas };
}

function b64uDecode(s) { return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }

async function adminDeSesion(req) {
  const tk = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const [h, p, s] = tk.split('.');
  if (!h || !p || !s || !JWT_SECRET) return null;
  const esperado = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest();
  const dado = b64uDecode(s);
  if (dado.length !== esperado.length || !crypto.timingSafeEqual(dado, esperado)) return null;
  let c; try { c = JSON.parse(b64uDecode(p).toString('utf8')); } catch { return null; }
  if (!c.exp || c.exp < Math.floor(Date.now() / 1000) || !UUID.test(c.sub) || !UUID.test(c.empresa_id)) return null;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/usuarios?id=eq.${c.sub}&select=empresa_id,es_admin,activo`, { headers: H() });
  const u = r.ok ? (await r.json())?.[0] : null;
  if (!u || u.activo === false || u.es_admin !== true || u.empresa_id !== c.empresa_id) return null;
  return { empresa_id: c.empresa_id };
}

function validarCopia(datos, eid) {
  if (!datos || typeof datos !== 'object') return 'La copia está vacía o no es válida.';
  if (datos.version !== 1) return 'Este archivo no es una copia de HogarCred (versión no reconocida).';
  if (datos.empresa_id !== eid) return 'Esta copia pertenece a otra empresa. No se puede restaurar acá.';
  for (const l of LISTAS) if (!Array.isArray(datos[l])) return `La copia está incompleta (falta "${l}").`;
  const malos = [...datos.clientes, ...datos.creditos, ...datos.cuotas, ...datos.cobranzas, ...datos.firmas]
    .some(r => !r || !UUID.test(String(r.id)));
  if (malos) return 'La copia tiene registros con identificadores inválidos.';
  return null;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método no permitido' });
  if (!SERVICE_KEY) return res.status(500).json({ error: 'Falta la clave de servicio' });

  try {
    const adm = await adminDeSesion(req);
    if (!adm) return res.status(401).json({ error: 'Solo un administrador con sesión activa puede hacer esto.' });
    let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
    body = body || {};

    if (body.action === 'listar') {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema?empresa_id=eq.${adm.empresa_id}&select=id,created_at,tipo,tamanio&order=created_at.desc&limit=40`, { headers: H() });
      if (!r.ok) throw new Error('No se pudo listar las copias');
      return res.status(200).json({ copias: await r.json() });
    }

    if (body.action === 'restaurar') {
      const reemplazar = body.modo === 'reemplazar';
      if (!['recuperar', 'reemplazar'].includes(body.modo)) return res.status(400).json({ error: 'Modo inválido' });
      if (body.confirmar !== (reemplazar ? 'REEMPLAZAR' : 'RESTAURAR')) {
        return res.status(400).json({ error: 'Falta la palabra de confirmación.' });
      }

      let datos;
      if (body.origen === 'servidor') {
        if (!UUID.test(String(body.backup_id))) return res.status(400).json({ error: 'Copia inválida' });
        const r = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema?id=eq.${body.backup_id}&empresa_id=eq.${adm.empresa_id}&select=datos`, { headers: H() });
        const rows = r.ok ? await r.json() : [];
        if (!rows.length) return res.status(404).json({ error: 'No se encontró esa copia.' });
        datos = rows[0].datos;
      } else if (body.origen === 'archivo') {
        datos = body.datos;
      } else {
        return res.status(400).json({ error: 'Origen inválido' });
      }

      const motivo = validarCopia(datos, adm.empresa_id);
      if (motivo) return res.status(400).json({ error: motivo });
      if (reemplazar && datos.clientes.length + datos.creditos.length === 0) {
        return res.status(400).json({ error: 'La copia no tiene clientes ni créditos: no se permite "reemplazar" con una copia vacía.' });
      }

      // 1) Red de seguridad: guardar el estado ACTUAL antes de tocar nada
      const actual = await copiaEmpresa(adm.empresa_id);
      const pre = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema`, {
        method: 'POST',
        headers: { ...H(), 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ empresa_id: adm.empresa_id, tipo: 'PRE-RESTAURAR', tamanio: JSON.stringify(actual).length, datos: actual })
      });
      if (!pre.ok) throw new Error('No se pudo guardar la copia de seguridad previa; no se restauró nada.');
      const copiaPrevia = (await pre.json())?.[0]?.id;

      // 2) Restaurar en una sola transacción (todo o nada)
      const rr = await fetch(`${SUPABASE_URL}/rest/v1/rpc/restaurar_empresa`, {
        method: 'POST',
        headers: { ...H(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_empresa: adm.empresa_id, p_datos: datos, p_reemplazar: reemplazar })
      });
      const txt = await rr.text();
      if (!rr.ok) {
        return res.status(500).json({ error: 'No se pudo restaurar (no se cambió nada): ' + txt.slice(0, 250), copia_previa: copiaPrevia });
      }
      return res.status(200).json({ ok: true, resultado: JSON.parse(txt), copia_previa: copiaPrevia });
    }

    return res.status(400).json({ error: 'Acción desconocida' });
  } catch (err) {
    return res.status(500).json({ error: 'Error interno: ' + err.message });
  }
}
