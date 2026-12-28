/* SENSHI — painel ADM. */
'use strict';

const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (s) => document.querySelector(s);
const TOKEN_KEY = 'senshi-adm-token';
const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/* "5582991116249" -> "(82) 99111-6249" (só pra mostrar na tela). */
function fmtFone(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (d.length >= 12) return `(${d.slice(2, 4)}) ${d.slice(4, 9)}-${d.slice(9, 13)}`;
  if (d.length >= 10) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  return v || '—';
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

let token = localStorage.getItem(TOKEN_KEY) || '';
let ultimoPedidoId = 0;
let relAtual = null;

function hojeISO() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Maceio' });
}

async function api(path, opts = {}) {
  const r = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(opts.headers || {}) },
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Erro ao falar com o servidor.');
  return data;
}

function mostrarPainel() {
  $('#telaLogin').classList.add('hidden');
  $('#painel').classList.remove('hidden');
  $('#dataPedidos').value = hojeISO();
  $('#dataRel').value = hojeISO();
  carregarTudo();
  setInterval(carregarPedidos, 5000);
  setInterval(carregarStatus, 10000);
  abrirAbaPorHash();
}

// Abre a aba indicada no hash da URL (ex.: /admin#entregadores abre a
// aba Entregadores) — usado pelo hub do app único.
function abrirAbaPorHash() {
  if ($('#painel').classList.contains('hidden')) return;
  const aba = (location.hash || '').replace('#', '');
  if (!['pedidos', 'cardapio', 'caixa', 'relatorios', 'entregadores', 'config'].includes(aba)) return;
  const b = document.querySelector(`nav.abas button[data-aba="${aba}"]`);
  if (b) b.click();
}
window.addEventListener('hashchange', abrirAbaPorHash);

async function login() {
  const erro = $('#erroLogin');
  erro.innerHTML = '';
  try {
    const data = await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password: $('#senha').value }),
    });
    token = data.token;
    localStorage.setItem(TOKEN_KEY, token);
    mostrarPainel();
  } catch (e) {
    erro.innerHTML = `<div class="erro">${e.message}</div>`;
  }
}

$('#btnLogin').onclick = login;
$('#senha').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
$('#btnSair').onclick = () => { localStorage.removeItem(TOKEN_KEY); location.reload(); };

document.querySelectorAll('nav.abas button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('nav.abas button').forEach((x) => x.classList.toggle('ativo', x === b));
    ['pedidos', 'cardapio', 'caixa', 'relatorios', 'entregadores', 'config'].forEach((a) => {
      document.getElementById(`aba-${a}`).classList.toggle('hidden', a !== b.dataset.aba);
    });
    if (b.dataset.aba === 'caixa') carregarCaixa();
    if (b.dataset.aba === 'relatorios') carregarRelatorios();
    if (b.dataset.aba === 'entregadores') { carregarConfig(); renderPedidosParaEntrega(); }
    if (b.dataset.aba === 'config') carregarConfig();
  };
});

async function carregarStatus() {
  try {
    const s = await api('/api/public/store');
    const el = $('#statusLoja');
    el.textContent = s.open ? 'Loja aberta — recebendo pedidos'
      : (/caixa fechado/i.test(s.openReason || '') ? 'Loja fechada — caixa fechado' : 'Loja fechada — pedidos pausados');
    el.classList.toggle('fechado', !s.open);
    window._lojaAberta = !!s.open;
    window._lojaModo = s.storeOpen || 'auto';
    const tg = $('#toggleLoja');
    if (tg) {
      tg.classList.toggle('on', !!s.open);
      tg.classList.toggle('off', !s.open);
      tg.classList.remove('hidden');
      $('#toggleLojaTxt').textContent = s.open ? 'ABERTA' : 'FECHADA';
    }
  } catch { /* mantém o último status */ }
}

/* Toggle do cabeçalho: alterna entre Aberta e Fechada (modo manual). */
$('#toggleLoja').onclick = async () => {
  if (!token) return;
  try {
    const s = await api('/api/admin/settings');
    const novoModo = window._lojaAberta ? 'closed' : 'open';
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        whatsapp: s.whatsapp, pixKey: s.pix_key, siteUrl: s.site_url || '',
        storeOpen: novoModo, hours: s.hours,
      }),
    });
    const sel = $('#cfgModo');
    if (sel) sel.value = novoModo;
    carregarStatus();
  } catch (e) { alert(e.message); }
};

/* Botões do modal de pedido novo. */
$('#btnAlertaDepois').onclick = () => $('#alertaNovo').classList.add('hidden');
$('#btnAlertaAceitar').onclick = async () => {
  const id = window._alertaPedidoId;
  if (!id) return;
  $('#alertaNovo').classList.add('hidden');
  await mudarPedido(id, { status: 'accepted' });
};
$('#btnAlertaRecusar').onclick = async () => {
  const id = window._alertaPedidoId;
  if (!id) return;
  if (!confirm('Recusar este pedido?')) return;
  $('#alertaNovo').classList.add('hidden');
  await mudarPedido(id, { status: 'rejected' });
};

function comandaHTML(p) {
  const linhas = p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('<br>');
  return `<div style="max-width:320px;margin:0 auto">
    <h2 style="text-align:center;font-size:32px;margin:0">PEDIDO #${p.dailyNumber}</h2>
    <p style="text-align:center">${p.date} · ${new Date(p.createdAt).toLocaleTimeString('pt-BR')}</p>
    <hr>${linhas}<hr>
    <p><b>Total: ${BRL(p.total)}</b><br>Pagamento: ${p.paymentMethod}${p.pixConfirmed ? ' (Pix confirmado)' : ''}<br>
    Cliente: ${p.customer.name}<br>WhatsApp: ${p.customer.phone}<br>${p.fulfillment === 'retirada' ? 'RETIRADA NO LOCAL' : `Endereço: ${p.customer.address}`}</p>
  </div>`;
}

function imprimirComanda(p) {
  $('#print-area').innerHTML = comandaHTML(p);
  window.print();
}
/* Depois de imprimir, limpa a área de impressão para o relatório ou a
   comanda não ficar visível no fim da tela. Na tela ela já fica escondida
   (display:none fora do @media print); isso só limpa o conteúdo velho. */
