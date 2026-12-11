// /api/backup.js — Copias de seguridad reales de la base (Supabase)
//   GET  (Vercel Cron, cada noche) → guarda una copia de CADA empresa en la tabla backups_sistema
//   POST {action:'descargar'}      → un administrador baja la copia completa de SU empresa (JSON)
//   POST {action:'ultimo'}         → fecha/tamaño de la última copia automática de su empresa
// Variables de entorno: las que ya tenés + CRON_SECRET (cualquier texto largo y secreto)
import crypto from 'crypto';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.SUPA_URL
  || 'https://ljsbgdqqjiwjtjlbdrzn.supabase.co';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPA_SERVICE_KEY;
const JWT_SECRET = process.env.SUPABASE_JWT_SECRET;
const CRON_SECRET = process.env.CRON_SECRET;
const CONSERVAR_DIAS = 30;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const H = () => ({ apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY });

// PostgREST devuelve máximo 1000 filas por pedido: hay que paginar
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

// Copia completa de una empresa. conClaves=true solo para la copia interna (tabla protegida).
async function copiaEmpresa(eid, conClaves) {
  const colsUsuarios = conClaves
    ? '*' : 'id,empresa_id,username,nombre_completo,es_admin,activo,permisos,created_at';
  const [empresa, usuarios, clientes, creditos, cuotas, cobranzas, firmasTodas] = await Promise.all([
    traerTodo(`empresas?id=eq.${eid}&select=*`),
    traerTodo(`usuarios?empresa_id=eq.${eid}&select=${colsUsuarios}&order=created_at.asc`),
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

// Valida el token del sistema y exige que sea administrador activo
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

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!SERVICE_KEY) return res.status(500).json({ error: 'Falta la clave de servicio' });

  try {
    // ── Copia automática nocturna (la dispara Vercel Cron) ──
    if (req.method === 'GET') {
      const dado = String(req.headers.authorization || '');
      const esperado = `Bearer ${CRON_SECRET || ''}`;
      const ok = CRON_SECRET && dado.length === esperado.length &&
        crypto.timingSafeEqual(Buffer.from(dado), Buffer.from(esperado));
      if (!ok) return res.status(401).json({ error: 'No autorizado' });

      const empresas = await traerTodo('empresas?select=id&activa=neq.false');
      const resumen = [];
      for (const e of empresas) {
        const datos = await copiaEmpresa(e.id, true);
        const tamanio = JSON.stringify(datos).length;
        const r = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema`, {
          method: 'POST',
          headers: { ...H(), 'Content-Type': 'application/json', Prefer: 'return=minimal' },
          body: JSON.stringify({ empresa_id: e.id, tipo: 'AUTO', tamanio, datos })
        });
        if (!r.ok) throw new Error('No se pudo guardar la copia: ' + (await r.text()).slice(0, 200));
        // borrar copias viejas de esta empresa
        const corte = new Date(Date.now() - CONSERVAR_DIAS * 86400000).toISOString();
        await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema?empresa_id=eq.${e.id}&created_at=lt.${corte}`,
          { method: 'DELETE', headers: H() });
        resumen.push({ empresa_id: e.id, filas: { clientes: datos.clientes.length, creditos: datos.creditos.length,
          cuotas: datos.cuotas.length, cobranzas: datos.cobranzas.length }, bytes: tamanio });
      }
      return res.status(200).json({ ok: true, copias: resumen });
    }

    // ── Pedidos de un administrador logueado ──
    if (req.method === 'POST') {
      const adm = await adminDeSesion(req);
      if (!adm) return res.status(401).json({ error: 'Solo un administrador con sesión activa puede hacer esto.' });
      let body = req.body; if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }

      if (body?.action === 'ultimo') {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema?empresa_id=eq.${adm.empresa_id}&select=created_at,tamanio&order=created_at.desc&limit=1`, { headers: H() });
        const rows = r.ok ? await r.json() : [];
        const c = await fetch(`${SUPABASE_URL}/rest/v1/backups_sistema?empresa_id=eq.${adm.empresa_id}&select=id`, { headers: { ...H(), Prefer: 'count=exact', Range: '0-0' } });
        const total = Number((c.headers.get('content-range') || '').split('/')[1]) || 0;
        return res.status(200).json({ ultimo: rows[0] || null, total });
      }
      if (body?.action === 'descargar') {
        const datos = await copiaEmpresa(adm.empresa_id, false); // sin contraseñas
        return res.status(200).json(datos);
      }
      return res.status(400).json({ error: 'Acción desconocida' });
    }

    return res.status(405).json({ error: 'Método no permitido' });
  } catch (err) {
    return res.status(500).json({ error: 'Error interno: ' + err.message });
  }
}
