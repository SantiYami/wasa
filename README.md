# Wasa 🚀

A lightweight, headless WhatsApp REST API for sending messages, media, and managing connection sessions using [`@whiskeysockets/baileys`](https://baileys.wiki/).

---

## 🚀 Requisitos e Instalación

1. **Instalar dependencias:**
   ```bash
   pnpm install
   ```

2. **Configurar variables de entorno:**
   Copia `.env.example` a `.env`:
   ```bash
   cp .env.example .env
   ```

   Variables disponibles en `.env`:
   ```ini
   PORT=3000
   API_KEY=               # Opcional: si se define, se requerirá el header x-api-key
   LOG_LEVEL=info
   STORE=file             # file | postgres (ver "Modos de almacenamiento")
   SESSION_DIR=./sessions # STORE=file: directorio donde se guardan las credenciales
   DATABASE_URL=          # STORE=postgres: cadena de conexión (Supabase, Neon, etc.)
   ```
   La lista completa con descripciones está en [.env.example](.env.example).

3. **Iniciar el servidor:**
   - Modo desarrollo (con autoreload):
     ```bash
     pnpm dev
     ```
   - Modo producción:
     ```bash
     pnpm start
     ```

---

## 🗄️ Modos de Almacenamiento

| | `STORE=file` (por defecto) | `STORE=postgres` |
|---|---|---|
| Sesión de WhatsApp | Archivos en `SESSION_DIR` | Tabla `wa_auth` |
| Envío de mensajes | Directo: la API responde con el `messageId` | Cola persistente: la API responde `202` con un `id` |
| Si el proceso se reinicia | Envíos en curso se pierden | Los pendientes se envían al reconectar |
| Ideal para | Local, VPS con disco persistente | Plataformas con disco efímero (Render, Koyeb, etc.) |

Con `STORE=postgres`:
- Las tablas (`wa_auth`, `wa_outbox`) se crean solas al arrancar, con RLS activado para que la API pública de Supabase no pueda leerlas.
- La cola envía un mensaje a la vez, con una pausa de `QUEUE_SEND_DELAY_MS` entre envíos, y solo mientras WhatsApp está conectado.
- Si un envío falla, se reintenta con espera creciente (10s, 20s, 40s…). Tras `QUEUE_MAX_ATTEMPTS` intentos queda como `failed`.
- Si WhatsApp se desconecta durante un envío, el mensaje vuelve a la cola sin gastar intento.
- El `base64` de los archivos se borra de la DB tras enviarlos.
- Un *advisory lock* de Postgres garantiza que solo una instancia use la sesión a la vez. En un deploy sin downtime, la instancia nueva espera a que la anterior termine.
- La garantía es *al menos una vez*: si el proceso muere justo en medio de un envío, ese mensaje se reintenta y en el peor caso podría llegar duplicado.

---

## 📱 Métodos de Vinculación

Puedes vincular tu WhatsApp de dos maneras:
1. **Escaneando el Código QR**: Se muestra directamente en la terminal al arrancar o puedes consultarlo vía API en `GET /api/session/qr`.
2. **Con Código de Emparejamiento (Pairing Code)**: Sin usar la cámara, solicitando un código de 8 dígitos vía `POST /api/session/pair`.

---

## 📡 Endpoints de la API

### 1. Healthcheck
- **`GET /health`**
  - Retorna estado del servidor y estado de la conexión de WhatsApp.

---

### 2. Configuración y Sesión (`/api/session`)

#### **`GET /api/session/status`**
Consulta el estado de la sesión (`DISCONNECTED`, `CONNECTING`, `QR_READY`, `CONNECTED`).
```json
{
  "status": "QR_READY",
  "connected": false,
  "user": null,
  "qrAvailable": true
}
```

#### **`GET /api/session/qr`**
Obtiene el código QR en texto plano y en formato imagen Base64 (Data URL) para incrustar en un `<img>` o visor.
```json
{
  "status": "QR_READY",
  "qrRaw": "2@...",
  "qrImage": "data:image/png;base64,iVBORw0KGgoAAAANSU..."
}
```

#### **`GET /api/session/groups`**
Lista todos los grupos en los que participa la cuenta conectada, incluyendo sus IDs (`...`@g.us), nombres y número de participantes.
```json
[
  {
    "id": "120363023456789012@g.us",
    "subject": "Equipo de Desarrollo",
    "participantsCount": 15
  }
]
```

#### **`POST /api/session/pair`**
Genera un código de 8 dígitos para vincular con el número de teléfono desde WhatsApp > Dispositivos vinculados > Vincular con el número de teléfono.
```json
// Body:
{
  "phoneNumber": "573001234567"
}
```

#### **`POST /api/session/restart`**
Fuerza el reinicio de la conexión del socket de WhatsApp.

#### **`POST /api/session/logout`**
Cierra la sesión y elimina las credenciales locales de `./sessions` para iniciar una nueva cuenta limpia.

---

### 3. Envío de Mensajes (`/api/messages`)

> [!NOTE]
> El campo `to` acepta el número con código de país (ej. `573001234567`), con signos (ej. `+57 300 123 4567`) o en formato JID (`573001234567@s.whatsapp.net` o grupos `123456@g.us`). Se normaliza automáticamente.

#### **`POST /api/messages/send-text`**
Envía un mensaje de texto simple (con soporte para menciones/etiquetas en grupos).
```json
// Body básico:
{
  "to": "573001234567",
  "message": "¡Hola! Mensaje enviado desde Wasa."
}

// Enviar a un grupo con mención (Auto-detecta @número o usando el array 'mentions'):
{
  "to": "120363023456789012@g.us",
  "message": "Hola @573001234567, ¡bienvenido al grupo!",
  "mentions": ["573001234567"] // Opcional si ya está en el texto como @573001234567
}
```
**Respuesta:**
```json
{
  "success": true,
  "to": "120363023456789012@g.us",
  "messageId": "3EB0ABC12345",
  "timestamp": 1724430000,
  "mentions": [
    "573001234567@s.whatsapp.net"
  ]
}
```

#### **`POST /api/messages/send-media`**
Envía imágenes, audios/notas de voz, videos o documentos por URL o Base64.
```json
// Enviar Imagen por URL:
{
  "to": "573001234567",
  "type": "image",
  "url": "https://images.unsplash.com/photo-1579202673506-ca3ce28943ef",
  "caption": "Foto de prueba"
}

// Enviar Documento PDF:
{
  "to": "573001234567",
  "type": "document",
  "url": "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
  "fileName": "factura.pdf",
  "mimetype": "application/pdf"
}

// Enviar Nota de voz (PTT):
{
  "to": "573001234567",
  "type": "audio",
  "url": "https://ejemplo.com/audio.mp3",
  "ptt": true
}
```

#### **`POST /api/messages/send-bulk`**
Envía el mismo mensaje a una lista de destinatarios con un delay entre envíos (en milisegundos) para proteger el número contra bloqueos.
```json
// Body:
{
  "recipients": [
    "573001112233",
    "573004445566"
  ],
  "message": "Aviso importante a la comunidad.",
  "delayMs": 2000
}
```
> Con `STORE=postgres`, `delayMs` se ignora y se usa `QUEUE_SEND_DELAY_MS`.

---

### 4. Cola de Envíos (solo `STORE=postgres`)

Con la cola activa, `send-text`, `send-media` y `send-bulk` no esperan a WhatsApp: guardan el mensaje y responden `202 Accepted`.
```json
{
  "queued": true,
  "duplicate": false,
  "id": "42",
  "status": "pending",
  "kind": "text",
  "to": "573001234567@s.whatsapp.net",
  "attempts": 0
}
```

**Idempotencia (recomendado):** envía el header `Idempotency-Key: <id-único>` (o el campo `idempotencyKey` en el body).
- Si repites la petición con la misma llave, por ejemplo por un timeout de tu lado, no se duplica el mensaje: la API responde `200` con `"duplicate": true` y el mensaje original.
- En `send-bulk`, la llave se combina con cada destinatario.

#### **`GET /api/messages/:id`**
Estado de un mensaje: `pending` → `sending` → `sent` | `failed`.
```json
{
  "id": "42",
  "status": "sent",
  "messageId": "3EB0ABC12345",
  "attempts": 1,
  "sentAt": "2026-12-07T21:26:21.898Z"
}
```

#### **`GET /api/messages/queue/stats`**
Conteo de mensajes por estado.
```json
{ "pending": 0, "sending": 0, "sent": 120, "failed": 1 }
```

---

## 🔒 Autenticación Opcional con API Key

Si configuras `API_KEY=mi_super_secreto` en `.env`, debes enviar la cabecera en todas las peticiones a `/api/*`:
```http
x-api-key: mi_super_secreto
```
O bien:
```http
Authorization: Bearer mi_super_secreto
```

---

## ☁️ Despliegue gratuito: Render + Supabase

Arquitectura: **Render** (proceso Node 24/7) + **Supabase** (sesión y cola en Postgres) + **cron-job.org** (ping para que Render no duerma el servicio). Ninguno pide tarjeta de crédito en su plan gratuito.

### 1. Supabase
1. Crea un proyecto en [supabase.com](https://supabase.com). Elige una región cercana a la de Render, por ejemplo *West US (Oregon)* si Render está en `oregon`.
2. Ve a **Connect** y copia la cadena del **Session pooler** (puerto `5432`). Tiene esta forma:
   `postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`
   - No uses la *Direct connection*: es solo IPv6 y Render no la alcanza.
   - No uses el *Transaction pooler* (`6543`): rompe el lock de sesión.
3. No hace falta crear tablas: Wasa las crea al arrancar.

### 2. Render
1. Sube el repo a GitHub.
2. En Render, ve a **New → Blueprint** y selecciona el repo. Render lee [render.yaml](render.yaml).
3. Pega la `DATABASE_URL` cuando te la pida. La `API_KEY` se genera sola; la encuentras en *Environment*.
4. Cuando termine el deploy, vincula tu WhatsApp. Lo más simple es con código de emparejamiento:
   ```bash
   curl -X POST https://<tu-app>.onrender.com/api/session/pair \
     -H "x-api-key: <API_KEY>" -H "Content-Type: application/json" \
     -d '{"phoneNumber": "573001234567"}'
   ```

### 3. Mantenerlo despierto
El plan free de Render apaga el servicio tras unos 15 min sin tráfico entrante. En [cron-job.org](https://cron-job.org) crea un job que haga `GET https://<tu-app>.onrender.com/health` **cada 10 minutos**.

### Capacidad estimada (100 mensajes/día, 20% multimedia)

| Recurso | Consumo/mes | Límite free | Uso |
|---|---|---|---|
| Render: horas de instancia | 744 h | 750 h | 99% |
| Render: ancho de banda | ~0.6 GB | 100 GB | <1% |
| Supabase: tamaño DB | ~5 MB | 500 MB | 1% |
| Supabase: egress | ~0.04 GB | 5 GB | <1% |

Notas:
- Las 750 h de Render son **por workspace**: solo alcanzan para **un** servicio free encendido todo el mes.
- Multimedia: prefiere `url` antes que `base64`. El base64 se guarda en la DB mientras el mensaje está pendiente; se borra al enviarlo.
- Verifica los límites actuales en las páginas de precios de cada proveedor, porque cambian con el tiempo.