window.addEventListener('afterprint', () => {
  const pa = document.getElementById('print-area');
  if (pa) pa.innerHTML = '';
});
function baixarComanda(p) {
  const txt = `SENSHI — PEDIDO #${p.dailyNumber}\n${p.date}\n\n` +
    p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('\n') +
    `\n\nTotal: ${BRL(p.total)}\nPagamento: ${p.paymentMethod}\nCliente: ${p.customer.name}\nWhatsApp: ${p.customer.phone}\n${p.fulfillment === 'retirada' ? 'RETIRADA NO LOCAL' : `Endereço: ${p.customer.address}`}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
  a.download = `comanda-pedido-${p.dailyNumber}.txt`;
  a.click();
}

const STATUS_TXT = { new: 'Novo', accepted: 'Aceito', rejected: 'Recusado', delivered: 'Entregue' };
const PAG_TXT = { pix: 'Pix', dinheiro: 'Dinheiro', credito: 'Crédito', debito: 'Débito' };

/* ===== Impressora térmica Bluetooth (Web Bluetooth + ESC/POS) =====
   Mesma lógica do ADM antigo: impressora térmica BLE (GATT). Não funciona
   no iPhone/Safari — lá só vale a impressão normal ("Imprimir comanda"). */
const IMP_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '38eb4a80-c570-11e3-9507-0002a5d5c51b',
];
let impChar = null;
let impDevice = null;
const SEM_BLUETOOTH = 'Este aparelho não tem Bluetooth da web.';

function temBluetoothWeb() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

function semAcentos(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, ''); }
function dinheiroTxt(v) { return 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }

/* Comanda em texto puro, 32 colunas, sem acentos (impressora térmica). */
function comandaTexto(p) {
  const W = 32, linha = '--------------------------------';
  const centro = (t) => { t = semAcentos(t); const pad = Math.max(0, Math.floor((W - t.length) / 2)); return ' '.repeat(pad) + t; };
  const coluna = (l, r) => {
    l = semAcentos(l); r = semAcentos(r);
    const max = W - r.length - 1;
    if (l.length > max) l = l.slice(0, max);
    return l + ' '.repeat(W - l.length - r.length) + r;
  };
  const d = p.createdAt ? new Date(p.createdAt) : new Date();
  const out = ['SENSHI - SUSHI DELIVERY', 'Pindorama - Coruripe/AL', linha,
    'Pedido: #' + p.dailyNumber,
    'Data: ' + d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
    linha, 'ITENS:'];
  p.items.forEach((i) => {
    out.push(coluna(i.qty + 'x ' + i.name, dinheiroTxt(i.qty * i.price)));
    out.push('   ' + dinheiroTxt(i.price) + ' un.');
  });
  out.push(linha, coluna('TOTAL', dinheiroTxt(p.total)), linha,
    'Cliente: ' + semAcentos(p.customer.name));
  if (p.customer.phone) out.push('Telefone: ' + p.customer.phone);
  out.push(p.fulfillment === 'retirada' ? 'RETIRADA NO LOCAL' : 'Endereco: ' + semAcentos(p.customer.address),
    'Pagamento: ' + semAcentos(PAG_TXT[p.paymentMethod] || p.paymentMethod) + ' (' + (p.paymentStatus === 'paid' ? 'pago' : 'a receber') + ')');
  if (p.changeFor) out.push('Troco para: ' + dinheiroTxt(p.changeFor));
  out.push(linha, centro('Obrigado pelo pedido!'), centro('SENSHI agradece'), '', '', '');
  return out.join('\n');
}

/* Atualiza a linha de status do cartão Impressora em Configurações. */
function mostrarStatusImp(msg, ok) {
  const el = $('#msgImp');
  if (el) el.innerHTML = msg ? `<div class="${ok === true ? 'okmsg' : ok === false ? 'erro' : 'aviso'}">${msg}</div>` : '';
  const st = $('#impStatusTxt');
  if (st) {
    const conectado = !!(impDevice && impDevice.gatt && impDevice.gatt.connected);
    st.textContent = conectado ? 'conectada — ' + (impDevice.name || 'impressora') : 'desconectada';
  }
}

async function conectarImpressora() {
  if (!temBluetoothWeb()) {
    mostrarStatusImp(SEM_BLUETOOTH + ' A impressão Bluetooth só funciona no Chrome no Android ou no computador. No iPhone, use "Imprimir comanda" em cada pedido (impressão normal do sistema).', false);
    return;
  }
  try {
    mostrarStatusImp('Conectando à impressora… escolha sua impressora térmica na lista do Bluetooth.');
    const device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: IMP_SERVICES });
    const server = await device.gatt.connect();
    const services = await server.getPrimaryServices();
    let ch = null;
    for (const s of services) {
      const chars = await s.getCharacteristics();
      for (const c of chars) { if (c.properties.write || c.properties.writeWithoutResponse) { ch = c; break; } }
      if (ch) break;
    }
    if (!ch) throw new Error('Nenhuma característica de escrita encontrada nesta impressora.');
    impChar = ch;
    impDevice = device;
    device.addEventListener('gattserverdisconnected', () => {
      impChar = null;
      mostrarStatusImp('Impressora desconectada.', false);
    });
    mostrarStatusImp('Impressora conectada: ' + (device.name || 'impressora') + '.', true);
  } catch (e) {
    impChar = null;
    impDevice = null;
    if (e && e.name === 'NotFoundError') mostrarStatusImp('Conexão cancelada: nenhuma impressora foi selecionada.', false);
    else mostrarStatusImp('Não foi possível conectar: ' + (e && e.message ? e.message : e) + '. Confira se a impressora está ligada e tente de novo.', false);
  }
}

function desconectarImpressora() {
  try { if (impDevice && impDevice.gatt && impDevice.gatt.connected) impDevice.gatt.disconnect(); } catch { /* já desconectada */ }
  impChar = null;
  impDevice = null;
  mostrarStatusImp('Impressora desconectada.', false);
}

/* Envia a comanda do pedido para a impressora térmica já conectada. */
async function imprimirNaTermica(p) {
  if (!temBluetoothWeb()) {
    alert(SEM_BLUETOOTH + ' A impressão Bluetooth só funciona no Chrome no Android ou no computador. No iPhone, use "Imprimir comanda" em cada pedido (impressão normal do sistema).');
    return;
  }
  if (!impChar || !impChar.service || !impChar.service.device || !impChar.service.device.gatt.connected) {
    alert('Nenhuma impressora conectada. Conecte a impressora primeiro em Configurações > Impressora.');
    return;
  }
  try {
    const enc = new TextEncoder();
    const ESC = '\x1B';
    const payload = ESC + '@' + ESC + 'a\x01' + ESC + 'E\x01' + 'SENSHI' + ESC + 'E\x00' + '\n' + ESC + 'a\x00'
      + semAcentos(comandaTexto(p)) + '\n' + ESC + 'd\x03' + ESC + 'i';
    const bytes = enc.encode(payload);
    for (let i = 0; i < bytes.length; i += 100) {
      const pedaco = bytes.slice(i, i + 100);
      if (impChar.properties.writeWithoutResponse && impChar.writeValueWithoutResponse) await impChar.writeValueWithoutResponse(pedaco);
      else await impChar.writeValue(pedaco);
      await new Promise((r) => setTimeout(r, 30));
    }
    alert('Pedido #' + p.dailyNumber + ' enviado para a impressora térmica.');
  } catch (e) {
    alert('Não foi possível imprimir: ' + (e && e.message ? e.message : e) + '. Confira se a impressora está ligada e tente de novo.');
  }
}

$('#btnConectarImp').onclick = conectarImpressora;
$('#btnDesconectarImp').onclick = desconectarImpressora;

/* ===== Sons do alerta de pedido novo (WebAudio) =====
   O som só toca depois do primeiro toque na tela: o navegador não deixa
   tocar som antes de o usuário interagir com a página. */
const SONS_ALERTA = {
  'bip-duplo': { nome: 'Bip duplo', desc: 'Dois bips curtos' },
  'apito': { nome: 'Apito', desc: 'Apito subindo e descendo' },
  'sino': { nome: 'Sino', desc: 'Sino com ressonância' },
  'bip-longo': { nome: 'Bip longo', desc: 'Um bip longo' },
  'toque-curto': { nome: 'Toque curto', desc: 'Um toque rápido' },
  'sino-cozinha': { nome: 'Sino de cozinha', desc: 'Ding de sino de balcão' },
};
const SOM_PADRAO = 'bip-duplo';
const LS_SOM = 'senshi-alerta-som';
const LS_SOM_ON = 'senshi-alerta-som-on';
function lerLS(chave, padrao) {
  try { const v = localStorage.getItem(chave); return v === null ? padrao : v; } catch { return padrao; }
}
function gravarLS(chave, valor) {
  try { localStorage.setItem(chave, valor); } catch { /* sem armazenamento */ }
}
let somAlerta = lerLS(LS_SOM, SOM_PADRAO);
if (!SONS_ALERTA[somAlerta]) somAlerta = SOM_PADRAO;
let somAlertaOn = lerLS(LS_SOM_ON, '1') !== '0';

let ctxAudio = null;
function desbloquearAudio() {
  try {
    if (!ctxAudio) ctxAudio = new (window.AudioContext || window.webkitAudioContext)();
    if (ctxAudio.state === 'suspended') ctxAudio.resume();
  } catch { /* sem áudio neste aparelho */ }
}
document.addEventListener('pointerdown', desbloquearAudio);

function beepSom(t0, freq, dur, tipo, volume, freqFim) {
  const osc = ctxAudio.createOscillator();
  const ganho = ctxAudio.createGain();
  osc.type = tipo || 'sine';
  osc.frequency.setValueAtTime(freq, t0);
  if (freqFim) osc.frequency.exponentialRampToValueAtTime(freqFim, t0 + dur);
  ganho.gain.setValueAtTime(0.0001, t0);
  ganho.gain.exponentialRampToValueAtTime(volume || 0.25, t0 + 0.02);
  ganho.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(ganho);
  ganho.connect(ctxAudio.destination);
  osc.start(t0);
  osc.stop(t0 + dur + 0.05);
}

function tocarSomAlerta(id) {
  try {
    desbloquearAudio();
    if (!ctxAudio) return;
    const t = ctxAudio.currentTime + 0.05;
    if (id === 'apito') {
      beepSom(t, 900, 0.5, 'sine', 0.25, 1800);
      beepSom(t + 0.45, 1800, 0.35, 'sine', 0.22, 900);
    } else if (id === 'sino') {
      beepSom(t, 1245, 1.2, 'sine', 0.3);
      beepSom(t, 1865, 0.9, 'sine', 0.12);
      beepSom(t, 830, 1.0, 'sine', 0.1);
    } else if (id === 'bip-longo') {
      beepSom(t, 880, 0.9, 'sine', 0.25);
    } else if (id === 'toque-curto') {
      beepSom(t, 1200, 0.15, 'square', 0.15);
    } else if (id === 'sino-cozinha') {
      /* Sino de cozinha (sininho de balcão): "ding" metálico — fundamental
         aguda com parciais inarmônicos e decaimento natural, mais um segundo
         toque bem mais suave, como o sino tocado duas vezes. */
      beepSom(t, 2093, 1.5, 'sine', 0.35);
      beepSom(t, 3136, 1.0, 'sine', 0.18);
      beepSom(t, 4186, 0.6, 'sine', 0.08);
      beepSom(t + 0.45, 2093, 0.8, 'sine', 0.12);
      beepSom(t + 0.45, 3136, 0.5, 'sine', 0.06);
    } else { // bip-duplo (padrão)
      beepSom(t, 880, 0.25, 'sine', 0.25);
      beepSom(t + 0.35, 880, 0.25, 'sine', 0.25);
    }
  } catch { /* sem som */ }
}

/* Toca o som escolhido + vibra quando chega um pedido novo. */
function tocarAlerta() {
  if (somAlertaOn) tocarSomAlerta(somAlerta);
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function renderSonsAlerta() {
  const el = $('#listaSons');
  if (!el) return;
  el.innerHTML = Object.entries(SONS_ALERTA).map(([id, s]) => `
    <div class="som-linha ${somAlerta === id ? 'ativo' : ''}">
      <button type="button" class="som-opcao" data-som="${id}">
        <span class="som-bola"></span>
        <span><b>${s.nome}</b><small>${s.desc}</small></span>
      </button>
      <button type="button" class="btn-testar-som" data-testar-som="${id}">Testar</button>
    </div>`).join('');
  el.querySelectorAll('[data-som]').forEach((b) => { b.onclick = () => escolherSom(b.dataset.som); });
  el.querySelectorAll('[data-testar-som]').forEach((b) => { b.onclick = () => tocarSomAlerta(b.dataset.testarSom); });
  const tg = $('#btnSomOnOff');
  if (tg) {
    tg.textContent = somAlertaOn ? 'Som ligado' : 'Som desligado';
    tg.classList.toggle('on', somAlertaOn);
  }
  const txt = $('#somAlertaTxt');
  if (txt) txt.textContent = SONS_ALERTA[somAlerta].nome;
}

async function salvarSomNoServidor() {
  try {
    const s = await api('/api/admin/settings');
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        whatsapp: s.whatsapp, pixKey: s.pix_key, siteUrl: s.site_url || '',
        storeOpen: s.store_open, hours: s.hours,
        alertSound: somAlerta, alertSoundOn: somAlertaOn,
      }),
    });
  } catch { /* fica só no aparelho (localStorage) */ }
}

async function escolherSom(id) {
  if (!SONS_ALERTA[id]) return;
  somAlerta = id;
  gravarLS(LS_SOM, id);
  renderSonsAlerta();
  tocarSomAlerta(id);
  salvarSomNoServidor();
}

$('#btnSomOnOff').onclick = async () => {
  somAlertaOn = !somAlertaOn;
  gravarLS(LS_SOM_ON, somAlertaOn ? '1' : '0');
  renderSonsAlerta();
  if (somAlertaOn) tocarSomAlerta(somAlerta);
  salvarSomNoServidor();
};
renderSonsAlerta();

function pedidoHTML(p) {
  const isRetirada = p.fulfillment === 'retirada';
  const hora = p.createdAt ? new Date(p.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
  const badge = p.status === 'new' ? '<span class="pill-status novo">NOVO</span>'
    : p.status === 'accepted' ? '<span class="pill-status aceito">ACEITO</span>'
    : p.status === 'delivered' ? `<span class="pill-status aceito">${isRetirada ? 'RETIRADO' : 'ENTREGUE'}</span>`
    : '<span class="pill-status recusado">RECUSADO</span>';
  const etapaTxt = isRetirada
    ? { recebido: 'Recebido', preparacao: 'Em preparação', saiu: 'Pronto para retirada', entregue: 'Retirado' }
    : { recebido: 'Recebido', preparacao: 'Em preparação', saiu: 'Saiu para entrega', entregue: 'Entregue' };
  const etapaAtual = etapaTxt[p.etapa] || 'Recebido';
  const fone = (p.customer.phone || '').replace(/\D/g, '');
  const msgWhats = encodeURIComponent(`Olá, ${p.customer.name}! Aqui é o SENSHI — seu pedido #${p.dailyNumber} (${BRL(p.total)}) foi aceito. Obrigado!`);
  const linkWhats = `https://wa.me/55${fone}?text=${msgWhats}`;
  const classe = p.status === 'new' ? 'novo' : p.status === 'accepted' ? 'aceito' : p.status === 'delivered' ? 'entregue' : 'recusado';
  return `<div class="pedido ${classe}">
    <div class="pedido-linha1"><b>#${p.dailyNumber} · ${p.customer.name}</b>${badge}<span class="pill-ful${isRetirada ? ' retirada' : ''}">${isRetirada ? 'RETIRADA' : 'ENTREGA'}</span></div>
    <div class="pedido-linha2">${hora ? `${hora} · ` : ''}${p.customer.phone}</div>
    <div class="pedido-itens">${p.items.map((i) => `<div class="pedido-item"><span>${i.qty}x ${i.name}</span><b>${BRL(i.price * i.qty)}</b></div>`).join('')}</div>
    ${isRetirada ? '<div class="pedido-endereco">🏃 Retirada no local — o cliente busca no SENSHI</div>' : `<div class="pedido-endereco">${p.customer.address}</div>`}
    <div class="pedido-rodape">
      <span class="pill-pag">${PAG_TXT[p.paymentMethod] || p.paymentMethod}</span>
      <span class="pill-pag">${p.paymentStatus === 'paid' ? 'PAGO' : 'PENDENTE'}</span>
      <b class="pedido-total">${BRL(p.total)}</b>
    </div>
    <div class="pedido-etapa">Etapa: <b>${etapaAtual}</b></div>
    ${p.courierArrived ? '<div class="pedido-entrega">🛵 Entregador chegou no endereço</div>' : ''}
    ${p.courierCollected ? '<div class="pedido-entrega">📦 Pedido coletado na loja</div>' : ''}
    ${p.courierLocation ? `<div class="pedido-entrega">🛵 <a href="https://www.google.com/maps/?q=${p.courierLocation.lat},${p.courierLocation.lng}" target="_blank" rel="noopener">Ver localização do entregador</a>${p.courierLocation.at ? ` · atualizado às ${new Date(p.courierLocation.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}</div>` : ''}
    ${p.status === 'accepted' && !isRetirada ? `<div class="pedido-entrega">
      ${p.deliveryStatus === 'offered' ? `Entrega: <b>${BRL(p.deliveryFee)}</b> — aguardando o entregador…`
        : p.deliveryStatus === 'accepted' ? `Entrega: <b>${BRL(p.deliveryFee)}</b> — aceita pelo entregador`
        : p.deliveryStatus === 'refused' ? `Entrega: <b>${BRL(p.deliveryFee)}</b> — <span class="recusada">recusada pelo entregador</span>`
        : ''}
    </div>
    ${p.deliveryStatus === 'accepted' && p.courier ? `<div class="pedido-entregador">
      ${p.courier.photo ? `<img class="entregador-foto" src="${p.courier.photo}" alt="Foto do entregador">` : `<span class="entregador-foto sem-foto">${esc((p.courier.name || '?')[0].toUpperCase())}</span>`}
      <span>Entregador: <b>${esc(p.courier.name)}</b>${p.courier.phone ? ` · ${esc(fmtFone(p.courier.phone))}` : ''}</span>
    </div>` : ''}
    ${!p.deliveryStatus || p.deliveryStatus === 'none' || p.deliveryStatus === 'refused' ? `<div class="pedido-oferta">
      <input type="number" min="0" step="0.50" placeholder="Valor da entrega (R$)" data-taxa="${p.id}" aria-label="Valor da entrega em reais">
      <button class="btn verde" type="button" data-chamar-entregador="${p.id}">Chamar entregador</button>
    </div>` : ''}` : ''}
    ${p.status === 'accepted' ? `<div class="pedido-acoes-etapa">
      <button class="btn-etapa ${p.etapa === 'preparacao' ? 'atual' : ''}" data-etapa="preparacao" data-pedido="${p.id}">Em preparação</button>
      <button class="btn-etapa ${p.etapa === 'saiu' ? 'atual' : ''}" data-etapa="saiu" data-pedido="${p.id}">${isRetirada ? 'Pronto para retirada' : 'Saiu para entrega'}</button>
      <button class="btn-etapa ${p.etapa === 'entregue' ? 'atual' : ''}" data-etapa="entregue" data-pedido="${p.id}">${isRetirada ? 'Retirado' : 'Entregue'}</button>
    </div>` : ''}
    <div class="pedido-acoes">
      ${p.status === 'new' ? `<button class="btn-recusar" data-recusar="${p.id}">✕ Recusar pedido</button><button class="btn-aceitar" data-aceitar="${p.id}">✓ Aceitar pedido</button>` : ''}
      ${p.status === 'accepted' ? `<button class="btn-entregue" data-entregar="${p.id}">${isRetirada ? 'Marcar retirado' : 'Marcar entregue'}</button><a class="btn-whats" href="${linkWhats}" target="_blank" rel="noopener">Enviar pro WhatsApp</a>` : ''}
      ${p.status === 'delivered' ? `<a class="btn-whats" href="${linkWhats}" target="_blank" rel="noopener">Enviar pro WhatsApp</a>` : ''}
    </div>
    <div class="pedido-acoes-sec">
      <button class="btn-sec" data-pago="${p.id}">${p.paymentStatus === 'paid' ? 'Voltar para a receber' : 'Marcar como pago'}</button>
      <button class="btn-sec" data-imprimir="${p.id}">Imprimir comanda</button>
      <button class="btn-sec btn-sec-termica" data-termica="${p.id}">Imprimir na térmica</button>
      <button class="btn-sec" data-baixar="${p.id}">Baixar comanda .txt</button>
    </div>
  </div>`;
}

function ligarBotoesPedido(container) {
  container.querySelectorAll('[data-aceitar]').forEach((b) => { b.onclick = () => mudarPedido(b.dataset.aceitar, { status: 'accepted' }); });
  container.querySelectorAll('[data-recusar]').forEach((b) => { b.onclick = () => { if (confirm('Recusar este pedido?')) mudarPedido(b.dataset.recusar, { status: 'rejected' }); }; });
  container.querySelectorAll('[data-entregar]').forEach((b) => { b.onclick = () => mudarPedido(b.dataset.entregar, { status: 'delivered' }); });
  container.querySelectorAll('[data-etapa]').forEach((b) => {
    b.onclick = () => mudarPedido(b.dataset.pedido, { etapa: b.dataset.etapa });
  });
  container.querySelectorAll('[data-chamar-entregador]').forEach((b) => {
    b.onclick = async () => {
      const input = container.querySelector(`[data-taxa="${b.dataset.chamarEntregador}"]`);
      const fee = Number((input && input.value || '').replace(',', '.'));
      if (!(fee > 0)) { alert('Digite o valor da entrega (maior que zero).'); if (input) input.focus(); return; }
      try {
        await api(`/api/admin/orders/${b.dataset.chamarEntregador}/offer`, {
          method: 'POST', body: JSON.stringify({ fee }),
        });
        carregarPedidos();
      } catch (e) { alert(e.message); }
    };
  });
  container.querySelectorAll('[data-pago]').forEach((b) => {
    b.onclick = async () => {
      const el = b.closest('.pedido');
      const p = await mudarPedido(b.dataset.pago, { paymentStatus: b.textContent.includes('Voltar') ? 'pending' : 'paid' });
      if (p) { /* recarrega */ }
    };
  });
  container.querySelectorAll('[data-imprimir]').forEach((b) => {
    b.onclick = () => {
      const p = window._pedidos.find((x) => String(x.id) === b.dataset.imprimir);
      if (p) imprimirComanda(p);
    };
  });
  container.querySelectorAll('[data-termica]').forEach((b) => {
    b.onclick = () => {
      const p = window._pedidos.find((x) => String(x.id) === b.dataset.termica);
      if (p) imprimirNaTermica(p);
    };
  });
  container.querySelectorAll('[data-baixar]').forEach((b) => {
    b.onclick = () => {
      const p = window._pedidos.find((x) => String(x.id) === b.dataset.baixar);
      if (p) baixarComanda(p);
    };
  });
}

async function mudarPedido(id, body) {
  try {
    const p = await api(`/api/admin/orders/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
    carregarPedidos();
    return p;
  } catch (e) { alert(e.message); return null; }
}

