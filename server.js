/**
 * SENSHI — site de pedidos do cliente + painel ADM, com Postgres.
 *
 * Um único servidor Express:
 *  - Site do cliente em `/` (cardápio público, checkout, Pix/dinheiro/cartão)
 *  - Painel ADM em `/admin` (login, pedidos, cardápio, caixa, relatórios, config)
 *  - API pública em `/api/public/*` e API do ADM em `/api/admin/*`
 *  - Banco Postgres via DATABASE_URL (Railway: referenciar o Postgres do
 *    projeto "Senshi API" — Add a Variable Reference -> DATABASE_URL).
 *
 * Regras de negócio (as que o dono já confirmou):
 *  - Abre às 11h todos os dias; fecha 22h, exceto quarta e domingo (23h30).
 *  - Pedidos numerados por dia, do 1, zerando no dia seguinte.
 *  - Pix só é enviado depois que o cliente confirma que fez o Pix
 *    (declaração do cliente — o servidor não confere o Pix no banco).
 *  - Preço e total são calculados no servidor, nunca no que o navegador manda.
 *  - Modo da loja: "auto" (segue o horário), "open" (aberta à força) ou
 *    "closed" (fechada à força). O modo manual tem prioridade sobre o horário.
 */
'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const TZ = 'America/Maceio';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'senshi123';
const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || 'senshi-dev-secret-troque-em-producao';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && /railway|render|neon|supabase/i.test(process.env.DATABASE_URL)
    ? { rejectUnauthorized: false }
    : undefined,
});

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function signToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyToken(token) {
  if (!token) return null;
  const [body, sig] = String(token).split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  if (!safeEqual(sig, expect)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!p.exp || Date.now() > p.exp) return null;
    return p;
  } catch { return null; }
}

function defaultHours() {
  return [
    { open: '11:00', close: '23:30', closed: false }, // domingo
    { open: '11:00', close: '22:00', closed: false }, // segunda
    { open: '11:00', close: '22:00', closed: false }, // terça
    { open: '11:00', close: '23:30', closed: false }, // quarta
    { open: '11:00', close: '22:00', closed: false }, // quinta
    { open: '11:00', close: '22:00', closed: false }, // sexta
    { open: '11:00', close: '22:00', closed: false }, // sábado
  ];
}

/** Data/hora atuais no fuso da loja. Retorna { date: 'YYYY-MM-DD', weekday: 0-6, hhmm: 'HH:MM' }. */
function nowInTZ(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t).value;
  const y = get('year'), m = get('month'), d = get('day');
  // weekday via UTC date of the local Y/M/D
  const weekday = new Date(Date.UTC(+y, +m - 1, +d)).getUTCDay();
  return { date: `${y}-${m}-${d}`, weekday, hhmm: `${get('hour')}:${get('minute')}` };
}

function minutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

/** Status da loja a partir das configurações. Retorna { open, mode, reason, today }. */
function computeOpen(settings, now = nowInTZ()) {
  const hours = Array.isArray(settings.hours) && settings.hours.length === 7
    ? settings.hours : defaultHours();
  const today = hours[now.weekday] || { open: '11:00', close: '22:00', closed: false };
  const mode = settings.store_open || 'auto';
  if (mode === 'open') return { open: true, mode, reason: 'Aberta pelo ADM', today };
  if (mode === 'closed') return { open: false, mode, reason: 'Fechada pelo ADM', today };
  if (today.closed) return { open: false, mode, reason: 'Fechada hoje', today };
  const t = minutes(now.hhmm);
  if (t < minutes(today.open)) return { open: false, mode, reason: `Abre hoje às ${today.open}`, today };
  if (t >= minutes(today.close)) return { open: false, mode, reason: `Fechou às ${today.close}`, today };
  return { open: true, mode, reason: 'Aberto agora', today };
}

async function getSettings() {
  const { rows } = await pool.query('SELECT * FROM settings WHERE id = 1');
  if (!rows.length) throw new Error('settings not seeded');
  const s = rows[0];
  return {
    whatsapp: s.whatsapp,
    pix_key: s.pix_key,
    site_url: s.site_url || '',
    store_open: s.store_open || 'auto',
    hours: s.hours || defaultHours(),
    alert_sound: s.alert_sound || 'bip-duplo',
    alert_sound_on: s.alert_sound_on !== false,
    delivery_code: s.delivery_code || DELIVERY_CODE_DEFAULT,
  };
}

