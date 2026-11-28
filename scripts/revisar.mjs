// Revisor diario de precios en Mercado Libre.
// Lee clientes/*.json, consulta la API oficial de Mercado Libre, guarda el historial en docs/data/<slug>.json
// y manda un correo al cliente solo cuando algo cambia o se cumple una alerta.
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const API = "https://api.mercadolibre.com";
const MOCK = process.env.ML_MOCK ? JSON.parse(await fs.readFile(process.env.ML_MOCK, "utf8")) : null;
const DRY = process.env.DRY_RUN === "1";
const now = Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------- token de Mercado Libre ---------- */
// ML entrega un refresh_token nuevo en cada renovación. Se guarda cifrado en data-privada/token.enc
// con la clave TOKEN_KEY (secreto de GitHub), así el robot no depende de que alguien lo renueve a mano.
const TOKEN_FILE = path.join(ROOT, "data-privada", "token.enc");
function keyBuf() { return crypto.createHash("sha256").update(process.env.TOKEN_KEY || "").digest(); }
async function loadRefresh() {
  try {
    const raw = Buffer.from(await fs.readFile(TOKEN_FILE, "utf8"), "base64");
    const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), data = raw.subarray(28);
    const d = crypto.createDecipheriv("aes-256-gcm", keyBuf(), iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString("utf8");
  } catch { return process.env.ML_REFRESH_TOKEN || ""; }
}
async function saveRefresh(tok) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", keyBuf(), iv);
  const data = Buffer.concat([c.update(tok, "utf8"), c.final()]);
  await fs.mkdir(path.dirname(TOKEN_FILE), { recursive: true });
  await fs.writeFile(TOKEN_FILE, Buffer.concat([iv, c.getAuthTag(), data]).toString("base64"));
}
async function getToken() {
  if (MOCK) return "mock";
  const { ML_CLIENT_ID: id, ML_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) throw new Error("Faltan los secretos ML_CLIENT_ID y ML_CLIENT_SECRET.");
  const refresh = await loadRefresh();
  if (!refresh) throw new Error("Falta ML_REFRESH_TOKEN. Corre scripts/autorizar.mjs una vez.");
  const r = await fetch(API + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: id, client_secret: secret, refresh_token: refresh }) });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error("Mercado Libre no renovó el token: " + JSON.stringify(j).slice(0, 300));
  if (j.refresh_token && j.refresh_token !== refresh) await saveRefresh(j.refresh_token);
  return j.access_token;
}

/* ---------- lectura de publicaciones ---------- */
// Acepta enlaces de publicación (MLM-123...), enlaces /up/MLMU... que traen el id de la publicación en la URL
// (wid=MLM123 o item_id:MLM123) y también el id directo (MLM123456789).
export function itemIdFrom(url) {
  const s = decodeURIComponent(String(url || ""));
  const w = s.match(/(?:wid=|item_id[:=])(MLM\d{6,})/i); if (w) return w[1].toUpperCase();
  const a = s.match(/\bMLM-?(\d{6,})(?!\d)/i); if (a && !/MLMU/i.test(s.slice(Math.max(0, a.index - 1), a.index + 4))) return "MLM" + a[1];
  return null;
}
export function userProductFrom(url) { const m = String(url || "").match(/MLMU\d{6,}/i); return m ? m[0].toUpperCase() : null; }

async function api(p, token, tries = 3) {
  if (MOCK) { const v = MOCK[p]; if (v === undefined) return { status: 404, body: { message: "not found (mock)" } }; return { status: 200, body: v }; }
  for (let k = 1; k <= tries; k++) {
    const r = await fetch(API + p, { headers: { authorization: "Bearer " + token, accept: "application/json" } });
    if (r.status === 429 || r.status >= 500) { await new Promise(s => setTimeout(s, 1500 * k)); continue; }
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }
  return { status: 429, body: { message: "Mercado Libre pidió esperar (límite de consultas)." } };
}

// Para enlaces /up/MLMU... sin id de publicación: el producto de usuario lista sus publicaciones.
async function resolveUserProduct(up, token) {
  const r = await api(`/user-products/${up}/items`, token);
  const ids = r.status === 200 && (r.body.results || r.body.items || r.body);
  if (Array.isArray(ids) && ids.length) return typeof ids[0] === "string" ? ids[0] : ids[0].id;
  return null;
}

