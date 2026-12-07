import { Router } from 'express';
import { baileysService } from '../services/baileys.service.js';
import { queueService } from '../services/queue.service.js';
import { useQueue } from '../config/index.js';
import { formatToJid } from '../utils/jid.js';
import { logger } from '../utils/logger.js';

export const messageRouter = Router();

const VALID_MEDIA_TYPES = ['image', 'video', 'audio', 'document'];

/**
 * Llave de idempotencia opcional: header "Idempotency-Key" o campo "idempotencyKey" del body.
 * Si se repite, la API devuelve el mensaje ya encolado en vez de duplicarlo.
 */
const getIdempotencyKey = (req) => {
  const key = req.get('Idempotency-Key') || req.body?.idempotencyKey;
  return typeof key === 'string' && key.trim() ? key.trim().slice(0, 200) : null;
};

/**
 * Valida y normaliza el destinatario. Lanza un error con status 400 si es inválido.
 */
const normalizeRecipient = (to) => {
  try {
    return formatToJid(to);
  } catch (err) {
    err.status = 400;
    throw err;
  }
};

const sendQueued = (res, { job, duplicate }) => {
  res.status(duplicate ? 200 : 202).json({ queued: true, duplicate, ...job });
};

const handleError = (res, error, context) => {
  if (error.status === 400) {
    return res.status(400).json({ error: error.message });
  }
  logger.error({ err: error }, context);
  res.status(500).json({ error: error.message });
};

/**
 * POST /api/messages/send-text
 * Enviar mensaje de texto simple
 * Body: {
 *   "to": "573001234567" o "120363023456789012@g.us",
 *   "message": "Hola @573001234567",
 *   "mentions": ["573001234567"], // Opcional: auto-detecta @numeros del texto si no se pasa
 *   "idempotencyKey": "pedido-123" // Opcional (solo con cola)
 * }
 */
messageRouter.post('/send-text', async (req, res) => {
  const { to, message, mentions } = req.body;

  if (!to || !message || typeof message !== 'string') {
    return res.status(400).json({
      error: 'Los campos "to" y "message" (texto) son obligatorios.',
    });
  }

  try {
    if (useQueue) {
      const queued = await queueService.enqueue({
        kind: 'text',
        to: normalizeRecipient(to),
        payload: { message, mentions },
        idempotencyKey: getIdempotencyKey(req),
      });
      queueService.kick();
      return sendQueued(res, queued);
    }

    const result = await baileysService.sendTextMessage(to, message, { mentions });
    res.json(result);
  } catch (error) {
    handleError(res, error, 'Error enviando mensaje de texto');
  }
});

/**
 * POST /api/messages/send-media
 * Enviar multimedia (imagen, documento, video o audio)
 * Body: {
 *   "to": "573001234567",
 *   "type": "image" | "document" | "video" | "audio",
 *   "url": "https://ejemplo.com/archivo.jpg", // o "base64": "..."
 *   "caption": "Opcional leyenda con @573001234567",
 *   "fileName": "documento.pdf",
 *   "mentions": ["573001234567"] // Opcional
 * }
 */
messageRouter.post('/send-media', async (req, res) => {
  const { to, type, url, base64, caption, fileName, mimetype, ptt, mentions } = req.body;

  if (!to || !type || (!url && !base64)) {
    return res.status(400).json({
      error: 'Los campos "to", "type" y ("url" o "base64") son obligatorios.',
    });
  }

  if (!VALID_MEDIA_TYPES.includes(type)) {
    return res.status(400).json({
      error: `Tipo de multimedia no soportado: "${type}". Tipos válidos: ${VALID_MEDIA_TYPES.join(', ')}`,
    });
  }

  const media = { type, url, base64, caption, fileName, mimetype, ptt, mentions };

  try {
    if (useQueue) {
      const queued = await queueService.enqueue({
        kind: 'media',
        to: normalizeRecipient(to),
        payload: media,
        idempotencyKey: getIdempotencyKey(req),
      });
      queueService.kick();
      return sendQueued(res, queued);
    }

    const result = await baileysService.sendMediaMessage(to, media);
    res.json(result);
  } catch (error) {
    handleError(res, error, 'Error enviando archivo multimedia');
  }
});

/**
 * POST /api/messages/send-bulk
 * Enviar el mismo mensaje a múltiples destinatarios con delay para evitar bloqueos
 * Body: {
 *   "recipients": ["573001234567", "573009876543"],
 *   "message": "Hola a todos",
 *   "delayMs": 1500, // Sin cola. Con cola se usa QUEUE_SEND_DELAY_MS
 *   "mentions": ["573001234567"] // Opcional
 * }
 */
messageRouter.post('/send-bulk', async (req, res) => {
  const { recipients, message, delayMs = 1500, mentions } = req.body;

  if (!Array.isArray(recipients) || recipients.length === 0 || !message || typeof message !== 'string') {
    return res.status(400).json({
      error: 'El campo "recipients" debe ser un array con al menos un destinatario y "message" es obligatorio.',
    });
  }

  if (useQueue) {
    try {
      const baseKey = getIdempotencyKey(req);
      const invalid = [];
      const items = [];

      for (const to of recipients) {
        try {
          const jid = normalizeRecipient(to);
          items.push({
            kind: 'text',
            to: jid,
            payload: { message, mentions },
            idempotencyKey: baseKey ? `${baseKey}:${jid}` : null,
          });
        } catch (err) {
          invalid.push({ to, success: false, error: err.message });
        }
      }

      const queued = items.length > 0 ? await queueService.enqueueMany(items) : [];
      queueService.kick();

      return res.status(202).json({
        total: recipients.length,
        queued: queued.length,
        failed: invalid.length,
        results: [
          ...queued.map(({ job, duplicate }) => ({ queued: true, duplicate, ...job })),
          ...invalid,
        ],
      });
    } catch (error) {
      return handleError(res, error, 'Error encolando envío masivo');
    }
  }

  const results = [];

  for (const [index, to] of recipients.entries()) {
    try {
      const sent = await baileysService.sendTextMessage(to, message, { mentions });
      results.push({ to, success: true, messageId: sent.messageId, mentions: sent.mentions });
    } catch (err) {
      results.push({ to, success: false, error: err.message });
    }

    if (delayMs > 0 && index < recipients.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  res.json({
    total: recipients.length,
    successful: results.filter((r) => r.success).length,
    failed: results.filter((r) => !r.success).length,
    results,
  });
});

/**
 * GET /api/messages/queue/stats
 * Conteo de mensajes por estado (solo con cola)
 */
messageRouter.get('/queue/stats', async (req, res) => {
  if (!useQueue) {
    return res.status(404).json({ error: 'La cola de envíos solo está disponible con STORE=postgres.' });
  }
  try {
    res.json(await queueService.getStats());
  } catch (error) {
    handleError(res, error, 'Error consultando estadísticas de la cola');
  }
});

/**
 * GET /api/messages/:id
 * Estado de un mensaje encolado: pending | sending | sent | failed (solo con cola)
 */
messageRouter.get('/:id', async (req, res) => {
  if (!useQueue) {
    return res.status(404).json({ error: 'La cola de envíos solo está disponible con STORE=postgres.' });
  }
  try {
    const job = await queueService.getById(req.params.id);
    if (!job) {
      return res.status(404).json({ error: `Mensaje no encontrado: ${req.params.id}` });
    }
    res.json(job);
  } catch (error) {
    handleError(res, error, 'Error consultando mensaje');
  }
});