/* Pix copia-e-cola (BR Code) + QR Code, gerados no próprio site. */
function campoPix(id, valor) {
  const v = String(valor);
  return `${id}${String(v.length).padStart(2, '0')}${v}`;
}
function crc16Pix(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
function pixPayload(chave, valor, txid) {
  const gui = campoPix('00', 'br.gov.bcb.pix') + campoPix('01', String(chave).trim());
  let p = '';
  p += campoPix('00', '01');
  p += campoPix('26', gui);
  p += campoPix('52', '0000');
  p += campoPix('53', '986');
  if (valor != null && Number(valor) > 0) p += campoPix('54', Number(valor).toFixed(2));
  p += campoPix('58', 'BR');
  p += campoPix('59', 'SENSHI');
  p += campoPix('60', 'CORURIPE');
  p += campoPix('62', campoPix('05', String(txid || 'SENSHI').replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || 'SENSHI'));
  p += '6304';
  return p + crc16Pix(p);
}

/* Sons de alerta válidos (mesma lista do ADM). */
const SONS_ALERTA_VALIDOS = ['bip-duplo', 'apito', 'sino', 'bip-longo', 'toque-curto'];

/* Código de acesso do app do entregador (trocável no ADM, em Configurações). */
const DELIVERY_CODE_DEFAULT = 'entrega123';

/* Promoções: preço final de um item com a promoção aplicada. */
function precoComPromo(precoBase, promo) {
  if (!promo) return Math.round(Number(precoBase) * 100) / 100;
  // Aceita os dois formatos: linha do banco (snake_case) e promoOut (camelCase).
  const promoPrice = promo.promo_price != null ? promo.promo_price : promo.promoPrice;
  const discountPct = promo.discount_pct != null ? promo.discount_pct : promo.discountPct;
  if (promoPrice != null) return Math.round(Number(promoPrice) * 100) / 100;
  if (discountPct != null) {
    return Math.max(0, Math.round(Number(precoBase) * (1 - Number(discountPct) / 100) * 100) / 100);
  }
  return Math.round(Number(precoBase) * 100) / 100;
}

/* Promoção vale hoje? Ativa + dentro do período (data vazia = sem limite). */
function promoValeHoje(p, hoje) {
  if (!p || p.active !== true) return false;
  const inicio = p.starts_on ? String(p.starts_on).slice(0, 10) : null;
  const fim = p.ends_on ? String(p.ends_on).slice(0, 10) : null;
  if (inicio && inicio > hoje) return false;
  if (fim && fim < hoje) return false;
  return true;
}

/* Todas as promoções válidas hoje, no formato de saída da API. */
function promoOut(r) {
  return {
    id: r.id, name: r.name, menuItemId: r.menu_item_id,
    promoPrice: r.promo_price != null ? Number(r.promo_price) : null,
    discountPct: r.discount_pct != null ? Number(r.discount_pct) : null,
    startsOn: r.starts_on ? String(r.starts_on).slice(0, 10) : null,
    endsOn: r.ends_on ? String(r.ends_on).slice(0, 10) : null,
    active: r.active, createdAt: r.created_at,
  };
}

async function promocoesDeHoje(hoje) {
  const { rows } = await pool.query('SELECT * FROM promotions WHERE active = TRUE');
  return rows.filter((p) => promoValeHoje(p, hoje)).map(promoOut);
}

/* Melhor (menor preço final) promoção válida hoje para um item, ou null. */
function melhorPromo(itemId, promos, precoBase) {
  let melhor = null;
  for (const p of promos) {
    if (p.menuItemId !== itemId) continue;
    const preco = precoComPromo(precoBase, p);
    if (!melhor || preco < melhor.preco) melhor = { promo: p, preco };
  }
  return melhor;
}

function requireAdmin(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'admin') {
    return res.status(401).json({ error: 'Não autorizado. Entre no ADM.' });
  }
  next();
}

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ------------------------------------------------------------------ */
/* Banco: tabelas + seed                                               */
/* ------------------------------------------------------------------ */

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY,
      whatsapp TEXT NOT NULL DEFAULT '5582991116249',
      pix_key TEXT NOT NULL DEFAULT '82991116249',
      site_url TEXT NOT NULL DEFAULT '',
      store_open TEXT NOT NULL DEFAULT 'auto',
      hours JSONB NOT NULL DEFAULT '[]'::jsonb,
      admin_password_hash TEXT NOT NULL,
      alert_sound TEXT NOT NULL DEFAULT 'bip-duplo',
      alert_sound_on BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS menu_items (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      units TEXT NOT NULL DEFAULT '',
      price NUMERIC(10,2) NOT NULL,
      category TEXT NOT NULL,
      image TEXT NOT NULL DEFAULT '',
      badge TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      available BOOLEAN NOT NULL DEFAULT TRUE,
      featured BOOLEAN NOT NULL DEFAULT FALSE
    );
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      daily_number INTEGER NOT NULL,
      order_date DATE NOT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      customer_address TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      pix_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
      change_for NUMERIC(10,2),
      items JSONB NOT NULL,
      subtotal NUMERIC(10,2) NOT NULL,
      total NUMERIC(10,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      payment_status TEXT NOT NULL DEFAULT 'pending',
      etapa TEXT NOT NULL DEFAULT 'recebido',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_orders_date ON orders (order_date, daily_number);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
    CREATE TABLE IF NOT EXISTS promotions (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      menu_item_id TEXT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
      promo_price NUMERIC(10,2),
      discount_pct NUMERIC(5,2),
      starts_on DATE,
      ends_on DATE,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_promotions_item ON promotions (menu_item_id);
    CREATE TABLE IF NOT EXISTS daily_reports (
      id SERIAL PRIMARY KEY,
      report_date DATE NOT NULL UNIQUE,
      total NUMERIC(10,2) NOT NULL DEFAULT 0,
      order_count INTEGER NOT NULL DEFAULT 0,
      amount_to_receive NUMERIC(10,2) NOT NULL DEFAULT 0,
      by_payment JSONB NOT NULL DEFAULT '{}'::jsonb,
      orders JSONB NOT NULL DEFAULT '[]'::jsonb,
      saved_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  // Colunas novas em bancos já existentes (a tabela settings/menu_items já existe na Railway).
  await pool.query(`
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS alert_sound TEXT NOT NULL DEFAULT 'bip-duplo';
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS alert_sound_on BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS delivery_code TEXT NOT NULL DEFAULT 'entrega123';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee NUMERIC(10,2);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'none';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_paid BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_pix_key TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_lat NUMERIC;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_lng NUMERIC;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_loc_at TIMESTAMPTZ;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_accepted_at TIMESTAMPTZ;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_arrived BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS etapa TEXT NOT NULL DEFAULT 'recebido';
  `);

  // Seed das configurações (só na primeira vez).
  const { rows } = await pool.query('SELECT id FROM settings WHERE id = 1');
  if (!rows.length) {
    await pool.query(
      `INSERT INTO settings (id, whatsapp, pix_key, site_url, store_open, hours, admin_password_hash)
       VALUES (1, $1, $2, '', 'auto', $3, $4)`,
      ['5582991116249', '82991116249', JSON.stringify(defaultHours()), sha256(ADMIN_PASSWORD)]
    );
  }

  // Seed do cardápio (só se a tabela estiver vazia) — 27 itens com foto real.
  const count = await pool.query('SELECT COUNT(*)::int AS n FROM menu_items');
  if (count.rows[0].n === 0) {
    const menuPath = path.join(__dirname, 'menu.json');
    const menu = JSON.parse(fs.readFileSync(menuPath, 'utf8'));
    for (const it of menu) {
      await pool.query(
        `INSERT INTO menu_items (id, name, description, units, price, category, image, badge, sort_order, available)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE)`,
        [it.id, it.name, it.description, it.units, it.price, it.category, it.image, it.badge || null, it.sort_order]
      );
    }
    console.log(`Seed: ${menu.length} itens do cardápio.`);
  }
}

/* ------------------------------------------------------------------ */
/* API pública (site do cliente, sem login)                            */
/* ------------------------------------------------------------------ */

app.get('/api/health', asyncHandler(async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true, time: new Date().toISOString() });
}));

