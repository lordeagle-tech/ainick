const baileys = require('@lordeagle21/baileys');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
} = baileys;
const makeCacheableSignalKeyStore = baileys.makeCacheableSignalKeyStore || ((keys) => keys);
const path = require('path');
const fs = require('fs');
const readline = require('node:readline/promises');
const config = require('../config');
const logger = require('../logger');
const pino = require('pino');

const msgStore = new Map();
const MSG_STORE_MAX = 2000;

function rememberMessage(msg) {
  try {
    const id = msg?.key?.id;
    if (!id) return;
    msgStore.set(id, msg);
    if (msgStore.size > MSG_STORE_MAX) {
      const first = msgStore.keys().next().value;
      msgStore.delete(first);
    }
  } catch {}
}

let reconnectAttempts = 0;
let reconnectTimer = null;
let activeSocket = null;
let connectInProgress = false;
let pairingRequested = false;
let pairingInFlight = false;
/** Timestamp when a pairing code was issued; no replacement is requested during its grace window. */
let pairingCodeIssuedAt = 0;
/** Last pairing code, retained for grace-window state and diagnostics. */
let lastPairingCode = null;
/** Cached WA web version — fetched once per process to avoid repeated lookups. */
let cachedVersion = null;
/** Set while the process is shutting down — suppress reconnect timers. */
let shuttingDown = false;

function closeActiveSocket() {
  const sock = activeSocket;
  activeSocket = null;
  if (!sock) return Promise.resolve();
  try {
    if (sock.__keepAliveTimer) { clearInterval(sock.__keepAliveTimer); sock.__keepAliveTimer = null; }
    if (sock.__pingTimer) { clearInterval(sock.__pingTimer); sock.__pingTimer = null; }
  } catch {}
  try {
    const r = typeof sock.end === 'function' ? sock.end() : null;
    return Promise.resolve(r).catch(() => {});
  } catch { return Promise.resolve(); }
}

function beginShutdown() {
  shuttingDown = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

const PING_INTERVAL_MS = Number(process.env.WS_PING_INTERVAL_MS || 45000);
const PING_TIMEOUT_MS = Number(process.env.WS_PING_TIMEOUT_MS || 25000);
/** How long (ms) to wait for the user to enter the pairing code on their phone before allowing a new code. Default 3 minutes. */
const PAIRING_GRACE_MS = Number(process.env.PAIRING_GRACE_MS || 180000);
/** Connect timeout while waiting for pairing — give WhatsApp more time. */
const PAIRING_CONNECT_TIMEOUT_MS = Number(process.env.PAIRING_CONNECT_TIMEOUT_MS || 120000);

function sessionsDir() {
  // Repo-relative, not cwd-relative: PM2 may be started from any directory,
  // and a wrong cwd used to create a fresh empty sessions/ and lose the real one.
  return path.join(__dirname, '..', '..', 'sessions');
}

function normalizedPhoneNumber(value) {
  const phone = String(value || '').replace(/\D/g, '');
  return phone.length >= 8 && phone.length <= 15 ? phone : '';
}

async function ensurePairingNumber(creds) {
  if (creds?.registered) return;

  const configuredPhone = normalizedPhoneNumber(config.whatsapp.pairingNumber);
  if (configuredPhone) {
    config.whatsapp.pairingNumber = configuredPhone;
    return;
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    // Under PM2 / supervisor there is no terminal, so prompting is impossible.
    // Do not exit fatally here: src/index.js retries connect() with backoff,
    // so the bot stays alive and can connect once WHATSAPP_PAIRING_NUMBER is
    // set in .env / the PM2 env, or the session is restored.
    const err = new Error('WhatsApp pairing number is not set (WHATSAPP_PAIRING_NUMBER) and there is no interactive terminal under PM2. Set WHATSAPP_PAIRING_NUMBER in .env or the PM2 env, or run the bot once in a terminal to pair.');
    err.code = 'PAIRING_NUMBER_REQUIRED';
    throw err;
  }

  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const answer = await prompt.question(
        'Enter the WhatsApp phone number to link, including country code (not a session ID): ',
      );
      const phone = normalizedPhoneNumber(answer);
      if (phone) {
        config.whatsapp.pairingNumber = phone;
        return;
      }
      console.log('Enter 8–15 digits including the country code, for example 14155552671.');
    }
    throw new Error('A valid WhatsApp phone number is required to request a pairing code.');
  } finally {
    prompt.close();
  }
}

function isInPairingGrace() {
  return pairingRequested && pairingCodeIssuedAt > 0 && (Date.now() - pairingCodeIssuedAt) < PAIRING_GRACE_MS;
}

