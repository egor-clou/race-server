import express from 'express';
import crypto from 'crypto';
import http from 'http';
import pg from 'pg';
import { WebSocketServer } from 'ws';

const { BOT_TOKEN, DATABASE_URL, PUBLIC_URL, WEBAPP_URL, WEBHOOK_SECRET, SUPPORT_CONTACT } = process.env;
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const db = new pg.Pool({ connectionString: DATABASE_URL, ssl: process.env.PGSSL === 'on' ? { rejectUnauthorized: false } : false });

// Каталог живёт ТОЛЬКО на сервере: цену и награду с телефона подменить нельзя.
const CATALOG = {
  coins_s: { title: '5 000 монет', desc: 'Малый пакет монет', stars: 25, grant: { coins: 5000 } },
  coins_m: { title: '30 000 монет', desc: 'Средний пакет монет', stars: 100, grant: { coins: 30000 } },
  coins_l: { title: '150 000 монет', desc: 'Большой пакет монет', stars: 400, grant: { coins: 150000 } },
  starter: { title: 'Стартовый набор', desc: 'Škoda Superb Cabrio и 10 000 монет', stars: 150, grant: { coins: 10000, car: 'superb' } },
};

const tg = async (method, body) => {
  const r = await fetch(`${API}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};

// Проверка подписи Телеграма. Возвращает id игрока или null.
function check(raw) {
  try {
    const p = new URLSearchParams(raw || '');
    const hash = p.get('hash');
    p.delete('hash');
    const str = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const h = crypto.createHmac('sha256', secret).update(str).digest('hex');
    if (!hash || hash.length !== h.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(h))) return null;
    if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) return null;
    return JSON.parse(p.get('user')).id;
  } catch (e) { return null; }
}
function auth(q, s, n) {
  const id = check(q.get('X-Init-Data'));
  if (!id) return s.status(401).json({ error: 'auth' });
  q.uid = id; n();
}

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use((q, s, n) => {
  s.set({
    'Access-Control-Allow-Origin': (WEBAPP_URL || '*').replace(/\/$/, ''),
    'Access-Control-Allow-Headers': 'Content-Type,X-Init-Data',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  q.method === 'OPTIONS' ? s.sendStatus(204) : n();
});
const wrap = f => (q, s) => f(q, s).catch(e => { console.error(e); s.status(500).json({ error: 'server' }); });

app.get('/', (q, s) => s.send('ok'));
app.get('/api/catalog', (q, s) => s.json(Object.entries(CATALOG).map(([sku, i]) => ({ sku, title: i.title, desc: i.desc, stars: i.stars }))));

// ---------- профиль и сохранения ----------
app.get('/api/me', auth, wrap(async (q, s) => {
  const p = await db.query('select state, nick from players where id=$1', [q.uid]);
  const g = await db.query('select id, grant from grants where user_id=$1 and not applied order by id', [q.uid]);
  s.json({ state: p.rows[0]?.state || null, nick: p.rows[0]?.nick || null, grants: g.rows });
}));
app.post('/api/save', auth, wrap(async (q, s) => {
  const st = q.body.state;
  if (!st || typeof st !== 'object') return s.status(400).json({ error: 'state' });
  await db.query('insert into players(id,state) values($1,$2) on conflict(id) do update set state=$2, updated=now()', [q.uid, st]);
  s.json({ ok: true });
}));
app.post('/api/ack', auth, wrap(async (q, s) => {
  const ids = (q.body.ids || []).map(Number).filter(Number.isInteger);
  await db.query('update grants set applied=true where user_id=$1 and id=any($2::int[])', [q.uid, ids]);
  s.json({ ok: true });
}));
app.post('/api/nick', auth, wrap(async (q, s) => {
  const n = String(q.body.nick || '').trim();
  if (!/^[\wа-яёА-ЯЁ]{3,16}$/.test(n)) return s.status(400).json({ error: 'bad' });
  try {
    await db.query('insert into players(id,nick) values($1,$2) on conflict(id) do update set nick=$2', [q.uid, n]);
    s.json({ ok: true });
  } catch (e) { s.status(409).json({ error: 'taken' }); }
}));

// ---------- друзья ----------
app.get('/api/search', auth, wrap(async (q, s) => {
  const t = String(q.query.q || '').trim().toLowerCase().replace(/[%_]/g, '');
  if (t.length < 2) return s.json([]);
  const r = await db.query('select id, nick from players where lower(nick) like $1 and id<>$2 and nick is not null order by nick limit 10', [t + '%', q.uid]);
  s.json(r.rows.map(x => ({ id: String(x.id), nick: x.nick })));
}));
app.post('/api/friend/add', auth, wrap(async (q, s) => {
  const to = String(q.body.id || '');
  if (!/^\d+$/.test(to) || to === String(q.uid)) return s.status(400).json({ error: 'id' });
  const ex = await db.query('select 1 from friends where (a=$1 and b=$2) or (a=$2 and b=$1)', [q.uid, to]);
  if (!ex.rowCount) await db.query('insert into friends(a,b,st) values($1,$2,$3)', [q.uid, to, 'p']);
  push(to, { t: 'freq' });
  s.json({ ok: true });
}));
app.post('/api/friend/accept', auth, wrap(async (q, s) => {
  await db.query("update friends set st='a' where a=$1 and b=$2", [String(q.body.id || ''), q.uid]);
  s.json({ ok: true });
}));
app.get('/api/friends', auth, wrap(async (q, s) => {
  const f = await db.query("select p.id, p.nick from friends f join players p on p.id = case when f.a=$1 then f.b else f.a end where f.st='a' and (f.a=$1 or f.b=$1) order by p.nick", [q.uid]);
  const i = await db.query("select p.id, p.nick from friends f join players p on p.id=f.a where f.b=$1 and f.st='p'", [q.uid]);
  s.json({ friends: f.rows.map(x => ({ id: String(x.id), nick: x.nick, online: online.has(String(x.id)) })), incoming: i.rows.map(x => ({ id: String(x.id), nick: x.nick })) });
}));

// ---------- оплата Звёздами ----------
app.post('/api/invoice', auth, wrap(async (q, s) => {
  const it = CATALOG[q.body.sku];
  if (!it) return s.status(400).json({ error: 'sku' });
  const r = await tg('createInvoiceLink', {
    title: it.title, description: it.desc, payload: `${q.uid}:${q.body.sku}`,
    provider_token: '', currency: 'XTR', prices: [{ label: it.title, amount: it.stars }],
  });
  r.ok ? s.json({ link: r.result }) : s.status(500).json({ error: r.description });
}));

const playKb = { inline_keyboard: [[{ text: '🏎 Играть', web_app: { url: WEBAPP_URL } }]] };
app.post(`/webhook/${WEBHOOK_SECRET}`, async (q, s) => {
  s.sendStatus(200);
  const u = q.body;
  try {
    if (u.pre_checkout_query) {
      const c = u.pre_checkout_query, [uid, sku] = c.invoice_payload.split(':'), it = CATALOG[sku];
      const ok = it && String(c.from.id) === uid && c.currency === 'XTR' && c.total_amount === it.stars;
      await tg('answerPreCheckoutQuery', { pre_checkout_query_id: c.id, ok: !!ok, ...(ok ? {} : { error_message: 'Покупка недоступна' }) });
    }
    const m = u.message;
    if (m?.successful_payment) {
      const sp = m.successful_payment, [uid, sku] = sp.invoice_payload.split(':'), it = CATALOG[sku];
      if (it && String(m.from.id) === uid && sp.total_amount === it.stars) {
        const cl = await db.connect();
        try {
          await cl.query('begin');
          const ins = await cl.query('insert into payments(charge_id,user_id,sku,stars) values($1,$2,$3,$4) on conflict do nothing returning charge_id',
            [sp.telegram_payment_charge_id, uid, sku, sp.total_amount]);
          if (ins.rowCount) await cl.query('insert into grants(user_id,sku,grant) values($1,$2,$3)', [uid, sku, it.grant]);
          await cl.query('commit');
        } catch (e) { await cl.query('rollback'); throw e; } finally { cl.release(); }
        await tg('sendMessage', { chat_id: m.chat.id, text: 'Спасибо за покупку! ⭐ Откройте игру, награда уже ждёт.' });
      }
    } else if (m?.text) {
      const cmd = m.text.split(' ')[0].split('@')[0];
      if (cmd === '/start') await tg('sendMessage', { chat_id: m.chat.id, text: `Привет, ${m.from.first_name || 'гонщик'}! 🏁\nНажми «Играть» и гони!`, reply_markup: playKb });
      else if (cmd === '/help') await tg('sendMessage', { chat_id: m.chat.id, text: 'Тренировка — гонка против бота.\nМагазин — запчасти и машины.\nДрузья — гонки друг с другом.\nГаз и тормоз — педали внизу экрана.', reply_markup: playKb });
      else if (cmd === '/paysupport') await tg('sendMessage', { chat_id: m.chat.id, text: `Вопросы по оплате: ${SUPPORT_CONTACT || 'напишите автору бота'}` });
    }
  } catch (e) { console.error(e); }
});

// ---------- онлайн: приглашения и гонки в реальном времени (WebSocket) ----------
const online = new Map();   // id -> ws
const rooms = new Map();    // room id -> комната
const invites = new Map();  // "кому:от" -> данные приглашения
let waiting = null;         // игрок, ждущий случайного соперника
const MAX_MS = 450 / 3.6;   // быстрее этого ехать нельзя

function push(uid, msg) { const w = online.get(String(uid)); if (w && w.readyState === 1) w.send(JSON.stringify(msg)); }
function makeRoom(a, b, dist) {
  const id = crypto.randomBytes(6).toString('hex'), r = { id, a: a.uid, b: b.uid, dist, go: Date.now() + 4000, done: false };
  rooms.set(id, r); a.room = b.room = id; waiting = waiting === a.uid || waiting === b.uid ? null : waiting;
  const info = w => ({ nick: w.nick, car: w.car });
  push(a.uid, { t: 'start', room: id, dist, in: 4000, opp: info(b) });
  push(b.uid, { t: 'start', room: id, dist, in: 4000, opp: info(a) });
}
function endRoom(r, winner, why) {
  if (r.done) return;
  r.done = true;
  push(r.a, { t: 'end', winner, why }); push(r.b, { t: 'end', winner, why });
  for (const u of [r.a, r.b]) { const w = online.get(u); if (w) w.room = null; }
  setTimeout(() => rooms.delete(r.id), 5000);
}
async function areFriends(a, b) {
  const r = await db.query("select 1 from friends where st='a' and ((a=$1 and b=$2) or (a=$2 and b=$1))", [a, b]);
  return r.rowCount > 0;
}
async function onMsg(ws, m) {
  const d = Math.min(5000, Math.max(500, Number(m.dist) || 1000));
  if (m.car && typeof m.car === 'string') ws.car = m.car.slice(0, 12);
  if (m.t === 'ping') return;
  if (m.t === 'invite') {
    const to = String(m.to);
    if (!(await areFriends(ws.uid, to))) return push(ws.uid, { t: 'err', msg: 'Это не ваш друг' });
    if (!online.has(to)) return push(ws.uid, { t: 'err', msg: 'Друг сейчас не в сети' });
    invites.set(`${to}:${ws.uid}`, { dist: d, at: Date.now() });
    push(to, { t: 'invite', from: ws.uid, nick: ws.nick, dist: d });
    push(ws.uid, { t: 'sent' });
  } else if (m.t === 'accept') {
    const key = `${ws.uid}:${m.from}`, inv = invites.get(key), other = online.get(String(m.from));
    if (!inv || !other || Date.now() - inv.at > 120000) return push(ws.uid, { t: 'err', msg: 'Приглашение устарело' });
    invites.delete(key); makeRoom(other, ws, inv.dist);
  } else if (m.t === 'decline') {
    invites.delete(`${ws.uid}:${m.from}`); push(m.from, { t: 'declined', nick: ws.nick });
  } else if (m.t === 'find') {
    if (waiting && waiting !== ws.uid && online.has(waiting)) makeRoom(online.get(waiting), ws, d);
    else { waiting = ws.uid; push(ws.uid, { t: 'wait' }); }
  } else if (m.t === 'cancel') {
    if (waiting === ws.uid) waiting = null;
  } else if (m.t === 'pos') {
    const r = rooms.get(ws.room); if (!r || r.done) return;
    const dd = Math.max(0, Number(m.d) || 0), el = (Date.now() - r.go) / 1000;
    if (dd > MAX_MS * Math.max(el, 0) + 50) return;       // слишком далеко для такого времени — игнорируем
    push(r.a === ws.uid ? r.b : r.a, { t: 'opp', d: dd, v: Number(m.v) || 0 });
  } else if (m.t === 'fin') {
    const r = rooms.get(ws.room); if (!r || r.done) return;
    const el = (Date.now() - r.go) / 1000;
    if (el < r.dist / MAX_MS - 1) return;                  // невозможно быстро
    endRoom(r, ws.uid, 'finish');
  }
}
function leave(uid) {
  const w = online.get(uid), r = w && rooms.get(w.room);
  if (r && !r.done) endRoom(r, r.a === uid ? r.b : r.a, 'left');
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 });
wss.on('connection', async (ws, req) => {
  const uid = check(new URL(req.url, 'http://x').searchParams.get('d'));
  if (!uid) return ws.close();
  ws.uid = String(uid); ws.alive = true;
  const old = online.get(ws.uid); if (old && old !== ws) { leave(ws.uid); old.close(); }
  online.set(ws.uid, ws);
  const p = await db.query('select nick from players where id=$1', [uid]).catch(() => ({ rows: [] }));
  ws.nick = p.rows[0]?.nick || 'Игрок';
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', raw => { let m; try { m = JSON.parse(raw); } catch (e) { return; } onMsg(ws, m).catch(console.error); });
  ws.on('close', () => { if (online.get(ws.uid) === ws) { leave(ws.uid); online.delete(ws.uid); } if (waiting === ws.uid) waiting = null; });
});
setInterval(() => wss.clients.forEach(w => { if (!w.alive) return w.terminate(); w.alive = false; w.ping(); }), 30000);

await db.query(`
  create table if not exists players(id bigint primary key, state jsonb, updated timestamptz default now());
  alter table players add column if not exists nick text;
  create unique index if not exists players_nick_u on players(lower(nick));
  create table if not exists friends(a bigint, b bigint, st text, primary key(a,b));
  create table if not exists payments(charge_id text primary key, user_id bigint, sku text, stars int, created timestamptz default now());
  create table if not exists grants(id serial primary key, user_id bigint, sku text, grant jsonb, applied boolean default false, created timestamptz default now());
`);
console.log('webhook', await tg('setWebhook', { url: `${PUBLIC_URL}/webhook/${WEBHOOK_SECRET}`, allowed_updates: ['message', 'pre_checkout_query'] }));
await tg('setMyCommands', { commands: [
  { command: 'start', description: 'Начать игру' }, { command: 'help', description: 'Как играть' }, { command: 'paysupport', description: 'Помощь с оплатой' } ] });
server.listen(process.env.PORT || 3000, () => console.log('server up'));