app.get('/api/public/store', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const now = nowInTZ();
  const st = computeOpen(settings, now);
  res.json({
    whatsapp: settings.whatsapp,
    pixKey: settings.pix_key,
    siteUrl: settings.site_url,
    storeOpen: settings.store_open,
    hours: settings.hours,
    now,
    open: st.open,
    openReason: st.reason,
    today: st.today,
  });
}));

app.get('/api/public/menu', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, description, units, price, category, image, badge, sort_order, available, featured FROM menu_items ORDER BY sort_order'
  );
  const promos = await promocoesDeHoje(nowInTZ().date);
  res.json(rows.map((r) => {
    const preco = Number(r.price);
    const melhor = melhorPromo(r.id, promos, preco);
    return {
      ...r, price: preco, featured: !!r.featured,
      promoPrice: melhor ? melhor.preco : null,
      promoName: melhor ? melhor.promo.name : null,
    };
  }));
}));

app.post('/api/public/orders', asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const now = nowInTZ();
  const st = computeOpen(settings, now);
  if (!st.open) {
    return res.status(403).json({ error: `A loja está fechada agora. ${st.reason}.` });
  }

  const { customer, items, paymentMethod, pixConfirmed, changeFor } = req.body || {};
  if (!customer || !customer.name || !customer.phone || !customer.address) {
    return res.status(400).json({ error: 'Informe nome, WhatsApp e endereço.' });
  }
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Escolha pelo menos um item.' });
  }
  const method = String(paymentMethod || '');
  if (!['pix', 'dinheiro', 'credito', 'debito'].includes(method)) {
    return res.status(400).json({ error: 'Escolha a forma de pagamento.' });
  }
  if (method === 'pix' && pixConfirmed !== true) {
    return res.status(400).json({ error: 'Confirme que você fez o Pix para enviar o pedido.' });
  }

  // Preços sempre do banco — nunca do que o navegador manda.
  const ids = [...new Set(items.map((i) => String(i.id)))];
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await pool.query(`SELECT * FROM menu_items WHERE id IN (${placeholders})`, ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const promosHoje = await promocoesDeHoje(now.date);
  const orderItems = [];
  let total = 0;
  for (const it of items) {
    const db = byId.get(String(it.id));
    const qty = Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1));
    if (!db || !db.available) {
      return res.status(400).json({ error: `Item indisponível: ${it.id}` });
    }
    // Promoção ativa vale também no pedido: o preço final é o promocional.
    const melhor = melhorPromo(db.id, promosHoje, Number(db.price));
    const price = melhor ? melhor.preco : Number(db.price);
    total += price * qty;
    orderItems.push({ id: db.id, name: db.name, units: db.units, price, qty, ...(melhor ? { promo: melhor.promo.name } : {}) });
  }
  total = Math.round(total * 100) / 100;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const max = await client.query(
      'SELECT COALESCE(MAX(daily_number), 0) AS n FROM orders WHERE order_date = $1',
      [now.date]
    );
    const dailyNumber = max.rows[0].n + 1;
    const inserted = await client.query(
      `INSERT INTO orders
         (daily_number, order_date, customer_name, customer_phone, customer_address,
          payment_method, pix_confirmed, change_for, items, subtotal, total, status, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'new',$12)
       RETURNING id, daily_number, created_at`,
      [dailyNumber, now.date, customer.name.trim(), customer.phone.trim(), customer.address.trim(),
       method, method === 'pix', changeFor ? Number(changeFor) : null,
       JSON.stringify(orderItems), total, total, method === 'pix' ? 'paid' : 'pending']
    );
    await client.query('COMMIT');
    res.status(201).json({
      id: inserted.rows[0].id,
      dailyNumber,
      total,
      totalFormatted: BRL(total),
      date: now.date,
      whatsapp: settings.whatsapp,
      message: `Pedido #${dailyNumber} recebido!`,
    });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

/* ------------------------------------------------------------------ */
/* App do entregador (/entregas) — acesso só com o código do entregador */
/* ------------------------------------------------------------------ */

function requireDelivery(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'delivery') {
    return res.status(401).json({ error: 'Código do entregador inválido. Entre de novo.' });
  }
  next();
}

/* Só o necessário para entregar — sem dados do ADM. */
function deliveryOrderOut(r) {
  return {
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    customer: { name: r.customer_name, phone: r.customer_phone, address: r.customer_address },
    paymentMethod: r.payment_method, paymentStatus: r.payment_status,
    items: r.items, total: Number(r.total),
    etapa: r.etapa || 'recebido',
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryStatus: r.delivery_status || 'none',
    deliveryFeePaid: !!r.delivery_fee_paid,
    courierArrived: !!r.courier_arrived,
    courierPixKey: r.courier_pix_key || null,
    courierLocation: (r.courier_lat != null && r.courier_lng != null)
      ? { lat: Number(r.courier_lat), lng: Number(r.courier_lng), at: r.courier_loc_at } : null,
  };
}

