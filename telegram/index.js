'use strict';

// ===============================
// TELEGRAM — the WojakMeter channel and bot (phase 2 of the rebuild)
//
// Everything it shows comes from wojakmeter.com: the numbers from its
// public APIs and the pictures from its share cards (/api/og,
// /api/og-coin), which Telegram downloads by URL. The bot keeps no
// market logic of its own.
//
// THE CHANNEL posts by itself (every 15 minutes it looks):
//   1. the market changes emotion: the new emotion has to show up in
//      two readings in a row, and 90 minutes must pass between posts;
//   2. a top-20 coin (no stablecoins) moves ±8% in 24h: once every
//      12 hours per coin, 2 coins per look at most;
//   3. the morning digest at 7:00 Los Angeles, once a day.
//   Hard cap: 10 posts a day. Every post is logged in tg_posts.
//
// THE BOT answers by long polling (no webhook, no public route):
//   /mood, /coin <symbol>, /help, and inline mode (@bot btc).
//
// Environment (Railway). Any of the names, the first that is set:
//   TELEGRAM_BOT_TOKEN | TELEGRAM_TOKEN | BOT_TOKEN
//   TELEGRAM_CHANNEL | TELEGRAM_CHANNEL_ID | TELEGRAM_CHAT_ID   (@WojakMeter or -100…)
//   WM_SITE_URL   optional, default https://wojakmeter.com
// Without a token the module stays off and the lab runs as before.
// ===============================

const T = require('./text');

const MIN_GAP_MIN = 90, COIN_MOVE = 8, COIN_GAP_H = 12, DAILY_CAP = 10, COINS_PER_RUN = 2, DIGEST_HOUR_LA = 7, LOOK_MS = 15 * 60 * 1000;
const STABLE = new Set(['usdt', 'usdc', 'dai', 'fdusd', 'tusd', 'usde', 'usds', 'pyusd', 'busd', 'usd1', 'susde', 'steth', 'wsteth', 'wbtc', 'weth', 'wbeth', 'cbbtc']);

const env = (...names) => names.map(n => process.env[n]).find(v => v && String(v).trim()) || null;

/** The hour and day in Los Angeles */
function laClock(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(now).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}

/** Top coins that moved hard (no stablecoins), biggest move first */
function bigMovers(coins, min = COIN_MOVE) {
  return (coins || [])
    .filter(c => c && !STABLE.has(String(c.symbol).toLowerCase()) && Math.abs(Number(c.change24)) >= min)
    .sort((a, b) => Math.abs(b.change24) - Math.abs(a.change24));
}

