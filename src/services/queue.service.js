import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { getPool } from '../db/index.js';
import { baileysService, ConnectionStatus } from './baileys.service.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Backoff exponencial: 10s, 20s, 40s, 80s... con tope de 15 min
const backoffSeconds = (attempts) => Math.min(10 * 2 ** (attempts - 1), 900);

const toApi = (row) => ({
  id: row.id,
  status: row.status,
  kind: row.kind,
  to: row.recipient,
  attempts: row.attempts,
  messageId: row.message_id ?? undefined,
  lastError: row.last_error ?? undefined,
  createdAt: row.created_at,
  sentAt: row.sent_at ?? undefined,
  nextAttemptAt: row.status === 'pending' ? row.next_attempt_at : undefined,
});

/**
 * Cola persistente de envíos (patrón outbox) sobre la tabla wa_outbox.
 *
 * - La API inserta el mensaje y responde de inmediato (202).
 * - El worker envía uno a uno, con pausa entre envíos, solo mientras WhatsApp está conectado.
 * - Si el proceso se reinicia, los pendientes siguen en la DB y se envían al reconectar.
 * - Garantía "al menos una vez": si el proceso muere justo durante un envío, ese mensaje
 *   se reintenta al arrancar y en el peor caso podría llegar duplicado.
 */
class QueueService {
  constructor() {
    this.running = false;
    this.wakeRequested = false;
    this.stopped = true;
    this.pollTimer = null;
    this.onConnected = () => this.kick();
  }

  get pool() {
    return getPool();
  }

  /**
   * Arranca el worker. Debe llamarse con el lock de sesión ya tomado (no hay otra instancia viva).
   */
  async start() {
    // Mensajes que quedaron "enviándose" cuando murió el proceso anterior: se reintentan.
    const { rowCount } = await this.pool.query(
      `UPDATE wa_outbox SET status = 'pending', locked_at = NULL, updated_at = now()
       WHERE session_id = $1 AND status = 'sending'`,
      [config.sessionId],
    );
    if (rowCount > 0) {
      logger.warn(`${rowCount} mensaje(s) interrumpidos en el reinicio anterior se reintentarán`);
    }

    this.stopped = false;
    baileysService.on('connected', this.onConnected);
    this.pollTimer = setInterval(() => this.kick(), config.queue.pollIntervalMs);
    this.pollTimer.unref();
    logger.info('Worker de cola de envíos iniciado');
    this.kick();
  }

