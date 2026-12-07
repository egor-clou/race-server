import express from 'express';
import crypto from 'crypto';
import pg from 'pg';

const { BOT_TOKEN, DATABASE_URL, PUBLIC_URL, WEBAPP_URL, WEBHOOK_SECRET, SUPPORT_CONTACT } = process.env;
const API = `https://api.telegram.org/bot${BOT_TOKEN}`;
const db = new pg.Pool({ connectionString: DATABASE_URL, ssl: process.env.PGSSL === 'on' ? { rejectUnauthorized: false } : false });

// Каталог живёт ТОЛЬКО на сервере: цену и награду с телефона подменить нельзя.
const CATALOG = {
  coins_s: { title: '5 000 монет', desc: 'Малый пакет монет', stars: 25, grant: { coins: 5000 } },
  coins_m: { title: '30 000 монет', desc: 'Средний пакет монет', stars: 100, grant: { coins: 30000 } },
  coins_l: { title: '150 000 монет', desc: 'Большой пакет монет', stars: 400, grant: { coins: 150000 } },
  starter: { title: 'Стартовый набор', desc: 'Машина Dust Rally и 10 000 монет', stars: 150, grant: { coins: 10000, car: 'rally' } },
};

const tg = async (method, body) => {
  const r = await fetch(`${API}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json();
};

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

// Проверка, что запрос пришёл из настоящего Телеграма (подпись initData)
function auth(q, s, n) {
  try {
    const p = new URLSearchParams(q.get('X-Init-Data') || '');
    const hash = p.get('hash');
    p.delete('hash');
    const str = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const h = crypto.createHmac('sha256', secret).update(str).digest('hex');
    if (!hash || hash.length !== h.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(h))) throw 0;
    if (Date.now() / 1000 - Number(p.get('auth_date')) > 86400) throw 0;
    q.uid = JSON.parse(p.get('user')).id;
    n();
  } catch (e) {
    s.status(401).json({ error: 'auth' });
  }
}

app.get('/api/catalog', (q, s) => s.json(Object.entries(CATALOG).map(([sku, i]) => ({ sku, title: i.title, desc: i.desc, stars: i.stars }))));

app.get('/api/me', auth, async (q, s) => {
  const p = await db.query('select state from players where id=$1', [q.uid]);
  const g = await db.query('select id, grant from grants where user_id=$1 and not applied order by id', [q.uid]);
  s.json({ state: p.rows[0]?.state || null, grants: g.rows });
});

app.post('/api/save', auth, async (q, s) => {
  const st = q.body.state;
  if (!st || typeof st !== 'object') return s.status(400).json({ error: 'state' });
  await db.query('insert into players(id,state) values($1,$2) on conflict(id) do update set state=$2, updated=now()', [q.uid, st]);
  s.json({ ok: true });
});

app.post('/api/ack', auth, async (q, s) => {
  const ids = (q.body.ids || []).map(Number).filter(Number.isInteger);
  await db.query('update grants set applied=true where user_id=$1 and id=any($2::int[])', [q.uid, ids]);
  s.json({ ok: true });
});

app.post('/api/invoice', auth, async (q, s) => {
  const it = CATALOG[q.body.sku];
  if (!it) return s.status(400).json({ error: 'sku' });
  const r = await tg('createInvoiceLink', {
    title: it.title, description: it.desc, payload: `${q.uid}:${q.body.sku}`,
    provider_token: '', currency: 'XTR', prices: [{ label: it.title, amount: it.stars }],
  });
  r.ok ? s.json({ link: r.result }) : s.status(500).json({ error: r.description });
});

const playKb = { inline_keyboard: [[{ text: '🏎 Играть', web_app: { url: WEBAPP_URL } }]] };

// Сюда Телеграм присылает сообщения боту и подтверждения оплаты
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
          // charge_id уникален: повторное уведомление не начислит награду второй раз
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
      else if (cmd === '/help') await tg('sendMessage', { chat_id: m.chat.id, text: 'Тренировка — гонка против бота.\nМагазин — запчасти и машины.\nЗадания — каждый день новые награды.\nГаз и тормоз — педали внизу экрана.', reply_markup: playKb });
      else if (cmd === '/paysupport') await tg('sendMessage', { chat_id: m.chat.id, text: `Вопросы по оплате: ${SUPPORT_CONTACT || 'напишите автору бота'}` });
    }
  } catch (e) { console.error(e); }
});

await db.query(`
  create table if not exists players(id bigint primary key, state jsonb, updated timestamptz default now());
  create table if not exists payments(charge_id text primary key, user_id bigint, sku text, stars int, created timestamptz default now());
  create table if not exists grants(id serial primary key, user_id bigint, sku text, grant jsonb, applied boolean default false, created timestamptz default now());
`);
console.log('webhook', await tg('setWebhook', { url: `${PUBLIC_URL}/webhook/${WEBHOOK_SECRET}`, allowed_updates: ['message', 'pre_checkout_query'] }));
await tg('setMyCommands', { commands: [
  { command: 'start', description: 'Начать игру' }, { command: 'help', description: 'Как играть' }, { command: 'paysupport', description: 'Помощь с оплатой' } ] });
app.listen(process.env.PORT || 3000, () => console.log('server up'));
