import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import fs from 'fs';
import { rm } from 'fs/promises';
import { EventEmitter } from 'events';
import { config } from '../config/index.js';
import { logger } from '../utils/logger.js';
import { formatToJid, extractMentions } from '../utils/jid.js';
import { getPool } from '../db/index.js';
import { usePostgresAuthState, clearPostgresAuthState } from './auth/postgres-auth-state.js';

export const ConnectionStatus = {
  DISCONNECTED: 'DISCONNECTED',
  CONNECTING: 'CONNECTING',
  CONNECTED: 'CONNECTED',
  QR_READY: 'QR_READY',
};

/**
 * Eventos emitidos:
 *  - 'connected': la sesión quedó abierta y lista para enviar
 *  - 'qr': el socket está listo para vincular (QR o código de emparejamiento)
 */
class BaileysService extends EventEmitter {
  constructor() {
    super();
    // Guardados de credenciales en curso. Se encadenan para que no se pisen entre sí y para
    // que una reconexión espere a que terminen antes de volver a leerlas del almacenamiento.
    this.credsSaveChain = Promise.resolve();
    this.sock = null;
    this.status = ConnectionStatus.DISCONNECTED;
    this.qrRaw = null;
    this.qrImage = null;
    this.user = null;
    this.saveCreds = null;
    this.isInitializing = false;
    this.reconnectTimeout = null;
  }

  /**
   * Destruye y libera los recursos del socket anterior para evitar fugas de memoria.
   */
  _destroySocket() {
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }

