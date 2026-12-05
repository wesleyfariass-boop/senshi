'use strict';
/* SENSHI — App do entregador (/entregas).
 * Entra com o código do entregador, vê as ofertas de entrega para aceitar
 * ou recusar, e os pedidos para entregar (endereço, mapa, marcar entregue).
 * Atualiza sozinho a cada 10 segundos. */
const $ = (s) => document.querySelector(s);
const LS_TOKEN = 'senshi_entrega_token';
const LS_MINHAS = 'senshi_minhas_entregas';
const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const PAGAMENTO = { pix: 'Pix', dinheiro: 'Dinheiro', credito: 'Crédito', debito: 'Débito' };
const ETAPA_TXT = { preparacao: 'Em preparação', saiu: 'Saiu para entrega', entregue: 'Entregue', recebido: 'Recebido' };

let token = localStorage.getItem(LS_TOKEN) || '';
let timerPedidos = null;
let timerOfertas = null;
let ULTIMAS_ENTREGAS = [];
const LS_PIX = 'senshi_courier_pix';
let pixPayloadAtual = '';

/* Localização do entregador (só com a permissão dele). */
let MINHA_POS = null;
let watchLocId = null;
let ultimoEnvioLoc = 0;

/* Ofertas já vistas nesta sessão — uma oferta nova dispara o alerta. */
let OFERTAS_VISTAS = new Set();
let audioCtx = null;

function setLocStatus(txt) {
  const el = $('#locStatus');
  if (el) el.textContent = txt || '';
}

function tocarSomOferta() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const agora = audioCtx.currentTime;
    [0, 0.25, 0.5].forEach((dt, i) => {
      const osc = audioCtx.createOscillator();
      const ganho = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = i === 2 ? 1320 : 880;
      ganho.gain.setValueAtTime(0.0001, agora + dt);
      ganho.gain.exponentialRampToValueAtTime(0.25, agora + dt + 0.02);
      ganho.gain.exponentialRampToValueAtTime(0.0001, agora + dt + 0.2);
      osc.connect(ganho).connect(audioCtx.destination);
      osc.start(agora + dt);
      osc.stop(agora + dt + 0.22);
    });
  } catch { /* sem som: o aviso na tela continua */ }
}

function alertarOferta() {
  tocarSomOferta();
  try { if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]); } catch { /* sem vibração */ }
}

function iniciarLocalizacao() {
  if (watchLocId !== null) return;
  if (!('geolocation' in navigator)) { setLocStatus('📍 Localização indisponível neste aparelho.'); return; }
  setLocStatus('📍 Compartilhando sua localização…');
  watchLocId = navigator.geolocation.watchPosition(
    (pos) => {
      MINHA_POS = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      setLocStatus('📍 Compartilhando sua localização');
      enviarLocalizacao(MINHA_POS.lat, MINHA_POS.lng);
    },
    () => { setLocStatus('📍 Localização desligada — o resto continua funcionando.'); },
    { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 }
  );
}

function pararLocalizacao() {
  if (watchLocId !== null) { try { navigator.geolocation.clearWatch(watchLocId); } catch { /* ignora */ } watchLocId = null; }
  MINHA_POS = null;
  setLocStatus('');
}

async function enviarLocalizacao(lat, lng) {
  if (Date.now() - ultimoEnvioLoc < 15000) return; // no máximo a cada 15s
  ultimoEnvioLoc = Date.now();
  const ativas = ULTIMAS_ENTREGAS.filter((o) => o.etapa === 'saiu');
  for (const o of ativas) {
    try { await api(`/api/delivery/orders/${o.id}/location`, { method: 'POST', body: JSON.stringify({ lat, lng }) }); }
    catch { /* localização é opcional: ignora e tenta na próxima */ }
  }
}

function chavePixSalva() {
  return (localStorage.getItem(LS_PIX) || '').trim();
}

/* Aceita a chave pura ou o código Pix copia-e-cola inteiro (extrai a chave dele). */
function extrairChavePix(texto) {
  const t = String(texto || '').trim();
  if (!t) return '';
  const i = t.indexOf('br.gov.bcb.pix');
  if (i === -1) return t;
  const resto = t.slice(i + 'br.gov.bcb.pix'.length);
  const m = resto.match(/^01(\d{2})([\s\S]{1,77})/);
  if (!m) return '';
  return m[2].slice(0, Number(m[1])).trim();
}