function archiveDeadSession(reason) {
  const dir = sessionsDir();
  if (!fs.existsSync(dir)) return false;
  try {
    const files = fs.readdirSync(dir).filter((f) => f !== '.' && f !== '..');
    if (!files.length) return false;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const bak = path.join(path.dirname(dir), `sessions_dead_${stamp}`);
    fs.renameSync(dir, bak);
    fs.mkdirSync(dir, { recursive: true });
    logger.warn({ reason, bak }, 'Archived dead WhatsApp session — next start will pair fresh');
    return true;
  } catch (e) {
    // Never delete the session as a fallback: a failed rename must not
    // destroy creds that a retry could still use.
    logger.error({ reason, err: e.message }, 'Could not archive dead session — keeping sessions/ intact');
    return false;
  }
}

async function requestPairing(sock) {
  // Never request a new code while one is already in flight or while we are still
  // inside the grace window after a successful issue (user may still be typing it).
  if (pairingInFlight) return;
  if (isInPairingGrace()) {
    logger.info(
      { remainingMs: PAIRING_GRACE_MS - (Date.now() - pairingCodeIssuedAt), code: lastPairingCode },
      'pairing code still valid — waiting for you to link on phone (not requesting a new one)'
    );
    return;
  }
  if (pairingRequested && !isInPairingGrace()) {
    // Grace expired — allow a fresh code on next successful request.
    pairingRequested = false;
  }
  if (!config.whatsapp.pairingNumber) {
    logger.error('WhatsApp pairing number is missing; cannot request a pairing code.');
    pairingInFlight = false;
    return;
  }
  if (sock?.authState?.creds?.registered) return;

  pairingInFlight = true;
  const phone = String(config.whatsapp.pairingNumber).replace(/\D/g, '');
  if (phone.length < 8 || phone.length > 15) {
    logger.error('WhatsApp pairing number looks invalid (need 8–15 digits including country code)');
    pairingInFlight = false;
    return;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      // Small delay so the socket is fully ready (Baileys pair-device stanza).
      await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 3000));
      if (!sock || sock.ws?.readyState === 3) break;
      if (sock.authState?.creds?.registered) {
        pairingInFlight = false;
        return;
      }

      const code = await sock.requestPairingCode(phone);
      pairingRequested = true;
      pairingCodeIssuedAt = Date.now();
      lastPairingCode = code;

      console.log('\n========================================');
      console.log(`  PAIRING CODE:  ${code}`);
      console.log(`  Phone:         ${phone}`);
      console.log('  WhatsApp → Linked Devices → Link with phone number');
      console.log(`  You have ~${Math.round(PAIRING_GRACE_MS / 1000)} seconds — the bot will WAIT.`);
      console.log('  Do NOT restart. Just enter the code on your phone.');
      console.log('========================================\n');
      logger.info({ code, phone, graceMs: PAIRING_GRACE_MS }, 'pairing code issued — waiting for link');
      pairingInFlight = false;
      return;
    } catch (e) {
      logger.warn({ err: e.message, attempt }, 'pairing code request failed');
      if (/logged out|401|already in progress/i.test(e.message)) break;
    }
  }
  pairingInFlight = false;
}

async function resolveVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    if (typeof fetchLatestWaWebVersion !== 'function') {
      throw new Error('Installed Baileys package does not provide fetchLatestWaWebVersion');
    }

    const latest = await fetchLatestWaWebVersion();
    const version = latest?.version;
    const valid = Array.isArray(version)
      && version.length === 3
      && version.every((part) => Number.isInteger(part) && part > 0);
    if (!valid) {
      throw new Error(latest?.error?.message || 'WhatsApp Web did not return a current version');
    }
    if (latest?.isLatest !== true) {
      logger.warn({ version }, 'WhatsApp Web version is not flagged latest — using the returned version instead of refusing to connect');
    }

    cachedVersion = version;
    logger.info({ version: cachedVersion }, 'using WhatsApp Web version');
    return cachedVersion;
  } catch (e) {
    // A transient version-endpoint failure must not kill a registered
    // session on restart. Fall back to the Baileys bundled version
    // (makeWASocket with no version) and retry on the next reconnect.
    logger.warn({ err: e.message }, 'could not fetch latest WhatsApp Web version; continuing with bundled fallback');
    return null;
  }
}