app.post('/api/delivery/login', asyncHandler(async (req, res) => {
  const { code } = req.body || {};
  const settings = await getSettings();
  const esperado = settings.delivery_code || DELIVERY_CODE_DEFAULT;
  if (!code || !safeEqual(sha256(String(code)), sha256(esperado))) {
    return res.status(401).json({ error: 'Código incorreto.' });
  }
  const token = signToken({ role: 'delivery', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.json({ token });
}));

/* Pedidos para entregar hoje: "saiu" primeiro, depois "em preparação". */
app.get('/api/delivery/orders', requireDelivery, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE order_date = $1 AND etapa IN ('saiu','preparacao') AND status <> 'rejected'
     ORDER BY CASE WHEN etapa = 'saiu' THEN 0 ELSE 1 END, daily_number ASC`,
    [date]
  );
  res.json({ date, orders: rows.map(deliveryOrderOut) });
}));

/* Ofertas de entrega aguardando resposta do entregador + as que já foram
   aceitas por outro entregador há pouco (para todos verem que saiu). */
app.get('/api/delivery/offers', requireDelivery, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    `SELECT * FROM orders WHERE order_date = $1 AND delivery_status = 'offered' AND status = 'accepted'
     ORDER BY daily_number ASC`,
    [date]
  );
  const aceitos = await pool.query(
    `SELECT * FROM orders WHERE order_date = $1 AND delivery_status = 'accepted' AND status = 'accepted'
     ORDER BY daily_number ASC`,
    [date]
  );
  const dezMin = 10 * 60 * 1000;
  const taken = aceitos.rows
    .filter((o) => o.delivery_accepted_at && (Date.now() - new Date(o.delivery_accepted_at).getTime()) < dezMin)
    .map(deliveryOrderOut);
  res.json({ date, offers: rows.map(deliveryOrderOut), taken });
}));

/* Entregador aceita a oferta: o pedido sai para entrega com ele. */
app.post('/api/delivery/offers/:id/accept', requireDelivery, asyncHandler(async (req, res) => {
  const { courierPixKey } = req.body || {};
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.delivery_status !== 'offered') {
    return res.status(409).json({ error: 'Essa oferta já foi aceita ou recusada.' });
  }
  const chave = typeof courierPixKey === 'string' && courierPixKey.trim()
    ? courierPixKey.trim().slice(0, 77) : null;
  const upd = await pool.query(
    `UPDATE orders SET delivery_status = 'accepted', etapa = 'saiu',
       courier_pix_key = COALESCE($2, courier_pix_key), delivery_accepted_at = now() WHERE id = $1 RETURNING *`,
    [req.params.id, chave]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Entregador recusa a oferta: volta para o dono decidir (ele vê "recusado" no ADM). */
app.post('/api/delivery/offers/:id/refuse', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (rows[0].delivery_status !== 'offered') {
    return res.status(409).json({ error: 'Essa oferta já foi aceita ou recusada.' });
  }
  const upd = await pool.query(
    `UPDATE orders SET delivery_status = 'refused' WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Entregador chegou no endereço do cliente. */
app.post('/api/delivery/orders/:id/arrived', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.etapa === 'entregue') return res.status(400).json({ error: 'Esse pedido já foi entregue.' });
  if (!['saiu', 'preparacao'].includes(o.etapa)) {
    return res.status(400).json({ error: 'Esse pedido ainda não saiu para entrega.' });
  }
  if (o.courier_arrived) return res.status(400).json({ error: 'Você já marcou que chegou.' });
  const upd = await pool.query(
    `UPDATE orders SET courier_arrived = TRUE WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Entregador compartilha a localização dele durante a entrega (com permissão).
   Se não permitir ou não tiver GPS, o resto continua funcionando normal. */
app.post('/api/delivery/orders/:id/location', requireDelivery, asyncHandler(async (req, res) => {
  const { lat, lng } = req.body || {};
  const la = Number(lat), lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || la < -90 || la > 90 || lo < -180 || lo > 180) {
    return res.status(400).json({ error: 'Localização inválida.' });
  }
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (!['saiu', 'preparacao'].includes(o.etapa) || o.status === 'delivered') {
    return res.status(400).json({ error: 'Esse pedido não está em entrega agora.' });
  }
  await pool.query(
    `UPDATE orders SET courier_lat = $2, courier_lng = $3, courier_loc_at = now() WHERE id = $1`,
    [req.params.id, la, lo]
  );
  res.json({ ok: true, lat: la, lng: lo });
}));

/* Entregador confirma que recebeu o pagamento na entrega. */
app.post('/api/delivery/orders/:id/paid', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  if (rows[0].payment_status === 'paid') return res.status(400).json({ error: 'Esse pedido já está pago.' });
  const upd = await pool.query(
    `UPDATE orders SET payment_status = 'paid' WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Entregador confirma que o cliente pagou a taxa de entrega. */
app.post('/api/delivery/orders/:id/delivery-fee-paid', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.delivery_fee == null || !(Number(o.delivery_fee) > 0)) {
    return res.status(400).json({ error: 'Esse pedido não tem taxa de entrega.' });
  }
  if (o.delivery_fee_paid) return res.status(400).json({ error: 'A taxa de entrega já foi paga.' });
  const upd = await pool.query(
    `UPDATE orders SET delivery_fee_paid = TRUE WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Pré-visualização do QR do entregador (tela "Meu Pix" do app). */
app.post('/api/delivery/qr-preview', requireDelivery, asyncHandler(async (req, res) => {
  const { key, amount } = req.body || {};
  if (!key || typeof key !== 'string' || !key.trim()) {
    return res.status(400).json({ error: 'Informe sua chave Pix.' });
  }
  const payload = pixPayload(key.trim(), amount != null && Number(amount) > 0 ? Number(amount) : null, 'SENSHI');
  const qrDataUrl = await QRCode.toDataURL(payload, { margin: 1, width: 280 });
  res.json({ payload, qrDataUrl, pixKey: key.trim() });
}));

/* Entregador marca a entrega como feita. */
app.post('/api/delivery/orders/:id/delivered', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.etapa === 'entregue') return res.status(400).json({ error: 'Esse pedido já foi entregue.' });
  if (!['saiu', 'preparacao'].includes(o.etapa)) {
    return res.status(400).json({ error: 'Esse pedido ainda não saiu para entrega.' });
  }
  const upd = await pool.query(
    `UPDATE orders SET etapa = 'entregue', status = 'delivered' WHERE id = $1 RETURNING *`,
    [req.params.id]
  );
  res.json(deliveryOrderOut(upd.rows[0]));
}));

/* Dono chama o entregador: define o valor da entrega e envia a oferta. */
app.post('/api/admin/orders/:id/offer', requireAdmin, asyncHandler(async (req, res) => {
  const { fee } = req.body || {};
  const valor = Number(fee);
  if (!(valor > 0)) return res.status(400).json({ error: 'Informe o valor da entrega (maior que zero).' });
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.status !== 'accepted') {
    return res.status(400).json({ error: 'Só dá para chamar o entregador de um pedido aceito.' });
  }
  if (!['none', 'refused'].includes(o.delivery_status || 'none')) {
    return res.status(400).json({ error: 'Esse pedido já tem uma oferta em aberto ou aceita.' });
  }
  const upd = await pool.query(
    `UPDATE orders SET delivery_fee = $2, delivery_status = 'offered' WHERE id = $1 RETURNING *`,
    [req.params.id, Math.round(valor * 100) / 100]
  );
  res.json(orderOut(upd.rows[0]));
}));

/* ------------------------------------------------------------------ */
/* API do ADM (com login)                                              */
/* ------------------------------------------------------------------ */

app.post('/api/admin/login', asyncHandler(async (req, res) => {
  const { password } = req.body || {};
  const { rows } = await pool.query('SELECT admin_password_hash FROM settings WHERE id = 1');
  const hash = rows[0] && rows[0].admin_password_hash;
  if (!password || !hash || !safeEqual(sha256(password), hash)) {
    return res.status(401).json({ error: 'Senha incorreta.' });
  }
  const token = signToken({ role: 'admin', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.json({ token });
}));

app.post('/api/admin/password', requireAdmin, asyncHandler(async (req, res) => {
  const { current, next } = req.body || {};
  const { rows } = await pool.query('SELECT admin_password_hash FROM settings WHERE id = 1');
  if (!current || !safeEqual(sha256(current), rows[0].admin_password_hash)) {
    return res.status(400).json({ error: 'Senha atual incorreta.' });
  }
  if (!next || String(next).length < 4) {
    return res.status(400).json({ error: 'A nova senha precisa de pelo menos 4 caracteres.' });
  }
  await pool.query('UPDATE settings SET admin_password_hash = $1, updated_at = now() WHERE id = 1', [sha256(next)]);
  res.json({ ok: true });
}));

app.get('/api/admin/settings', requireAdmin, asyncHandler(async (req, res) => {
  res.json(await getSettings());
}));

app.put('/api/admin/settings', requireAdmin, asyncHandler(async (req, res) => {
  const { whatsapp, pixKey, siteUrl, storeOpen, hours, alertSound, alertSoundOn, deliveryCode } = req.body || {};
  const cur = await getSettings();
  const clean = (v, fallback) => (typeof v === 'string' && v.trim() ? v.trim() : fallback);
  const cleanHours = Array.isArray(hours) && hours.length === 7
    ? hours.map((h, i) => ({
      open: /^\d{2}:\d{2}$/.test(h.open || '') ? h.open : (cur.hours[i] || defaultHours()[i]).open,
      close: /^\d{2}:\d{2}$/.test(h.close || '') ? h.close : (cur.hours[i] || defaultHours()[i]).close,
      closed: h.closed === true,
    }))
    : cur.hours;
  const mode = ['auto', 'open', 'closed'].includes(storeOpen) ? storeOpen : cur.store_open;
  const som = SONS_ALERTA_VALIDOS.includes(alertSound) ? alertSound : cur.alert_sound;
  const somOn = typeof alertSoundOn === 'boolean' ? alertSoundOn : cur.alert_sound_on;
  const codigoEntrega = typeof deliveryCode === 'string' && deliveryCode.trim().length >= 4
    ? deliveryCode.trim() : cur.delivery_code;
  await pool.query(
    `UPDATE settings SET whatsapp=$1, pix_key=$2, site_url=$3, store_open=$4, hours=$5, alert_sound=$6, alert_sound_on=$7, delivery_code=$8, updated_at=now() WHERE id=1`,
    [clean(whatsapp, cur.whatsapp).replace(/\D/g, ''), clean(pixKey, cur.pix_key).replace(/\D/g, ''),
     clean(siteUrl, cur.site_url), mode, JSON.stringify(cleanHours), som, somOn, codigoEntrega]
  );
  res.json(await getSettings());
}));

function orderOut(r) {
  return {
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    customer: { name: r.customer_name, phone: r.customer_phone, address: r.customer_address },
    paymentMethod: r.payment_method, pixConfirmed: r.pix_confirmed, changeFor: r.change_for ? Number(r.change_for) : null,
    items: r.items, subtotal: Number(r.subtotal), total: Number(r.total),
    status: r.status, paymentStatus: r.payment_status, createdAt: r.created_at,
    etapa: r.etapa || 'recebido',
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryStatus: r.delivery_status || 'none',
    deliveryFeePaid: !!r.delivery_fee_paid,
    courierArrived: !!r.courier_arrived,
    courierPixKey: r.courier_pix_key || null,
    courierLocation: (r.courier_lat != null && r.courier_lng != null)
      ? { lat: Number(r.courier_lat), lng: Number(r.courier_lng), at: r.courier_loc_at } : null,
  };
}

/* Etapas do acompanhamento do pedido (cliente vê no site). */
const ETAPAS_VALIDAS = ['recebido', 'preparacao', 'saiu', 'entregue'];

/* Acompanhamento público: o cliente consulta o pedido pelo id (link do pedido). */
app.get('/api/public/orders/:id', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, daily_number, order_date, total, status, etapa, courier_arrived, delivery_fee, delivery_fee_paid, courier_pix_key, courier_lat, courier_lng, courier_loc_at, created_at FROM orders WHERE id = $1',
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const r = rows[0];
  const settings = await getSettings();
  res.json({
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    total: Number(r.total), totalFormatted: BRL(Number(r.total)),
    status: r.status, etapa: r.etapa || 'recebido', courierArrived: !!r.courier_arrived,
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryFeePaid: !!r.delivery_fee_paid,
    courierPixKey: r.courier_pix_key || null,
    courierLocation: (r.courier_lat != null && r.courier_lng != null)
      ? { lat: Number(r.courier_lat), lng: Number(r.courier_lng), at: r.courier_loc_at } : null,
    pixKey: settings.pix_key,
    createdAt: r.created_at,
  });
}));

/* Cliente confirma que pagou a taxa de entrega via Pix (declaração do cliente). */
app.post('/api/public/orders/:id/delivery-fee-paid', asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT id, delivery_fee, delivery_fee_paid FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.delivery_fee == null || !(Number(o.delivery_fee) > 0)) {
    return res.status(400).json({ error: 'Esse pedido não tem taxa de entrega.' });
  }
  if (o.delivery_fee_paid) return res.status(400).json({ error: 'A taxa de entrega já foi paga.' });
  await pool.query('UPDATE orders SET delivery_fee_paid = TRUE WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* QR Code do Pix do entregador com o valor da entrega (cliente paga direto a ele). */
app.get('/api/public/orders/:id/delivery-qr', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, daily_number, delivery_fee, delivery_fee_paid, courier_pix_key FROM orders WHERE id = $1',
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (o.delivery_fee == null || !(Number(o.delivery_fee) > 0)) {
    return res.status(400).json({ error: 'Esse pedido não tem taxa de entrega.' });
  }
  if (o.delivery_fee_paid) return res.status(400).json({ error: 'A taxa de entrega já foi paga.' });
  if (!o.courier_pix_key) {
    return res.status(400).json({ error: 'O entregador ainda não cadastrou a chave Pix.' });
  }
  const payload = pixPayload(o.courier_pix_key, Number(o.delivery_fee), `SENSHI${o.daily_number}`);
  const qrDataUrl = await QRCode.toDataURL(payload, { margin: 1, width: 280 });
  res.json({
    payload, qrDataUrl,
    amount: Number(o.delivery_fee), amountFormatted: BRL(Number(o.delivery_fee)),
    pixKey: o.courier_pix_key,
  });
}));

app.get('/api/admin/orders', requireAdmin, asyncHandler(async (req, res) => {
  const date = req.query.date || nowInTZ().date;
  const { rows } = await pool.query(
    'SELECT * FROM orders WHERE order_date = $1 ORDER BY daily_number DESC', [date]
  );
  res.json({ date, orders: rows.map(orderOut) });
}));

app.patch('/api/admin/orders/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { status, paymentStatus, etapa } = req.body || {};
  const sets = [];
  const vals = [];
  if (['new', 'accepted', 'rejected', 'delivered'].includes(status)) { vals.push(status); sets.push(`status = $${vals.length}`); }
  if (['pending', 'paid'].includes(paymentStatus)) { vals.push(paymentStatus); sets.push(`payment_status = $${vals.length}`); }
  if (ETAPAS_VALIDAS.includes(etapa)) { vals.push(etapa); sets.push(`etapa = $${vals.length}`); }
  if (!sets.length) return res.status(400).json({ error: 'Nada para atualizar.' });
  vals.push(req.params.id);
  const { rows } = await pool.query(
    `UPDATE orders SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals
  );
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  res.json(orderOut(rows[0]));
}));

/* Pedido lançado manualmente pelo dono (pedido que chegou por telefone/WhatsApp). */
app.post('/api/admin/orders', requireAdmin, asyncHandler(async (req, res) => {
  const settings = await getSettings();
  const now = nowInTZ();
  const { customer, items, paymentMethod } = req.body || {};
  if (!customer || !customer.name || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: 'Informe o cliente e os itens.' });
  }
  const method = ['pix', 'dinheiro', 'credito', 'debito'].includes(paymentMethod) ? paymentMethod : 'dinheiro';
  const ids = [...new Set(items.map((i) => String(i.id)))];
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  const { rows } = await pool.query(`SELECT * FROM menu_items WHERE id IN (${placeholders})`, ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const orderItems = [];
  let total = 0;
  for (const it of items) {
    const db = byId.get(String(it.id));
    if (!db) return res.status(400).json({ error: `Item não existe: ${it.id}` });
    const qty = Math.max(1, Math.min(99, parseInt(it.qty, 10) || 1));
    const price = Number(db.price);
    total += price * qty;
    orderItems.push({ id: db.id, name: db.name, units: db.units, price, qty });
  }
  total = Math.round(total * 100) / 100;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const max = await client.query('SELECT COALESCE(MAX(daily_number), 0) AS n FROM orders WHERE order_date = $1', [now.date]);
    const dailyNumber = max.rows[0].n + 1;
    const inserted = await client.query(
      `INSERT INTO orders (daily_number, order_date, customer_name, customer_phone, customer_address,
        payment_method, pix_confirmed, items, subtotal, total, status, payment_status)
       VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7,$8,$9,'accepted','pending') RETURNING *`,
      [dailyNumber, now.date, customer.name.trim(), (customer.phone || '').trim(), (customer.address || '').trim(),
       method, JSON.stringify(orderItems), total, total]
    );
    await client.query('COMMIT');
    res.status(201).json(orderOut(inserted.rows[0]));
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}));

