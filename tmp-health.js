// Temporary health check — safe to delete after running.
require('dotenv').config();

async function checkOpenRouter() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) return { ok: false, reason: 'OPENROUTER_API_KEY not set' };
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { Authorization: `Bearer ${key}` }
    });
    if (!r.ok) {
      const body = await r.text();
      return { ok: false, reason: `HTTP ${r.status}: ${body.slice(0, 200)}` };
    }
    const data = await r.json();
    return { ok: true, detail: `${data.data?.length ?? 0} models available` };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function checkResend() {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, reason: 'RESEND_API_KEY not set' };
  try {
    const r = await fetch('https://api.resend.com/domains', {
      headers: { Authorization: `Bearer ${key}` }
    });
    if (!r.ok) {
      const body = await r.text();
      return { ok: false, reason: `HTTP ${r.status}: ${body.slice(0, 200)}` };
    }
    return { ok: true, detail: 'auth accepted (free-tier sender onboarding@resend.dev available)' };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function checkTelegram() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_USER_ID;
  if (!token) return { ok: false, reason: 'TELEGRAM_BOT_TOKEN not set' };
  if (!chatId) return { ok: false, reason: 'TELEGRAM_USER_ID not set' };
  try {
    const me = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const meJson = await me.json().catch(() => ({}));
    if (!me.ok || !meJson.ok) {
      return { ok: false, reason: `getMe: ${meJson.description || `HTTP ${me.status}`}` };
    }
    const send = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: '[Health check] Telegram pipeline working.'
      })
    });
    const sendJson = await send.json().catch(() => ({}));
    if (!send.ok || !sendJson.ok) {
      return { ok: false, reason: `sendMessage: ${sendJson.description || `HTTP ${send.status}`}` };
    }
    return { ok: true, detail: `bot @${meJson.result.username}, message delivered to chat ${chatId}` };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

(async () => {
  const [o, r, t] = await Promise.all([checkOpenRouter(), checkResend(), checkTelegram()]);
  const line = (label, res) => console.log(`${label.padEnd(12)} ${res.ok ? 'PASS' : 'FAIL'} — ${res.ok ? res.detail : res.reason}`);
  line('OpenRouter:', o);
  line('Resend:',     r);
  line('Telegram:',   t);
  if (!o.ok || !r.ok || !t.ok) process.exitCode = 1;
})();