async function carregarPedidos() {
  try {
    const data = await api(`/api/admin/orders?date=${$('#dataPedidos').value || hojeISO()}`);
    window._pedidos = data.orders;
    const el = $('#listaPedidos');
    const novos = data.orders.filter((p) => p.status === 'new');
    const aceitos = data.orders.filter((p) => p.status === 'accepted' || p.status === 'delivered');
    const recusados = data.orders.filter((p) => p.status === 'rejected');
    let html = '';
    if (novos.length) html += `<h3 class="secao-titulo vermelho">NOVOS — ESPERANDO SUA RESPOSTA (${novos.length})</h3>` + novos.map(pedidoHTML).join('');
    if (aceitos.length) html += `<h3 class="secao-titulo">ACEITOS E ENTREGUES</h3>` + aceitos.map(pedidoHTML).join('');
    if (recusados.length) html += `<h3 class="secao-titulo">RECUSADOS</h3>` + recusados.map(pedidoHTML).join('');
    el.innerHTML = html || '<p>Nenhum pedido neste dia.</p>';
    ligarBotoesPedido(el);
    renderPedidosParaEntrega();
    const badge = $('#badgeNovos');
    if (badge) {
      badge.textContent = String(novos.length);
      badge.classList.toggle('hidden', !novos.length);
    }
    const maxId = data.orders.length ? Math.max(...data.orders.map((p) => p.id)) : 0;
    if (ultimoPedidoId && maxId > ultimoPedidoId && novos.length) {
      const p = data.orders.find((x) => x.id === maxId);
      window._alertaPedidoId = p.id;
      $('#alertaTxt').textContent = `Pedido #${p.dailyNumber} — ${p.customer.name} · ${BRL(p.total)}.`;
      $('#alertaDetalhes').innerHTML = `${p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('<br>')}<br>${p.fulfillment === 'retirada' ? 'Retirada no local' : p.customer.address} · ${PAG_TXT[p.paymentMethod] || p.paymentMethod}`;
      $('#alertaNovo').classList.remove('hidden');
      tocarAlerta();
    }
    ultimoPedidoId = Math.max(ultimoPedidoId, maxId);
  } catch (e) {
    $('#listaPedidos').innerHTML = `<div class="erro">${e.message}</div>`;
  }
}