app.get('/api/admin/menu', requireAdmin, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM menu_items ORDER BY sort_order');
  res.json(rows.map((r) => ({ ...r, price: Number(r.price) })));
}));

app.post('/api/admin/menu', requireAdmin, asyncHandler(async (req, res) => {
  const { id, name, description, units, price, category, image, badge } = req.body || {};
  if (!id || !name || price === undefined) return res.status(400).json({ error: 'Informe id, nome e preço.' });
  const max = await pool.query('SELECT COALESCE(MAX(sort_order), 0) AS n FROM menu_items');
  const { rows } = await pool.query(
    `INSERT INTO menu_items (id, name, description, units, price, category, image, badge, sort_order, available)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,TRUE) RETURNING *`,
    [String(id).trim(), name.trim(), description || '', units || '', Number(price),
     category || 'Outros', image || '', badge || null, max.rows[0].n + 1]
  );
  res.status(201).json(rows[0]);
}));

app.put('/api/admin/menu/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { name, description, units, price, category, image, badge, available, sortOrder, featured } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE menu_items SET
       name = COALESCE($2, name), description = COALESCE($3, description),
       units = COALESCE($4, units), price = COALESCE($5, price),
       category = COALESCE($6, category), image = COALESCE($7, image),
       badge = COALESCE($8, badge), available = COALESCE($9, available), sort_order = COALESCE($10, sort_order),
       featured = COALESCE($11, featured)
     WHERE id = $1 RETURNING *`,
    [req.params.id, name, description, units, price === undefined ? null : Number(price),
     category, image, badge === undefined ? null : (badge || null),
     available === undefined ? null : !!available, sortOrder === undefined ? null : Number(sortOrder),
     featured === undefined ? null : !!featured]
  );
  if (!rows.length) return res.status(404).json({ error: 'Item não encontrado.' });
  res.json(rows[0]);
}));

app.delete('/api/admin/menu/:id', requireAdmin, asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM menu_items WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

/* ------------------------------------------------------------------ */
/* Promoções (ADM)                                                     */
/* ------------------------------------------------------------------ */

function validarPromo(body, cur) {
  const b = { ...(cur || {}), ...(body || {}) };
  const nome = typeof b.name === 'string' ? b.name.trim() : '';
  if (!nome) return { erro: 'Dê um nome para a promoção.' };
  if (!b.menuItemId && !b.menu_item_id) return { erro: 'Escolha o item ou combo da promoção.' };
  const preco = b.promoPrice !== undefined && b.promoPrice !== null && b.promoPrice !== ''
    ? Number(b.promoPrice) : (b.promo_price != null ? Number(b.promo_price) : null);
  const desc = b.discountPct !== undefined && b.discountPct !== null && b.discountPct !== ''
    ? Number(b.discountPct) : (b.discount_pct != null ? Number(b.discount_pct) : null);
  if (preco != null && !(preco > 0)) return { erro: 'O preço promocional precisa ser maior que zero.' };
  if (desc != null && !(desc > 0 && desc <= 100)) return { erro: 'O desconto precisa ser maior que 0% e no máximo 100%.' };
  if (preco == null && desc == null) return { erro: 'Informe o preço promocional ou o desconto em %.' };
  const inicio = b.startsOn || b.starts_on || null;
  const fim = b.endsOn || b.ends_on || null;
  if (inicio && fim && inicio > fim) return { erro: 'A data de início não pode ser depois da data de fim.' };
  return {
    promo: {
      name: nome,
      menuItemId: String(b.menuItemId || b.menu_item_id),
      promoPrice: preco != null ? Math.round(preco * 100) / 100 : null,
      discountPct: preco != null ? null : (desc != null ? Math.round(desc * 100) / 100 : null),
      startsOn: inicio || null,
      endsOn: fim || null,
      active: b.active !== false,
    },
  };
}

app.get('/api/admin/promotions', requireAdmin, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM promotions ORDER BY id DESC');
  res.json(rows.map(promoOut));
}));

app.post('/api/admin/promotions', requireAdmin, asyncHandler(async (req, res) => {
  const { erro, promo } = validarPromo(req.body || {});
  if (erro) return res.status(400).json({ error: erro });
  const item = await pool.query('SELECT id FROM menu_items WHERE id = $1', [promo.menuItemId]);
  if (!item.rows.length) return res.status(400).json({ error: 'Item não encontrado no cardápio.' });
  const { rows } = await pool.query(
    `INSERT INTO promotions (name, menu_item_id, promo_price, discount_pct, starts_on, ends_on, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [promo.name, promo.menuItemId, promo.promoPrice, promo.discountPct, promo.startsOn, promo.endsOn, promo.active]
  );
  res.status(201).json(promoOut(rows[0]));
}));

