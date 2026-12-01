#!/usr/bin/env node
/**
 * the desk Oil Pulse: posts short market alerts in plain sentences.
 * Style contract: one fact, then one line of context. Normal case, everyday words, no hashtags, no editorializing.
 *
 * Channels (each arms independently via its secrets; zero-cost first):
 *   Telegram (FREE)  TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID  (@BotFather bot, add as channel admin)
 *   Bluesky  (FREE)  BSKY_HANDLE + BSKY_APP_PASSWORD        (Settings -> App Passwords)
 *   X        (PAID)  X_CONSUMER_KEY/X_CONSUMER_SECRET/X_ACCESS_TOKEN/X_ACCESS_TOKEN_SECRET
 *                    ($0.015/plain post pay-per-use; pulses carry no URLs to avoid the $0.20 URL rate;
 *                    account needs the "Automated" label)
 *
 * Modes:
 *   node scripts/oil-pulse.cjs                  -> pulse fresh CRIT intel items
 *   node scripts/oil-pulse.cjs --issue <md>     -> announce a published weekly issue (includes link)
 *
 * Exits 0 quietly when no channel is armed.
 *
 * Guardrails (2026-11-25, before X goes live):
 *   PULSE_OFF=1      kill switch: nothing posts on any channel (repo variable, flip from a phone)
 *   PULSE_X_LIVE=1   X posts for real; until then X runs in SHADOW mode: what it would have
 *                    posted is logged and kept in pulse-state.json (x_shadow, last 200); shadow needs no keys
 *   PULSE_X_WIRE=1   X may also repost CRIT wire headlines (default: X posts our own numbers only)
 *   PULSE_DRIVER=1   allow the model-written "driver" line (default off)
 *   Freshness: no instrument post when daily.json is older than 3 hours.
 *   Sanity: no post on impossible values or a Brent jump >12% vs the last alerted price
 *           (usually a contract roll or bad data); held items are logged, not posted.
 *   Banned phrases: process or desk-meta language never posts.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const STATE_FILE = path.join(ROOT, 'public', 'data', 'pulse-state.json');
const DAILY_CAP = parseInt(process.env.PULSE_DAILY_CAP || '10', 10);
const PER_RUN_CAP = 2;
const MAX_AGE_MS = 2 * 60 * 60 * 1000; // only pulse items <2h old

function pct(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

async function postTweet(text) {
  var oauth = {
    oauth_consumer_key: process.env.X_CONSUMER_KEY,
    oauth_nonce: crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: process.env.X_ACCESS_TOKEN,
    oauth_version: '1.0',
  };
  var url = 'https://api.twitter.com/2/tweets';
  var paramStr = Object.keys(oauth).sort().map(k => pct(k) + '=' + pct(oauth[k])).join('&');
  var base = 'POST&' + pct(url) + '&' + pct(paramStr);
  var signingKey = pct(process.env.X_CONSUMER_SECRET) + '&' + pct(process.env.X_ACCESS_TOKEN_SECRET);
  oauth.oauth_signature = crypto.createHmac('sha1', signingKey).update(base).digest('base64');
  var header = 'OAuth ' + Object.keys(oauth).sort().map(k => pct(k) + '="' + pct(oauth[k]) + '"').join(', ');

  var res = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': header, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text }),
  });
  var body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('X API ' + res.status + ': ' + JSON.stringify(body).slice(0, 300));
  return body.data && body.data.id;
}

async function postTelegram(text, withLink) {
  var res = await fetch('https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: text, disable_web_page_preview: !withLink }),
  });
  var body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) throw new Error('Telegram ' + res.status + ': ' + JSON.stringify(body).slice(0, 200));
  return 'tg:' + (body.result && body.result.message_id);
}

async function postBluesky(text) {
  var sess = await fetch('https://bsky.social/xrpc/com.atproto.server.createSession', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: process.env.BSKY_HANDLE, password: process.env.BSKY_APP_PASSWORD }),
  });
  var auth = await sess.json();
  if (!sess.ok) throw new Error('Bluesky auth ' + sess.status);
  var res = await fetch('https://bsky.social/xrpc/com.atproto.repo.createRecord', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + auth.accessJwt },
    body: JSON.stringify({
      repo: auth.did,
      collection: 'app.bsky.feed.post',
      record: { '$type': 'app.bsky.feed.post', text: text.slice(0, 300), createdAt: new Date().toISOString() },
    }),
  });
  var body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('Bluesky post ' + res.status + ': ' + JSON.stringify(body).slice(0, 200));
  return 'bsky:' + (body.uri || '').split('/').pop();
}

function channels() {
  var ch = [];
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID)
    ch.push({ name: 'telegram', send: (t, link) => postTelegram(link ? t + '\n\n' + utm(link, 'telegram') : t, !!link) });
  if (process.env.BSKY_HANDLE && process.env.BSKY_APP_PASSWORD)
    ch.push({ name: 'bluesky', send: (t, link) => postBluesky(link ? t + '\n\n' + utm(link, 'bluesky') : t) });
  var xKeys = process.env.X_CONSUMER_KEY && process.env.X_CONSUMER_SECRET && process.env.X_ACCESS_TOKEN && process.env.X_ACCESS_TOKEN_SECRET;
  var xLive = process.env.PULSE_X_LIVE === '1';
  // Shadow mode needs no keys: until PULSE_X_LIVE=1 every would-be X post is only logged, so the
  // voice can be reviewed and tuned before any account or credit exists. Live mode needs the keys.
  if (!xLive || xKeys)
    ch.push({ name: 'x', send: (t, link, kind) => {
      var wireOff = kind === 'wire' && process.env.PULSE_X_WIRE !== '1';       // X posts our own numbers only
      var body = link ? t + '\n\n' + utm(link, 'x') : t;
      if (!xLive) {
        // In shadow, wire headlines are logged too (marked off) so the owner can judge them.
        X_SHADOW.push({ at: new Date().toISOString(), kind: kind || 'instrument', off: wireOff || undefined, cost: link ? 0.2 : 0.015, text: body });
        console.log('[x-shadow' + (wireOff ? ' wire-off' : '') + '] ' + body);
        return 'x-shadow';
      }
      if (wireOff) return null;
      return postTweet(body);
    } });
  return ch;
}

var DRY = process.argv.includes('--dry-run');
var X_SHADOW = [];
function utm(link, src) { return link + (link.indexOf('?') >= 0 ? '&' : '?') + 'utm_source=' + src + '&utm_medium=social&utm_campaign=pulse'; }
// Process or desk-meta language never posts (editorial doctrine 2026-09-08).
var BANNED = /\b(we were late|our pipeline|data feed|cron|scraper|methodology change|missed (?:the|our) (?:issue|monday)|publish(?:ing)? schedule|cadence|apolog)/i;

async function broadcast(text, link, kind) {
  if (BANNED.test(text)) { console.log('[held: banned phrase] ' + text); return []; }
  if (DRY) { console.log('[dry-run] ' + text + (link ? ' | ' + link : '')); return ['dry']; }
  var sent = [];
  for (var c of channels()) {
    try { var r = await c.send(text, link, kind); if (r != null) sent.push(r); }
    catch (e) { console.error(c.name + ' failed: ' + e.message); }
  }
  return sent;
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return { posted: {}, counts: {} }; }
}
function saveState(st) {
  // prune: keep last 300 hashes
  var keys = Object.keys(st.posted);
  if (keys.length > 300) {
    keys.sort((a, b) => (st.posted[a] < st.posted[b] ? -1 : 1));
    keys.slice(0, keys.length - 300).forEach(k => delete st.posted[k]);
  }
  fs.writeFileSync(STATE_FILE, JSON.stringify(st));
}

// Voice (owner, 2026-12-01): plain sentences a non-trader can read. One fact, then one line
// of context. Normal case, everyday words, no hashtags, no links, no semicolon chains.
function fmtPlain(text) {
  var t = String(text).replace(/https?:\/\/\S+/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > 275 ? t.slice(0, 272).replace(/\s+\S*$/, '') + '...' : t;
}
// "$88" for a round price, "$88.42" otherwise; "1.1" for a count of millions.
function px(n) { return '$' + (+n).toFixed(2).replace(/\.00$/, ''); }
function mil(n) { return Math.abs(+n).toFixed(1).replace(/\.0$/, ''); }
function shortDate(iso) { return new Date(iso + (String(iso).length <= 10 ? 'T12:00:00Z' : '')).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); }

function hash(s) {
  return crypto.createHash('sha256').update(s.toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex').slice(0, 16);
}

async function main() {
  if (process.env.PULSE_OFF === '1') { console.log('Oil Pulse OFF (PULSE_OFF=1): nothing posts.'); return; }
  if (DRY && channels().length === 0) {
    // dry-run works unarmed
  } else if (channels().length === 0) {
    console.log('Oil Pulse NOT ARMED (no channel secrets). Free channels: TELEGRAM_BOT_TOKEN+TELEGRAM_CHAT_ID, or BSKY_HANDLE+BSKY_APP_PASSWORD. Paid: the four X_* secrets.');
    process.exit(0);
  }

  var args = process.argv.slice(2);
  var issueIdx = args.indexOf('--issue');

  if (issueIdx >= 0) {
    // Weekly issue announcement: one URL post per week is worth the $0.20 rate.
    var file = args[issueIdx + 1];
    var md = fs.readFileSync(file, 'utf8');
    var title = (md.match(/^title:\s*"(.+)"/m) || [])[1] || path.basename(file, '.md');
    var slug = path.basename(file, '.md');
    var text = fmtPlain('This week from Crude Signal: ' + title).slice(0, 200);
    var link = 'https://' + 'crude' + 'signal' + '.io' + '/posts/' + slug;
    var ids = await broadcast(text, link, 'issue');
    if (X_SHADOW.length) { var st0 = loadState(); st0.x_shadow = (st0.x_shadow || []).concat(X_SHADOW).slice(-200); saveState(st0); }
    console.log('Issue announced: ' + (ids.join(', ') || 'no channel succeeded'));
    return;
  }

  // Alert mode: instrument alerts first (unique to us), wire CRIT items as filler.
  var daily = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'daily.json'), 'utf8'));
  var st = loadState();
  st.last = st.last || {};
  var today = new Date().toISOString().slice(0, 10);
  var usedToday = st.counts[today] || 0;
  if (usedToday >= DAILY_CAP) { console.log('Daily pulse cap reached (' + DAILY_CAP + ').'); return; }

  var L = daily.latest || {};
  var day = Math.floor((Date.now() - new Date('2026-02-28').getTime()) / 864e5);
  var instrument = [];
  var ageH = daily.updated ? (Date.now() - new Date(daily.updated).getTime()) / 36e5 : 99;
  var sane = !(L.brent != null && (L.brent < 20 || L.brent > 250)) && !(L.crisis_score != null && (L.crisis_score < 0 || L.crisis_score > 100));
  var lastBrent = st.last.brent_px;
  var jump = L.brent != null && lastBrent ? Math.abs(L.brent / lastBrent - 1) : 0;
  var hold = ageH > 3 ? 'data ' + ageH.toFixed(1) + 'h old' : !sane ? 'value out of range' : jump > 0.12 ? 'Brent moved ' + (jump * 100).toFixed(0) + '% vs last alert' : null;
  if (hold) console.log('[held: ' + hold + '] no instrument posts this run');

  // 1. Crisis score moved >=5 pts since last alerted
  if (L.crisis_score != null) {
    var prevScore = st.last.score;
    if (prevScore == null) { st.last.score = L.crisis_score; }
    else if (Math.abs(L.crisis_score - prevScore) >= 5) {
      var dir = L.crisis_score > prevScore ? '↑ UP' : '↓ DN';
      instrument.push({ key: 'score:' + L.crisis_score, text:
        'The Hormuz crisis score is now ' + L.crisis_score + ' out of 100, ' + dir + ' ' + Math.abs(L.crisis_score - prevScore) +
        ' from ' + prevScore + '.\n\nBrent is ' + px(L.brent) + '. Day ' + day + ' of the crisis.',
        commit: function () { st.last.score = L.crisis_score; } });
    }
  }
  // 2. Brent crossed a $5 level since last alerted
  if (L.brent != null) {
    var lvl = Math.floor(L.brent / 5) * 5;
    var prevLvl = st.last.brent_lvl;
    if (prevLvl == null) { st.last.brent_lvl = lvl; }
    else if (lvl !== prevLvl) {
      var dirB = lvl > prevLvl ? 'rose above' : 'fell below';
      var crossed = lvl > prevLvl ? lvl : prevLvl;
      instrument.push({ key: 'brent:' + lvl + ':' + (lvl > prevLvl), text:
        'Brent crude just ' + dirB + ' $' + crossed + '. It is ' + px(L.brent) + ' now.' +
        '\n\nUS crude is ' + px(L.wti) + '. Day ' + day + ' of the Hormuz crisis.',
        commit: function () { st.last.brent_lvl = lvl; } });
    }
  }
  // 3. Attacked-vessel count rose
  var atk = daily.vessels_attacked && daily.vessels_attacked.count;
  if (atk != null) {
    var prevAtk = st.last.attacked;
    if (prevAtk == null || atk < prevAtk) { st.last.attacked = atk; }   // a lower count means the tally was revised: follow it quietly
    else if (atk > prevAtk) {
      instrument.push({ key: 'atk:' + atk, text:
        atk + ' vessels have now been attacked near Hormuz since Feb 28, up from ' + prevAtk + '.' +
        '\n\nBrent is ' + px(L.brent) + '. Day ' + day + ' of the crisis.',
        commit: function () { st.last.attacked = atk; } });
    }
  }
  // 4. Crisis day milestone (every 10 days) — de-escalation-era framing:
  // "blockade day" is stale copy now that the strait is open-but-contested.
  var sdDay = Math.max(1, Math.floor((Date.now() - new Date('2026-06-28').getTime()) / 864e5) + 1);
  if (day > 0 && day % 10 === 0 && st.last.milestone !== day) {
    instrument.push({ key: 'day:' + day, text:
      'Day ' + day + ' of the Hormuz crisis.' +
      '\n\nBrent is ' + px(L.brent) + '.' + (L.crisis_score != null ? ' The crisis score is ' + L.crisis_score + ' out of 100.' : ''),
      commit: function () { st.last.milestone = day; } });
  }

  // 5. Synthesis driver changed — our best content, already written hourly by
  // the desk LLM: one sentence connecting the top story to the price. Post it
  // when it changes (dedupe on text hash).
  var drv = process.env.PULSE_DRIVER === '1' && daily.synthesis && daily.synthesis.driver;
  if (drv && drv.length > 30) {
    var dh = hash(drv);
    if (st.last.driver !== dh) {
      if (st.last.driver == null) { st.last.driver = dh; }
      else {
        instrument.push({ key: 'drv:' + dh, text:
          drv.replace(/[.\s]+$/, '') + '.' + (L.brent != null ? '\n\nBrent is ' + px(L.brent) + '.' : ''),
          commit: function () { st.last.driver = dh; } });
      }
    }
  }

  // 6. WPSR print landed (the racer publishes minutes after 10:30 ET Wed) —
  // the weekly speed moment.
  try {
    var w = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'wpsr.json'), 'utf8'));
    if (w && w.period && w.crude && st.last.wpsr !== w.period) {
      if (st.last.wpsr == null) { st.last.wpsr = w.period; }
      else {
        var moved = function (d) { return (d < 0 ? 'fell ' : 'rose ') + mil(d) + ' million barrels'; };
        var others = [w.gasoline ? 'Gasoline ' + moved(w.gasoline.delta) : null, w.distillate ? 'Diesel and heating oil ' + moved(w.distillate.delta) : null].filter(Boolean);
        instrument.push({ key: 'wpsr:' + w.period, text:
          'US oil stockpiles ' + moved(w.crude.delta) + ' in the week to ' + shortDate(w.period) + ', to ' + mil(w.crude.level) + ' million.' +
          (others.length ? '\n\n' + others.join('. ') + '.' : ''),
          commit: function () { st.last.wpsr = w.period; } });
      }
    }
  } catch (e) {}

  // 7. The Hormuz reopening odds moved >=5 pts (Polymarket top market).
  try {
    var od = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data', 'odds.json'), 'utf8'));
    var m0 = od && od.markets && od.markets[0];
    if (m0 && /hormuz|strait/i.test(m0.question) && m0.yes_pct != null) {
      var prevOdds = st.last.odds;
      if (prevOdds == null) { st.last.odds = m0.yes_pct; }
      else if (Math.abs(m0.yes_pct - prevOdds) >= 5) {
        instrument.push({ key: 'odds:' + m0.yes_pct, text:
          'Traders now put the odds at ' + m0.yes_pct + '% that ' + m0.question.replace(/\?\s*$/, '').replace(/^Will\s+/i, '') + ', ' +
          (m0.yes_pct > prevOdds ? '↑ UP' : '↓ DN') + ' from ' + prevOdds + '%' + (st.last.odds_at ? ' on ' + shortDate(st.last.odds_at) : '') + '.' +
          (L.brent != null ? '\n\nBrent is ' + px(L.brent) + '.' : ''),
          commit: function () { st.last.odds = m0.yes_pct; st.last.odds_at = new Date().toISOString(); } });
      }
    }
  } catch (e) {}

  var now = Date.now();
  var wire = (daily.intel || [])
    .filter(i => i.severity === 'CRIT' && i.text && i.date)
    .filter(i => now - new Date(i.date).getTime() < MAX_AGE_MS)
    .filter(i => !st.posted[hash(i.text)])
    .map(i => ({ key: i.text, text: null, raw: i.text }));

  var gapH = st.last_run ? (Date.now() - new Date(st.last_run).getTime()) / 36e5 : 1e9;
  st.last_run = new Date().toISOString();
  if (gapH > 48) {
    instrument.forEach(c => { if (c.commit) c.commit(); });
    (daily.intel || []).forEach(i => { if (i.text) st.posted[hash(i.text)] = st.posted[hash(i.text)] || new Date().toISOString(); });
    if (L.brent != null) st.last.brent_px = +L.brent;
    if (atk != null) st.last.attacked = atk;
    saveState(st);
    console.log('Baselines re-seeded after a ' + (gapH > 1e8 ? 'first' : gapH.toFixed(0) + 'h') + ' gap; nothing posts this run.');
    return;
  }
  if (hold) instrument = [];
  // Instrument alerts are remembered per day, so a level or score that comes back on a later
  // day can alert again (the same value was once blocked forever by its old hash).
  instrument.forEach(c => { c.kind = 'instrument'; c.key = c.key + ':' + today; });
  wire.forEach(c => { c.kind = 'wire'; });
  var candidates = instrument.concat(wire);

  var sent = 0;
  var stateDirty = instrument.length === 0 && Object.keys(st.last).length > 0 ? false : true;
  for (var i = 0; i < candidates.length && sent < PER_RUN_CAP && usedToday + sent < DAILY_CAP; i++) {
    var c = candidates[i];
    var text = fmtPlain(c.raw || c.text);
    if (text.length < 20) continue;
    if (st.posted[hash(c.key)]) continue;
    var ids = await broadcast(text, null, c.kind);
    if (ids.length === 0) { console.error('All channels failed; stopping this run.'); break; }
    st.posted[hash(c.key)] = new Date().toISOString();
    if (c.commit) c.commit();
    sent++;
    console.log('Alert [' + ids.join(', ') + ']: ' + text.slice(0, 80));
  }
  st.counts = {};
  st.counts[today] = usedToday + sent;
  if (!hold && L.brent != null && sent > 0) st.last.brent_px = +L.brent;
  if (X_SHADOW.length) st.x_shadow = (st.x_shadow || []).concat(X_SHADOW).slice(-200);
  saveState(st); // always persist: baselines (st.last) seed on first run
  console.log('Done: ' + sent + ' alert(s) (' + instrument.length + ' instrument, ' + wire.length + ' wire candidates), ' + (usedToday + sent) + '/' + DAILY_CAP + ' today.');
}

main().catch(function (e) { console.error(e.message || e); process.exit(1); });
