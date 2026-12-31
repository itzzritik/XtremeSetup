import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import makeWASocket, {
    defaultReconnectPolicy,
    generateMessageIDV2,
    isJidBroadcast,
    isJidGroup,
    isJidNewsletter,
    makeCacheableSignalKeyStore,
    useSqliteAuthState,
} from 'baileys';

const {
    WHATSAPP_PORT,
    WHATSAPP_DATA,
    WHATSAPP_PHONE = '',
    WHATSAPP_TOKEN = '',
    WHATSAPP_RECIPIENTS = '',
    TELEGRAM_TOKEN,
    TELEGRAM_CHAT,
} = process.env;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REPLY_WAIT = 15_000;
const MAX_BODY = 64 * 1024;
const MAX_TEXT = 4000;
const WEEKLY_CAPS = [8, 18, 28];
const DAILY_CAP = 30;
const PHONE = /^\+[1-9]\d{7,14}$/;
const FATAL = {
    401: 'logged out, it needs linking again',
    402: 'temporarily banned by WhatsApp',
    403: 'account locked, open WhatsApp on the phone',
    405: 'Baileys is outdated',
    406: 'banned by WhatsApp',
    409: 'WhatsApp refused this client',
    411: 'WhatsApp refused the session',
    440: 'another client took over the session',
};

let people = [];
try {
    people = JSON.parse(WHATSAPP_RECIPIENTS).map(({ name, number }) => ({ name, number }));
} catch {}
const recipients = new Set(people.map(({ number }) => number));
const problem =
    (WHATSAPP_TOKEN.length < 32 && 'WHATSAPP_TOKEN must be at least 32 characters') ||
    (!people.length && 'WHATSAPP_RECIPIENTS must be a JSON list of { name, number }') ||
    (people.some(({ name, number }) => !name || !PHONE.test(number)) && 'WHATSAPP_RECIPIENTS needs a name and a number like +911234567890 for everyone');
if (problem) {
    console.error(problem);
    process.exit(1);
}

process.umask(0o077);

