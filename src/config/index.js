import 'dotenv/config';
import path from 'path';

const toInt = (value, fallback) => {
  const parsed = parseInt(value ?? '', 10);
  return Number.isNaN(parsed) ? fallback : parsed;
};

const store = (process.env.STORE || 'file').toLowerCase();
if (!['file', 'postgres'].includes(store)) {
  throw new Error(`STORE inválido: "${store}". Valores permitidos: file, postgres`);
}
if (store === 'postgres' && !process.env.DATABASE_URL) {
  throw new Error('STORE=postgres requiere la variable DATABASE_URL.');
}

export const config = {
  port: toInt(process.env.PORT, 3000),
  apiKey: process.env.API_KEY || null,
  sessionDir: path.resolve(process.cwd(), process.env.SESSION_DIR || './sessions'),
  logLevel: process.env.LOG_LEVEL || 'info',

  // Almacenamiento: 'file' (sesión en disco, envío directo) | 'postgres' (sesión en DB + cola de envíos)
  store,
  database: {
    url: process.env.DATABASE_URL || null,
    ssl: process.env.DATABASE_SSL !== 'false',
    poolMax: toInt(process.env.DATABASE_POOL_MAX, 3),
  },
  sessionId: process.env.SESSION_ID || 'default',

  // Cola de envíos (solo con STORE=postgres)
  queue: {
    sendDelayMs: toInt(process.env.QUEUE_SEND_DELAY_MS, 1500),
    maxAttempts: toInt(process.env.QUEUE_MAX_ATTEMPTS, 5),
    pollIntervalMs: toInt(process.env.QUEUE_POLL_INTERVAL_MS, 30000),
  },
};

export const useQueue = config.store === 'postgres';