/* Pedidos para entrega no topo da aba Entregadores: os que esperam um
   entregador e os que já estão em entrega. Usa os pedidos do dia já
   carregados por carregarPedidos (atualiza sozinho a cada 5s). */
function renderPedidosParaEntrega() {
  const el = $('#listaEntregasAdm');
  if (!el) return;
  const pedidos = window._pedidos;
  if (!pedidos) { el.innerHTML = '<p>Carregando pedidos para entrega…</p>'; return; }
  const aguardando = pedidos.filter((p) => p.status === 'accepted' && p.fulfillment !== 'retirada' && (!p.deliveryStatus || ['none', 'offered', 'refused'].includes(p.deliveryStatus)));
  const emEntrega = pedidos.filter((p) => p.status === 'accepted' && p.fulfillment !== 'retirada' && p.deliveryStatus === 'accepted');
  let html = '';
  if (aguardando.length) html += `<h3 class="secao-titulo vermelho">AGUARDANDO ENTREGADOR (${aguardando.length})</h3>` + aguardando.map(pedidoHTML).join('');
  if (emEntrega.length) html += `<h3 class="secao-titulo">EM ENTREGA AGORA (${emEntrega.length})</h3>` + emEntrega.map(pedidoHTML).join('');
  el.innerHTML = html || '<p>Nenhum pedido para entrega agora.</p>';
  ligarBotoesPedido(el);
}

async function carregarCardapio() {
  try {
    const itens = await api('/api/admin/menu');

    $('#listaCardapio').innerHTML = itens.map((m) => `
      <div class="item">
        <img src="${m.image}" alt="" onerror="this.style.display='none'">
        <div class="info">
          <div class="nome">${m.name} ${m.available ? '' : '(esgotado)'}</div>
          <div class="desc">${m.description}</div>
          <div class="preco">${BRL(m.price)}</div>
          <label>Preço (R$)</label><input type="number" step="0.01" value="${m.price}" data-preco="${m.id}">
          <label>Descrição</label><input value="${m.description || ''}" data-desc="${m.id}">
        </div>
        <div class="acoes">
          <button class="btn pequeno" data-salvar-item="${m.id}">Salvar</button>
          <button class="btn pequeno" data-destacar="${m.id}">${m.featured ? 'Tirar destaque' : 'Destacar'}</button>
          <button class="btn pequeno" data-esgotado="${m.id}">${m.available ? 'Esgotar' : 'Voltar'}</button>
          <button class="btn pequeno vermelho" data-excluir="${m.id}">Excluir</button>
        </div>
      </div>`).join('');
    document.querySelectorAll('[data-salvar-item]').forEach((b) => {
      b.onclick = async () => {
        const preco = document.querySelector(`[data-preco="${b.dataset.salvarItem}"]`).value;
        const desc = document.querySelector(`[data-desc="${b.dataset.salvarItem}"]`).value;
        await api(`/api/admin/menu/${b.dataset.salvarItem}`, { method: 'PUT', body: JSON.stringify({ price: Number(preco), description: desc }) });
        carregarCardapio();
      };
    });
    document.querySelectorAll('[data-destacar]').forEach((b) => {
      b.onclick = async () => {
        const m = (await api('/api/admin/menu')).find((x) => String(x.id) === b.dataset.destacar);
        await api(`/api/admin/menu/${b.dataset.destacar}`, { method: 'PUT', body: JSON.stringify({ featured: !m.featured }) });
        carregarCardapio();
      };
    });
    document.querySelectorAll('[data-esgotado]').forEach((b) => {
      b.onclick = async () => {
        const m = (await api('/api/admin/menu')).find((x) => String(x.id) === b.dataset.esgotado);
        await api(`/api/admin/menu/${b.dataset.esgotado}`, { method: 'PUT', body: JSON.stringify({ available: !m.available }) });
        carregarCardapio();
      };
    });
    document.querySelectorAll('[data-excluir]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('Excluir este item do cardápio?')) return;
        await api(`/api/admin/menu/${b.dataset.excluir}`, { method: 'DELETE' });
        carregarCardapio();
      };
    });
  } catch (e) { $('#listaCardapio').innerHTML = `<div class="erro">${e.message}</div>`; }
}

