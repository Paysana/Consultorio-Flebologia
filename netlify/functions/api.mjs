// API del consultorio: reservas públicas para pacientes y agenda privada para profesionales.
// Datos en Netlify Blobs (store "consultorio", consistencia fuerte).
// Los horarios se "traban" con claves lock/<fecha>/<HH:MM> creadas con onlyIfNew,
// así dos personas no pueden tomar el mismo horario aunque reserven al mismo tiempo.
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

const store = () => getStore({ name: "consultorio", consistency: "strong" });
const TZ = "America/Argentina/Buenos_Aires";
const PASO = 15; // minutos

const DEF_CONFIG = {
  sena: 20000, alias: "Carolina.mendes03", titular: "Carolina Mendes",
  desde: "14:00", hasta: "20:00", dias: [1, 2, 3, 4, 5],
  sedes: [{ nombre: "Sede Centro", dir: "" }, { nombre: "Sede Norte", dir: "" }],
  servicios: [
    { nombre: "Consulta de flebología", min: 30, precio: 60000 },
    { nombre: "Escleroterapia", min: 45, precio: null },
    { nombre: "Drenaje con botas", min: 40, precio: 20000 },
    { nombre: "Ondas de choque", min: 30, precio: null },
  ],
  diasAnticipacion: 60,
};

/* ---------- utilidades ---------- */
const json = (data, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const err = (msg, status = 400) => json({ error: msg }, status);
const toMin = (h) => { const [a, b] = String(h || "0:0").split(":").map(Number); return a * 60 + (b || 0); };
const fromMin = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const hoyAR = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const ahoraMinAR = () => { const p = new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date()); return toMin(p); };
const diaSemana = (f) => new Date(f + "T12:00:00Z").getUTCDay();
const esFecha = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || ""));
const esHora = (h) => /^\d{2}:\d{2}$/.test(String(h || ""));
const limpio = (s, n = 200) => String(s ?? "").trim().slice(0, n);
const dig = (s) => String(s || "").replace(/\D/g, "");
const sumarDias = (f, n) => { const d = new Date(f + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

async function leer(key, def) {
  const v = await store().get(key, { type: "json" });
  return v ?? structuredClone(def);
}
// Lectura-modificación-escritura con reintento por etag (los turnos se protegen además con locks).
async function mutar(key, def, fn) {
  const s = store();
  for (let i = 0; i < 8; i++) {
    const entry = await s.getWithMetadata(key, { type: "json" });
    const data = entry ? entry.data : structuredClone(def);
    const out = await fn(data);
    const res = entry ? await s.setJSON(key, data, { onlyIfMatch: entry.etag }) : await s.setJSON(key, data, { onlyIfNew: true });
    if (res.modified) return out;
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 140));
  }
  throw new Error("La agenda está ocupada, probá de nuevo.");
}
const getConfig = async () => ({ ...DEF_CONFIG, ...(await leer("config", {})) });

