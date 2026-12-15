'use strict';

// ===============================
// TELEGRAM — the texts (HTML) the channel and the bot send.
// Pure functions: tested in test/telegram.test.js.
// ===============================

const MOOD_NAME = { frustration: 'Frustration', concern: 'Concern', doubt: 'Doubt', neutral: 'Neutral', optimism: 'Optimism', content: 'Content', euphoria: 'Euphoria' };
const MOOD_DOT = { frustration: '🔴', concern: '🟠', doubt: '🟤', neutral: '⚪', optimism: '🟢', content: '🟢', euphoria: '💚' };
const moodName = k => MOOD_NAME[k] || 'Neutral';
const moodFromScore = s => s >= 85 ? 'euphoria' : s >= 70 ? 'content' : s >= 60 ? 'optimism' : s >= 45 ? 'neutral' : s >= 35 ? 'doubt' : s >= 20 ? 'concern' : 'frustration';
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pct = n => (n >= 0 ? '+' : '−') + Math.abs(Number(n) || 0).toFixed(1) + '%';
const FOOTER = '\n\n<i>The Crypto Emotion Index · not financial advice</i>';

const HELP = [
  '<b>WojakMeter</b> · The Crypto Emotion Index',
  'How the crypto market feels, live.',
  '',
  '/mood · the market\'s emotion right now',
  '/coin sol · how one coin feels (any symbol)',
  '',
  'Tip: in any chat type <code>@{bot} btc</code> to share a coin card.'
].join('\n');

function moodCaption({ from, mood, score, feeling }) {
  const lines = [`${MOOD_DOT[mood] || '⚪'} <b>Market mood: ${moodName(mood)}</b> · ${score}/100`];
  if (from && from !== mood) lines.push(`${moodName(from)} → ${moodName(mood)}`);
  if (feeling && feeling.label) lines.push(`Feeling: <b>${esc(feeling.label)}</b>${feeling.line ? ' · ' + esc(feeling.line) : ''}`);
  return lines.join('\n') + FOOTER;
}

function coinCaption({ coin, mood, feeling }) {
  const ch = Number(coin.change24) || 0;
  return [
    `${ch >= 0 ? '🚀' : '🩸'} <b>$${esc(coin.symbol)}</b> ${pct(ch)} in 24h`,
    `Feels <b>${esc(mood.name)}</b> (${mood.score}/100)${feeling && feeling.label ? ' · ' + esc(feeling.label) : ''}`
  ].join('\n') + FOOTER;
}

function digestCaption({ mood, score, feeling, top, bottom }) {
  const row = c => `$${esc(c.symbol)} ${pct(c.change)}`;
  const lines = ['☀️ <b>Good morning, crypto.</b>', `The market feels <b>${moodName(mood)}</b> · ${score}/100${feeling && feeling.label ? ' (' + esc(feeling.label) + ')' : ''}`];
  if (top && top.length) lines.push('', '💚 Happiest: ' + top.map(row).join(' · '));
  if (bottom && bottom.length) lines.push('🔴 Most frustrated: ' + bottom.map(row).join(' · '));
  return lines.join('\n') + FOOTER;
}

/** "/coin sol" → ['coin','sol']; "/mood@WojakMeterBot" → ['mood','']; otherwise null */
function parseCommand(text) {
  const m = String(text || '').trim().match(/^\/([a-z]+)(?:@\w+)?(?:\s+(.+))?$/i);
  return m ? [m[1].toLowerCase(), (m[2] || '').trim()] : null;
}

module.exports = { moodName, moodFromScore, esc, pct, FOOTER, HELP, moodCaption, coinCaption, digestCaption, parseCommand };