app.put('/api/admin/promotions/:id', requireAdmin, asyncHandler(async (req, res) => {
  const cur = await pool.query('SELECT * FROM promotions WHERE id = $1', [req.params.id]);
  if (!cur.rows.length) return res.status(404).json({ error: 'Promoção não encontrada.' });
  const atual = promoOut(cur.rows[0]);
  const { erro, promo } = validarPromo(req.body || {}, atual);
  if (erro) return res.status(400).json({ error: erro });
  const item = await pool.query('SELECT id FROM menu_items WHERE id = $1', [promo.menuItemId]);
  if (!item.rows.length) return res.status(400).json({ error: 'Item não encontrado no cardápio.' });
  const { rows } = await pool.query(
    `UPDATE promotions SET name=$2, menu_item_id=$3, promo_price=$4, discount_pct=$5,
       starts_on=$6, ends_on=$7, active=$8 WHERE id=$1 RETURNING *`,
    [req.params.id, promo.name, promo.menuItemId, promo.promoPrice, promo.discountPct, promo.startsOn, promo.endsOn, promo.active]
  );
  res.json(promoOut(rows[0]));
}));

app.delete('/api/admin/promotions/:id', requireAdmin, asyncHandler(async (req, res) => {
  await pool.query('DELETE FROM promotions WHERE id = $1', [req.params.id]);
  res.json({ ok: true });
}));