const ATTRS = "id,title,price,original_price,currency_id,available_quantity,status,shipping,permalink,thumbnail,seller_id,sold_quantity,condition";
async function readItems(ids, token) {
  const out = {};
  for (let k = 0; k < ids.length; k += 20) {
    const chunk = ids.slice(k, k + 20);
    const r = await api(`/items?ids=${chunk.join(",")}&attributes=${ATTRS}`, token);
    if (r.status !== 200 || !Array.isArray(r.body)) { for (const id of chunk) out[id] = { error: `La API respondió ${r.status}: ${r.body.message || ""}`.trim() }; continue; }
    for (const e of r.body) { const id = e.body?.id || e.id; if (id) out[id] = e.code === 200 ? e.body : { error: e.body?.message || `código ${e.code}` }; }
  }
  return out;
}

/* ---------- reglas de alerta ---------- */
const money = (v, c = "MXN") => v === null || v === undefined ? "sin dato" : new Intl.NumberFormat("es-MX", { style: "currency", currency: c, maximumFractionDigits: v % 1 ? 2 : 0 }).format(v);

function evaluate(p, mine) {
  const h = p.history.filter(x => x.price !== null);
  const cur = p.current, prev = h.length > 1 ? h[h.length - 2] : null, out = [];
  if (!cur || cur.price === null) return out;
  const name = p.nombre || cur.title;
  if (prev && prev.price !== cur.price) {
    const pct = (cur.price - prev.price) / prev.price * 100;
    if (Math.abs(pct) >= (p.cambio_minimo_pct ?? 1)) out.push({ tipo: pct < 0 ? "bajo" : "subio", texto: `${name}: ${pct < 0 ? "bajó" : "subió"} de ${money(prev.price)} a ${money(cur.price)} (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%)` });
  }
  if (prev && prev.available === false && cur.available === true) out.push({ tipo: "volvio", texto: `${name}: volvió a tener existencias` });
  if (prev && prev.available === true && cur.available === false) out.push({ tipo: "agotado", texto: `${name}: se quedó sin existencias` });
  if (p.precio_objetivo && cur.price <= p.precio_objetivo && cur.available !== false) out.push({ tipo: "objetivo", texto: `${name}: está en ${money(cur.price)}, igual o abajo de tu objetivo de ${money(p.precio_objetivo)}` });
  if (!p.propio && mine && mine.current?.price && cur.price < mine.current.price && cur.available !== false)
    out.push({ tipo: "te_gana", texto: `${name}: cuesta ${money(cur.price)}, abajo de tu precio de ${money(mine.current.price)} (${p.grupo})` });
  return out;
}