function createTelegram({ sql, fetchImpl = fetch, log = console } = {}) {
  const token = env('TELEGRAM_BOT_TOKEN', 'TELEGRAM_TOKEN', 'BOT_TOKEN');
  const channel = env('TELEGRAM_CHANNEL', 'TELEGRAM_CHANNEL_ID', 'TELEGRAM_CHAT_ID');
  const site = (env('WM_SITE_URL', 'SITE_URL') || 'https://wojakmeter.com').replace(/\/+$/, '');
  const state = { on: !!token, channel, polling: false, lastLook: null, lastError: null, username: null, posted: 0 };

  async function tg(method, body, timeoutMs = 15000) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: ctl.signal });
      const j = await r.json().catch(() => ({}));
      if (!j.ok) throw new Error(`telegram ${method}: ${j.description || r.status}`);
      return j.result;
    } finally { clearTimeout(t); }
  }
  const getJson = async path => { try { const r = await fetchImpl(site + path, { headers: { accept: 'application/json' } }); return r.ok ? await r.json() : null; } catch { return null; } };
  const kb = rows => ({ inline_keyboard: rows.map(r => r.map(b => ({ text: b.text, url: b.url }))) });
  /* If Telegram can't download the card (the site slow or down), the text still goes out:
     the bot never stays silent. */
  async function sendPhoto(chat, photo, caption, rows) {
    try { return await tg('sendPhoto', { chat_id: chat, photo, caption, parse_mode: 'HTML', ...(rows ? { reply_markup: kb(rows) } : {}) }, 30000); }
    catch (e) { log.error('[telegram] photo failed, sending text:', e.message); return sendText(chat, caption, rows); }
  }
  const sendText = (chat, text, rows) => tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(rows ? { reply_markup: kb(rows) } : {}) });
  const open = (path, text = 'Open WojakMeter') => [[{ text, url: site + path }]];

  /* ---------- the database (the same Neon as the lab) ---------- */
  let tables = false;
  async function ensureTables() {
    if (tables || !sql) return;
    await sql`CREATE TABLE IF NOT EXISTS tg_state (key TEXT PRIMARY KEY, value TEXT, at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
    await sql`CREATE TABLE IF NOT EXISTS tg_posts (id SERIAL PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, caption TEXT, message_id BIGINT, at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
    tables = true;
  }
  const getState = async key => (await sql`SELECT value, at FROM tg_state WHERE key = ${key}`)[0] || null;
  const setState = (key, value) => sql`INSERT INTO tg_state (key, value, at) VALUES (${key}, ${value}, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, at = NOW()`;
  async function post(kind, ref, photo, caption, rows) {
    const msg = await sendPhoto(channel, photo, caption, rows);
    await sql`INSERT INTO tg_posts (kind, ref, caption, message_id) VALUES (${kind}, ${ref}, ${caption}, ${msg && msg.message_id || null})`;
    state.posted++;
    return msg;
  }

  /* ---------- the channel ---------- */
  async function look(now = new Date()) {
    if (!token || !channel || !sql) return { telegram: 'off' };
    await ensureTables();
    const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM tg_posts WHERE at > NOW() - INTERVAL '24 hours'`;
    if (n >= DAILY_CAP) return { telegram: 'cap' };
    const done = [], t = now.getTime();
    const idx = await getJson('/api/index-score');

    // 1. the market changes emotion (two readings in a row)
    if (idx && idx.ok && Number.isFinite(Number(idx.score))) {
      const score = Math.round(Number(idx.score)), mood = idx.mood || T.moodFromScore(score);
      const prev = await getState('reading'), posted = await getState('mood');
      await setState('reading', mood);
      if (!posted) await setState('mood', mood);
      else if (prev && prev.value === mood && posted.value !== mood && t - new Date(posted.at).getTime() >= MIN_GAP_MIN * 60000) {
        await setState('mood', mood);
        await post('mood', mood, `${site}/api/og?t=${t}`, T.moodCaption({ from: posted.value, mood, score, feeling: idx.emotion }), open('/dashboard?source=telegram'));
        done.push('mood:' + mood);
      }
    }

    // 2. top coins that moved hard
    const top = await getJson('/api/top-coins');
    const coins = (Array.isArray(top) ? top : []).map(c => ({ id: c.id, symbol: String(c.symbol || '').toUpperCase(), change24: Number(c.price_change_percentage_24h_in_currency ?? c.change ?? 0) }));
    let posted = 0;
    for (const c of bigMovers(coins)) {
      if (posted >= COINS_PER_RUN || n + done.length >= DAILY_CAP) break;
      const key = 'coin:' + c.id, st = await getState(key);
      if (st && t - new Date(st.at).getTime() < COIN_GAP_H * 3600000) continue;
      const d = await getJson(`/api/coin-mood?id=${encodeURIComponent(c.id)}`);
      if (!d || !d.ok) continue;
      await setState(key, String(c.change24));
      await post('coin', c.id, `${site}/api/og-coin?id=${encodeURIComponent(c.id)}&t=${t}`, T.coinCaption(d), open(`/c/${encodeURIComponent(c.id)}?t=${t}`, `See $${d.coin.symbol} live`));
      done.push('coin:' + c.symbol);
      posted++;
    }

    // 3. the morning digest
    const clock = laClock(now);
    if (clock.hour === DIGEST_HOUR_LA && idx && idx.ok && n + done.length < DAILY_CAP) {
      const st = await getState('digest');
      if (!st || st.value !== clock.day) {
        await setState('digest', clock.day);
        const score = Math.round(Number(idx.score)), mood = idx.mood || T.moodFromScore(score);
        const list = coins.filter(c => !STABLE.has(c.symbol.toLowerCase())).map(c => ({ symbol: c.symbol, change: c.change24 })).sort((a, b) => b.change - a.change);
        await post('digest', clock.day, `${site}/api/og?t=${t}`, T.digestCaption({ mood, score, feeling: idx.emotion, top: list.slice(0, 3).filter(c => c.change > 0), bottom: list.slice(-3).reverse().filter(c => c.change < 0) }), open('/dashboard?source=telegram'));
        done.push('digest');
      }
    }
    return { telegram: done.length ? 'sent' : 'quiet', done };
  }

  /* ---------- the bot ---------- */
  async function resolveCoin(q) {
    const sym = String(q || '').trim().toLowerCase().replace(/^\$/, '').replace(/[^a-z0-9.-]/g, '').slice(0, 20);
    if (!sym) return null;
    const d = await getJson(`/api/coin-search?q=${encodeURIComponent(sym)}`);
    const list = (d && d.coins || []).filter(c => String(c.symbol).toLowerCase() === sym || c.id === sym);
    return list[0] || null;
  }
  async function replyMood(chat) {
    const d = await getJson('/api/index-score');
    if (!d || !d.ok) return sendText(chat, 'The index is warming up. Try again in a minute.');
    return sendPhoto(chat, `${site}/api/og?t=${Date.now()}`, T.moodCaption({ mood: d.mood, score: Math.round(d.score), feeling: d.emotion }), open('/dashboard?source=telegram'));
  }
  async function replyCoin(chat, q) {
    if (!q) return sendText(chat, 'Which coin? Try <code>/coin sol</code>');
    const c = await resolveCoin(q);
    if (!c) return sendText(chat, `I couldn't find <b>${T.esc(q)}</b>. Try the symbol, like <code>/coin btc</code>.`);
    const d = await getJson(`/api/coin-mood?id=${encodeURIComponent(c.id)}`), t = Date.now();
    if (!d || !d.ok) return sendText(chat, `No market data for <b>${T.esc(c.symbol)}</b> right now.`);
    return sendPhoto(chat, `${site}/api/og-coin?id=${encodeURIComponent(c.id)}&t=${t}`, T.coinCaption(d), open(`/c/${encodeURIComponent(c.id)}?t=${t}`, `See $${d.coin.symbol} live`));
  }
  async function answerInline(q) {
    const results = [], t = Date.now();
    const c = q.query ? await resolveCoin(q.query) : null;
    if (c) {
      const d = await getJson(`/api/coin-mood?id=${encodeURIComponent(c.id)}`);
      const line = d && d.ok ? `$${d.coin.symbol} feels ${d.mood.name} (${d.mood.score}/100)` : `$${String(c.symbol).toUpperCase()} on WojakMeter`;
      results.push({ type: 'article', id: 'coin-' + c.id, title: line, description: 'Send this coin\'s emotion card',
        input_message_content: { message_text: `${T.esc(line)}\n${site}/c/${encodeURIComponent(c.id)}?t=${t}`, parse_mode: 'HTML', link_preview_options: { prefer_large_media: true } } });
    }
    const m = await getJson('/api/index-score');
    if (m && m.ok) {
      const line = `The crypto market feels ${T.moodName(m.mood)} (${Math.round(m.score)}/100)${m.emotion && m.emotion.label ? ' · ' + m.emotion.label : ''}`;
      results.push({ type: 'article', id: 'mood-' + m.mood, title: line, description: 'Send the market\'s emotion card',
        input_message_content: { message_text: `${T.esc(line)}\n${site}/share?t=${t}`, parse_mode: 'HTML', link_preview_options: { prefer_large_media: true } } });
    }
    return tg('answerInlineQuery', { inline_query_id: q.id, results, cache_time: 60 });
  }
  async function handle(u) {
    if (u.inline_query) return answerInline(u.inline_query);
    const msg = u.message;
    if (!msg || !msg.chat || !msg.text) return;
    const cmd = T.parseCommand(msg.text), chat = msg.chat.id;
    log.log(`[telegram] ${msg.chat.type || 'chat'} ${chat}: ${String(msg.text).slice(0, 40)}`);
    if (!cmd || cmd[0] === 'start' || cmd[0] === 'help') return sendText(chat, T.HELP.replace('{bot}', state.username || 'WojakMeterBot') + T.FOOTER);
    if (cmd[0] === 'mood') return replyMood(chat);
    if (cmd[0] === 'coin' || cmd[0] === 'c') return replyCoin(chat, cmd[1]);
  }

  // Long polling: one request open at a time, Telegram answers as soon as something arrives
  async function poll() {
    let offset = 0;
    state.polling = true;
    while (state.polling) {
      try {
        const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'inline_query'] }, 60000);
        for (const u of updates) {
          offset = u.update_id + 1;
          try { await handle(u); }
          catch (e) {
            log.error('[telegram] reply:', e.message);
            const chat = u.message && u.message.chat && u.message.chat.id;
            if (chat) await sendText(chat, 'Something went wrong on my side. Try again in a minute.').catch(() => {});
          }
        }
      } catch (e) {
        state.lastError = e.message;
        // a webhook left over from the old bot blocks getUpdates: remove it once
        if (/webhook/i.test(e.message)) { log.warn('[telegram] a webhook was set (old bot?): removing it to use polling'); await tg('deleteWebhook', {}).catch(() => {}); continue; }
        // 409 "terminated by other getUpdates request": another copy of a bot is using this same token
        if (/Conflict|other getUpdates/i.test(e.message)) log.error('[telegram] another program is reading this bot\'s messages with the same token (an old deploy or service still running?). Stop it so this one can answer.');
        else log.error('[telegram] polling:', e.message);
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  }

  async function start() {
    if (!token) { log.log('[telegram] off: no TELEGRAM_BOT_TOKEN'); return; }
    try {
      const me = await tg('getMe');
      state.username = me.username;
      await tg('setMyCommands', { commands: [{ command: 'mood', description: 'The market\'s emotion right now' }, { command: 'coin', description: 'How one coin feels: /coin sol' }, { command: 'help', description: 'What this bot does' }] }).catch(() => {});
      log.log(`[telegram] @${me.username} ready · channel ${channel || '(none)'}`);
    } catch (e) { state.lastError = e.message; log.error('[telegram] cannot start:', e.message); return; }
    poll();
    const tick = async () => {
      try { const r = await look(); state.lastLook = { at: new Date().toISOString(), ...r }; if (r.done && r.done.length) log.log('[telegram]', r.done.join(' ')); }
      catch (e) { state.lastError = e.message; log.error('[telegram] channel:', e.message); }
    };
    setTimeout(tick, 30000);
    setInterval(tick, LOOK_MS);
  }

  return { start, look, handle, health: () => ({ ...state, channel: channel || null }) };
}

module.exports = { createTelegram, laClock, bigMovers, STABLE };