const db = new DatabaseSync(`${WHATSAPP_DATA}/messages.db`);
db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, phone TEXT, text TEXT, status TEXT, created INTEGER, updated INTEGER);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
`);

const waiters = new Map();
const acks = new Map();
const jids = new Map();
let connected = false;
let stopped = '';
let closing = false;

const mask = (phone) => `number ending ${phone.slice(-4)}`;
const getState = (key) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.value;
const setState = (key, value) => db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)').run(key, String(value));
const clearState = (key) => db.prepare('DELETE FROM state WHERE key = ?').run(key);

function setStatus(id, status) {
    db.prepare('UPDATE messages SET status = ?, updated = ? WHERE id = ?').run(status, Date.now(), id);
    if (status !== 'sending') waiters.get(id)?.(status);
}

async function alert(text) {
    console.log(`Alert: ${text}`);
    if (!TELEGRAM_TOKEN) return;
    try {
        const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: TELEGRAM_CHAT, text: `WhatsApp sender: ${text}` }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) console.error(`Telegram alert failed: ${res.status}`);
    } catch (err) {
        console.error(`Telegram alert failed: ${err.name}`);
    }
}

function pause(until, reason) {
    setState('paused', JSON.stringify({ until, reason }));
    const end = until ? `Sending resumes ${new Date(until).toLocaleString('en-IN')}.` : 'Restart the service to resume.';
    void alert(`${reason}. ${end}`);
}

function pausedReason() {
    const { until, reason } = JSON.parse(getState('paused') ?? '{}');
    if (until && Date.now() >= until) {
        clearState('paused');
        console.log('Resumed');
        return '';
    }
    return reason ?? '';
}

function expire() {
    const old = db
        .prepare("UPDATE messages SET status = 'dropped', updated = ? WHERE status = 'queued' AND created < ? RETURNING id")
        .all(Date.now(), Date.now() - HOUR);
    if (old.length) void alert(`${old.length} message(s) waited over an hour and were dropped.`);
    db.prepare('DELETE FROM messages WHERE created < ?').run(Date.now() - 30 * DAY);
}

function dailyCap() {
    return WEEKLY_CAPS[Math.floor((Date.now() - Number(getState('linked_at'))) / (7 * DAY))] ?? DAILY_CAP;
}

function acceptedToday() {
    return db.prepare('SELECT COUNT(*) AS count FROM messages WHERE created >= ?').get(new Date().setHours(0, 0, 0, 0)).count;
}

process.on('uncaughtException', async (err) => {
    console.error(err.stack);
    await alert('it crashed and is restarting.');
    process.exit(1);
});

const interrupted = db.prepare("UPDATE messages SET status = 'unknown', updated = ? WHERE status = 'sending' RETURNING id").all(Date.now());
if (interrupted.length) void alert(`${interrupted.length} message(s) were cut off by a restart and may not have arrived.`);
if (!JSON.parse(getState('paused') ?? '{}').until) clearState('paused');
expire();
setInterval(expire, MINUTE);

const silent = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
const { state, saveCreds, close: closeSession } = await useSqliteAuthState({ dbPath: `${WHATSAPP_DATA}/session.db` });
const linked = () => Boolean(state.creds.account);
if (!linked()) console.log('Not linked');

let retries = [];
let unstable = false;

function reconnect(ctx) {
    if (FATAL[ctx.statusCode] || (!linked() && ctx.statusCode !== 515)) return false;
    const delay = defaultReconnectPolicy(ctx);
    if (delay === false) return false;
    retries = retries.filter((time) => time > Date.now() - 10 * MINUTE);
    if (!retries.length) unstable = false;
    retries.push(Date.now());
    if (retries.length <= 5) return delay;
    if (!unstable) void alert('the connection keeps dropping, so it is retrying more slowly.');
    unstable = true;
    return 5 * MINUTE;
}

const sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, silent) },
    logger: silent,
    autoConnect: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    shouldIgnoreJid: (jid) => Boolean(isJidGroup(jid) || isJidBroadcast(jid) || isJidNewsletter(jid)),
    reconnect,
    getMessage: async ({ id, fromMe }) => {
        const row = fromMe && db.prepare('SELECT text FROM messages WHERE id = ?').get(id);
        return row ? { extendedTextMessage: { text: row.text } } : undefined;
    },
});

let pairing = false;
sock.ev.on('creds.update', saveCreds);
sock.ev.on('connection.update', async ({ connection, lastDisconnect, isNewLogin, qr }) => {
    if (isNewLogin) setState('linked_at', Date.now());
    if (qr && !pairing && WHATSAPP_PHONE) {
        pairing = true;
        try {
            const code = await sock.requestPairingCode(WHATSAPP_PHONE.replace(/\D/g, ''));
            console.log(`Pairing code: ${code.slice(0, 4)}-${code.slice(4)}`);
        } catch (err) {
            console.error(`Pairing failed: ${err.message}`);
        }
    }
    if (connection === 'open') {
        connected = true;
        if (!getState('linked_at')) setState('linked_at', Date.now());
        console.log('Connected');
    }
    if (connection === 'close') {
        connected = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (closing || code === 515) return;
        if (FATAL[code]) {
            stopped = FATAL[code];
            console.log(`Stopped: ${stopped}`);
            void alert(`stopped: ${stopped}.`);
        } else if (!linked()) {
            stopped = 'the pairing code expired';
            console.log(`Stopped: ${stopped}`);
        }
    }
});
sock.ws.on('CB:ack,class:message', ({ attrs }) => acks.get(attrs.id)?.(attrs.error ?? 'ok'));

const cycleEnd = (cap) => Number(cap?.cycle_end_timestamp) * 1000 || null;

async function send({ id, phone, text }) {
    if (!recipients.has(phone)) return setStatus(id, 'failed');

    const cap = await sock.fetchNewChatMessageCap().catch((err) => console.error(`Quota check failed: ${err.message}`));
    if (Number(cap?.total_quota) > 0 && Number(cap.used_quota) >= Number(cap.total_quota)) {
        return pause(cycleEnd(cap), 'WhatsApp says the account used up its message limit');
    }

    if (!jids.has(phone)) {
        const found = await sock.onWhatsApp(phone).catch(() => undefined);
        if (!found) return;
        if (!found[0]) {
            setStatus(id, 'failed');
            return void alert(`the ${mask(phone)} is not on WhatsApp, so its message was not sent.`);
        }
        jids.set(phone, found[0].jid);
    }

    if (!sock.ws.isOpen) return;
    const { promise, resolve } = Promise.withResolvers();
    acks.set(id, resolve);
    setStatus(id, 'sending');
    let result;
    try {
        await sock.sendMessage(jids.get(phone), { text }, { messageId: id });
        result = await Promise.race([promise, sleep(REPLY_WAIT)]);
    } catch (err) {
        console.error(`Send failed: ${err.message}`);
    } finally {
        acks.delete(id);
    }

    if (result === 'ok') return setStatus(id, 'sent');
    if (!result) {
        setStatus(id, 'unknown');
        return void alert(`no answer from WhatsApp for a message to the ${mask(phone)}. It may not have arrived.`);
    }
    setStatus(id, 'failed');
    if (result === '475') return pause(cycleEnd(cap), 'WhatsApp says the account used up its message limit');
    if (result === '463') {
        const lock = await sock.fetchAccountReachoutTimelock().catch(() => ({ isActive: true }));
        if (lock.isActive) return pause(lock.timeEnforcementEnds?.getTime() ?? null, 'WhatsApp restricted the account');
        return void alert(`WhatsApp refused a message to the ${mask(phone)}. Ask them to message the bot first.`);
    }
    void alert(`WhatsApp refused a message to the ${mask(phone)} (error ${result}).`);
}

async function work() {
    let nextSend = 0;
    while (!closing) {
        const row =
            connected &&
            Date.now() >= nextSend &&
            !pausedReason() &&
            db.prepare("SELECT * FROM messages WHERE status = 'queued' AND created >= ? ORDER BY created, rowid LIMIT 1").get(Date.now() - HOUR);
        if (!row) {
            await sleep(500);
            continue;
        }
        await send(row);
        nextSend = Date.now() + randomInt(10_000, 30_001);
    }
}

const digest = (value) => createHash('sha256').update(value).digest();
const expected = digest(`Bearer ${WHATSAPP_TOKEN}`);

const authorized = (req) => timingSafeEqual(digest(req.headers.authorization ?? ''), expected);

async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size <= MAX_BODY) chunks.push(chunk);
    }
    try {
        return size <= MAX_BODY ? JSON.parse(Buffer.concat(chunks)) : null;
    } catch {
        return null;
    }
}

async function handleSend(req) {
    if (!authorized(req)) return [401, { error: 'Unauthorized' }];

    const { to, message } = (await readJson(req)) ?? {};
    if (typeof to !== 'string' || !PHONE.test(to)) return [400, { error: '"to" must be a number like +911234567890' }];
    if (typeof message !== 'string' || !message.trim()) return [400, { error: '"message" must be text' }];
    if ([...message].length > MAX_TEXT) return [400, { error: `"message" is over ${MAX_TEXT} characters` }];
    if (!recipients.has(to)) return [403, { error: 'This number is not on the allowed list' }];

    const blocked = closing ? 'Restarting' : stopped || (!linked() && 'Not linked to WhatsApp') || pausedReason();
    if (blocked) return [503, { error: blocked }];
    if (acceptedToday() >= dailyCap()) return [429, { error: `Daily limit of ${dailyCap()} messages reached` }];

    const id = generateMessageIDV2(sock.user?.id);
    const { promise, resolve } = Promise.withResolvers();
    waiters.set(id, resolve);
    db.prepare("INSERT INTO messages VALUES (?, ?, ?, 'queued', ?, ?)").run(id, to, message, Date.now(), Date.now());
    const status = (await Promise.race([promise, sleep(REPLY_WAIT)])) ?? 'queued';
    waiters.delete(id);
    return [{ sent: 200, failed: 502 }[status] ?? 202, { id, status }];
}

const server = createServer(async (req, res) => {
    let status = 404;
    let body = { error: 'Not found' };
    if (req.method === 'GET' && req.url === '/health') {
        [status, body] = [connected && !pausedReason() ? 200 : 503, {}];
    } else if (req.method === 'GET' && req.url === '/recipients') {
        [status, body] = authorized(req) ? [200, people] : [401, { error: 'Unauthorized' }];
    } else if (req.method === 'POST' && req.url === '/send') {
        try {
            [status, body] = await handleSend(req);
        } catch (err) {
            console.error(err.stack);
            [status, body] = [500, { error: 'Something went wrong' }];
        }
    }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
server.listen(Number(WHATSAPP_PORT), '127.0.0.1');

const worker = work();

process.once('SIGTERM', async () => {
    closing = true;
    await worker;
    waiters.forEach((resolve) => resolve('queued'));
    await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
        setTimeout(resolve, 2000);
    });
    await sock.destroy();
    await saveCreds();
    closeSession();
    db.close();
    process.exit(0);
});

sock.connect().catch(() => {});