/* ---------- horarios ---------- */
const slotsDe = (hora, dur) => { const out = [], a = toMin(hora), z = a + Number(dur || 30); for (let m = a - (a % PASO); m < z; m += PASO) out.push(fromMin(m)); return out; };
async function trabar(fecha, slots, dueno) {
  const s = store(), tomados = [];
  for (const h of slots) {
    const key = `lock/${fecha}/${h}`;
    const r = await s.set(key, dueno, { onlyIfNew: true });
    if (r.modified) { tomados.push(key); continue; }
    const actual = await s.get(key);
    if (actual === dueno) continue;
    for (const k of tomados) await s.delete(k);
    return false;
  }
  return true;
}
async function liberar(fecha, slots, dueno) {
  const s = store();
  for (const h of slots) { const key = `lock/${fecha}/${h}`; if ((await s.get(key)) === dueno) await s.delete(key); }
}
function validarHorario(cfg, fecha, hora, dur) {
  if (!esFecha(fecha) || !esHora(hora)) return "Fecha u hora inválida.";
  if (!(cfg.dias || []).includes(diaSemana(fecha))) return "Ese día no hay atención.";
  if (toMin(hora) < toMin(cfg.desde) || toMin(hora) + Number(dur) > toMin(cfg.hasta)) return `El turno tiene que estar entre las ${cfg.desde} y las ${cfg.hasta}.`;
  return null;
}
function libres(cfg, turnos, bloqueos, fecha, dur, excluir) {
  const ocup = [];
  turnos.forEach((t) => { if (t.fecha === fecha && t.estado !== "cancelado" && t.id !== excluir) ocup.push([toMin(t.hora), toMin(t.hora) + Number(t.duracion || 30)]); });
  bloqueos.forEach((b) => { if (b.fecha === fecha) ocup.push([toMin(b.desde), toMin(b.hasta)]); });
  const out = [], a = toMin(cfg.desde), z = toMin(cfg.hasta);
  const esHoy = fecha === hoyAR(), ahora = ahoraMinAR();
  for (let m = a; m + dur <= z; m += PASO) {
    if (esHoy && m <= ahora + 30) continue;
    if (!ocup.some(([x, y]) => m < y && x < m + dur)) out.push(fromMin(m));
  }
  return out;
}

/* ---------- sesión profesional ---------- */
const secreto = () => Netlify.env.get("SESSION_SECRET") || "";
const firmar = (s) => crypto.createHmac("sha256", secreto()).update(s).digest("base64url");
function crearToken(rol) {
  const body = Buffer.from(JSON.stringify({ rol, exp: Date.now() + 30 * 864e5 })).toString("base64url");
  return body + "." + firmar(body);
}
function leerToken(tok) {
  if (!tok || !secreto()) return null;
  const [body, sig] = String(tok).split(".");
  if (!body || !sig) return null;
  const a = Buffer.from(firmar(body)), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString()); return p.exp > Date.now() ? p : null; } catch { return null; }
}
const igual = (x, y) => { const a = crypto.createHash("sha256").update(String(x)).digest(), b = crypto.createHash("sha256").update(String(y)).digest(); return crypto.timingSafeEqual(a, b); };

/* ---------- pacientes ---------- */
function buscarOcrear(pacs, p) {
  const d = dig(p.dni), tel = dig(p.telefono).slice(-8);
  let x = pacs.find((q) => (d && dig(q.dni) === d) || (tel.length === 8 && dig(q.telefono).slice(-8) === tel));
  if (x) {
    ["telefono", "email", "dni"].forEach((k) => { if (p[k] && !x[k]) x[k] = p[k]; });
    if (p.email) x.email = p.email;
    return x;
  }
  x = { id: crypto.randomUUID(), nombre: p.nombre, apellido: p.apellido, telefono: p.telefono, dni: p.dni, email: p.email || "", notas: "", creado: new Date().toISOString() };
  pacs.push(x);
  return x;
}