async function connect(onSocket) {
  if (shuttingDown) return activeSocket;
  if (activeSocket && activeSocket.ws?.readyState === 1) return activeSocket;
  if (connectInProgress) return activeSocket;
  connectInProgress = true;

  try {
    const dir = sessionsDir();
    fs.mkdirSync(dir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(dir);
    logger.info({ sessionsDir: dir, registered: !!state.creds?.registered, cwd: process.cwd() }, 'WhatsApp session loaded');
    await ensurePairingNumber(state.creds);

    const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });
    const needsPairing = !state.creds?.registered;
    const version = await resolveVersion();

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      // We manage reconnects ourselves (pairing grace / backoff). Disable the
      // fork's built-in autoReconnect to avoid double connections/conflicts.
      autoReconnect: false,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      browser: Browsers.ubuntu('Chrome'),
      logger: baileysLogger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: true,
      emitOwnEvents: true,
      // Longer timeout while pairing so the socket does not die before you type the code.
      connectTimeoutMs: needsPairing || isInPairingGrace() ? PAIRING_CONNECT_TIMEOUT_MS : 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 2000,
      shouldSyncHistoryMessage: () => false,
      getMessage: async (key) => {
        const id = key?.id;
        if (id && msgStore.has(id)) {
          const msg = msgStore.get(id);
          return msg?.message || undefined;
        }
        return undefined;
      },
    });

    // Only reset pairing flags when we truly have no session (fresh start).
    // Do NOT reset if we are still inside the grace window from a previous code.
    if (!sock.authState.creds.registered && !isInPairingGrace()) {
      pairingRequested = false;
    }

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const m of messages || []) rememberMessage(m);
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      // Request pairing code when the `qr` event fires (readiness signal) or as a
      // fallback when connecting/open without a registered session.
      if (!sock.authState.creds.registered) {
        if (qr) {
          requestPairing(sock).catch(() => {});
        } else if ((connection === 'connecting' || connection === 'open') && !pairingRequested && !pairingInFlight) {
          requestPairing(sock).catch(() => {});
        }
      }

      if (connection === 'open') {
        logger.info('✅ Connected to WhatsApp');
        try {
          const me = sock.user?.id || sock.authState?.creds?.me?.id;
          logger.info({ me, owners: config.ownerIds }, 'identity + owners loaded');
        } catch {}
        reconnectAttempts = 0;
        pairingRequested = true;
        pairingInFlight = false;
        pairingCodeIssuedAt = 0;
        lastPairingCode = null;

        // Browser/Playwright/Puppeteer are NOT auto-installed — they fill disk (ENOSPC)
        // and are only needed when the user explicitly asks for browser/preview tools.
        // Opt-in: set AUTO_INSTALL_BROWSERS=true or call ensureBrowsers() from a tool.
        if ((process.env.AUTO_INSTALL_BROWSERS || '').toLowerCase() === 'true') {
          try {
            require('../browser/bootstrap').ensureBrowsers().catch((e) => {
              logger.warn({ err: e.message }, 'post-connect browser setup failed');
            });
          } catch (e) {
            logger.warn({ err: e.message }, 'post-connect browser bootstrap unavailable');
          }
        } else {
          logger.info('browser auto-install skipped (set AUTO_INSTALL_BROWSERS=true to enable)');
        }

        try {
          if (sock.__keepAliveTimer) clearInterval(sock.__keepAliveTimer);
          sock.__keepAliveTimer = setInterval(() => {
            try {
              if (activeSocket !== sock) return;
              sock.sendPresenceUpdate('available').catch(() => {});
            } catch {}
          }, 25000);
        } catch {}

        try {
          if (sock.__pingTimer) clearInterval(sock.__pingTimer);
          let pingPending = false;
          sock.__pingTimer = setInterval(() => {
            try {
              if (activeSocket !== sock || !sock.ws) return;
              if (pingPending) {
                sock.__missedPongs = (sock.__missedPongs || 0) + 1;
                if (sock.__missedPongs >= 2) {
                  logger.warn({ jid: sock.user?.id || 'unknown', missed: sock.__missedPongs }, 'ping watchdog: no pong x2, forcing reconnect');
                  try { sock.end(new Error('WebSocket watchdog timeout — no pong received')); } catch {}
                  return;
                }
                logger.warn({ missed: sock.__missedPongs }, 'ping watchdog: missed pong, will retry before reconnect');
              } else {
                sock.__missedPongs = 0;
              }
              pingPending = true;
              try { if (typeof sock.ws.ping === 'function') sock.ws.ping(); } catch {}
              setTimeout(() => { pingPending = false; }, PING_TIMEOUT_MS);
            } catch {}
          }, PING_INTERVAL_MS);
        } catch {}
      } else if (connection === 'close') {
        if (shuttingDown) return;
        if (activeSocket && activeSocket !== sock) return;
        activeSocket = null;
        try {
          if (sock.__keepAliveTimer) { clearInterval(sock.__keepAliveTimer); sock.__keepAliveTimer = null; }
          if (sock.__pingTimer) { clearInterval(sock.__pingTimer); sock.__pingTimer = null; }
        } catch {}

        const statusCode = lastDisconnect?.error?.output?.statusCode
          ?? lastDisconnect?.error?.output?.payload?.statusCode
          ?? lastDisconnect?.error?.status;
        const errMsg = lastDisconnect?.error?.message || '';
        // Only a verified 401 / DisconnectReason.loggedOut is a real logout.
        // Do not treat a message containing "logged out" as a logout.
        const loggedOut = statusCode === DisconnectReason.loggedOut
          || statusCode === 401;
        const timedOut = statusCode === DisconnectReason.timedOut
          || statusCode === 408
          || /timed out|timeout/i.test(errMsg);
        const restartRequired = statusCode === DisconnectReason.restartRequired || statusCode === 515;
        const badSession = statusCode === DisconnectReason.badSession || statusCode === 500;

        logger.warn({ code: statusCode, loggedOut, timedOut, restartRequired, badSession, errMsg, inGrace: isInPairingGrace() }, 'connection closed');

        // ----- PAIRING GRACE WINDOW -----
        // If we already gave the user a code and they haven't finished linking yet,
        // do NOT clear the session and do NOT request a brand-new code immediately.
        // Just wait a bit and reconnect while keeping the same code state.
        if (isInPairingGrace() && !loggedOut) {
          const remaining = Math.max(5000, PAIRING_GRACE_MS - (Date.now() - pairingCodeIssuedAt));
          const delay = Math.min(remaining, timedOut ? 15000 : 10000);
          logger.info(
            { delayMs: delay, code: lastPairingCode },
            'still in pairing grace — reconnecting slowly, SAME code stays valid. Enter it on your phone now.'
          );
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(async () => {
              reconnectTimer = null;
              try { await connect(onSocket); } catch (e) { logger.error({ err: e.message }, 'grace reconnect failed'); }
            }, delay);
          }
          return;
        }

        const clearOnLogout = process.env.CLEAR_SESSION_ON_LOGOUT !== 'false';
        if (loggedOut && clearOnLogout) {
          logger.error({ statusCode }, 'WhatsApp session logged out (401). Archiving sessions so a NEW pairing code can be issued on next connect.');
          archiveDeadSession(`logout_${statusCode || '401'}`);
          pairingRequested = false;
          pairingCodeIssuedAt = 0;
          lastPairingCode = null;
          reconnectAttempts = 0;
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(async () => {
              reconnectTimer = null;
              try { await connect(onSocket); } catch (e) { logger.error({ err: e.message }, 're-pair connect failed'); }
            }, 5000);
          }
          return;
        }

        // 500 / badSession is transient, not a logout: keep the session and
        // reconnect with backoff below, exactly like any other close.

        if (/conflict/i.test(errMsg) || statusCode === DisconnectReason.connectionReplaced) {
          logger.warn('Session conflict/replaced — wait 45s (stop other bot instances / WhatsApp Web using this number).');
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(async () => {
              reconnectTimer = null;
              try { await connect(onSocket); } catch (e) { logger.error({ err: e.message }, 'conflict reconnect failed'); }
            }, 45000);
          }
          return;
        }

        // Restart required (515): reconnect immediately as Baileys expects.
        if (restartRequired) {
          logger.info('Restart required by WhatsApp — reconnecting now.');
          if (!reconnectTimer) {
            reconnectTimer = setTimeout(async () => {
              reconnectTimer = null;
              try { await connect(onSocket); } catch (e) { logger.error({ err: e.message }, 'restart reconnect failed'); }
            }, 1500);
          }
          return;
        }

        // Normal reconnect (not in pairing grace).
        if (!reconnectTimer) {
          reconnectAttempts = Math.min(reconnectAttempts + 1, 6);
          const delay = Math.min(3000 * Math.pow(2, reconnectAttempts - 1), 90000);
          logger.info(`reconnecting in ${delay / 1000}s (attempt ${reconnectAttempts})...`);
          reconnectTimer = setTimeout(async () => {
            reconnectTimer = null;
            try { await connect(onSocket); } catch (e) { logger.error({ err: e.message }, 'reconnect failed'); }
          }, delay);
        }
      }
    });

    try { require('../features').callHandler.attach(sock); } catch (e) {
      logger.warn({ err: e.message }, 'call handler attach failed');
    }

    activeSocket = sock;
    onSocket(sock);
    return sock;
  } finally {
    connectInProgress = false;
  }
}

function getRememberedMessage(id) {
  if (!id) return undefined;
  return msgStore.get(String(id));
}

function getRememberedMessages(chatId) {
  const out = [];
  for (const msg of msgStore.values()) {
    if (chatId && String(msg?.key?.remoteJid || '') !== String(chatId)) continue;
    out.push(msg);
  }
  return out.sort((a, b) => Number(b?.messageTimestamp || 0) - Number(a?.messageTimestamp || 0));
}

module.exports = { connect, rememberMessage, getRememberedMessage, getRememberedMessages, archiveDeadSession, closeActiveSocket, beginShutdown };
