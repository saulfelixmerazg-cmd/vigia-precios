# Vigía de Precios

Este servicio vigila publicaciones de Mercado Libre para tus clientes. El cliente no necesita Claude ni hacer nada a mano.

## Cómo funciona

1. **Revisión diaria.** Todos los días a las 7:00 AM (hora de Culiacán), GitHub Actions corre `scripts/revisar.mjs` gratis.
2. **Fuente de los precios.** El script consulta la **API oficial de Mercado Libre**: precio, precio tachado, existencias, envío gratis y vendidos.
3. **Historial.** Cada cliente tiene su historial en `docs/data/<slug>.json`.
4. **Avisos por correo.** Si algo cambió, el cliente recibe un correo. Cada aviso se manda una sola vez:
   - bajó o subió de precio;
   - se agotó o volvió a tener existencias;
   - llegó a su precio objetivo;
   - un competidor quedó más barato que él.
5. **Tablero del cliente.** El cliente ve su tablero en `https://<tu-usuario>.github.io/vigia-precios/?c=<slug>`.

## Qué no hace

- **No se mete a las páginas de Mercado Libre.** No usa scraping, no inicia sesión por nadie y no se salta bloqueos. Todo sale de la API oficial.
- **No inventa datos.** Si la API no da un dato, aparece como "sin dato".
- **Precio tachado:** se muestra como "precio anterior que muestra Mercado Libre". Las bajadas se calculan con el historial propio.
- **Solo Mercado Libre por ahora.** Otras tiendas necesitarían su propia API.

## Configuración (una sola vez)

### 1. App de Mercado Libre
1. Entra a https://developers.mercadolibre.com.mx/devcenter y crea una aplicación.
2. Llena los campos:
   - **URI de redirect:** `https://<tu-usuario>.github.io/vigia-precios/`
   - **Permisos:** lectura.
3. Copia el **Client ID** y el **Client Secret**.
4. Sigue con los pasos 2, 3 y 4. La conexión con tu cuenta de Mercado Libre se hace al final, en el paso 5.

### 2. Contraseña de aplicación de Gmail
1. Usa una cuenta secundaria que tenga la verificación en 2 pasos activa.
2. Ve a https://myaccount.google.com/apppasswords y crea una contraseña llamada "Vigia".

### 3. Secretos en GitHub
En el repo, ve a **Settings → Secrets and variables → Actions → New repository secret** y agrega:

| Nombre | Valor |
|---|---|
| `ML_CLIENT_ID` | Client ID de la app de ML |
| `ML_CLIENT_SECRET` | Client Secret de la app de ML |
| `TOKEN_KEY` | cualquier frase larga inventada (cifra el token que se va renovando) |
| `GMAIL_USER` | correo que manda los avisos |
| `GMAIL_APP_PASSWORD` | contraseña de aplicación del paso 2 |

### 4. GitHub Pages
Ve a **Settings → Pages**, elige **Branch: main** y **carpeta: /docs**, y guarda.

### 5. Conectar Mercado Libre
1. Abre en el navegador esta dirección, cambiando CLIENT_ID por el tuyo:
   `https://auth.mercadolibre.com.mx/authorization?response_type=code&client_id=CLIENT_ID&redirect_uri=https://<tu-usuario>.github.io/vigia-precios/`
2. Autoriza la app. Mercado Libre te regresa al tablero, que te muestra un código `TG-...`.
3. En GitHub, ve a **Actions → Conectar Mercado Libre → Run workflow**, pega el código y córrelo. Tienes unos 10 minutos.
4. Listo: el robot renueva el permiso solo en cada revisión. Si algún día falla con "no renovó el token", repite este paso.

## Dar de alta un cliente

1. Copia `clientes/_plantilla.json` y ponle otro nombre, por ejemplo `clientes/tienda-maria.json`.
2. Llena estos campos:
   - `nombre` y `correo` del cliente;
   - `slug`: letras, números y guiones, mínimo 8 caracteres. Hazlo difícil de adivinar, porque es la "llave" de su tablero.
   - `productos`: el enlace de cada publicación.
     - `"propio": true` marca la publicación del cliente.
     - `grupo` junta su publicación con las de sus competidores.
     - `precio_objetivo` es opcional.
3. Para correr la revisión al momento, ve a **Actions → Revisar precios → Run workflow**.
4. Mándale al cliente su enlace: `https://<tu-usuario>.github.io/vigia-precios/?c=<slug>`

**Enlaces que funcionan mejor:** los de publicación con `MLM-123...`. Si es un enlace `/up/MLMU...`, abre la publicación y copia el enlace que trae `wid=MLM...`.
