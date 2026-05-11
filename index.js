import 'dotenv/config';
import express from 'express';
import pkg from 'whatsapp-web.js';
import qrcodeTerminal from 'qrcode-terminal';
import QRCode from 'qrcode';

const { Client, LocalAuth, MessageMedia } = pkg;

const PORT = Number(process.env.WA_PORT || 3001);
const TOKEN = process.env.WA_SIDECAR_TOKEN || '';
const CLIENT_ID = process.env.WA_CLIENT_ID || 'tipsip';
const DATA_PATH = process.env.WA_DATA_PATH || './.wa-auth';

if (!TOKEN) {
    console.warn('[tipsip-wa] WA_SIDECAR_TOKEN is empty — sidecar will reject all /send requests.');
}

const state = {
    ready: false,
    qr: null,
    lastError: null,
    authenticated: false,
    loading: null, // { percent, message }
};

const client = new Client({
    authStrategy: new LocalAuth({ clientId: CLIENT_ID, dataPath: DATA_PATH }),
    puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
    },
});

client.on('qr', (qr) => {
    state.qr = qr;
    state.ready = false;
    console.log('[tipsip-wa] Scan this QR with the Tipsip WhatsApp account:');
    qrcodeTerminal.generate(qr, { small: true });
});

const AUTH_READY_DELAY_MS = Number(process.env.WA_AUTH_READY_DELAY_MS || 8000);

client.on('authenticated', () => {
    state.qr = null;
    state.authenticated = true;
    console.log(`[tipsip-wa] Authenticated. Marking ready in ${AUTH_READY_DELAY_MS}ms (chat sync skipped).`);
    // We only need to send messages — no chat history needed. Flip ready after
    // a short boot delay so wwebjs's internal injections finish.
    setTimeout(() => {
        if (state.authenticated && !state.ready) {
            state.ready = true;
            state.loading = null;
            console.log('[tipsip-wa] Client marked ready (post-auth fallback).');
        }
    }, AUTH_READY_DELAY_MS);
});

client.on('loading_screen', (percent, message) => {
    state.loading = { percent: Number(percent), message: String(message || '') };
    console.log(`[tipsip-wa] loading: ${percent}% ${message || ''}`);
});

client.on('ready', () => {
    state.ready = true;
    state.qr = null;
    state.loading = null;
    console.log('[tipsip-wa] Client is ready.');
});

client.on('auth_failure', (msg) => {
    state.ready = false;
    state.lastError = `auth_failure: ${msg}`;
    console.error('[tipsip-wa]', state.lastError);
});

client.on('disconnected', (reason) => {
    state.ready = false;
    state.lastError = `disconnected: ${reason}`;
    console.warn('[tipsip-wa]', state.lastError);
});

client.initialize().catch((err) => {
    state.lastError = `init failed: ${err.message}`;
    console.error('[tipsip-wa]', state.lastError);
});

const app = express();
app.use(express.json({ limit: '16mb' }));

function authenticate(req, res, next) {
    const header = req.headers.authorization || '';
    const expected = `Bearer ${TOKEN}`;
    if (!TOKEN || header !== expected) {
        return res.status(401).json({ error: 'unauthorized' });
    }
    return next();
}

function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D+/g, '');
    if (digits.startsWith('60')) return digits;
    if (digits.startsWith('0')) return `60${digits.slice(1)}`;
    return digits;
}

app.get('/status', authenticate, (_req, res) => {
    res.json({
        ready: state.ready,
        has_qr: state.qr !== null,
        last_error: state.lastError,
        authenticated: state.authenticated,
        loading: state.loading,
    });
});

app.get('/qr', authenticate, (_req, res) => {
    if (state.qr === null) {
        return res.status(404).json({ error: 'no_qr', ready: state.ready });
    }
    return res.json({ qr: state.qr });
});

app.get('/qr.svg', authenticate, async (_req, res) => {
    if (state.qr === null) {
        return res.status(404).json({ error: 'no_qr', ready: state.ready });
    }
    try {
        const svg = await QRCode.toString(state.qr, {
            type: 'svg',
            margin: 1,
            errorCorrectionLevel: 'M',
            width: 320,
        });
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-store');
        return res.send(svg);
    } catch (err) {
        return res.status(500).json({ error: 'qr_render_failed', detail: err.message });
    }
});

app.post('/logout', authenticate, async (_req, res) => {
    try {
        try {
            await client.logout();
        } catch (innerErr) {
            // logout fails if already detached — fall through to re-init.
            console.warn('[tipsip-wa] logout warn:', innerErr.message);
        }
        state.ready = false;
        state.qr = null;
        state.lastError = null;
        await client.initialize();
        return res.json({ ok: true });
    } catch (err) {
        state.lastError = `logout failed: ${err.message}`;
        return res.status(500).json({ error: 'logout_failed', detail: err.message });
    }
});

// Resolve a raw phone to the proper WhatsApp chat id (handles the new LID
// identifier system). Returns null when the number isn't registered on WA.
async function resolveChatId(phone) {
    try {
        const numberId = await client.getNumberId(phone);
        if (numberId && numberId._serialized) {
            return numberId._serialized;
        }
    } catch (err) {
        console.warn('[tipsip-wa] getNumberId failed, falling back to legacy chatId:', err.message);
    }
    return `${phone}@c.us`;
}

app.post('/send-media', authenticate, async (req, res) => {
    if (!state.ready) {
        return res.status(503).json({ error: 'not_ready', last_error: state.lastError });
    }
    const { to, mime, data, filename, caption } = req.body || {};
    if (!to || !mime || !data) {
        return res.status(422).json({ error: 'missing_fields' });
    }
    const phone = normalizePhone(to);
    if (!phone) {
        return res.status(422).json({ error: 'invalid_phone' });
    }
    try {
        const chatId = await resolveChatId(phone);
        const media = new MessageMedia(String(mime), String(data), filename ? String(filename) : undefined);
        const options = caption ? { caption: String(caption) } : {};
        const message = await client.sendMessage(chatId, media, options);
        return res.json({ ok: true, message_id: message.id?._serialized ?? null });
    } catch (err) {
        return res.status(500).json({ error: 'send_failed', detail: err.message });
    }
});

app.post('/send', authenticate, async (req, res) => {
    if (!state.ready) {
        return res.status(503).json({ error: 'not_ready', last_error: state.lastError });
    }
    const { to, body } = req.body || {};
    if (!to || !body) {
        return res.status(422).json({ error: 'missing_fields' });
    }
    const phone = normalizePhone(to);
    if (!phone) {
        return res.status(422).json({ error: 'invalid_phone' });
    }
    try {
        const chatId = await resolveChatId(phone);
        const message = await client.sendMessage(chatId, String(body));
        return res.json({ ok: true, message_id: message.id?._serialized ?? null });
    } catch (err) {
        return res.status(500).json({ error: 'send_failed', detail: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`[tipsip-wa] Listening on :${PORT}`);
});