$('#btnAddItem').onclick = async () => {
  try {
    await api('/api/admin/menu', {
      method: 'POST',
      body: JSON.stringify({
        id: $('#niId').value.trim(), name: $('#niNome').value.trim(), description: $('#niDesc').value,
        units: $('#niUnidades').value, price: Number($('#niPreco').value),
        category: $('#niCat').value || 'Outros', image: $('#niImg').value, badge: null,
      }),
    });
    ['niId', 'niNome', 'niDesc', 'niUnidades', 'niPreco', 'niCat', 'niImg'].forEach((id) => { document.getElementById(id).value = ''; });
    carregarCardapio();
  } catch (e) { alert(e.message); }
};

/* ===== Promoções (seção dentro do Cardápio) ===== */
let promosCache = [];
let menuCache = [];
let editandoPromoId = null;

function resumoPromo(p) {
  if (p.promoPrice != null) return BRL(p.promoPrice);
  if (p.discountPct != null) return p.discountPct + '% off';
  return '';
}
function periodoPromo(p) {
  const fmt = (d) => d.split('-').reverse().join('/');
  if (p.startsOn && p.endsOn) return `${fmt(p.startsOn)} a ${fmt(p.endsOn)}`;
  if (p.startsOn) return `a partir de ${fmt(p.startsOn)}`;
  if (p.endsOn) return `até ${fmt(p.endsOn)}`;
  return 'sem data de fim';
}
function renderListaPromocoes() {
  const el = $('#listaPromocoes');
  if (!el) return;
  el.innerHTML = promosCache.length ? promosCache.map((p) => {
    const item = menuCache.find((m) => String(m.id) === String(p.menuItemId));
    return `<div class="promo-item ${p.active ? '' : 'inativa'}">
      <div class="promo-info">
        <b>${p.name}</b> ${p.active ? '<span class="pill-status aceito">ATIVA</span>' : '<span class="pill-status recusado">PAUSADA</span>'}
        <div class="promo-detalhe">${item ? item.name : p.menuItemId} · ${resumoPromo(p)} · ${periodoPromo(p)}</div>
      </div>
      <div class="promo-botoes">
        <button class="btn pequeno" data-editar-promo="${p.id}">Editar</button>
        <button class="btn pequeno" data-ativar-promo="${p.id}">${p.active ? 'Pausar' : 'Ativar'}</button>
        <button class="btn pequeno vermelho" data-excluir-promo="${p.id}">Excluir</button>
      </div>
    </div>`;
  }).join('') : '<p>Nenhuma promoção criada ainda.</p>';
  el.querySelectorAll('[data-editar-promo]').forEach((b) => { b.onclick = () => editarPromo(Number(b.dataset.editarPromo)); });
  el.querySelectorAll('[data-ativar-promo]').forEach((b) => {
    b.onclick = async () => {
      const p = promosCache.find((x) => x.id === Number(b.dataset.ativarPromo));
      if (!p) return;
      await api(`/api/admin/promotions/${p.id}`, { method: 'PUT', body: JSON.stringify({ ...p, active: !p.active }) });
      carregarPromocoes();
    };
  });
  el.querySelectorAll('[data-excluir-promo]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Excluir esta promoção?')) return;
      await api(`/api/admin/promotions/${b.dataset.excluirPromo}`, { method: 'DELETE' });
      carregarPromocoes();
    };
  });
}

async function carregarPromocoes() {
  try {
    const [promos, itens] = await Promise.all([api('/api/admin/promotions'), api('/api/admin/menu')]);
    promosCache = promos;
    menuCache = itens;
    const sel = $('#prItem');
    if (sel) sel.innerHTML = itens.map((m) => `<option value="${m.id}">${m.name} — ${BRL(m.price)}</option>`).join('');
    renderListaPromocoes();
  } catch (e) {
    const el = $('#listaPromocoes');
    if (el) el.innerHTML = `<div class="erro">${e.message}</div>`;
  }
}

