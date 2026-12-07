import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';

const CREDS_KEY = 'creds';

const serialize = (value) => JSON.stringify(value, BufferJSON.replacer);
const deserialize = (text) => JSON.parse(text, BufferJSON.reviver);

/**
 * Auth state de Baileys persistido en Postgres (tabla wa_auth).
 * Equivalente a useMultiFileAuthState, pero cada archivo es una fila (session_id, key).
 * Las escrituras de llaves se agrupan en una sola transacción por llamada.
 *
 * @param {import('pg').Pool} pool
 * @param {string} sessionId - Permite varias sesiones en la misma tabla
 */
export async function usePostgresAuthState(pool, sessionId) {
  const readKeys = async (keys) => {
    const { rows } = await pool.query(
      'SELECT key, value FROM wa_auth WHERE session_id = $1 AND key = ANY($2::text[])',
      [sessionId, keys],
    );
    return new Map(rows.map((r) => [r.key, deserialize(r.value)]));
  };

  const upsert = async (client, keys, values) => {
    if (keys.length === 0) return;
    await client.query(
      `INSERT INTO wa_auth (session_id, key, value, updated_at)
       SELECT $1, k, v, now() FROM unnest($2::text[], $3::text[]) AS t(k, v)
       ON CONFLICT (session_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [sessionId, keys, values],
    );
  };

  const stored = await readKeys([CREDS_KEY]);
  const creds = stored.get(CREDS_KEY) || initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const found = await readKeys(ids.map((id) => `${type}-${id}`));
          const data = {};
          for (const id of ids) {
            let value = found.get(`${type}-${id}`) ?? null;
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          const upsertKeys = [];
          const upsertValues = [];
          const deleteKeys = [];

          for (const category in data) {
            for (const id in data[category]) {
              const value = data[category][id];
              const key = `${category}-${id}`;
              if (value) {
                upsertKeys.push(key);
                upsertValues.push(serialize(value));
              } else {
                deleteKeys.push(key);
              }
            }
          }

          if (upsertKeys.length === 0 && deleteKeys.length === 0) return;

          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await upsert(client, upsertKeys, upsertValues);
            if (deleteKeys.length > 0) {
              await client.query(
                'DELETE FROM wa_auth WHERE session_id = $1 AND key = ANY($2::text[])',
                [sessionId, deleteKeys],
              );
            }
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
          } finally {
            client.release();
          }
        },
      },
    },
    saveCreds: async () => {
      await upsert(pool, [CREDS_KEY], [serialize(creds)]);
    },
  };
}

/**
 * Elimina todas las credenciales de una sesión (logout).
 */
export async function clearPostgresAuthState(pool, sessionId) {
  await pool.query('DELETE FROM wa_auth WHERE session_id = $1', [sessionId]);
}