  stop() {
    this.stopped = true;
    baileysService.off('connected', this.onConnected);
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Encola un mensaje. Si llega una idempotencyKey repetida, retorna el registro existente.
   *
   * @returns {Promise<{ job: object, duplicate: boolean }>}
   */
  async enqueue({ kind, to, payload, idempotencyKey = null }, client = this.pool) {
    const { rows } = await client.query(
      `INSERT INTO wa_outbox (session_id, idempotency_key, kind, recipient, payload)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [config.sessionId, idempotencyKey, kind, to, payload],
    );

    if (rows.length > 0) {
      return { job: toApi(rows[0]), duplicate: false };
    }

    const existing = await client.query(
      'SELECT * FROM wa_outbox WHERE session_id = $1 AND idempotency_key = $2',
      [config.sessionId, idempotencyKey],
    );
    return { job: toApi(existing.rows[0]), duplicate: true };
  }

  /**
   * Encola varios mensajes en una sola transacción (todo o nada).
   */
  async enqueueMany(items) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const results = [];
      for (const item of items) {
        results.push(await this.enqueue(item, client));
      }
      await client.query('COMMIT');
      return results;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async getById(id) {
    if (!/^\d+$/.test(String(id))) return null;
    const { rows } = await this.pool.query(
      'SELECT * FROM wa_outbox WHERE session_id = $1 AND id = $2',
      [config.sessionId, id],
    );
    return rows[0] ? toApi(rows[0]) : null;
  }

  async getStats() {
    const { rows } = await this.pool.query(
      'SELECT status, count(*)::int AS total FROM wa_outbox WHERE session_id = $1 GROUP BY status',
      [config.sessionId],
    );
    const stats = { pending: 0, sending: 0, sent: 0, failed: 0 };
    for (const r of rows) stats[r.status] = r.total;
    return stats;
  }

  /**
   * Despierta al worker. Si ya está procesando, se asegura de que haga otra pasada al terminar.
   */
  kick() {
    if (this.stopped) return;
    if (this.running) {
      this.wakeRequested = true;
      return;
    }
    void this._drain();
  }

  _isConnected() {
    return baileysService.status === ConnectionStatus.CONNECTED;
  }

  async _drain() {
    this.running = true;
    try {
      while (!this.stopped && this._isConnected()) {
        const job = await this._claimNext();
        if (!job) break;

        await this._process(job);
        await sleep(config.queue.sendDelayMs);
      }
    } catch (err) {
      logger.error({ err }, 'Error en el worker de la cola de envíos');
    } finally {
      this.running = false;
      if (this.wakeRequested) {
        this.wakeRequested = false;
        this.kick();
      }
    }
  }

  async _claimNext() {
    const { rows } = await this.pool.query(
      `UPDATE wa_outbox SET status = 'sending', attempts = attempts + 1,
              locked_at = now(), updated_at = now()
       WHERE id = (
         SELECT id FROM wa_outbox
         WHERE session_id = $1 AND status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT 1
       )
       RETURNING *`,
      [config.sessionId],
    );
    return rows[0] ?? null;
  }

  async _send(job) {
    const { payload } = job;
    if (job.kind === 'text') {
      return baileysService.sendTextMessage(job.recipient, payload.message, { mentions: payload.mentions });
    }
    return baileysService.sendMediaMessage(job.recipient, payload);
  }

  async _process(job) {
    try {
      const result = await this._send(job);
      // Se descarta el base64 tras enviar para que la DB no crezca con archivos
      await this.pool.query(
        `UPDATE wa_outbox SET status = 'sent', message_id = $2, sent_at = now(), locked_at = NULL,
                last_error = NULL, payload = payload - 'base64', updated_at = now()
         WHERE id = $1`,
        [job.id, result.messageId],
      );
      logger.info(`Mensaje de la cola #${job.id} enviado a ${job.recipient}`);
    } catch (err) {
      const message = err?.message || String(err);

      // Si se cayó la conexión, no es culpa del mensaje: vuelve a la cola sin gastar intento.
      if (!this._isConnected()) {
        await this.pool.query(
          `UPDATE wa_outbox SET status = 'pending', attempts = attempts - 1, locked_at = NULL,
                  last_error = $2, updated_at = now()
           WHERE id = $1`,
          [job.id, message],
        );
        logger.warn(`Mensaje #${job.id} devuelto a la cola: WhatsApp se desconectó durante el envío`);
        return;
      }

      if (job.attempts >= config.queue.maxAttempts) {
        await this.pool.query(
          `UPDATE wa_outbox SET status = 'failed', locked_at = NULL, last_error = $2,
                  payload = payload - 'base64', updated_at = now()
           WHERE id = $1`,
          [job.id, message],
        );
        logger.error(`Mensaje #${job.id} falló definitivamente tras ${job.attempts} intentos: ${message}`);
        return;
      }

      const delay = backoffSeconds(job.attempts);
      await this.pool.query(
        `UPDATE wa_outbox SET status = 'pending', locked_at = NULL, last_error = $2,
                next_attempt_at = now() + make_interval(secs => $3), updated_at = now()
         WHERE id = $1`,
        [job.id, message, delay],
      );
      logger.warn(`Mensaje #${job.id} falló (intento ${job.attempts}), reintento en ${delay}s: ${message}`);
    }
  }
}

export const queueService = new QueueService();