/* ---------- rutas ---------- */
export default async (req) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\//, "");
  try {
    /* ===== Público (pacientes) ===== */
    if (path === "public/config" && req.method === "GET") {
      const c = await getConfig();
      return json({ sena: c.sena, alias: c.alias, titular: c.titular, desde: c.desde, hasta: c.hasta, dias: c.dias, sedes: c.sedes, servicios: c.servicios, diasAnticipacion: c.diasAnticipacion, hoy: hoyAR() });
    }
    if (path === "public/slots" && req.method === "GET") {
      const cfg = await getConfig();
      const fecha = url.searchParams.get("fecha"), dur = Math.max(10, Math.min(180, Number(url.searchParams.get("dur")) || 30));
      if (!esFecha(fecha)) return err("Fecha inválida.");
      if (fecha < hoyAR() || fecha > sumarDias(hoyAR(), cfg.diasAnticipacion || 60)) return json({ slots: [], motivo: "fuera" });
      if (!(cfg.dias || []).includes(diaSemana(fecha))) return json({ slots: [], motivo: "cerrado" });
      const [turnos, bloqueos] = await Promise.all([leer("turnos", []), leer("bloqueos", [])]);
      return json({ slots: libres(cfg, turnos, bloqueos, fecha, dur) });
    }
    if (path === "public/reservar" && req.method === "POST") {
      const cfg = await getConfig();
      const f = await req.formData();
      const g = (k, n) => limpio(f.get(k), n);
      if (g("web")) return err("Solicitud inválida."); // campo trampa anti-spam
      const p = { nombre: g("nombre", 60), apellido: g("apellido", 60), dni: dig(g("dni", 12)), telefono: g("telefono", 30), email: g("email", 120) };
      if (!p.nombre || !p.apellido || p.dni.length < 7 || dig(p.telefono).length < 8 || !/^\S+@\S+\.\S+$/.test(p.email)) return err("Revisá tus datos: nombre, apellido, DNI, celular y Gmail son obligatorios.");
      const serv = (cfg.servicios || []).find((s) => s.nombre === g("servicio", 80));
      if (!serv) return err("Elegí un tratamiento.");
      const sede = (cfg.sedes || []).find((s) => s.nombre === g("sede", 80)) || (cfg.sedes || [])[0];
      const fecha = g("fecha", 10), hora = g("hora", 5), dur = Number(serv.min) || 30;
      const v = validarHorario(cfg, fecha, hora, dur); if (v) return err(v);
      if (fecha < hoyAR() || fecha > sumarDias(hoyAR(), cfg.diasAnticipacion || 60)) return err("Esa fecha no está disponible.");
      if (fecha === hoyAR() && toMin(hora) <= ahoraMinAR() + 30) return err("Ese horario ya pasó. Elegí otro.");
      const file = f.get("comprobante");
      if (!file || typeof file === "string" || !file.size) return err("Subí el comprobante de la seña para reservar.");
      if (file.size > 4.5 * 1024 * 1024) return err("El comprobante es muy pesado (máximo 4,5 MB). Probá con una captura de pantalla.");
      if (!/^(image\/|application\/pdf)/.test(file.type || "")) return err("El comprobante tiene que ser una imagen o un PDF.");
      const id = crypto.randomUUID();
      const bl = await leer("bloqueos", []);
      if (bl.some((b) => b.fecha === fecha && toMin(hora) < toMin(b.hasta) && toMin(b.desde) < toMin(hora) + dur)) return err("Ese horario ya no está disponible. Elegí otro.", 409);
      if (!(await trabar(fecha, slotsDe(hora, dur), id))) return err("Ese horario se acaba de ocupar. Elegí otro.", 409);
      try {
        await store().set(`comprobante/${id}`, await file.arrayBuffer(), { metadata: { type: file.type, name: limpio(file.name, 100) } });
        const pac = await mutar("pacientes", [], (pacs) => buscarOcrear(pacs, p));
        const turno = {
          id, pacienteId: pac.id, pacienteNombre: `${pac.nombre} ${pac.apellido}`.trim(), telefono: p.telefono, email: p.email,
          servicio: serv.nombre, sede: sede ? sede.nombre : "", fecha, hora, duracion: dur,
          requiereSena: true, senaMonto: Number(cfg.sena) || 0, senaEstado: "pendiente", comprobante: true,
          estado: "activo", origen: "web", notas: g("comentario", 500), avisos: {},
          creado: new Date().toISOString(), historial: [{ en: new Date().toISOString(), accion: "Reserva desde la página (comprobante adjunto)", por: "paciente" }],
        };
        await mutar("turnos", [], (ts) => { ts.push(turno); });
        return json({ ok: true, turno: { fecha, hora, servicio: serv.nombre, sede: turno.sede, sena: turno.senaMonto } });
      } catch (e) {
        await liberar(fecha, slotsDe(hora, dur), id);
        throw e;
      }
    }

    /* ===== Login profesional ===== */
    if (path === "login" && req.method === "POST") {
      if (!secreto()) return err("Falta configurar SESSION_SECRET en Netlify.", 500);
      const { rol, clave } = await req.json().catch(() => ({}));
      const esperado = rol === "doctora" ? Netlify.env.get("CLAVE_DOCTORA") : rol === "recepcion" ? Netlify.env.get("CLAVE_RECEPCION") : null;
      if (!esperado) return err("Rol no configurado.", 400);
      await new Promise((r) => setTimeout(r, 400));
      if (!igual(clave || "", esperado)) return err("Contraseña incorrecta.", 401);
      return json({ token: crearToken(rol), rol });
    }

    /* ===== Panel (requiere sesión) ===== */
    if (path.startsWith("panel/")) {
      const tok = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || url.searchParams.get("t");
      const ses = leerToken(tok);
      if (!ses) return err("Tu sesión venció. Volvé a entrar.", 401);
      const rol = ses.rol;

      if (path === "panel/data" && req.method === "GET") {
        const [config, turnos, bloqueos, pacientes] = await Promise.all([getConfig(), leer("turnos", []), leer("bloqueos", []), leer("pacientes", [])]);
        return json({ config, turnos, bloqueos, pacientes, rol, hoy: hoyAR() });
      }
      const mComp = path.match(/^panel\/comprobante\/([\w-]+)$/);
      if (mComp && req.method === "GET") {
        const e = await store().getWithMetadata(`comprobante/${mComp[1]}`, { type: "arrayBuffer" });
        if (!e) return err("No hay comprobante.", 404);
        return new Response(e.data, { headers: { "content-type": e.metadata?.type || "application/octet-stream", "cache-control": "private, no-store" } });
      }
      if (path === "panel/op" && req.method === "POST") {
        const body = await req.json();
        const cfg = await getConfig();
        const hist = (t, accion) => { t.historial = [...(t.historial || []), { en: new Date().toISOString(), accion, por: rol }].slice(-30); };

        if (body.op === "saveTurno") {
          const x = body.turno || {};
          const pacientes = await leer("pacientes", []);
          let pac = x.pacienteId ? pacientes.find((p) => p.id === x.pacienteId) : null;
          if (!pac && x.nuevoPaciente) {
            const n = x.nuevoPaciente;
            const np = { nombre: limpio(n.nombre, 60), apellido: limpio(n.apellido, 60), telefono: limpio(n.telefono, 30), dni: dig(n.dni), email: limpio(n.email, 120) };
            if (!np.nombre || !np.apellido || !np.telefono) return err("Para un paciente nuevo completá nombre, apellido y teléfono.");
            pac = await mutar("pacientes", [], (pacs) => buscarOcrear(pacs, np));
          }
          if (!pac) return err("Elegí un paciente o cargá uno nuevo.");
          const dur = Math.max(10, Math.min(180, Number(x.duracion) || 30));
          const v = validarHorario(cfg, x.fecha, x.hora, dur); if (v) return err(v);
          const turnos = await leer("turnos", []);
          const prev = x.id ? turnos.find((t) => t.id === x.id) : null;
          if (x.id && !prev) return err("El turno ya no existe.", 404);
          const bl = await leer("bloqueos", []);
          if (bl.some((b) => b.fecha === x.fecha && toMin(x.hora) < toMin(b.hasta) && toMin(b.desde) < toMin(x.hora) + dur)) return err("Ese horario está bloqueado.", 409);
          const id = prev ? prev.id : crypto.randomUUID();
          const nuevos = slotsDe(x.hora, dur);
          if (!(await trabar(x.fecha, nuevos, id))) {
            const otro = turnos.find((t) => t.fecha === x.fecha && t.estado !== "cancelado" && t.id !== id && toMin(x.hora) < toMin(t.hora) + Number(t.duracion) && toMin(t.hora) < toMin(x.hora) + dur);
            return err(otro ? `Se superpone con el turno de ${otro.pacienteNombre} a las ${otro.hora} en ${otro.sede}.` : "Ese horario ya está ocupado.", 409);
          }
          if (prev && prev.estado !== "cancelado") {
            const viejos = slotsDe(prev.hora, prev.duracion).filter((h) => prev.fecha !== x.fecha || !nuevos.includes(h));
            await liberar(prev.fecha, viejos, id);
          }
          const req_ = !!x.requiereSena;
          const t = {
            ...(prev || {}), id, pacienteId: pac.id, pacienteNombre: `${pac.nombre} ${pac.apellido}`.trim(), telefono: pac.telefono || "", email: pac.email || "",
            servicio: limpio(x.servicio, 80), sede: limpio(x.sede, 80), fecha: x.fecha, hora: x.hora, duracion: dur,
            requiereSena: req_, senaMonto: req_ ? Number(x.senaMonto) || 0 : 0, senaEstado: req_ ? (x.senaEstado === "recibida" ? "recibida" : "pendiente") : "no_requiere",
            notas: limpio(x.notas, 500), estado: prev ? (prev.estado === "cancelado" ? "activo" : prev.estado) : "activo",
            origen: prev ? prev.origen || "agenda" : "agenda", avisos: prev ? prev.avisos || {} : {}, creado: prev ? prev.creado : new Date().toISOString(),
          };
          hist(t, x.reprog && prev ? `Reprogramado de ${prev.fecha} ${prev.hora} a ${x.fecha} ${x.hora}` : prev ? "Editado" : "Turno creado");
          await mutar("turnos", [], (ts) => { const i = ts.findIndex((y) => y.id === id); if (i >= 0) ts[i] = t; else ts.push(t); });
          return json({ ok: true, id });
        }

        if (body.op === "updTurno") {
          const ok = ["senaEstado", "estado", "avisos"];
          const c = Object.fromEntries(Object.entries(body.cambios || {}).filter(([k]) => ok.includes(k)));
          const turnos = await leer("turnos", []);
          const t0 = turnos.find((t) => t.id === body.id);
          if (!t0) return err("El turno ya no existe.", 404);
          if (c.estado === "cancelado" && t0.estado !== "cancelado") await liberar(t0.fecha, slotsDe(t0.hora, t0.duracion), t0.id);
          if (c.estado && c.estado !== "cancelado" && t0.estado === "cancelado") {
            if (!(await trabar(t0.fecha, slotsDe(t0.hora, t0.duracion), t0.id))) return err("Ese horario ya está ocupado. Reprogramá el turno.", 409);
          }
          await mutar("turnos", [], (ts) => { const t = ts.find((y) => y.id === body.id); if (t) { Object.assign(t, c); if (body.accion) hist(t, limpio(body.accion, 120)); } });
          return json({ ok: true });
        }

        if (body.op === "saveBloqueo") {
          const b = body.bloqueo || {};
          if (!esFecha(b.fecha) || !esHora(b.desde) || !esHora(b.hasta) || toMin(b.hasta) <= toMin(b.desde)) return err("Revisá la fecha y el horario del bloqueo.");
          const turnos = await leer("turnos", []);
          const choca = turnos.filter((t) => t.fecha === b.fecha && t.estado !== "cancelado" && toMin(t.hora) < toMin(b.hasta) && toMin(b.desde) < toMin(t.hora) + Number(t.duracion));
          if (choca.length) return err(`Hay ${choca.length} turno(s) en ese horario (${choca.map((t) => t.hora).join(", ")}). Reprogramalos o cancelalos antes de bloquear.`, 409);
          const id = b.id || crypto.randomUUID();
          const bls = await leer("bloqueos", []);
          const prev = bls.find((x) => x.id === id);
          const slots = []; for (let m = toMin(b.desde) - (toMin(b.desde) % PASO); m < toMin(b.hasta); m += PASO) slots.push(fromMin(m));
          if (!(await trabar(b.fecha, slots, "b:" + id))) return err("Hay un turno en ese horario.", 409);
          if (prev) { const ps = []; for (let m = toMin(prev.desde) - (toMin(prev.desde) % PASO); m < toMin(prev.hasta); m += PASO) ps.push(fromMin(m)); await liberar(prev.fecha, ps.filter((h) => prev.fecha !== b.fecha || !slots.includes(h)), "b:" + id); }
          const nb = { id, fecha: b.fecha, desde: b.desde, hasta: b.hasta, motivo: limpio(b.motivo, 120), por: rol };
          await mutar("bloqueos", [], (xs) => { const i = xs.findIndex((y) => y.id === id); if (i >= 0) xs[i] = nb; else xs.push(nb); });
          return json({ ok: true });
        }

        if (body.op === "delBloqueo") {
          const bls = await leer("bloqueos", []);
          const b = bls.find((x) => x.id === body.id);
          if (b) { const ps = []; for (let m = toMin(b.desde) - (toMin(b.desde) % PASO); m < toMin(b.hasta); m += PASO) ps.push(fromMin(m)); await liberar(b.fecha, ps, "b:" + b.id); }
          await mutar("bloqueos", [], (xs) => { const i = xs.findIndex((y) => y.id === body.id); if (i >= 0) xs.splice(i, 1); });
          return json({ ok: true });
        }

        if (body.op === "savePaciente") {
          const p = body.paciente || {};
          const d = { nombre: limpio(p.nombre, 60), apellido: limpio(p.apellido, 60), telefono: limpio(p.telefono, 30), dni: dig(p.dni), email: limpio(p.email, 120), notas: limpio(p.notas, 500) };
          if (!d.nombre || !d.apellido || !d.telefono) return err("Completá nombre, apellido y teléfono.");
          const id = await mutar("pacientes", [], (xs) => {
            const x = p.id ? xs.find((y) => y.id === p.id) : null;
            if (x) { Object.assign(x, d); return x.id; }
            const n = { id: crypto.randomUUID(), ...d, creado: new Date().toISOString() }; xs.push(n); return n.id;
          });
          await mutar("turnos", [], (ts) => { ts.forEach((t) => { if (t.pacienteId === id) { t.pacienteNombre = `${d.nombre} ${d.apellido}`; t.telefono = d.telefono; t.email = d.email; } }); });
          return json({ ok: true, id });
        }

        if (body.op === "saveConfig") {
          const c = body.config || {};
          const sedes = (c.sedes || []).map((s) => ({ nombre: limpio(s.nombre, 60), dir: limpio(s.dir, 120) })).filter((s) => s.nombre);
          const servicios = (c.servicios || []).map((s) => ({ nombre: limpio(s.nombre, 80), min: Math.max(10, Math.min(180, Number(s.min) || 30)), precio: s.precio === null || s.precio === "" || s.precio === undefined ? null : Math.max(0, Number(s.precio) || 0) })).filter((s) => s.nombre);
          if (!sedes.length || !servicios.length) return err("Cargá al menos una sede y un servicio.");
          if (!esHora(c.desde) || !esHora(c.hasta) || toMin(c.hasta) <= toMin(c.desde)) return err("Revisá el horario de atención.");
          const nueva = { sena: Math.max(0, Number(c.sena) || 0), alias: limpio(c.alias, 60), titular: limpio(c.titular, 80), desde: c.desde, hasta: c.hasta,
            dias: (c.dias || []).map(Number).filter((n) => n >= 0 && n <= 6), sedes, servicios, diasAnticipacion: Math.max(7, Math.min(365, Number(c.diasAnticipacion) || 60)) };
          await store().setJSON("config", nueva);
          return json({ ok: true });
        }
        return err("Operación desconocida.");
      }
    }
    return err("No encontrado.", 404);
  } catch (e) {
    console.error(e);
    return err(e && e.message ? e.message : "Error del servidor.", 500);
  }
};

export const config = { path: "/api/*" };