function reportFromOrders(date, orders) {
  const counted = orders.filter((o) => o.status === 'accepted' || o.status === 'delivered');
  const total = counted.reduce((s, o) => s + Number(o.total), 0);
  const toReceive = counted.filter((o) => o.payment_status === 'pending')
    .reduce((s, o) => s + Number(o.total), 0);
  const byPayment = {};
  for (const o of counted) {
    byPayment[o.payment_method] = (byPayment[o.payment_method] || 0) + Number(o.total);
  }
  return {
    date,
    total: Math.round(total * 100) / 100,
    orderCount: counted.length,
    amountToReceive: Math.round(toReceive * 100) / 100,
    byPayment,
    orders: counted.map(orderOut),
  };
}

app.get('/api/admin/cash', requireAdmin, asyncHandler(async (req, res) => {
  const date = req.query.date || nowInTZ().date;
  const { rows } = await pool.query('SELECT * FROM orders WHERE order_date = $1 ORDER BY daily_number', [date]);
  const rep = reportFromOrders(date, rows);
  const paid = rows.filter((o) => o.payment_status === 'paid' && o.status !== 'rejected')
    .reduce((s, o) => s + Number(o.total), 0);
  res.json({ ...rep, paid: Math.round(paid * 100) / 100, allOrders: rows.map(orderOut) });
}));

