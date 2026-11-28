// Cambia el código de autorización de Mercado Libre (TG-...) por un refresh_token y lo guarda cifrado
// en data-privada/token.enc. Lo corre el flujo "Conectar Mercado Libre" de GitHub Actions.
import fs from "node:fs/promises";
import crypto from "node:crypto";
const { ML_CLIENT_ID: id, ML_CLIENT_SECRET: secret, REDIRECT_URI: redirect, CODIGO: code, TOKEN_KEY } = process.env;
if (!id || !secret || !redirect || !code || !TOKEN_KEY) { console.error("Faltan ML_CLIENT_ID, ML_CLIENT_SECRET, TOKEN_KEY o el código."); process.exit(1); }
const r = await fetch("https://api.mercadolibre.com/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
  body: new URLSearchParams({ grant_type: "authorization_code", client_id: id, client_secret: secret, code: code.trim(), redirect_uri: redirect }) });
const j = await r.json();
if (!j.refresh_token) { console.error("Mercado Libre no aceptó el código (dura 10 minutos y sirve una vez):", j.message || j.error || r.status); process.exit(1); }
const key = crypto.createHash("sha256").update(TOKEN_KEY).digest(), iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key, iv);
const data = Buffer.concat([c.update(j.refresh_token, "utf8"), c.final()]);
await fs.mkdir("data-privada", { recursive: true });
await fs.writeFile("data-privada/token.enc", Buffer.concat([iv, c.getAuthTag(), data]).toString("base64"));
console.log("Mercado Libre conectado. El token quedó guardado cifrado.");