function limparFormPromo() {
  editandoPromoId = null;
  ['prNome', 'prValor', 'prInicio', 'prFim'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
  const ativa = $('#prAtiva');
  if (ativa) ativa.checked = true;
  const btn = $('#btnSalvarPromo');
  if (btn) btn.textContent = 'Adicionar promoção';
  $('#btnCancelarPromo').classList.add('hidden');
}

function atualizarRotuloPromo() {
  const tipo = $('#prTipo').value;
  $('#prValorLabel').textContent = tipo === 'preco' ? 'Preço promocional (R$)' : 'Desconto (%)';
  $('#prValor').placeholder = tipo === 'preco' ? 'Ex.: 49,90' : 'Ex.: 20';
}

function editarPromo(id) {
  const p = promosCache.find((x) => x.id === id);
  if (!p) return;
  editandoPromoId = id;
  $('#prNome').value = p.name;
  $('#prItem').value = p.menuItemId;
  if (p.promoPrice != null) { $('#prTipo').value = 'preco'; $('#prValor').value = p.promoPrice; }
  else { $('#prTipo').value = 'desconto'; $('#prValor').value = p.discountPct; }
  $('#prInicio').value = p.startsOn || '';
  $('#prFim').value = p.endsOn || '';
  $('#prAtiva').checked = !!p.active;
  atualizarRotuloPromo();
  $('#btnSalvarPromo').textContent = 'Salvar alterações';
  $('#btnCancelarPromo').classList.remove('hidden');
  document.getElementById('secaoPromocoes').scrollIntoView({ behavior: 'smooth' });
}

async function salvarPromo() {
  const nome = $('#prNome').value.trim();
  const tipo = $('#prTipo').value;
  const valor = Number($('#prValor').value);
  if (!nome) { alert('Dê um nome para a promoção.'); return; }
  if (!(valor > 0)) { alert('Informe o preço promocional ou o desconto.'); return; }
  if (tipo === 'desconto' && valor > 100) { alert('O desconto não pode passar de 100%.'); return; }
  const body = {
    name: nome, menuItemId: $('#prItem').value,
    promoPrice: tipo === 'preco' ? valor : null,
    discountPct: tipo === 'desconto' ? valor : null,
    startsOn: $('#prInicio').value || null,
    endsOn: $('#prFim').value || null,
    active: $('#prAtiva').checked,
  };
  try {
    if (editandoPromoId) await api(`/api/admin/promotions/${editandoPromoId}`, { method: 'PUT', body: JSON.stringify(body) });
    else await api('/api/admin/promotions', { method: 'POST', body: JSON.stringify(body) });
    limparFormPromo();
    carregarPromocoes();
  } catch (e) { alert(e.message); }
}

$('#btnSalvarPromo').onclick = salvarPromo;
$('#btnCancelarPromo').onclick = limparFormPromo;
$('#prTipo').onchange = atualizarRotuloPromo;

/* ===== Caixa: abrir e fechar ===== */
function fmtDataBR(iso) {
  return String(iso || '').split('-').reverse().join('/');
}
function resumoCaixaHTML(r) {
  const metodos = [['pix', 'Pix'], ['dinheiro', 'Dinheiro'], ['credito', 'Crédito'], ['debito', 'Débito']];
  return `
    <div class="caixa-resumo-linha"><span>Valor inicial</span><b>${BRL(r.initialAmount)}</b></div>
    ${metodos.map(([k, nome]) => `<div class="caixa-resumo-linha"><span>${nome}</span><b>${BRL(Number((r.byPayment || {})[k] || 0))}</b></div>`).join('')}
    <div class="caixa-resumo-linha"><span>Total vendido</span><b>${BRL(r.totalSales)}</b></div>
    <div class="caixa-resumo-linha"><span>Dinheiro vendido</span><b>${BRL(r.cashSales)}</b></div>
    <div class="caixa-resumo-linha total"><span>Total em caixa</span><b>${BRL(r.totalInCash)}</b></div>
    <p class="caixa-sub">${r.orderCount} pedido${r.orderCount === 1 ? '' : 's'} no dia</p>`;
}
function renderCaixaRegistro(reg) {
  const st = $('#statusCaixa');
  const abrir = $('#abrirCaixaArea');
  const resumo = $('#resumoCaixa');
  const fechar = $('#btnFecharCaixa');
  if (!reg) return;
  if (reg.status === 'open') {
    st.innerHTML = `<p><b>Caixa aberto</b> — aberto às ${new Date(reg.register.openedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}. O site do cliente está recebendo pedidos.</p>`;
    abrir.classList.add('hidden');
    resumo.innerHTML = resumoCaixaHTML(reg.summary);
    fechar.classList.remove('hidden');
  } else if (reg.status === 'closed') {
    st.innerHTML = `<p><b>Caixa fechado</b> — fechado às ${new Date(reg.register.closedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}. O site do cliente não aceita pedidos até abrir o caixa de novo.</p>`;
    abrir.classList.add('hidden');
    resumo.innerHTML = resumoCaixaHTML(reg.summary);
    fechar.classList.add('hidden');
  } else {
    st.innerHTML = '<p><b>Caixa fechado.</b> Abra o caixa para o site do cliente receber pedidos.</p>';
    abrir.classList.remove('hidden');
    resumo.innerHTML = '';
    fechar.classList.add('hidden');
  }
}
async function carregarCaixaRegistro() {
  try {
    const reg = await api('/api/admin/cash/register');
    renderCaixaRegistro(reg);
  } catch (e) { $('#statusCaixa').innerHTML = `<div class="erro">${e.message}</div>`; }
  try {
    const lista = await api('/api/admin/cash/closings');
    $('#listaFechamentos').innerHTML = lista.length ? lista.map((f) => `
      <div class="pedido">
        <b>${fmtDataBR(f.date)}</b> — fechado às ${new Date(f.closedAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}<br>
        Inicial: ${BRL(f.initialAmount)} · Vendido: ${BRL(f.totalSales)} · Em caixa: ${BRL(f.totalInCash)} · ${f.orderCount} pedido${f.orderCount === 1 ? '' : 's'}
        <div>${Object.entries(f.byPayment || {}).map(([k, v]) => `${k}: ${BRL(v)}`).join(' · ')}</div>
      </div>`).join('') : '<p>Nenhum fechamento registrado ainda.</p>';
  } catch (e) { $('#listaFechamentos').innerHTML = `<div class="erro">${e.message}</div>`; }
}
$('#btnAbrirCaixa').onclick = async () => {
  const inicial = Number(($('#caixaInicial').value || '0').replace(',', '.'));
  if (!(inicial >= 0)) { $('#msgCaixa').innerHTML = '<div class="erro">Informe o valor inicial (pode ser 0).</div>'; return; }
  try {
    await api('/api/admin/cash/open', { method: 'POST', body: JSON.stringify({ initialAmount: inicial }) });
    $('#msgCaixa').innerHTML = '<div class="okmsg">Caixa aberto. O site do cliente já pode receber pedidos.</div>';
    carregarCaixa();
  } catch (e) { $('#msgCaixa').innerHTML = `<div class="erro">${e.message}</div>`; }
};
$('#btnFecharCaixa').onclick = async () => {
  try {
    const reg = await api('/api/admin/cash/register');
    const s = reg.summary;
    if (!confirm(`Fechar o caixa?\nValor inicial: ${BRL(s.initialAmount)}\nTotal vendido: ${BRL(s.totalSales)}\nTotal em caixa: ${BRL(s.totalInCash)}`)) return;
    await api('/api/admin/cash/close', { method: 'POST' });
    $('#msgCaixa').innerHTML = '<div class="okmsg">Caixa fechado e registrado.</div>';
    carregarCaixa();
  } catch (e) { $('#msgCaixa').innerHTML = `<div class="erro">${e.message}</div>`; }
};

async function carregarCaixa() {
  carregarCaixaRegistro();
  try {
    const c = await api(`/api/admin/cash?date=${hojeISO()}`);
    const sv = $('#statVendido');
    if (sv) sv.textContent = BRL(c.total);
    const sp = $('#statPedidos');
    if (sp) sp.textContent = String(c.orderCount);
    const metodos = [['pix', 'Pix'], ['dinheiro', 'Dinheiro'], ['credito', 'Crédito'], ['debito', 'Débito']];
    const max = Math.max(0, ...metodos.map(([k]) => Number(c.byPayment[k] || 0)));
    $('#kpisCaixa').innerHTML = `
      <div class="caixa-card">
        <span class="caixa-rotulo">Total de vendas do dia</span>
        <b class="caixa-total">${BRL(c.total)}</b>
        <p class="caixa-sub">${c.orderCount} pedido${c.orderCount === 1 ? '' : 's'} hoje · A receber ${BRL(c.amountToReceive)} · Já recebido ${BRL(c.paid)}</p>
        ${metodos.map(([k, nome]) => {
          const v = Number(c.byPayment[k] || 0);
          const pct = max > 0 ? Math.round((v / max) * 100) : 0;
          return `<div class="pag-row"><span>${nome}</span><div class="pag-bar"><i style="width:${pct}%"></i></div><b>${BRL(v)}</b></div>`;
        }).join('')}
      </div>`;
    const el = $('#listaCaixa');
    el.innerHTML = c.allOrders.length ? c.allOrders.map(pedidoHTML).join('') : '<p>Nenhum pedido hoje.</p>';
    ligarBotoesPedido(el);
  } catch (e) { $('#listaCaixa').innerHTML = `<div class="erro">${e.message}</div>`; }
}

async function carregarRelatorios() {
  carregarCaixaRegistro();
  try {
    const periodo = $('#periodoRel').value;
    const data = $('#dataRel').value || hojeISO();
    const r = await api(`/api/admin/reports?period=${periodo}&date=${data}`);
    relAtual = r;
    $('#resumoRel').innerHTML = `
      <div class="kpis" style="margin-top:10px">
        <div class="kpi"><b>${BRL(r.total)}</b><span>Total — ${r.label}</span></div>
        <div class="kpi"><b>${r.orderCount}</b><span>Pedidos</span></div>
        <div class="kpi"><b>${BRL(r.amountToReceive)}</b><span>A receber</span></div>
        <div class="kpi"><b>${BRL(r.orderCount ? r.total / r.orderCount : 0)}</b><span>Ticket médio</span></div>
      </div>
      <p>${Object.entries(r.byPayment).map(([k, v]) => `${k}: ${BRL(v)}`).join(' · ') || 'Sem vendas no período.'}</p>
      <table><tr><th>Pedido</th><th>Cliente</th><th>Total</th><th>Status</th></tr>
      ${r.orders.map((o) => `<tr><td>#${o.dailyNumber}</td><td>${o.customer.name}</td><td>${BRL(o.total)}</td><td>${o.status}</td></tr>`).join('')}
      </table>`;
    const salvos = await api('/api/admin/reports/saved');
    $('#listaRelSalvos').innerHTML = salvos.length ? salvos.map((s) => `
      <div class="pedido">
        <b>${s.date}</b> ${s.date === hojeISO() ? '<span class="badge">HOJE</span>' : ''}<br>
        Total: ${BRL(s.total)} · ${s.orderCount} pedidos · A receber: ${BRL(s.amountToReceive)}
        <div>
          <button class="btn pequeno" data-ver-rel="${s.date}">Ver pedidos</button>
          <button class="btn pequeno" data-imp-rel="${s.date}">Imprimir relatório</button>
        </div>
        <div class="hidden" id="rel-${s.date}">
          ${s.orders.map((o) => `#${o.dailyNumber} — ${o.customer.name} — ${BRL(o.total)} (${o.status})`).join('<br>')}
        </div>
      </div>`).join('') : '<p>Nenhum relatório salvo ainda.</p>';
    document.querySelectorAll('[data-ver-rel]').forEach((b) => {
      b.onclick = () => document.getElementById(`rel-${b.dataset.verRel}`).classList.toggle('hidden');
    });
    document.querySelectorAll('[data-imp-rel]').forEach((b) => {
      b.onclick = () => {
        const s = salvos.find((x) => x.date === b.dataset.impRel);
        $('#print-area').innerHTML = `<h2>Relatório SENSHI — ${s.date}</h2>
          <p>Total vendido: ${BRL(s.total)}<br>Pedidos: ${s.orderCount}<br>A receber: ${BRL(s.amountToReceive)}</p>
          <p>${Object.entries(s.byPayment).map(([k, v]) => `${k}: ${BRL(v)}`).join('<br>')}</p>
          <hr>${s.orders.map((o) => `#${o.dailyNumber} — ${o.customer.name} — ${BRL(o.total)} (${o.status})`).join('<br>')}`;
        window.print();
      };
    });
  } catch (e) { $('#resumoRel').innerHTML = `<div class="erro">${e.message}</div>`; }
}

$('#btnSalvarRel').onclick = async () => {
  await api('/api/admin/reports/save', { method: 'POST', body: JSON.stringify({ date: hojeISO() }) });
  carregarRelatorios();
};
$('#btnImprimirRel').onclick = () => {
  if (!relAtual) return;
  $('#print-area').innerHTML = `<h2>Relatório SENSHI — ${relAtual.label}</h2>
    <p>Total: ${BRL(relAtual.total)} · Pedidos: ${relAtual.orderCount} · A receber: ${BRL(relAtual.amountToReceive)}</p>
    <hr>${relAtual.orders.map((o) => `#${o.dailyNumber} — ${o.customer.name} — ${BRL(o.total)} (${o.status})`).join('<br>')}`;
  window.print();
};
$('#periodoRel').onchange = carregarRelatorios;
$('#dataRel').onchange = carregarRelatorios;

async function carregarConfig() {
  try {
    const s = await api('/api/admin/settings');
    $('#cfgModo').value = s.store_open;
    $('#cfgWhats').value = s.whatsapp;
    $('#cfgPix').value = s.pix_key;
    $('#cfgSite').value = s.site_url || '';
    $('#cfgWhatsTxt').textContent = fmtFone(s.whatsapp);
    $('#cfgPixTxt').textContent = s.pix_key || '—';
    $('#cfgEntrega').value = s.delivery_code || 'entrega123';
    $('#cfgEntregaLink').value = `${window.location.origin}/entregas`;
    if (s.alert_sound && SONS_ALERTA[s.alert_sound]) { somAlerta = s.alert_sound; gravarLS(LS_SOM, somAlerta); }
    if (typeof s.alert_sound_on === 'boolean') { somAlertaOn = s.alert_sound_on; gravarLS(LS_SOM_ON, somAlertaOn ? '1' : '0'); }
    renderSonsAlerta();
    mostrarStatusImp('');
    $('#cfgHoras').innerHTML = DIAS.map((d, i) => {
      const h = s.hours[i] || { open: '11:00', close: '22:00', closed: false };
      return `<div class="horas"><b>${d}</b>
        <input type="time" value="${h.open}" data-hora-abre="${i}">
        <input type="time" value="${h.close}" data-hora-fecha="${i}">
        <label><input type="checkbox" ${h.closed ? 'checked' : ''} data-hora-fechado="${i}"> Fechado</label></div>`;
    }).join('');
    carregarEntregadores();
    sincronizarAbaEntregadores();
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
}

/* Copia o link e o código do app do entregador para os campos da aba Entregadores. */
function sincronizarAbaEntregadores() {
  const linkAdm = $('#cfgEntregaLinkAdm');
  const codigoAdm = $('#cfgEntregaAdm');
  if (linkAdm) linkAdm.value = $('#cfgEntregaLink').value || '';
  if (codigoAdm) codigoAdm.value = $('#cfgEntrega').value || '';
}

/* ===== Entregadores cadastrados (Configurações → App do entregador) ===== */
let timerEntregadores = null;
let perfisAbertos = new Set(); // ids de entregadores com o perfil aberto no ADM
let perfisCache = {}; // id -> { corridaAtual } (buscado ao abrir o perfil)
let ultimaListaEntregadores = [];

/* "Online agora" ou "Offline · visto às HH:MM" (ou a data, se não foi hoje). */
function ultimoVistoTxt(c) {
  if (c.online) return '● Online agora';
  if (!c.lastSeen) return '○ Offline';
  const d = new Date(c.lastSeen);
  const hora = d.toLocaleTimeString('pt-BR', { timeZone: 'America/Maceio', hour: '2-digit', minute: '2-digit' });
  const dia = d.toLocaleDateString('en-CA', { timeZone: 'America/Maceio' });
  if (dia === hojeISO()) return `○ Offline · visto às ${hora}`;
  return `○ Offline · visto em ${d.toLocaleDateString('pt-BR', { timeZone: 'America/Maceio' })} às ${hora}`;
}

/* Desenha o perfil completo dentro do cartão do entregador (nas duas listas: Config e aba Entregadores). */
function renderPerfilDiv(id) {
  const divs = document.querySelectorAll(`[data-perfil-div="${id}"]`);
  if (!divs.length) return;
  const c = ultimaListaEntregadores.find((x) => x.id === id);
  if (!c) { divs.forEach((div) => { div.innerHTML = '<p>Entregador não encontrado.</p>'; }); return; }
  const corrida = perfisCache[id] ? perfisCache[id].corridaAtual : null;
  const etapaTxt = { recebido: 'Recebido', preparacao: 'Em preparação', saiu: 'Saiu para entrega', entregue: 'Entregue' };
  const foneDig = String(c.phone || '').replace(/\D/g, '');
  const html = `
    <div class="perfil-stats">
      <div><b>${c.corridasHoje ?? 0}</b><span>corridas hoje</span></div>
      <div><b>${BRL(c.ganhosHoje ?? 0)}</b><span>ganho hoje</span></div>
      <div><b>${c.corridasTotal ?? 0}</b><span>corridas no total</span></div>
      <div><b>${BRL(c.ganhosTotal ?? 0)}</b><span>ganho no total</span></div>
    </div>
    <div class="perfil-ultimo-visto">${esc(ultimoVistoTxt(c))}</div>
    ${corrida ? `<div class="perfil-corrida"><b>Corrida atual: Pedido #${corrida.dailyNumber}</b><br>
      ${esc(corrida.customer.name)} — ${esc(corrida.customer.address)}<br>
      Etapa: <b>${etapaTxt[corrida.etapa] || corrida.etapa}</b> · Taxa: <b>${BRL(corrida.deliveryFee || 0)}</b> · Total do pedido: ${BRL(corrida.total)}
      ${corrida.courierArrived ? '<br>🛵 Chegou no endereço' : ''}${corrida.courierCollected ? '<br>📦 Pedido coletado na loja' : ''}</div>`
    : '<div class="perfil-corrida">Sem corrida no momento.</div>'}
    <div class="perfil-acoes">
      <a class="btn verde" href="tel:+55${foneDig}">📞 Ligar</a>
      <a class="btn" href="https://wa.me/55${foneDig}" target="_blank" rel="noopener">WhatsApp</a>
      <button class="btn pequeno" type="button" data-copiar-pix="${esc(c.pixKey || '')}">Copiar Pix</button>
    </div>`;
  divs.forEach((div) => { div.innerHTML = html; });
  document.querySelectorAll(`[data-perfil-div="${id}"] [data-copiar-pix]`).forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const chave = b.dataset.copiarPix;
      let copiado = false;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(chave);
          copiado = true;
        }
      } catch { /* sem cópia automática */ }
      b.textContent = copiado ? 'Pix copiado!' : 'Selecione o Pix acima e copie';
      setTimeout(() => { b.textContent = 'Copiar Pix'; }, 2000);
    };
  });
}

/* Abre/fecha o perfil de um entregador (busca a corrida atual ao abrir). */
async function alternarPerfil(id) {
  const divs = document.querySelectorAll(`[data-perfil-div="${id}"]`);
  if (!divs.length) return;
  if (perfisAbertos.has(id)) {
    perfisAbertos.delete(id);
    divs.forEach((div) => { div.classList.add('hidden'); div.innerHTML = ''; });
  } else {
    perfisAbertos.add(id);
    divs.forEach((div) => { div.classList.remove('hidden'); div.innerHTML = '<p>Carregando perfil…</p>'; });
    try {
      const perfil = await api(`/api/admin/couriers/${id}`);
      perfisCache[id] = { corridaAtual: perfil.corridaAtual || null };
    } catch (e) { /* sem corrida atual, mostra o resto do perfil */ }
    renderPerfilDiv(id);
  }
  document.querySelectorAll(`[data-ver-perfil="${id}"]`).forEach((hint) => {
    hint.textContent = perfisAbertos.has(id) ? 'Fechar perfil ▴' : 'Ver perfil ▾';
  });
}

async function carregarEntregadores() {
  const els = [$('#listaEntregadores'), $('#listaEntregadoresAdm')].filter(Boolean);
  if (!els.length) return;
  // Atualiza a lista (e a contagem de logados) enquanto a aba Config ou Entregadores está aberta.
  clearInterval(timerEntregadores);
  timerEntregadores = setInterval(() => {
    const abaCfg = document.getElementById('aba-config');
    const abaEnt = document.getElementById('aba-entregadores');
    const visivel = (abaCfg && !abaCfg.classList.contains('hidden')) || (abaEnt && !abaEnt.classList.contains('hidden'));
    if (visivel) carregarEntregadores();
    else clearInterval(timerEntregadores);
  }, 30000);
  try {
    const lista = await api('/api/admin/couriers');
    ultimaListaEntregadores = lista;
    const logados = lista.filter((c) => c.online);
    ['#entregadoresOnline', '#entregadoresOnlineAdm'].forEach((sel) => {
      const elOnline = $(sel);
      if (elOnline) elOnline.textContent = String(logados.length);
    });
    const html = lista.length ? lista.map((c) => `
      <div class="entregador-card ${c.active ? '' : 'inativo'}">
        <div class="entregador-linha" data-abrir-perfil="${c.id}">
          ${c.photo ? `<img class="entregador-foto" src="${c.photo}" alt="Foto de ${esc(c.name)}">` : `<span class="entregador-foto sem-foto">${esc((c.name || '?')[0].toUpperCase())}</span>`}
          <div class="entregador-dados">
            <b>${esc(c.name)}</b>
            <span>${esc(fmtFone(c.phone))}</span>
            <span>Pix: ${esc(c.pixKey || '—')}</span>
            ${c.online ? '<span class="entregador-online">● Online agora</span>' : '<span class="entregador-offline">○ Offline</span>'}
            ${c.active ? '' : '<span class="recusada">Desativado</span>'}
            <span class="entregador-ver-perfil" data-ver-perfil="${c.id}">${perfisAbertos.has(c.id) ? 'Fechar perfil ▴' : 'Ver perfil ▾'}</span>
          </div>
          <button class="btn pequeno" type="button" data-entregador-ativo="${c.id}" data-ativo="${c.active ? '0' : '1'}">${c.active ? 'Desativar' : 'Reativar'}</button>
        </div>
        <div class="entregador-perfil hidden" data-perfil-div="${c.id}"></div>
      </div>`).join('') : '<p>Nenhum entregador cadastrado ainda.</p>';
    els.forEach((el) => { el.innerHTML = html; });
    els.forEach((el) => {
      el.querySelectorAll('[data-abrir-perfil]').forEach((linha) => {
        linha.addEventListener('click', () => alternarPerfil(Number(linha.dataset.abrirPerfil)));
      });
      el.querySelectorAll('[data-entregador-ativo]').forEach((b) => {
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          try {
            await api(`/api/admin/couriers/${b.dataset.entregadorAtivo}`, { method: 'PATCH', body: JSON.stringify({ active: b.dataset.ativo === '1' }) });
            carregarEntregadores();
          } catch (err) { alert(err.message); }
        });
      });
    });
    // A atualização automática não fecha os perfis que já estavam abertos.
    perfisAbertos.forEach((id) => {
      document.querySelectorAll(`[data-perfil-div="${id}"]`).forEach((div) => {
        div.classList.remove('hidden'); renderPerfilDiv(id);
      });
    });
  } catch (e) { els.forEach((el) => { el.innerHTML = `<div class="erro">${e.message}</div>`; }); }
}

/* Salva tudo (link, WhatsApp, Pix, modo e horários) na mesma chamada de sempre. */
async function salvarConfig() {
  const horas = DIAS.map((_, i) => ({
    open: document.querySelector(`[data-hora-abre="${i}"]`).value || '11:00',
    close: document.querySelector(`[data-hora-fecha="${i}"]`).value || '22:00',
    closed: document.querySelector(`[data-hora-fechado="${i}"]`).checked,
  }));
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({
        whatsapp: $('#cfgWhats').value, pixKey: $('#cfgPix').value, siteUrl: $('#cfgSite').value,
        storeOpen: $('#cfgModo').value, hours: horas, deliveryCode: $('#cfgEntrega').value,
      }),
    });
    $('#msgCfg').innerHTML = '<div class="okmsg">Configurações salvas. Já valem no site do cliente.</div>';
    $('#editWhats').classList.add('hidden');
    $('#editPix').classList.add('hidden');
    carregarConfig();
    carregarStatus();
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
}

$('#btnSalvarCfg').onclick = salvarConfig;
$('#btnSalvarSite').onclick = salvarConfig;
$('#btnSalvarWhats').onclick = salvarConfig;
$('#btnSalvarPix').onclick = salvarConfig;

/* Lápis: abre a edição embutida da linha e foca o campo. */
$('#btnEditarWhats').onclick = () => {
  $('#editWhats').classList.toggle('hidden');
  if (!$('#editWhats').classList.contains('hidden')) $('#cfgWhats').focus();
};
$('#btnEditarPix').onclick = () => {
  $('#editPix').classList.toggle('hidden');
  if (!$('#editPix').classList.contains('hidden')) $('#cfgPix').focus();
};

/* Copiar Pix: copia a chave que está salva no campo. */
$('#btnCopiarPix').onclick = async () => {
  const chave = $('#cfgPix').value || $('#cfgPixTxt').textContent || '';
  let copiado = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(chave);
      copiado = true;
    }
  } catch { /* tenta o fallback abaixo */ }
  if (!copiado && document.execCommand) {
    const t = document.createElement('textarea');
    t.value = chave; document.body.appendChild(t); t.select();
    try { copiado = document.execCommand('copy'); } catch { /* sem cópia automática */ }
    t.remove();
  }
  $('#msgCfg').innerHTML = copiado
    ? '<div class="okmsg">Chave Pix copiada.</div>'
    : '<div class="erro">Não consegui copiar sozinho — selecione a chave Pix acima e copie manualmente.</div>';
};

/* Copiar link do app do entregador. */
async function copiarLinkEntregas(link, msgEl, msgOk) {
  let copiado = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(link);
      copiado = true;
    }
  } catch { /* tenta o fallback abaixo */ }
  if (!copiado && document.execCommand) {
    const t = document.createElement('textarea');
    t.value = link; document.body.appendChild(t); t.select();
    try { copiado = document.execCommand('copy'); } catch { /* sem cópia automática */ }
    t.remove();
  }
  if (msgEl) msgEl.innerHTML = copiado
    ? `<div class="okmsg">${msgOk}</div>`
    : '<div class="erro">Não consegui copiar sozinho — selecione o link acima e copie manualmente.</div>';
  return copiado;
}

$('#btnCopiarEntregas').onclick = async () => {
  await copiarLinkEntregas($('#cfgEntregaLink').value || '', $('#msgCfg'), 'Link do app do entregador copiado.');
};

/* Botão na aba Entregadores: copiar o link do app do entregador (tela do entregador). */
$('#btnCopiarEntregasAdm').onclick = async () => {
  await copiarLinkEntregas($('#cfgEntregaLinkAdm').value || '', $('#msgEntregadores'), 'Link do app do entregador copiado.');
};

/* Botão na aba Entregadores: salvar só o código do entregador (o resto das configurações fica como está). */
$('#btnSalvarCodigoAdm').onclick = async () => {
  const codigo = $('#cfgEntregaAdm').value || '';
  try {
    await api('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ deliveryCode: codigo }),
    });
    $('#cfgEntrega').value = codigo;
    $('#msgEntregadores').innerHTML = '<div class="okmsg">Código do entregador salvo.</div>';
  } catch (e) { $('#msgEntregadores').innerHTML = `<div class="erro">${e.message}</div>`; }
};

/* Botão em Configurações: abre a aba Entregadores (visão do dono). */
document.querySelectorAll('[data-ir-entregadores]').forEach((b) => {
  b.onclick = () => {
    const aba = document.querySelector('nav.abas button[data-aba="entregadores"]');
    if (aba) aba.click();
  };
});

$('#btnTrocarSenha').onclick = async () => {
  try {
    await api('/api/admin/password', {
      method: 'POST',
      body: JSON.stringify({ current: $('#senhaAtual').value, next: $('#senhaNova').value }),
    });
    $('#msgCfg').innerHTML = '<div class="okmsg">Senha trocada.</div>';
    $('#senhaAtual').value = ''; $('#senhaNova').value = '';
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
};

$('#btnAtualizarPedidos').onclick = carregarPedidos;
$('#btnNovoPedido').onclick = () => $('#formNovoPedido').classList.toggle('hidden');

/* Entrega ou retirada no pedido manual: na retirada some o endereço. */
let npFulfillment = 'entrega';
document.querySelectorAll('#npEntregaRetirada button').forEach((b) => {
  b.onclick = () => {
    npFulfillment = b.dataset.ful;
    document.querySelectorAll('#npEntregaRetirada button').forEach((x) => x.classList.toggle('sel', x === b));
    $('#npEnderecoBox').classList.toggle('hidden', npFulfillment === 'retirada');
    $('#npRetiradaInfo').classList.toggle('hidden', npFulfillment === 'entrega');
  };
});

$('#btnSalvarNp').onclick = async () => {
  const itens = $('#npItens').value.split('\n').map((l) => {
    const [id, qty] = l.split(',').map((x) => x.trim());
    return { id, qty: Number(qty) || 1 };
  }).filter((x) => x.id);
  const nome = $('#npNome').value.trim();
  const fone = $('#npFone').value.trim();
  const endereco = $('#npEndereco').value.trim();
  if (!nome || !fone) { alert('Informe o nome e o WhatsApp do cliente.'); return; }
  if (npFulfillment === 'entrega' && !endereco) { alert('Informe o endereço de entrega.'); return; }
  try {
    await api('/api/admin/orders', {
      method: 'POST',
      body: JSON.stringify({
        customer: { name: nome, phone: fone, address: npFulfillment === 'entrega' ? endereco : '' },
        items: itens, paymentMethod: $('#npPag').value, fulfillment: npFulfillment,
      }),
    });
    $('#formNovoPedido').classList.add('hidden');
    carregarPedidos();
  } catch (e) { alert(e.message); }
};

function carregarTudo() {
  carregarStatus();
  carregarPedidos();
  carregarCardapio();
  carregarPromocoes();
  carregarCaixa();
}

if (token) {
  api('/api/admin/settings').then(() => mostrarPainel()).catch(() => {
    localStorage.removeItem(TOKEN_KEY); token = '';
  });
}
