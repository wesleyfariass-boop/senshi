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
const webpush = require('web-push');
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

/* Senha do entregador: scrypt com salt (sem dependência nova). */
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(senha), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function confereSenha(senha, guardada) {
  const partes = String(guardada || '').split(':');
  if (partes.length !== 2) return false;
  try {
    const h = crypto.scryptSync(String(senha), partes[0], 64).toString('hex');
    return safeEqual(h, partes[1]);
  } catch { return false; }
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

/* Caixa de hoje: um registro por dia; aberto enquanto closed_at for nulo. */
async function caixaDeHoje() {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    'SELECT * FROM cash_registers WHERE closing_date = $1 ORDER BY id DESC LIMIT 1', [date]
  );
  const r = rows[0] || null;
  return { date, register: r, open: !!(r && !r.closed_at) };
}

/* Status da loja para o cliente: horário/modo E caixa aberto.
   Com o caixa fechado, o site mostra "loja fechada" e não deixa pedir,
   mesmo dentro do horário. */
async function statusLoja(settings, now = nowInTZ()) {
  const st = computeOpen(settings, now);
  if (!st.open) return { ...st, cashOpen: false };
  const caixa = await caixaDeHoje();
  if (!caixa.open) {
    return { ...st, open: false, reason: 'Caixa fechado — abra o caixa no ADM para receber pedidos', cashOpen: false };
  }
  return { ...st, cashOpen: true };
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
const SONS_ALERTA_VALIDOS = ['bip-duplo', 'apito', 'sino', 'bip-longo', 'toque-curto', 'sino-cozinha'];

/* Entregador cadastrado, no formato da API (nunca devolve a senha). */
const ONLINE_JANELA_MS = 5 * 60 * 1000; // app do entregador consulta a cada 5s
function courierOnline(c) {
  if (!c || !c.last_seen) return false;
  return Date.now() - new Date(c.last_seen).getTime() <= ONLINE_JANELA_MS;
}
function courierPublic(c) {
  if (!c) return null;
  return {
    id: c.id, name: c.name, phone: c.phone, pixKey: c.pix_key || '',
    photo: c.photo || null, active: !!c.active, createdAt: c.created_at,
    lastSeen: c.last_seen || null, online: courierOnline(c),
  };
}

/* Entregador que aceitou o pedido, a partir de uma linha de pedido com
   LEFT JOIN couriers (colunas c_id, c_name, c_phone, c_photo). O cliente
   vê só nome e foto; o ADM e o entregador veem também o telefone. */
function courierFromRow(r, publico) {
  if (!r || r.c_id == null) return null;
  const c = { id: r.c_id, name: r.c_name, photo: r.c_photo || null };
  if (!publico) c.phone = r.c_phone || null;
  return c;
}

/* Pedido com o entregador que o aceitou (usado nas listas do ADM e do app). */
const PEDIDO_COM_ENTREGADOR = `SELECT o.*, c.id AS c_id, c.name AS c_name,
  c.phone AS c_phone, c.photo AS c_photo FROM orders o
  LEFT JOIN couriers c ON c.id = o.courier_id`;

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
    CREATE TABLE IF NOT EXISTS couriers (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL UNIQUE,
      photo TEXT,
      pix_key TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      last_seen TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS cash_registers (
      id SERIAL PRIMARY KEY,
      closing_date DATE NOT NULL,
      opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      closed_at TIMESTAMPTZ,
      initial_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
      total_sales NUMERIC(10,2) NOT NULL DEFAULT 0,
      by_payment JSONB NOT NULL DEFAULT '{}'::jsonb,
      cash_sales NUMERIC(10,2) NOT NULL DEFAULT 0,
      total_in_cash NUMERIC(10,2) NOT NULL DEFAULT 0,
      order_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_cash_registers_date ON cash_registers (closing_date);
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
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_collected BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_id INTEGER;
    ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS featured BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS etapa TEXT NOT NULL DEFAULT 'recebido';
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfillment TEXT NOT NULL DEFAULT 'entrega';
    ALTER TABLE couriers ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ;
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS vapid_public TEXT;
    ALTER TABLE settings ADD COLUMN IF NOT EXISTS vapid_private TEXT;
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      endpoint TEXT NOT NULL UNIQUE,
      subscription JSONB NOT NULL,
      courier_id INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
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

  // Ajuste único pedido pelo dono (2026-12-14): Temaki Salmão Hot Frito = R$37.
  await pool.query('ALTER TABLE settings ADD COLUMN IF NOT EXISTS temaki_hot_37 BOOLEAN NOT NULL DEFAULT FALSE');
  const ajuste = await pool.query('SELECT temaki_hot_37 FROM settings WHERE id = 1');
  if (ajuste.rows.length && !ajuste.rows[0].temaki_hot_37) {
    await pool.query("UPDATE menu_items SET price = 37 WHERE name = 'Temaki Salmão Hot Frito'");
    await pool.query('UPDATE settings SET temaki_hot_37 = TRUE WHERE id = 1');
  }

  // Seed do cardápio (só se a tabela estiver vazia) — 28 itens com foto real.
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

  // Combo G (2027-01-01, pedido do Wesley, foto aprovada dele): entra
  // UMA vez no banco já no ar, logo depois do Combo 02. Depois ele
  // manda no ADM — apagar/pausar lá não volta sozinho.
  await pool.query('ALTER TABLE settings ADD COLUMN IF NOT EXISTS combo_g_added BOOLEAN NOT NULL DEFAULT FALSE');
  const comboG = await pool.query('SELECT combo_g_added FROM settings WHERE id = 1');
  if (comboG.rows.length && !comboG.rows[0].combo_g_added) {
    const jaTem = await pool.query("SELECT id FROM menu_items WHERE id = 'combog' OR name = 'Combo G'");
    if (!jaTem.rows.length) {
      await pool.query('UPDATE menu_items SET sort_order = sort_order + 1 WHERE sort_order >= 3');
    await pool.query(
      `INSERT INTO menu_items (id, name, description, units, price, category, image, badge, sort_order, available)
       VALUES ('combog', 'Combo G', '10 uramaki hot, 10 uramaki cru, 5 dragon, 5 jow e 5 niguiri',
               '35 peças', 109.90, 'Combos', '/images/combog.jpg', 'Novo', 3, TRUE)
       ON CONFLICT (id) DO NOTHING`
      );
    }
    await pool.query('UPDATE settings SET combo_g_added = TRUE WHERE id = 1');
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
  const st = await statusLoja(settings, now);
  res.json({
    whatsapp: settings.whatsapp,
    pixKey: settings.pix_key,
    siteUrl: settings.site_url,
    storeOpen: settings.store_open,
    hours: settings.hours,
    now,
    open: st.open,
    openReason: st.reason,
    cashOpen: st.cashOpen,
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
  const st = await statusLoja(settings, now);
  if (!st.open) {
    return res.status(403).json({ error: `A loja está fechada agora. ${st.reason}.` });
  }

  const { customer, items, paymentMethod, pixConfirmed, changeFor, fulfillment } = req.body || {};
  const modo = fulfillment === 'retirada' ? 'retirada' : 'entrega';
  if (!customer || !customer.name || !customer.phone || (modo === 'entrega' && !customer.address)) {
    return res.status(400).json({ error: modo === 'retirada'
      ? 'Informe nome e WhatsApp.'
      : 'Informe nome, WhatsApp e endereço.' });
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
  const addrNorm=(customer.address||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const taxas=[['pindorama',3],['botafogo',7],['santa terezinha',8],['santa teresinha',8],['bom sucesso',7]];
  const taxaAchada=modo==='entrega'?taxas.find(([b])=>addrNorm.includes(b)):null;
  const deliveryFee=modo==='retirada'?0:(taxaAchada?taxaAchada[1]:null);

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
          payment_method, pix_confirmed, change_for, items, subtotal, total, status, payment_status, fulfillment, delivery_fee)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'new',$12,$13,$14)
       RETURNING id, daily_number, created_at`,
      [dailyNumber, now.date, customer.name.trim(), customer.phone.trim(), (customer.address || '').trim(),
       method, method === 'pix', changeFor ? Number(changeFor) : null,
       JSON.stringify(orderItems), total, total, method === 'pix' ? 'paid' : 'pending', modo]
    );
    await client.query('COMMIT');
    res.status(201).json({
      id: inserted.rows[0].id,
      dailyNumber,
      total,
      totalFormatted: BRL(total + (deliveryFee || 0)),
      deliveryFee,
      date: now.date,
      fulfillment: modo,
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

async function requireDelivery(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const payload = verifyToken(token);
  if (!payload || payload.role !== 'delivery') {
    return res.status(401).json({ error: 'Código do entregador inválido. Entre de novo.' });
  }
  req.courierId = payload.courierId || null;
  req.courier = null;
  if (req.courierId) {
    try {
      const { rows } = await pool.query(
        'SELECT id, name, phone, photo, pix_key, active FROM couriers WHERE id = $1', [req.courierId]
      );
      if (!rows.length || !rows[0].active) {
        return res.status(401).json({ error: 'Cadastro desativado. Fale com o SENSHI.' });
      }
      req.courier = rows[0];
      // Marca a atividade: o app consulta as ofertas a cada 5s, então quem
      // estiver logado fica com last_seen sempre fresco (online no ADM).
      try {
        await pool.query('UPDATE couriers SET last_seen = now() WHERE id = $1', [req.courierId]);
        req.courier.last_seen = new Date().toISOString();
      } catch { /* atividade não pode quebrar o acesso */ }
    } catch {
      return res.status(401).json({ error: 'Não autorizado. Entre de novo.' });
    }
  }
  next();
}

/* Oferta para o entregador: o lugar da entrega + o valor da entrega,
   para aceitar ou recusar. Nada de cliente, itens, quantidade, valor
   do pedido ou pagamento — só o lugar e a taxa. */
function deliveryOfferOut(r) {
  return {
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    address: r.customer_address || '',
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryStatus: r.delivery_status || 'none',
    fulfillment: r.fulfillment || 'entrega',
  };
}

/* Só o necessário para entregar: corrida, rota e dados do cliente.
   Nada de itens, valores do pedido ou pagamento — o entregador não vê
   informações do pedido. Exceção: depois que ele chega no endereço e o
   pagamento é dinheiro, ele vê quanto tem que receber (pedido e entrega
   separados) em cashToReceive — e só nesse momento. */
function deliveryOrderOut(r) {
  const isCash = r.payment_method === 'dinheiro';
  const cashPending = isCash && r.payment_status !== 'paid';
  return {
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    customer: { name: r.customer_name, phone: r.customer_phone, address: r.customer_address },
    etapa: r.etapa || 'recebido',
    fulfillment: r.fulfillment || 'entrega',
    deliveryStatus: r.delivery_status || 'none',
    courierArrived: !!r.courier_arrived,
    courierCollected: !!r.courier_collected,
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryFeePaid: !!r.delivery_fee_paid,
    cashPaid: isCash && r.payment_status === 'paid',
    cashToReceive: (r.courier_arrived && cashPending)
      ? {
          orderTotal: Number(r.total),
          deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : 0,
          total: Number(r.total) + (r.delivery_fee != null ? Number(r.delivery_fee) : 0),
        }
      : null,
  };
}

/* Cadastro do entregador: nome completo, WhatsApp, foto, chave Pix e senha. */
app.post('/api/delivery/register', asyncHandler(async (req, res) => {
  const { name, phone, photo, pixKey, password } = req.body || {};
  const nome = typeof name === 'string' ? name.trim() : '';
  if (nome.length < 2) return res.status(400).json({ error: 'Informe seu nome completo.' });
  const fone = String(phone || '').replace(/\D/g, '');
  if (fone.length < 10 || fone.length > 13) return res.status(400).json({ error: 'Informe um WhatsApp válido com DDD.' });
  if (!password || String(password).length < 4) return res.status(400).json({ error: 'Crie uma senha com pelo menos 4 caracteres.' });
  let foto = null;
  if (typeof photo === 'string' && photo) {
    if (!photo.startsWith('data:image/')) return res.status(400).json({ error: 'A foto precisa ser uma imagem.' });
    if (photo.length > 400000) return res.status(400).json({ error: 'A foto está muito grande. Tire outra foto.' });
    foto = photo;
  }
  const chave = typeof pixKey === 'string' ? pixKey.trim().slice(0, 77) : '';
  const existente = await pool.query('SELECT id FROM couriers WHERE phone = $1', [fone]);
  if (existente.rows.length) {
    return res.status(409).json({ error: 'Esse WhatsApp já está cadastrado. Entre com sua senha.' });
  }
  const { rows } = await pool.query(
    `INSERT INTO couriers (name, phone, photo, pix_key, password_hash)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, name, phone, photo, pix_key, active, created_at`,
    [nome, fone, foto, chave, hashSenha(password)]
  );
  const c = rows[0];
  const token = signToken({ role: 'delivery', courierId: c.id, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.status(201).json({ token, courier: courierPublic(c) });
}));

app.post('/api/delivery/login', asyncHandler(async (req, res) => {
  const { code, phone, password } = req.body || {};
  // Login do entregador cadastrado: WhatsApp + senha.
  if (phone || password) {
    const fone = String(phone || '').replace(/\D/g, '');
    if (!fone || !password) return res.status(400).json({ error: 'Informe o WhatsApp e a senha.' });
    const { rows } = await pool.query('SELECT * FROM couriers WHERE phone = $1', [fone]);
    const c = rows[0];
    if (!c || !confereSenha(password, c.password_hash)) {
      return res.status(401).json({ error: 'WhatsApp ou senha incorretos.' });
    }
    if (!c.active) return res.status(401).json({ error: 'Cadastro desativado. Fale com o SENSHI.' });
    const token = signToken({ role: 'delivery', courierId: c.id, exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
    return res.json({ token, courier: courierPublic(c) });
  }
  // Código compartilhado do SENSHI (continua funcionando).
  const settings = await getSettings();
  const esperado = settings.delivery_code || DELIVERY_CODE_DEFAULT;
  if (!code || !safeEqual(sha256(String(code)), sha256(esperado))) {
    return res.status(401).json({ error: 'Código incorreto.' });
  }
  const token = signToken({ role: 'delivery', exp: Date.now() + 30 * 24 * 60 * 60 * 1000 });
  res.json({ token, courier: null });
}));

/* Dados do entregador logado (nome, foto, Pix) — ou null no código compartilhado. */
/* Notificação push pro entregador (mesmo com o app fechado/em outra aba).
   Chaves VAPID geradas uma vez e guardadas no banco (settings). */
let vapidKeys = null;
async function getVapidKeys() {
  if (vapidKeys) return vapidKeys;
  const { rows } = await pool.query('SELECT vapid_public, vapid_private FROM settings WHERE id = 1');
  let pub = rows[0] && rows[0].vapid_public;
  let priv = rows[0] && rows[0].vapid_private;
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    pub = k.publicKey; priv = k.privateKey;
    await pool.query('UPDATE settings SET vapid_public = $1, vapid_private = $2 WHERE id = 1', [pub, priv]);
  }
  vapidKeys = { publicKey: pub, privateKey: priv };
  webpush.setVapidDetails('mailto:senshipindorama@gmail.com', pub, priv);
  return vapidKeys;
}

async function enviarPushEntregadores(payload) {
  try {
    await getVapidKeys();
    const { rows } = await pool.query('SELECT id, subscription FROM push_subscriptions');
    await Promise.all(rows.map(async (r) => {
      try {
        await webpush.sendNotification(r.subscription, JSON.stringify(payload), { TTL: 600, urgency: 'high' });
      } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
          await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [r.id]).catch(() => {});
        }
      }
    }));
  } catch (e) { /* push é extra; nunca trava a oferta */ }
}

app.get('/api/delivery/push-key', requireDelivery, asyncHandler(async (req, res) => {
  const k = await getVapidKeys();
  res.json({ publicKey: k.publicKey });
}));

app.post('/api/delivery/push-subscribe', requireDelivery, asyncHandler(async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys) {
    return res.status(400).json({ error: 'Assinatura de notificação inválida.' });
  }
  await pool.query(
    `INSERT INTO push_subscriptions (endpoint, subscription, courier_id) VALUES ($1, $2, $3)
     ON CONFLICT (endpoint) DO UPDATE SET subscription = $2, courier_id = $3`,
    [sub.endpoint, JSON.stringify(sub), req.courierId || null]
  );
  res.json({ ok: true });
}));

app.get('/api/delivery/me', requireDelivery, asyncHandler(async (req, res) => {
  res.json({ courier: courierPublic(req.courier) });
}));

/* Corridas e ganhos do entregador logado: quantas corridas ele já fez
   (total e hoje) e quanto já ganhou com as taxas das corridas finalizadas
   (etapa entregue). Só vale para conta cadastrada — no código compartilhado
   não dá para saber quem é o entregador, então volta zerado. */
app.get('/api/delivery/stats', requireDelivery, asyncHandler(async (req, res) => {
  if (!req.courierId) {
    return res.json({ registrado: false, corridasTotal: 0, corridasHoje: 0, ganhosTotal: 0, ganhosHoje: 0 });
  }
  const hoje = nowInTZ().date;
  const total = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(delivery_fee), 0) AS g
     FROM orders WHERE courier_id = $1 AND etapa = 'entregue'`,
    [req.courierId]
  );
  const dia = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(delivery_fee), 0) AS g
     FROM orders WHERE courier_id = $1 AND etapa = 'entregue' AND order_date = $2`,
    [req.courierId, hoje]
  );
  const ultimas = await pool.query(
    `SELECT daily_number, delivery_fee, order_date FROM orders
     WHERE courier_id = $1 AND etapa = 'entregue'
     ORDER BY order_date DESC, daily_number DESC LIMIT 20`,
    [req.courierId]
  );
  res.json({
    registrado: true,
    corridasTotal: total.rows[0].n, ganhosTotal: Math.round(Number(total.rows[0].g) * 100) / 100,
    corridasHoje: dia.rows[0].n, ganhosHoje: Math.round(Number(dia.rows[0].g) * 100) / 100,
    ultimas: ultimas.rows.map((r) => ({
      numero: r.daily_number,
      valor: Math.round(Number(r.delivery_fee || 0) * 100) / 100,
      data: r.order_date instanceof Date ? r.order_date.toISOString().slice(0, 10) : String(r.order_date).slice(0, 10),
    })),
  });
}));

/* Entregador cadastrado muda os próprios dados (nome, WhatsApp, foto, Pix). */
app.put('/api/delivery/me', requireDelivery, asyncHandler(async (req, res) => {
  if (!req.courier) return res.status(400).json({ error: 'Entre com sua conta de entregador para mudar os dados.' });
  const { name, phone, photo, pixKey } = req.body || {};
  const nome = typeof name === 'string' && name.trim() ? name.trim() : req.courier.name;
  if (nome.length < 2) return res.status(400).json({ error: 'Informe seu nome completo.' });
  const fone = typeof phone === 'string' && phone.trim()
    ? String(phone).replace(/\D/g, '') : req.courier.phone;
  if (fone.length < 10 || fone.length > 13) return res.status(400).json({ error: 'Informe um WhatsApp válido com DDD.' });
  let foto = req.courier.photo;
  if (photo === null || photo === '') foto = null;
  else if (typeof photo === 'string' && photo) {
    if (!photo.startsWith('data:image/')) return res.status(400).json({ error: 'A foto precisa ser uma imagem.' });
    if (photo.length > 400000) return res.status(400).json({ error: 'A foto está muito grande. Tire outra foto.' });
    foto = photo;
  }
  const chave = typeof pixKey === 'string' ? pixKey.trim().slice(0, 77) : (req.courier.pix_key || '');
  if (fone !== req.courier.phone) {
    const outro = await pool.query('SELECT id FROM couriers WHERE phone = $1 AND id <> $2', [fone, req.courier.id]);
    if (outro.rows.length) return res.status(409).json({ error: 'Esse WhatsApp já está cadastrado em outra conta.' });
  }
  const { rows } = await pool.query(
    `UPDATE couriers SET name = $2, phone = $3, photo = $4, pix_key = $5 WHERE id = $1
     RETURNING id, name, phone, photo, pix_key, active, created_at`,
    [req.courier.id, nome, fone, foto, chave]
  );
  res.json({ courier: courierPublic(rows[0]) });
}));

/* Corridas do entregador logado: SÓ as que ELE aceitou.
   Nada aparece antes de o dono chamar o entregador ("Chamar entregador"),
   e a corrida de outro entregador não aparece.
   Conta cadastrada: filtra pelo courier_id. Código compartilhado (sem
   identidade de quem está usando): só corridas já aceitas e em andamento. */
app.get('/api/delivery/orders', requireDelivery, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const params = [date];
  let filtroCourier = `AND o.delivery_status = 'accepted'`;
  if (req.courierId) { filtroCourier = `AND o.courier_id = $${params.length + 1}`; params.push(req.courierId); }
  const { rows } = await pool.query(
    `${PEDIDO_COM_ENTREGADOR} WHERE o.order_date = $1 AND o.etapa IN ('saiu','preparacao') AND o.status <> 'rejected'
     AND (o.fulfillment IS NULL OR o.fulfillment = 'entrega')
     ${filtroCourier}
     ORDER BY CASE WHEN o.etapa = 'saiu' THEN 0 ELSE 1 END, o.daily_number ASC`,
    params
  );
  res.json({ date, orders: rows.map(deliveryOrderOut) });
}));

/* Ofertas de entrega aguardando resposta do entregador + as que já foram
   aceitas por outro entregador há pouco (para todos verem que saiu). */
app.get('/api/delivery/offers', requireDelivery, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    `${PEDIDO_COM_ENTREGADOR} WHERE o.order_date = $1 AND o.delivery_status = 'offered' AND o.status = 'accepted'
     AND (o.fulfillment IS NULL OR o.fulfillment = 'entrega')
     ORDER BY o.daily_number ASC`,
    [date]
  );
  const aceitos = await pool.query(
    `${PEDIDO_COM_ENTREGADOR} WHERE o.order_date = $1 AND o.delivery_status = 'accepted' AND o.status = 'accepted'
     AND (o.fulfillment IS NULL OR o.fulfillment = 'entrega')
     ORDER BY o.daily_number ASC`,
    [date]
  );
  const dezMin = 10 * 60 * 1000;
  const taken = aceitos.rows
    .filter((o) => o.delivery_accepted_at && (Date.now() - new Date(o.delivery_accepted_at).getTime()) < dezMin)
    .map(deliveryOfferOut);
  res.json({ date, offers: rows.map(deliveryOfferOut), taken });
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
  // Chave Pix: a que o entregador mandou, ou a do cadastro dele.
  let chave = typeof courierPixKey === 'string' && courierPixKey.trim()
    ? courierPixKey.trim().slice(0, 77) : null;
  if (!chave && req.courier) chave = req.courier.pix_key || null;
  await pool.query(
    `UPDATE orders SET delivery_status = 'accepted', etapa = 'saiu',
       courier_id = $2, courier_pix_key = COALESCE($3, courier_pix_key), delivery_accepted_at = now() WHERE id = $1`,
    [req.params.id, req.courierId, chave]
  );
  const atualizado = await pool.query(
    `${PEDIDO_COM_ENTREGADOR} WHERE o.id = $1`, [req.params.id]
  );
  res.json(deliveryOrderOut(atualizado.rows[0]));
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

/* Só o entregador que aceitou a corrida pode agir nela. No código
   compartilhado não há identidade de quem está usando, então não dá
   para filtrar — nesse caso a ação é permitida. */
function podeAgirNaCorrida(req, o) {
  return !req.courierId || !o.courier_id || Number(o.courier_id) === Number(req.courierId);
}

/* Entregador chegou no endereço do cliente. */
app.post('/api/delivery/orders/:id/arrived', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (!podeAgirNaCorrida(req, o)) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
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

/* Entregador confirma que coletou o pedido na loja do SENSHI. */
app.post('/api/delivery/orders/:id/collected', requireDelivery, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (!podeAgirNaCorrida(req, o)) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
  if (o.etapa === 'entregue') return res.status(400).json({ error: 'Esse pedido já foi entregue.' });
  if (o.delivery_status !== 'accepted') return res.status(400).json({ error: 'Essa corrida ainda não foi aceita.' });
  if (o.courier_collected) return res.status(400).json({ error: 'Você já marcou que coletou o pedido.' });
  const upd = await pool.query(
    `UPDATE orders SET courier_collected = TRUE WHERE id = $1 RETURNING *`,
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
  if (!podeAgirNaCorrida(req, o)) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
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
  if (!podeAgirNaCorrida(req, rows[0])) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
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
  if (!podeAgirNaCorrida(req, o)) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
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
  if (!podeAgirNaCorrida(req, o)) return res.status(403).json({ error: 'Essa corrida é de outro entregador.' });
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
  if (o.fulfillment === 'retirada') {
    return res.status(400).json({ error: 'Pedido de retirada não precisa de entregador — o cliente busca no local.' });
  }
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
  const pedido = upd.rows[0];
  enviarPushEntregadores({
    title: '🛵 Novo pedido para entrega!',
    body: `Pedido #${pedido.daily_number} · Entrega R$ ${Number(pedido.delivery_fee).toFixed(2).replace('.', ',')} · ${pedido.customer_address || ''}`,
    url: '/entregas',
    tag: 'senshi-oferta-' + pedido.id,
  });
  res.json(orderOut(pedido));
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
    fulfillment: r.fulfillment || 'entrega',
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryStatus: r.delivery_status || 'none',
    deliveryFeePaid: !!r.delivery_fee_paid,
    courierArrived: !!r.courier_arrived,
    courierCollected: !!r.courier_collected,
    courierPixKey: r.courier_pix_key || null,
    courierLocation: (r.courier_lat != null && r.courier_lng != null)
      ? { lat: Number(r.courier_lat), lng: Number(r.courier_lng), at: r.courier_loc_at } : null,
    courier: courierFromRow(r, false),
  };
}