/* ---------- correo ---------- */
async function sendMail(to, subject, html, text) {
  if (DRY || !process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) { log("Correo NO enviado (prueba o faltan secretos):", to, subject); return false; }
  const nodemailer = (await import("nodemailer")).default;
  const t = nodemailer.createTransport({ service: "gmail", auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD } });
  await t.sendMail({ from: `"${process.env.REMITENTE || "Vigía de Precios"}" <${process.env.GMAIL_USER}>`, to, subject, html, text });
  return true;
}
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------- ciclo principal ---------- */
async function main() {
  const token = await getToken();
  const files = (await fs.readdir(path.join(ROOT, "clientes"))).filter(f => f.endsWith(".json") && !f.startsWith("_"));
  const base = (process.env.PAGES_URL || "").replace(/\/$/, "");
  for (const f of files) {
    const cfg = JSON.parse(await fs.readFile(path.join(ROOT, "clientes", f), "utf8"));
    if (cfg.activo === false) continue;
    const slug = cfg.slug; if (!/^[a-z0-9-]{8,}$/.test(slug || "")) { log(f, "slug inválido; usa letras, números y guiones, mínimo 8"); continue; }
    const dataPath = path.join(ROOT, "docs", "data", slug + ".json");
    let data; try { data = JSON.parse(await fs.readFile(dataPath, "utf8")); } catch { data = { productos: {} }; }
    data.cliente = cfg.nombre; data.actualizado = now; data.frecuencia = cfg.frecuencia || "diaria";

    // resolver ids
    const list = [];
    for (const p of cfg.productos || []) {
      let id = p.id || itemIdFrom(p.url);
      if (!id) { const up = userProductFrom(p.url); if (up) id = await resolveUserProduct(up, token); }
      list.push({ ...p, id: id || null, key: id || p.url });
    }
    const got = await readItems(list.filter(x => x.id).map(x => x.id), token);

    const changes = [];
    const seen = new Set();
    for (const p of list) {
      seen.add(p.key);
      const old = data.productos[p.key] || { history: [] };
      const it = got[p.id];
      const rec = { ...old, key: p.key, id: p.id, url: p.url, nombre: p.nombre || old.nombre || null, grupo: p.grupo || "", propio: !!p.propio, precio_objetivo: p.precio_objetivo ?? null, cambio_minimo_pct: p.cambio_minimo_pct ?? cfg.cambio_minimo_pct ?? 1 };
      if (!p.id) rec.error = "No pude sacar el número de publicación del enlace. Usa el enlace de la publicación (el que tiene MLM-123...).";
      else if (!it || it.error) rec.error = "No se pudo leer: " + (it?.error || "sin respuesta");
      else {
        const avail = it.status === "active" && (it.available_quantity ?? 1) > 0;
        rec.error = null;
        rec.current = { title: it.title, price: it.price ?? null, listPrice: it.original_price && it.original_price > it.price ? it.original_price : null, currency: it.currency_id || "MXN",
          freeShipping: it.shipping?.free_shipping === true ? true : it.shipping ? false : null, available: avail, status: it.status, sold: it.sold_quantity ?? null,
          thumbnail: (it.thumbnail || "").replace(/^http:/, "https:"), permalink: it.permalink || p.url, seller_id: it.seller_id ?? null, checkedAt: now };
        rec.nombre = rec.nombre || it.title;
        rec.history = [...(old.history || []), { t: now, price: rec.current.price, available: avail, freeShipping: rec.current.freeShipping }].slice(-730);
      }
      data.productos[p.key] = rec;
    }
    for (const k of Object.keys(data.productos)) if (!seen.has(k)) delete data.productos[k];

    // alertas, sin repetir: cada alerta se manda una vez por estado (precio + disponibilidad)
    const prods = Object.values(data.productos);
    for (const p of prods) {
      if (!p.current) continue;
      const mine = p.grupo ? prods.find(x => x.propio && x.grupo === p.grupo && x !== p) : null;
      const st = `${p.current.price}|${p.current.available}|${mine?.current?.price ?? ""}`;
      const evs = evaluate(p, mine).filter(e => (p.avisado || {})[e.tipo] !== st);
      for (const e of evs) { changes.push(e); p.avisado = { ...(p.avisado || {}), [e.tipo]: st }; }
    }
    data.ultimas_alertas = changes.length ? { t: now, lista: changes.map(c => c.texto) } : (data.ultimas_alertas || null);
    const errores = prods.filter(p => p.error).length;
    if (!DRY) await fs.writeFile(dataPath, JSON.stringify(data, null, 1));
    log(`${cfg.nombre}: ${prods.length} productos, ${changes.length} avisos, ${errores} errores${DRY ? " (prueba, no guardado)" : ""}`);
    changes.forEach(c => log("  •", c.texto));

    if (changes.length && cfg.correo) {
      const link = base ? `${base}/?c=${slug}` : "";
      const html = `<div style="font-family:Arial,sans-serif;max-width:560px"><h2 style="margin:0 0 8px">Cambios de precio de hoy</h2><p>Hola ${esc(cfg.nombre)}, esto cambió en las publicaciones que vigilamos:</p><ul>${changes.map(c => `<li style="margin-bottom:6px">${esc(c.texto)}</li>`).join("")}</ul>${link ? `<p><a href="${esc(link)}">Ver tu tablero completo</a></p>` : ""}<p style="color:#666;font-size:12px">Datos de la API oficial de Mercado Libre, revisados el ${new Date(now).toLocaleString("es-MX", { timeZone: "America/Mazatlan" })}.</p></div>`;
      const text = "Cambios de precio de hoy:\n" + changes.map(c => "- " + c.texto).join("\n") + (link ? "\n\nTablero: " + link : "");
      try { await sendMail(cfg.correo, `Vigía de Precios: ${changes.length} ${changes.length === 1 ? "cambio" : "cambios"} hoy`, html, text); }
      catch (e) { log("Error al mandar correo a", cfg.correo, e.message); }
    }
  }
}
main().catch(e => { console.error(e.message || e); process.exit(1); });