    if (this.sock) {
      try {
        // Remover listeners para evitar fugas de memoria por referencias colgadas
        if (this.sock.ev && typeof this.sock.ev.removeAllListeners === 'function') {
          this.sock.ev.removeAllListeners();
        }
        // Cerrar conexión de websocket subyacente
        if (this.sock.ws) {
          this.sock.ws.close();
        }
        if (typeof this.sock.end === 'function') {
          this.sock.end(undefined);
        }
      } catch (err) {
        logger.debug({ err }, 'Error al liberar recursos del socket anterior');
      }
      this.sock = null;
    }
  }

  /**
   * Inicializa la conexión con WhatsApp.
   */
  async init() {
    if (this.isInitializing) {
      logger.warn('La inicialización de Baileys ya está en progreso...');
      return;
    }

    // Limpiar socket anterior y timers antes de instanciar uno nuevo
    this._destroySocket();

    this.isInitializing = true;
    this.status = ConnectionStatus.CONNECTING;

    try {
      // Tras vincular, WhatsApp pide reiniciar (515) justo después de actualizar las credenciales.
      // Si se leen antes de que termine ese guardado (lento con una DB remota), se pierde el vínculo.
      await this.credsSaveChain;

      const { state, saveCreds } = await this._loadAuthState();
      this.saveCreds = saveCreds;

      const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({
        version: [2, 3000, 1015901307],
        isLatest: false,
      }));

      logger.info(`Iniciando Baileys v${version.join('.')} (Latest: ${isLatest})`);

      // Silenciar logs internos de Baileys para evitar spam en consola (usar trace/error)
      const baileysLogger = logger.child({ module: 'baileys' });
      baileysLogger.level = 'error';

      this.sock = makeWASocket({
        version,
        logger: baileysLogger,
        printQRInTerminal: true,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
        },
        generateHighQualityLinkPreview: true,
        browser: ['Wasa', 'Chrome', '1.0.0'],
      });

      this._bindEvents();
    } catch (error) {
      logger.error({ err: error }, 'Error al inicializar Baileys');
      this.status = ConnectionStatus.DISCONNECTED;
      this._destroySocket();
    } finally {
      this.isInitializing = false;
    }
  }

  /**
   * Carga las credenciales desde el almacenamiento configurado (disco o Postgres).
   */
  async _loadAuthState() {
    if (config.store === 'postgres') {
      logger.info(`Usando sesión almacenada en Postgres (session_id="${config.sessionId}")`);
      return usePostgresAuthState(getPool(), config.sessionId);
    }

    if (!fs.existsSync(config.sessionDir)) {
      fs.mkdirSync(config.sessionDir, { recursive: true });
    }
    return useMultiFileAuthState(config.sessionDir);
  }

  /**
   * Configura los listeners de eventos de Baileys.
   */
  _bindEvents() {
    const saveCreds = this.saveCreds;
    this.sock.ev.on('creds.update', () => {
      this.credsSaveChain = this.credsSaveChain
        .then(() => saveCreds())
        .catch((err) => logger.error({ err }, 'Error guardando credenciales'));
    });

    this.sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.qrRaw = qr;
        try {
          this.qrImage = await QRCode.toDataURL(qr);
        } catch (err) {
          logger.error({ err }, 'Error generando código QR en Base64');
        }
        this.status = ConnectionStatus.QR_READY;
        logger.info('Nuevo código QR generado y listo para escanear');
        this.emit('qr');
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        this.status = ConnectionStatus.DISCONNECTED;
        this.qrRaw = null;
        this.qrImage = null;
        this.user = null;

        logger.warn(`Conexión cerrada. Código razón: ${statusCode}. Reconectar: ${shouldReconnect}`);

        if (this.reconnectTimeout) {
          clearTimeout(this.reconnectTimeout);
          this.reconnectTimeout = null;
        }

        if (statusCode === DisconnectReason.restartRequired) {
          logger.info('Completando sincronización de credenciales (reinicio requerido por WhatsApp)...');
          this.init();
        } else if (shouldReconnect) {
          logger.info('Intentando reconectar en 3 segundos...');
          this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null;
            this.init();
          }, 3000);
        } else {
          logger.warn('Sesión cerrada permanentemente (Logged Out). Limpiando credenciales...');
          await this.clearSession();
        }
      } else if (connection === 'open') {
        this.status = ConnectionStatus.CONNECTED;
        this.qrRaw = null;
        this.qrImage = null;
        this.user = this.sock.user;
        logger.info(`WhatsApp conectado exitosamente como ${this.user?.name || this.user?.id}`);
        this.emit('connected');
      }
    });
  }

  /**
   * Obtiene el estado actual de la sesión.
   */
  getStatus() {
    return {
      status: this.status,
      connected: this.status === ConnectionStatus.CONNECTED,
      user: this.user,
      qrAvailable: !!this.qrRaw,
    };
  }

  /**
   * Retorna la información del código QR en texto y DataURL.
   */
  getQR() {
    if (this.status === ConnectionStatus.CONNECTED) {
      return {
        status: this.status,
        message: 'La sesión ya está conectada. No se requiere código QR.',
      };
    }

    if (!this.qrRaw) {
      return {
        status: this.status,
        message: 'El código QR no está disponible en este momento. Espera un instante o reinicia la sesión.',
      };
    }

    return {
      status: this.status,
      qrRaw: this.qrRaw,
      qrImage: this.qrImage,
    };
  }

  /**
   * Solicita un código de emparejamiento (Pairing Code de 8 dígitos) por número de teléfono.
   * 
   * @param {string} phoneNumber - Número de teléfono en formato internacional (ej. 573001234567)
   */
  async requestPairingCode(phoneNumber) {
    if (this.status === ConnectionStatus.CONNECTED) {
      throw new Error('La sesión ya está conectada.');
    }

    const cleanPhone = phoneNumber.replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 8) {
      throw new Error('Número de teléfono inválido para generar código de emparejamiento.');
    }

    // El código vive lo que viva el socket que lo pidió. Baileys cierra el socket cuando se
    // agotan los QR (~2.5 min) y se reconecta con otro, invalidando el código. Por eso se
    // abre un socket nuevo y se pide el código al inicio de su ciclo: ventana completa.
    const ready = this._waitForEvent('qr', 30000);
    await this.restart();
    await ready;

    try {
      const code = await this.sock.requestPairingCode(cleanPhone);
      logger.info(`Pairing Code generado para ${cleanPhone}: ${code}`);
      return {
        phoneNumber: cleanPhone,
        code,
        expiresInSeconds: 150,
        message: 'Ingresa este código en tu WhatsApp > Dispositivos vinculados > Vincular con el número de teléfono. Válido por unos 2 minutos.',
      };
    } catch (error) {
      logger.error({ err: error }, 'Error solicitando Pairing Code');
      throw new Error(`Error generando Pairing Code: ${error.message}`);
    }
  }

  /**
   * Espera a que se emita un evento, con timeout.
   */
  _waitForEvent(event, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off(event, onEvent);
        reject(new Error('WhatsApp no respondió a tiempo. Intenta de nuevo en unos segundos.'));
      }, timeoutMs);
      const onEvent = () => {
        clearTimeout(timer);
        resolve();
      };
      this.once(event, onEvent);
    });
  }

  /**
   * Obtiene la lista de grupos en los que participa la cuenta conectada.
   */
  async getGroups() {
    if (this.status !== ConnectionStatus.CONNECTED || !this.sock) {
      throw new Error('No hay una sesión activa de WhatsApp conectada.');
    }

    try {
      const groups = await this.sock.groupFetchAllParticipating();
      return Object.values(groups).map((g) => ({
        id: g.id,
        subject: g.subject,
        owner: g.owner,
        creation: g.creation,
        participantsCount: g.participants ? g.participants.length : 0,
      }));
    } catch (error) {
      logger.error({ err: error }, 'Error obteniendo lista de grupos');
      throw new Error(`Error obteniendo grupos: ${error.message}`);
    }
  }

  /**
   * Envía un mensaje de texto simple.
   * 
   * @param {string} to - Destinatario (número o JID)
   * @param {string} message - Texto del mensaje
   * @param {object} [options] - Opciones adicionales de mensaje
   */
  async sendTextMessage(to, message, options = {}) {
    if (this.status !== ConnectionStatus.CONNECTED || !this.sock) {
      throw new Error('No hay una sesión activa de WhatsApp conectada.');
    }

    if (!message || typeof message !== 'string') {
      throw new Error('El campo "message" es obligatorio y debe ser un string.');
    }

    const jid = formatToJid(to);
    const { mentions: explicitMentions, ...otherOptions } = options;
    const mentions = extractMentions(message, explicitMentions);

    const messagePayload = { text: message, ...otherOptions };
    if (mentions.length > 0) {
      messagePayload.mentions = mentions;
      logger.info({ mentions }, `Menciones incluidas en el mensaje: ${mentions.join(', ')}`);
    }

    logger.info(`Enviando mensaje de texto a ${jid}`);

    const result = await this.sock.sendMessage(jid, messagePayload);
    return {
      success: true,
      to: jid,
      messageId: result.key.id,
      timestamp: result.messageTimestamp,
      mentions: mentions.length > 0 ? mentions : undefined,
    };
  }

  /**
   * Envía un archivo multimedia (imagen, video, audio, documento) por URL o Buffer.
   * 
   * @param {string} to - Destinatario (número o JID)
   * @param {object} media - Objeto con los datos del media
   * @param {string} media.type - Tipo: 'image' | 'video' | 'audio' | 'document'
   * @param {string} [media.url] - URL pública del archivo
   * @param {string} [media.base64] - Archivo en base64
   * @param {string} [media.caption] - Leyenda del archivo
   * @param {string} [media.fileName] - Nombre de archivo (para documentos)
   * @param {string} [media.mimetype] - Mimetype explícito
   * @param {boolean} [media.ptt] - Si es nota de voz (audio tipo PTT)
   * @param {string[]|string} [media.mentions] - Menciones explícitas
   */
  async sendMediaMessage(to, { type, url, base64, caption, fileName, mimetype, ptt = false, mentions: explicitMentions }) {
    if (this.status !== ConnectionStatus.CONNECTED || !this.sock) {
      throw new Error('No hay una sesión activa de WhatsApp conectada.');
    }

    const jid = formatToJid(to);
    const validTypes = ['image', 'video', 'audio', 'document'];
    if (!validTypes.includes(type)) {
      throw new Error(`Tipo de multimedia no soportado: "${type}". Tipos válidos: ${validTypes.join(', ')}`);
    }

    let mediaContent;
    if (url) {
      mediaContent = { url };
    } else if (base64) {
      const cleanBase64 = base64.replace(/^data:.*?;base64,/, '');
      mediaContent = Buffer.from(cleanBase64, 'base64');
    } else {
      throw new Error('Debes proporcionar "url" o "base64" para el archivo multimedia.');
    }

    const messagePayload = {};
    messagePayload[type] = mediaContent;

    if (caption && (type === 'image' || type === 'video' || type === 'document')) {
      messagePayload.caption = caption;
    }
    if (fileName && type === 'document') {
      messagePayload.fileName = fileName;
    }
    if (mimetype) {
      messagePayload.mimetype = mimetype;
    }
    if (type === 'audio' && ptt) {
      messagePayload.ptt = true;
    }

    const mentions = extractMentions(caption, explicitMentions);
    if (mentions.length > 0) {
      messagePayload.mentions = mentions;
      logger.info({ mentions }, `Menciones incluidas en multimedia: ${mentions.join(', ')}`);
    }

    logger.info(`Enviando archivo multimedia [${type}] a ${jid}`);
    const result = await this.sock.sendMessage(jid, messagePayload);

    return {
      success: true,
      to: jid,
      type,
      messageId: result.key.id,
      timestamp: result.messageTimestamp,
      mentions: mentions.length > 0 ? mentions : undefined,
    };
  }

  /**
   * Cierra la sesión activa y elimina las credenciales locales.
   */
  async clearSession() {
    try {
      if (this.sock) {
        await this.sock.logout().catch(() => {});
      }
    } catch (e) {
      // Ignorar si ya estaba cerrado
    }

    this._destroySocket();
    this.status = ConnectionStatus.DISCONNECTED;
    this.qrRaw = null;
    this.qrImage = null;
    this.user = null;

    if (config.store === 'postgres') {
      await clearPostgresAuthState(getPool(), config.sessionId).catch((err) => {
        logger.error({ err }, 'Error eliminando credenciales de Postgres');
      });
    } else if (fs.existsSync(config.sessionDir)) {
      await rm(config.sessionDir, { recursive: true, force: true }).catch((err) => {
        logger.error({ err }, 'Error eliminando directorio de sesión');
      });
    }

    logger.info('Sesión y credenciales eliminadas.');
  }

  /**
   * Reinicia la conexión.
   */
  async restart() {
    logger.info('Reiniciando conexión de Baileys...');
    this._destroySocket();
    await this.init();
  }
}

export const baileysService = new BaileysService();