async function mostrarQrPix() {
  const chave = chavePixSalva();
  const area = $('#pixQrArea');
  if (!chave) { area.classList.add('hidden'); return; }
  $('#pixChave').value = chave;
  try {
    const d = await api('/api/delivery/qr-preview', { method: 'POST', body: JSON.stringify({ key: chave }) });
    pixPayloadAtual = d.payload;
    $('#pixQrImg').src = d.qrDataUrl;
    $('#pixChaveTxt').textContent = d.pixKey;
    area.classList.remove('hidden');
  } catch (e) {
    $('#pixMsg').innerHTML = `<div class="erro">${esc(e.message)}</div>`;
  }
}

async function salvarPix() {
  const chave = extrairChavePix($('#pixChave').value);
  if (!chave) { $('#pixMsg').innerHTML = '<div class="erro">Digite sua chave Pix ou cole o código Pix copia-e-cola.</div>'; return; }
  localStorage.setItem(LS_PIX, chave);
  $('#pixMsg').innerHTML = '<div class="okmsg">Chave Pix salva. Esse é o QR que o cliente vai ver no final da corrida.</div>';
  await mostrarQrPix();
}

function minhasEntregas() {
  try { return JSON.parse(localStorage.getItem(LS_MINHAS) || '[]'); } catch { return []; }
}
function guardarMinhaEntrega(id) {
  const lista = minhasEntregas();
  if (!lista.includes(id)) lista.push(id);
  localStorage.setItem(LS_MINHAS, JSON.stringify(lista));
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(opts.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Erro ao carregar.');
  return data;
}

function mostrarLogin() {
  $('#telaCodigo').classList.remove('hidden');
  $('#areaEntregas').classList.add('hidden');
  $('#btnSairEntregas').classList.add('hidden');
  if (timerPedidos) { clearInterval(timerPedidos); timerPedidos = null; }
  if (timerOfertas) { clearInterval(timerOfertas); timerOfertas = null; }
  pararLocalizacao();
}
function mostrarLista() {
  $('#telaCodigo').classList.add('hidden');
  $('#areaEntregas').classList.remove('hidden');
  $('#btnSairEntregas').classList.remove('hidden');
}

async function entrar() {
  const code = $('#codigo').value.trim();
  if (!code) { $('#erroCodigo').innerHTML = '<div class="erro">Digite o código.</div>'; return; }
  try {
    const d = await api('/api/delivery/login', { method: 'POST', body: JSON.stringify({ code }) });
    token = d.token;
    localStorage.setItem(LS_TOKEN, token);
    $('#erroCodigo').innerHTML = '';
    mostrarLista();
    mostrarQrPix();
    await carregarTudo();
    timerOfertas = setInterval(carregarOfertas, 5000);
    timerPedidos = setInterval(carregarPedidos, 10000);
  } catch (e) { $('#erroCodigo').innerHTML = `<div class="erro">${esc(e.message)}</div>`; }
}

/* Oferta: mensagem em destaque para aceitar ou recusar. */
function ofertaHTML(o) {
  return `<div class="oferta-card nova">
    <h2>🛵 Novo pedido para entrega!</h2>
    <p class="oferta-linha">Pedido <b>#${o.dailyNumber}</b> — ${esc(o.customer.address)}</p>
    <p class="oferta-linha">Cliente: ${esc(o.customer.name)} · ${esc(o.customer.phone)}</p>
    <p class="oferta-valor">Valor da entrega: <b>${BRL(o.deliveryFee)}</b></p>
    <p class="oferta-linha">Pedido: ${BRL(o.total)} · ${PAGAMENTO[o.paymentMethod] || o.paymentMethod} · ${o.paymentStatus === 'paid' ? 'Pago' : 'A receber'}</p>
    <div class="oferta-acoes">
      <button class="btn-recusar" data-recusar-oferta="${o.id}" type="button">✕ Recusar</button>
      <button class="btn-aceitar" data-aceitar-oferta="${o.id}" type="button">✓ Aceitar</button>
    </div>
  </div>`;
}

function cardEntrega(o) {
  const minhas = minhasEntregas();
  const ehMinha = minhas.includes(o.id);
  const fone = String(o.customer.phone || '').replace(/\D/g, '');
  const destino = `${o.customer.address}, Pindorama, Coruripe - AL`;
  const mapa = MINHA_POS
    ? `https://www.google.com/maps/dir/?api=1&origin=${MINHA_POS.lat},${MINHA_POS.lng}&destination=${encodeURIComponent(destino)}&travelmode=driving`
    : 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(destino);
  const itens = (o.items || []).map((i) => `<div class="entrega-item"><span>${i.qty}x ${esc(i.name)}</span><b>${BRL(i.price * i.qty)}</b></div>`).join('');
  const taxa = o.deliveryFee != null ? `<span class="entrega-pag">Entrega ${BRL(o.deliveryFee)}</span>` : '';
  return `<article class="entrega-card ${o.etapa === 'saiu' ? 'saiu' : ''}">
    <div class="entrega-linha1"><span class="entrega-num">#${o.dailyNumber}</span><span class="entrega-pilula ${o.etapa === 'saiu' ? 'saiu' : ''}">${ETAPA_TXT[o.etapa] || o.etapa}</span></div>
    ${ehMinha ? '<div class="entrega-minha">★ Minha entrega</div>' : ''}
    <div class="entrega-linha2">${esc(o.customer.name)} · ${esc(o.customer.phone)}</div>
    <div class="entrega-itens">${itens}</div>
    <div class="entrega-endereco">📍 ${esc(o.customer.address)}</div>
    <div class="entrega-rodape">
      <span class="entrega-pag">${PAGAMENTO[o.paymentMethod] || o.paymentMethod}</span>
      <span class="entrega-pag">${o.paymentStatus === 'paid' ? 'Pago' : 'A receber'}</span>
      ${taxa}
      <span class="entrega-total">${BRL(o.total)}</span>
    </div>
    <div class="entrega-acoes">
      <a class="entrega-btn-whats" href="https://wa.me/${fone}" target="_blank" rel="noopener">WhatsApp</a>
      <a class="entrega-btn-mapa" href="${mapa}" target="_blank" rel="noopener">Abrir no mapa</a>
    </div>
    <div class="entrega-pagamento ${o.paymentStatus === 'paid' ? 'pago' : 'areceber'}">
      ${o.paymentStatus === 'paid'
        ? `✓ Já pago — ${PAGAMENTO[o.paymentMethod] || o.paymentMethod}`
        : `A receber: <b>${BRL(o.total)}</b> · ${(PAGAMENTO[o.paymentMethod] || o.paymentMethod)} na entrega`}
    </div>
    ${o.paymentStatus !== 'paid'
      ? `<button class="btn verde entrega-btn-pago" data-pago="${o.id}" type="button">💰 Pagamento recebido</button>`
      : ''}
    ${o.deliveryFee != null ? `<div class="entrega-taxa ${o.deliveryFeePaid ? 'pago' : 'aguardando'}">
      ${o.deliveryFeePaid
        ? '✓ Taxa de entrega paga pelo cliente'
        : `⏳ Taxa de entrega: ${BRL(o.deliveryFee)} — aguardando o cliente pagar`}
    </div>` : ''}
    ${o.deliveryFee != null && !o.deliveryFeePaid
      ? `<button class="btn entrega-btn-taxa" data-taxa-paga="${o.id}" type="button">✓ Cliente pagou a entrega</button>`
      : ''}
    ${!o.courierArrived
      ? `<button class="btn entrega-btn-cheguei" data-cheguei="${o.id}" type="button">📍 Cheguei no cliente</button>`
      : `<div class="entrega-chegou">✓ Cheguei no endereço</div>
    <button class="btn verde entrega-btn-entregue" data-entregue="${o.id}" type="button">🏁 Finalizar corrida</button>`}
  </article>`;
}

async function carregarOfertas() {
  try {
    const d = await api('/api/delivery/offers');
    const ofertas = d.offers || [];
    const novas = ofertas.filter((o) => !OFERTAS_VISTAS.has(o.id));
    if (novas.length) alertarOferta();
    OFERTAS_VISTAS = new Set(ofertas.map((o) => o.id));
    const minhas = minhasEntregas();
    const tomadas = (d.taken || []).filter((o) => !minhas.includes(o.id));
    const el = $('#listaOfertas');
    el.innerHTML = ofertas.map(ofertaHTML).join('')
      + tomadas.map((o) => `<div class="oferta-tomada">Pedido #${o.dailyNumber} — já foi aceita por outro entregador.</div>`).join('');
    el.querySelectorAll('[data-aceitar-oferta]').forEach((b) => { b.onclick = () => responderOferta(b.dataset.aceitarOferta, 'accept', b); });
    el.querySelectorAll('[data-recusar-oferta]').forEach((b) => { b.onclick = () => responderOferta(b.dataset.recusarOferta, 'refuse', b); });
  } catch (e) { /* ofertas falham junto com a lista; o erro aparece em carregarPedidos */ }
}

async function responderOferta(id, acao, btn) {
  btn.disabled = true;
  try {
    if (acao === 'accept') {
      const chave = chavePixSalva();
      if (!chave) {
        alert('Cadastre sua chave Pix primeiro, no campo "Meu Pix" lá em cima.');
        btn.disabled = false;
        $('#pixChave').focus();
        return;
      }
      const o = await api(`/api/delivery/offers/${id}/accept`, {
        method: 'POST', body: JSON.stringify({ courierPixKey: chave }),
      });
      guardarMinhaEntrega(o.id);
    } else {
      await api(`/api/delivery/offers/${id}/refuse`, { method: 'POST' });
    }
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
  }
}

async function carregarPedidos() {
  try {
    const d = await api('/api/delivery/orders');
    const lista = d.orders || [];
    ULTIMAS_ENTREGAS = lista;
    if (lista.some((o) => o.etapa === 'saiu')) iniciarLocalizacao();
    else pararLocalizacao();
    $('#resumoEntregas').textContent = lista.length
      ? `${lista.length} pedido${lista.length > 1 ? 's' : ''} para entregar — hoje`
      : '';
    $('#listaEntregas').innerHTML = lista.length
      ? lista.map(cardEntrega).join('')
      : '<div class="entrega-vazio"><b>Nenhum pedido para entregar</b><p>Quando um pedido sair para entrega, ele aparece aqui.</p></div>';
    document.querySelectorAll('[data-entregue]').forEach((b) => { b.onclick = () => marcarEntregue(b.dataset.entregue, b); });
    document.querySelectorAll('[data-cheguei]').forEach((b) => { b.onclick = () => marcarCheguei(b.dataset.cheguei, b); });
    document.querySelectorAll('[data-pago]').forEach((b) => { b.onclick = () => marcarPago(b.dataset.pago, b); });
    document.querySelectorAll('[data-taxa-paga]').forEach((b) => { b.onclick = () => marcarTaxaPaga(b.dataset.taxaPaga, b); });
  } catch (e) {
    if (/401|Código|inválido/i.test(e.message)) {
      token = '';
      localStorage.removeItem(LS_TOKEN);
      mostrarLogin();
      $('#erroCodigo').innerHTML = '<div class="erro">Sessão expirada. Digite o código de novo.</div>';
    } else {
      $('#listaEntregas').innerHTML = `<div class="erro">${esc(e.message)}</div>`;
    }
  }
}

async function carregarTudo() {
  await carregarOfertas();
  await carregarPedidos();
}

async function marcarCheguei(id, btn) {
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/arrived`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '📍 Cheguei no cliente';
  }
}

async function marcarPago(id, btn) {
  if (!confirm('Confirmar que você recebeu o pagamento dessa entrega?')) return;
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/paid`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '💰 Pagamento recebido';
  }
}

