import pg from 'pg';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';

let pool = null;

/**
 * Retorna el pool de conexiones a Postgres (se crea en el primer uso).
 */
export function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: config.database.url,
      // Supabase exige TLS; su certificado no está en el store por defecto de Node
      ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
      max: config.database.poolMax,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      keepAlive: true,
    });

    // Un cliente inactivo puede caerse (reinicio del pooler, red). Sin este listener el proceso se cae.
    pool.on('error', (err) => {
      logger.error({ err }, 'Error en cliente inactivo del pool de Postgres');
    });
  }
  return pool;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wa_auth (
  session_id  TEXT        NOT NULL,
  key         TEXT        NOT NULL,
  value       TEXT        NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (session_id, key)
);

CREATE TABLE IF NOT EXISTS wa_outbox (
  id               BIGSERIAL   PRIMARY KEY,
  session_id       TEXT        NOT NULL,
  idempotency_key  TEXT,
  kind             TEXT        NOT NULL CHECK (kind IN ('text', 'media')),
  recipient        TEXT        NOT NULL,
  payload          JSONB       NOT NULL,
  status           TEXT        NOT NULL DEFAULT 'pending'
                               CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts         INT         NOT NULL DEFAULT 0,
  last_error       TEXT,
  message_id       TEXT,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at        TIMESTAMPTZ,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS wa_outbox_idempotency_idx
  ON wa_outbox (session_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS wa_outbox_pending_idx
  ON wa_outbox (session_id, next_attempt_at) WHERE status = 'pending';

-- Las tablas solo las usa el backend con conexión directa. Con RLS activo y sin políticas,
-- la API pública de Supabase (anon/authenticated) no puede leerlas ni escribirlas.
ALTER TABLE wa_auth   ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_outbox ENABLE ROW LEVEL SECURITY;
`;

/**
 * Crea las tablas si no existen. Es idempotente, se ejecuta en cada arranque.
 */
export async function migrate() {
  await getPool().query(SCHEMA);
  logger.info('Esquema de base de datos verificado (wa_auth, wa_outbox)');
}

let lockClient = null;

/**
 * Toma un advisory lock exclusivo por sesión, en una conexión dedicada que se mantiene abierta.
 * Evita que dos instancias (p. ej. durante un deploy sin downtime) usen la misma sesión de
 * WhatsApp a la vez: la nueva espera a que la anterior termine y libere el lock.
 * Requiere una conexión en modo sesión (en Supabase: pooler puerto 5432, no el 6543).
 */
export async function acquireSessionLock(sessionId) {
  lockClient = new pg.Client({
    connectionString: config.database.url,
    ssl: config.database.ssl ? { rejectUnauthorized: false } : false,
    keepAlive: true,
  });

  // Si se pierde esta conexión se pierde el lock: es más seguro reiniciar el proceso.
  lockClient.on('error', (err) => {
    logger.fatal({ err }, 'Se perdió la conexión que mantiene el lock de sesión. Reiniciando proceso.');
    process.exit(1);
  });

  await lockClient.connect();
  const lockArgs = ['wasa-session', sessionId];

  const { rows } = await lockClient.query(
    'SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS ok',
    lockArgs,
  );
  if (!rows[0].ok) {
    logger.warn('Otra instancia está usando esta sesión. Esperando a que la libere...');
    await lockClient.query('SELECT pg_advisory_lock(hashtext($1), hashtext($2))', lockArgs);
  }
  logger.info('Lock de sesión adquirido');
}

export async function releaseSessionLock() {
  if (lockClient) {
    const client = lockClient;
    lockClient = null;
    client.removeAllListeners('error');
    client.on('error', () => {});
    await client.end().catch(() => {});
  }
}

export async function closePool() {
  if (pool) {
    const current = pool;
    pool = null;
    await current.end();
  }
}
