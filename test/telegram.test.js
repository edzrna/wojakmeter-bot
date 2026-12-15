'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const T = require('../telegram/text');
const { createTelegram, laClock, bigMovers } = require('../telegram');
const { createTestSql, quietLog } = require('./helpers');

test('texts: mood, coin, digest, commands', () => {
  const m = T.moodCaption({ from: 'doubt', mood: 'concern', score: 31, feeling: { label: 'Worry', line: 'Fear is <rising>' } });
  assert.match(m, /Market mood: Concern<\/b> · 31\/100/);
  assert.match(m, /Doubt → Concern/);
  assert.match(m, /&lt;rising&gt;/);
  assert.match(m, /not financial advice/);
  assert.match(T.coinCaption({ coin: { symbol: 'SOL', change24: -12.34 }, mood: { name: 'Frustration', score: 3 }, feeling: { label: 'Panic' } }), /\$SOL<\/b> −12\.3% in 24h/);
  assert.match(T.digestCaption({ mood: 'content', score: 72, top: [{ symbol: 'DOGE', change: 9 }], bottom: [] }), /Happiest: \$DOGE \+9\.0%/);
  for (const s of [m, T.HELP]) assert.ok(!/—/.test(s), 'no em dash');
  assert.deepEqual(T.parseCommand('/coin sol'), ['coin', 'sol']);
  assert.deepEqual(T.parseCommand('/mood@WojakMeterBot'), ['mood', '']);
  assert.equal(T.parseCommand('hola'), null);
});

test('big movers and the Los Angeles clock', () => {
  const list = bigMovers([{ symbol: 'BTC', change24: 3 }, { symbol: 'USDT', change24: 20 }, { symbol: 'SOL', change24: -9 }, { symbol: 'DOGE', change24: 15 }]);
  assert.deepEqual(list.map(c => c.symbol), ['DOGE', 'SOL']);
  assert.deepEqual(laClock(new Date('2026-12-15T15:05:00Z')), { day: '2026-12-15', hour: 7 });
});

// A fake wojakmeter.com + Telegram behind one fetch
function fakeWorld() {
  const sent = [];
  let index = { ok: true, score: 40, mood: 'doubt', emotion: { key: 'worry', label: 'Worry' } };
  let coins = [{ id: 'solana', symbol: 'sol', price_change_percentage_24h_in_currency: -11 }, { id: 'bitcoin', symbol: 'btc', price_change_percentage_24h_in_currency: 2 }];
  const json = (o) => ({ ok: true, status: 200, json: async () => o });
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    if (u.hostname === 'api.telegram.org') { const method = u.pathname.split('/').pop(); sent.push({ method, body: JSON.parse(opts.body) }); return json({ ok: true, result: { message_id: sent.length } }); }
    if (u.pathname === '/api/index-score') return json(index);
    if (u.pathname === '/api/top-coins') return json(coins);
    if (u.pathname === '/api/coin-mood') return json({ ok: true, coin: { symbol: 'SOL', change24: -11 }, mood: { name: 'Frustration', score: 4 }, feeling: { label: 'Panic' } });
    if (u.pathname === '/api/coin-search') return json({ coins: [{ id: 'solana', symbol: 'SOL' }] });
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { sent, fetchImpl, setIndex: (i) => { index = i; }, setCoins: (c) => { coins = c; } };
}

test('channel: mood change needs two readings and the gap; coins once per 12h', async () => {
  process.env.TELEGRAM_BOT_TOKEN = 'x'; process.env.TELEGRAM_CHANNEL = '@WojakMeter';
  const sql = await createTestSql();
  const w = fakeWorld();
  const tg = createTelegram({ sql, fetchImpl: w.fetchImpl, log: quietLog });
  const t0 = new Date('2026-12-15T20:00:00Z');
  let r = await tg.look(t0);                                   // seeds the mood, posts SOL (-11%)
  assert.deepEqual(r.done, ['coin:SOL']);
  w.setIndex({ ok: true, score: 25, mood: 'concern', emotion: { label: 'Fear' } });
  r = await tg.look(new Date(t0.getTime() + 15 * 60000));      // first reading of concern: waits
  assert.deepEqual(r.done, []);
  await sql`UPDATE tg_state SET at = NOW() - INTERVAL '2 hours' WHERE key = 'mood'`;
  r = await tg.look(new Date(t0.getTime() + 30 * 60000));      // second reading: posts
  assert.deepEqual(r.done, ['mood:concern']);
  const photo = w.sent.filter(s => s.method === 'sendPhoto').pop();
  assert.equal(photo.body.chat_id, '@WojakMeter');
  assert.match(photo.body.caption, /Doubt → Concern/);
  assert.match(photo.body.photo, /\/api\/og\?t=/);
  const posts = await sql`SELECT kind FROM tg_posts ORDER BY id`;
  assert.deepEqual(posts.map(p => p.kind), ['coin', 'mood']);
});

test('bot: /coin and /mood answer with the cards', async () => {
  process.env.TELEGRAM_BOT_TOKEN = 'x';
  const w = fakeWorld();
  const tg = createTelegram({ sql: null, fetchImpl: w.fetchImpl, log: quietLog });
  await tg.handle({ message: { chat: { id: 7 }, text: '/coin sol' } });
  await tg.handle({ message: { chat: { id: 7 }, text: '/mood' } });
  await tg.handle({ inline_query: { id: 'q', query: 'sol' } });
  assert.deepEqual(w.sent.map(s => s.method), ['sendPhoto', 'sendPhoto', 'answerInlineQuery']);
  assert.match(w.sent[0].body.photo, /og-coin\?id=solana/);
  assert.match(w.sent[1].body.caption, /Market mood: Doubt/);
});