/* Entregadores cadastrados (ADM): lista com foto, nome, telefone, Pix, online
   e as corridas e ganhos de cada um (hoje e no total). */
app.get('/api/admin/couriers', requireAdmin, asyncHandler(async (req, res) => {
  const hoje = nowInTZ().date;
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.phone, c.photo, c.pix_key, c.active, c.last_seen, c.created_at,
       COUNT(CASE WHEN o.etapa = 'entregue' THEN 1 END)::int AS corridas_total,
       COALESCE(SUM(CASE WHEN o.etapa = 'entregue' THEN o.delivery_fee ELSE 0 END), 0) AS ganhos_total,
       COUNT(CASE WHEN o.etapa = 'entregue' AND o.order_date = $1 THEN 1 END)::int AS corridas_hoje,
       COALESCE(SUM(CASE WHEN o.etapa = 'entregue' AND o.order_date = $1 THEN o.delivery_fee ELSE 0 END), 0) AS ganhos_hoje
     FROM couriers c LEFT JOIN orders o ON o.courier_id = c.id
     GROUP BY c.id, c.name, c.phone, c.photo, c.pix_key, c.active, c.last_seen, c.created_at
     ORDER BY c.name`,
    [hoje]
  );
  res.json(rows.map((c) => ({
    ...courierPublic(c),
    corridasTotal: c.corridas_total, corridasHoje: c.corridas_hoje,
    ganhosTotal: Math.round(Number(c.ganhos_total) * 100) / 100,
    ganhosHoje: Math.round(Number(c.ganhos_hoje) * 100) / 100,
  })));
}));

/* Perfil completo de um entregador (ADM): foto, nome, telefone, Pix, online
   (com a última vez visto), corridas e ganhos (hoje e total) e a corrida
   atual dele, se ele estiver com uma. */
app.get('/api/admin/couriers/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, phone, photo, pix_key, active, last_seen, created_at FROM couriers WHERE id = $1',
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Entregador não encontrado.' });
  const c = rows[0];
  const hoje = nowInTZ().date;
  const total = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(delivery_fee), 0) AS g
     FROM orders WHERE courier_id = $1 AND etapa = 'entregue'`, [c.id]);
  const dia = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(delivery_fee), 0) AS g
     FROM orders WHERE courier_id = $1 AND etapa = 'entregue' AND order_date = $2`, [c.id, hoje]);
  const atual = await pool.query(
    `SELECT id, daily_number, order_date, customer_name, customer_phone, customer_address,
            total, etapa, delivery_fee, courier_arrived, courier_collected, status
     FROM orders WHERE courier_id = $1 AND etapa IN ('preparacao','saiu') AND status = 'accepted'
     ORDER BY order_date DESC, daily_number DESC LIMIT 1`, [c.id]);
  const a = atual.rows[0];
  res.json({
    ...courierPublic(c),
    corridasTotal: total.rows[0].n, ganhosTotal: Math.round(Number(total.rows[0].g) * 100) / 100,
    corridasHoje: dia.rows[0].n, ganhosHoje: Math.round(Number(dia.rows[0].g) * 100) / 100,
    corridaAtual: a ? {
      id: a.id, dailyNumber: a.daily_number, date: a.order_date,
      customer: { name: a.customer_name, phone: a.customer_phone, address: a.customer_address },
      total: Number(a.total), etapa: a.etapa,
      deliveryFee: a.delivery_fee != null ? Number(a.delivery_fee) : null,
      courierArrived: !!a.courier_arrived, courierCollected: !!a.courier_collected, status: a.status,
    } : null,
  });
}));

/* ADM desativa (ou reativa) um entregador — ele não entra mais no app. */
app.patch('/api/admin/couriers/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { active } = req.body || {};
  if (typeof active !== 'boolean') return res.status(400).json({ error: 'Informe se ativa ou desativa.' });
  const { rows } = await pool.query(
    `UPDATE couriers SET active = $2 WHERE id = $1
     RETURNING id, name, phone, photo, pix_key, active, last_seen, created_at`,
    [req.params.id, active]
  );
  if (!rows.length) return res.status(404).json({ error: 'Entregador não encontrado.' });
  res.json(courierPublic(rows[0]));
}));

/* Etapas do acompanhamento do pedido (cliente vê no site). */
const ETAPAS_VALIDAS = ['recebido', 'preparacao', 'saiu', 'entregue'];

/* Acompanhamento público: o cliente consulta o pedido pelo id (link do pedido). */
app.get('/api/public/orders/:id', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `${PEDIDO_COM_ENTREGADOR} WHERE o.id = $1`, [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const r = rows[0];
  const settings = await getSettings();
  res.json({
    id: r.id, dailyNumber: r.daily_number, date: r.order_date,
    total: Number(r.total), totalFormatted: BRL(Number(r.total)),
    status: r.status, etapa: r.etapa || 'recebido', fulfillment: r.fulfillment || 'entrega',
    courierArrived: !!r.courier_arrived,
    deliveryFee: r.delivery_fee != null ? Number(r.delivery_fee) : null,
    deliveryFeePaid: !!r.delivery_fee_paid,
    courierPixKey: r.courier_pix_key || null,
    courier: courierFromRow(r, true),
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
    `${PEDIDO_COM_ENTREGADOR} WHERE o.order_date = $1 ORDER BY o.daily_number DESC`, [date]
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
  const { customer, items, paymentMethod, fulfillment } = req.body || {};
  const modo = fulfillment === 'retirada' ? 'retirada' : 'entrega';
  if (!customer || !customer.name || !customer.phone || (modo === 'entrega' && !customer.address) || !Array.isArray(items) || !items.length) {
    return res.status(400).json({ error: modo === 'retirada'
      ? 'Informe o cliente (nome e WhatsApp) e os itens.'
      : 'Informe o cliente (nome, WhatsApp e endereço) e os itens.' });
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
  const addrNorm=(customer.address||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const taxas=[['pindorama',3],['botafogo',7],['santa terezinha',8],['santa teresinha',8],['bom sucesso',7]];
  const taxaAchada=modo==='entrega'?taxas.find(([b])=>addrNorm.includes(b)):null;
  const deliveryFee=modo==='retirada'?0:(taxaAchada?taxaAchada[1]:null);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const max = await client.query('SELECT COALESCE(MAX(daily_number), 0) AS n FROM orders WHERE order_date = $1', [now.date]);
    const dailyNumber = max.rows[0].n + 1;
    const inserted = await client.query(
      `INSERT INTO orders (daily_number, order_date, customer_name, customer_phone, customer_address,
        payment_method, pix_confirmed, items, subtotal, total, status, payment_status, fulfillment)
       VALUES ($1,$2,$3,$4,$5,$6,FALSE,$7,$8,$9,'accepted','pending',$10) RETURNING *`,
      [dailyNumber, now.date, customer.name.trim(), (customer.phone || '').trim(), (customer.address || '').trim(),
       method, JSON.stringify(orderItems), total, total, modo]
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

/* ------------------------------------------------------------------ */
/* Caixa: abrir e fechar (o site do cliente só recebe pedidos com o    */
/* caixa aberto)                                                       */
/* ------------------------------------------------------------------ */

/* Resumo do dia para o caixa: inicial + vendas por pagamento. */
function resumoCaixaDia(date, orders, initial) {
  const rep = reportFromOrders(date, orders);
  const cashSales = Number((rep.byPayment || {}).dinheiro || 0);
  return {
    initialAmount: Math.round(Number(initial || 0) * 100) / 100,
    totalSales: rep.total, byPayment: rep.byPayment, orderCount: rep.orderCount,
    cashSales: Math.round(cashSales * 100) / 100,
    totalInCash: Math.round((Number(initial || 0) + cashSales) * 100) / 100,
  };
}

function registerOut(r) {
  return {
    id: r.id, date: String(r.closing_date).slice(0, 10),
    openedAt: r.opened_at, closedAt: r.closed_at,
    initialAmount: Number(r.initial_amount),
    totalSales: Number(r.total_sales), byPayment: r.by_payment || {},
    cashSales: Number(r.cash_sales), totalInCash: Number(r.total_in_cash),
    orderCount: r.order_count,
  };
}

app.get('/api/admin/cash/register', requireAdmin, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    'SELECT * FROM cash_registers WHERE closing_date = $1 ORDER BY id DESC LIMIT 1', [date]
  );
  const orders = await pool.query('SELECT * FROM orders WHERE order_date = $1', [date]);
  const reg = rows[0] || null;
  if (!reg) {
    return res.json({ date, status: 'none', register: null, summary: resumoCaixaDia(date, orders.rows, 0) });
  }
  if (reg.closed_at) {
    return res.json({
      date, status: 'closed', register: registerOut(reg),
      summary: {
        initialAmount: Number(reg.initial_amount), totalSales: Number(reg.total_sales),
        byPayment: reg.by_payment || {}, cashSales: Number(reg.cash_sales),
        totalInCash: Number(reg.total_in_cash), orderCount: reg.order_count,
      },
    });
  }
  res.json({
    date, status: 'open', register: registerOut(reg),
    summary: resumoCaixaDia(date, orders.rows, Number(reg.initial_amount)),
  });
}));

app.post('/api/admin/cash/open', requireAdmin, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const inicial = Number((req.body && req.body.initialAmount) || 0);
  if (!(inicial >= 0)) return res.status(400).json({ error: 'Informe o valor inicial (pode ser 0).' });
  const { rows } = await pool.query(
    'SELECT * FROM cash_registers WHERE closing_date = $1 ORDER BY id DESC LIMIT 1', [date]
  );
  if (rows.length && !rows[0].closed_at) return res.status(400).json({ error: 'O caixa de hoje já está aberto.' });
  if (rows.length && rows[0].closed_at) return res.status(400).json({ error: 'O caixa de hoje já foi fechado.' });
  const ins = await pool.query(
    `INSERT INTO cash_registers (closing_date, initial_amount) VALUES ($1,$2) RETURNING *`,
    [date, Math.round(inicial * 100) / 100]
  );
  res.status(201).json({ date, status: 'open', register: registerOut(ins.rows[0]) });
}));

app.post('/api/admin/cash/close', requireAdmin, asyncHandler(async (req, res) => {
  const date = nowInTZ().date;
  const { rows } = await pool.query(
    'SELECT * FROM cash_registers WHERE closing_date = $1 ORDER BY id DESC LIMIT 1', [date]
  );
  if (!rows.length || rows[0].closed_at) return res.status(400).json({ error: 'Não há caixa aberto hoje.' });
  const reg = rows[0];
  const orders = await pool.query('SELECT * FROM orders WHERE order_date = $1', [date]);
  const s = resumoCaixaDia(date, orders.rows, Number(reg.initial_amount));
  const upd = await pool.query(
    `UPDATE cash_registers SET closed_at = now(), total_sales = $2, by_payment = $3,
       cash_sales = $4, total_in_cash = $5, order_count = $6 WHERE id = $1 RETURNING *`,
    [reg.id, s.totalSales, JSON.stringify(s.byPayment), s.cashSales, s.totalInCash, s.orderCount]
  );
  res.json({ date, status: 'closed', register: registerOut(upd.rows[0]), summary: s });
}));

/* Fechamentos anteriores (só os já fechados, do mais recente ao mais antigo). */
app.get('/api/admin/cash/closings', requireAdmin, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM cash_registers WHERE closed_at IS NOT NULL ORDER BY closing_date DESC, id DESC LIMIT 30'
  );
  res.json(rows.map(registerOut));
}));

app.get('/api/admin/reports', requireAdmin, asyncHandler(async (req, res) => {
  const period = req.query.period || 'daily';
  const ref = req.query.date || nowInTZ().date;
  const [y, m, d] = ref.split('-').map(Number);
  let start, end, label;
  const iso = (dt) => dt.toISOString().slice(0, 10);
  if (period === 'weekly') {
    // Semana = últimos 7 dias (do dia de referência para trás, inclusive),
    // para os valores aparecerem mesmo quando a semana do calendário
    // começou hoje (ex.: domingo) e ainda não houve venda no dia.
    const dt = new Date(Date.UTC(y, m - 1, d));
    start = new Date(Date.UTC(y, m - 1, d - 6));
    end = dt;
    label = `Últimos 7 dias (${iso(start).split('-').reverse().join('/')} a ${iso(end).split('-').reverse().join('/')})`;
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
    // order_date vem do Postgres como Date; String(date) daria "Sat Dec 05",
    // então usa ISO para a chave ficar "2026-12-05" (ou "2026-12" no anual).
    const d = o.order_date instanceof Date ? o.order_date.toISOString().slice(0, 10) : String(o.order_date).slice(0, 10);
    const key = period === 'annual' ? d.slice(0, 7) : d;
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
    // order_date vem do Postgres como Date; String(date) daria "Sat Dec 05",
    // que o Postgres recusa como data e derrubava a rota com erro 500.
    const date = r.order_date instanceof Date ? r.order_date.toISOString().slice(0, 10) : String(r.order_date).slice(0, 10);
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
    date: r.report_date instanceof Date ? r.report_date.toISOString().slice(0, 10) : String(r.report_date).slice(0, 10), total: Number(r.total), orderCount: r.order_count,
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