async function marcarTaxaPaga(id, btn) {
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/delivery-fee-paid`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '✓ Cliente pagou a entrega';
  }
}

async function marcarEntregue(id, btn) {
  const o = ULTIMAS_ENTREGAS.find((x) => String(x.id) === String(id));
  let resumo = `Finalizar corrida #${o ? o.dailyNumber : id}?`;
  if (o) {
    resumo += `\nTaxa de entrega: ${o.deliveryFee != null ? BRL(o.deliveryFee) : '—'}`;
    resumo += `\nTotal do pedido: ${BRL(o.total)} — ${o.paymentStatus === 'paid' ? 'Já pago' : 'A receber do cliente'}`;
    if (o.deliveryFee != null) {
      resumo += `\nTaxa de entrega: ${o.deliveryFeePaid ? 'paga pelo cliente' : 'ainda não paga'}`;
    }
  }
  if (!confirm(resumo)) return;
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/delivered`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '🏁 Finalizar corrida';
  }
}

$('#btnEntrar').onclick = entrar;
$('#codigo').addEventListener('keydown', (e) => { if (e.key === 'Enter') entrar(); });
$('#btnAtualizar').onclick = carregarTudo;
$('#btnSalvarPix').onclick = salvarPix;
$('#btnCopiarPixEntrega').onclick = async () => {
  if (!pixPayloadAtual) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(pixPayloadAtual);
      $('#pixMsg').innerHTML = '<div class="okmsg">Código Pix copiado.</div>';
    }
  } catch { $('#pixMsg').innerHTML = '<div class="erro">Não consegui copiar sozinho — selecione o código e copie manualmente.</div>'; }
};
$('#btnSairEntregas').onclick = () => {
  token = '';
  localStorage.removeItem(LS_TOKEN);
  $('#codigo').value = '';
  mostrarLogin();
};

/* Já tem código salvo? Entra direto. */
if (token) {
  mostrarLista();
  mostrarQrPix();
  carregarTudo();
  timerOfertas = setInterval(carregarOfertas, 5000);
  timerPedidos = setInterval(carregarPedidos, 10000);
}