app.get('/api/admin/reports', requireAdmin, asyncHandler(async (req, res) => {
  const period = req.query.period || 'daily';
  const ref = req.query.date || nowInTZ().date;
  const [y, m, d] = ref.split('-').map(Number);
  let start, end, label;
  const iso = (dt) => dt.toISOString().slice(0, 10);
  if (period === 'weekly') {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay();
    start = new Date(Date.UTC(y, m - 1, d - dow));
    end = new Date(Date.UTC(y, m - 1, d - dow + 6));
    label = `Semana de ${iso(start)} a ${iso(end)}`;
  } else if (period === 'monthly') {
    start = new Date(Date.UTC(y, m - 1, 1));
    end = new Date(Date.UTC(y, m, 0));
    label = `Mês ${String(m).padStart(2, '0')}/${y}`;
  } else if (period === 'annual') {
    start = new Date(Date.UTC(y, 0, 1));
    end = new Date(Date.UTC(y, 11, 31));
    label = `Ano ${y}`;
  } else {
    start = new Date(Date.UTC(y, m - 1, d));
    end = start;
    label = `Dia ${ref}`;
  }
  const { rows } = await pool.query(
    'SELECT * FROM orders WHERE order_date BETWEEN $1 AND $2 ORDER BY order_date, daily_number',
    [iso(start), iso(end)]
  );
  const rep = reportFromOrders(ref, rows);
  // Série por dia (por mês no anual).
  const series = {};
  for (const o of rows) {
    if (o.status !== 'accepted' && o.status !== 'delivered') continue;
    const key = period === 'annual' ? String(o.order_date).slice(0, 7) : String(o.order_date).slice(0, 10);
    series[key] = (series[key] || 0) + Number(o.total);
  }
  res.json({ ...rep, label, period, start: iso(start), end: iso(end), series });
}));

app.post('/api/admin/reports/save', requireAdmin, asyncHandler(async (req, res) => {
  const date = (req.body && req.body.date) || nowInTZ().date;
  const { rows } = await pool.query('SELECT * FROM orders WHERE order_date = $1 ORDER BY daily_number', [date]);
  const rep = reportFromOrders(date, rows);
  const saved = await pool.query(
    `INSERT INTO daily_reports (report_date, total, order_count, amount_to_receive, by_payment, orders)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (report_date) DO UPDATE
       SET total = EXCLUDED.total, order_count = EXCLUDED.order_count,
           amount_to_receive = EXCLUDED.amount_to_receive, by_payment = EXCLUDED.by_payment,
           orders = EXCLUDED.orders, saved_at = now()
     RETURNING *`,
    [date, rep.total, rep.orderCount, rep.amountToReceive, JSON.stringify(rep.byPayment), JSON.stringify(rep.orders)]
  );
  res.json(saved.rows[0]);
}));

app.get('/api/admin/reports/saved', requireAdmin, asyncHandler(async (req, res) => {
  // Salva sozinho os dias passados que têm pedidos e ainda não foram salvos.
  const today = nowInTZ().date;
  const missing = await pool.query(
    `SELECT DISTINCT order_date FROM orders
      WHERE order_date < $1 AND order_date NOT IN (SELECT report_date FROM daily_reports)`,
    [today]
  );
  for (const r of missing.rows) {
    const date = String(r.order_date).slice(0, 10);
    const { rows } = await pool.query('SELECT * FROM orders WHERE order_date = $1 ORDER BY daily_number', [date]);
    const rep = reportFromOrders(date, rows);
    await pool.query(
      `INSERT INTO daily_reports (report_date, total, order_count, amount_to_receive, by_payment, orders)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (report_date) DO NOTHING`,
      [date, rep.total, rep.orderCount, rep.amountToReceive, JSON.stringify(rep.byPayment), JSON.stringify(rep.orders)]
    );
  }
  const { rows } = await pool.query('SELECT * FROM daily_reports ORDER BY report_date DESC');
  res.json(rows.map((r) => ({
    date: String(r.report_date).slice(0, 10), total: Number(r.total), orderCount: r.order_count,
    amountToReceive: Number(r.amount_to_receive), byPayment: r.by_payment, orders: r.orders, savedAt: r.saved_at,
  })));
}));

/* Rotas das páginas */
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/entregas', (req, res) => res.sendFile(path.join(__dirname, 'public', 'entregas.html')));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Erro no servidor. Tente de novo.' });
});

initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`SENSHI rodando na porta ${PORT}`));
  })
  .catch((err) => {
    console.error('Falha ao iniciar o banco:', err.message);
    process.exit(1);
  });
