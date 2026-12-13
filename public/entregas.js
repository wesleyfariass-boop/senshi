'use strict';
/* SENSHI — App do entregador (/entregas).
 * Entra com o código do entregador, vê as ofertas de entrega para aceitar
 * ou recusar, e os pedidos para entregar (endereço, mapa, marcar entregue).
 * Atualiza sozinho a cada 10 segundos. */
const $ = (s) => document.querySelector(s);
const LS_TOKEN = 'senshi_entrega_token';
const LS_MINHAS = 'senshi_minhas_entregas';
const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const ETAPA_TXT = { preparacao: 'Em preparação', saiu: 'Saiu para entrega', entregue: 'Entregue', recebido: 'Recebido' };

let token = localStorage.getItem(LS_TOKEN) || '';
let timerPedidos = null;
let timerOfertas = null;
let ULTIMAS_ENTREGAS = [];
const LS_PIX = 'senshi_courier_pix';
let pixPayloadAtual = '';

/* Cadastro do entregador logado (null quando entra só com o código). */
let MEU_CADASTRO = null;
let fotoCadastroDataUrl = '';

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
  try { if (navigator.vibrate) navigator.vibrate([200, 100, 200, 100, 200]); } catch { /* sem vibração */ }
}

/* O alerta toca em loop até o entregador aceitar ou recusar a oferta.
   É o mesmo som para todos os entregadores. */
let loopSomOfertas = null;
function iniciarLoopSomOfertas() {
  if (loopSomOfertas !== null) return;
  tocarSomOferta();
  loopSomOfertas = setInterval(tocarSomOferta, 2500);
}
function pararLoopSomOfertas() {
  if (loopSomOfertas !== null) { clearInterval(loopSomOfertas); loopSomOfertas = null; }
}

/* "82991111111" -> "(82) 99111-1111" (só pra mostrar na tela). */
function fmtFoneEntrega(f) {
  let d = String(f || '').replace(/\D/g, '');
  if ((d.length === 12 || d.length === 13) && d.startsWith('55')) d = d.slice(2);
  if (d.length === 11) return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
  if (d.length === 10) return `(${d.slice(0, 2)}) ${d.slice(2, 6)}-${d.slice(6)}`;
  return String(f || '');
}

/* Foto do cadastro: reduz para no máximo 256px, JPEG 0.7 — fica leve para guardar no banco. */
async function fotoParaDataUrl(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('Não consegui ler essa foto.'));
      im.src = url;
    });
    const max = 256;
    const escala = Math.min(1, max / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.width * escala));
    canvas.height = Math.max(1, Math.round(img.height * escala));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.7);
  } finally {
    URL.revokeObjectURL(url);
  }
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

/* QR e botão em dinheiro só aparecem ao finalizar: entregador já chegou no cliente. */
function temPagamentoFinal() {
  return (ULTIMAS_ENTREGAS || []).some((o) => o.courierArrived && !o.cashToReceive
    && o.deliveryFee != null && o.deliveryFee > 0 && !o.deliveryFeePaid);
}
async function atualizarPagamentoFinal() {
  const mostrar = temPagamentoFinal();
  $('#btnTaxaDinheiroPix').classList.toggle('hidden', !mostrar);
  if (!mostrar) { $('#pixQrArea').classList.add('hidden'); $('#taxaDinheiroMsg').innerHTML = ''; return; }
  await mostrarQrPix();
}

async function mostrarQrPix() {
  const chave = chavePixSalva();
  const area = $('#pixQrArea');
  if (!chave || !temPagamentoFinal()) { area.classList.add('hidden'); if (chave) $('#pixChave').value = chave; return; }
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
  if (MEU_CADASTRO) {
    try {
      const d = await api('/api/delivery/me', { method: 'PUT', body: JSON.stringify({ pixKey: chave }) });
      MEU_CADASTRO = d.courier;
    } catch (e) { $('#pixMsg').innerHTML = `<div class="erro">${esc(e.message)}</div>`; return; }
  }
  $('#pixMsg').innerHTML = '<div class="okmsg">Chave Pix salva. O QR aparece quando você chegar no cliente, pra finalizar a entrega.</div>';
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
  pararLoopSomOfertas();
  pararLocalizacao();
  MEU_CADASTRO = null;
  $('#perfilEntregador').classList.add('hidden');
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
    MEU_CADASTRO = null;
    $('#erroCodigo').innerHTML = '';
    mostrarLista();
    await carregarMe();
    mostrarQrPix();
    await carregarTudo();
    timerOfertas = setInterval(carregarOfertas, 5000);
    timerPedidos = setInterval(carregarPedidos, 10000);
  } catch (e) { $('#erroCodigo').innerHTML = `<div class="erro">${esc(e.message)}</div>`; }
}

/* Mostra uma das abas da tela de entrada: conta, cadastro ou código. */
function mostrarAbaLogin(qual) {
  $('#abaEntrarConta').classList.toggle('hidden', qual !== 'conta');
  $('#abaCadastro').classList.toggle('hidden', qual !== 'cadastro');
  $('#abaCodigo').classList.toggle('hidden', qual !== 'codigo');
}

function erroCad(msg) {
  $('#erroCadastro').innerHTML = `<div class="erro">${esc(msg)}</div>`;
}

/* "Você está logado como…" com foto e nome do entregador cadastrado. */
function mostrarPerfil() {
  const chip = $('#perfilEntregador');
  if (!MEU_CADASTRO) { chip.classList.add('hidden'); $('#secaoMinhaFoto').classList.add('hidden'); return; }
  chip.classList.remove('hidden');
  $('#secaoMinhaFoto').classList.remove('hidden');
  $('#perfilNome').textContent = MEU_CADASTRO.name;
  $('#perfilFone').textContent = fmtFoneEntrega(MEU_CADASTRO.phone);
  const foto = $('#perfilFoto');
  if (MEU_CADASTRO.photo) { foto.src = MEU_CADASTRO.photo; foto.classList.remove('hidden'); }
  else foto.classList.add('hidden');
  const prev = $('#minhaFotoPreview');
  if (MEU_CADASTRO.photo) { prev.src = MEU_CADASTRO.photo; prev.classList.remove('hidden'); }
  else prev.classList.add('hidden');
}

async function carregarMe() {
  try {
    const d = await api('/api/delivery/me');
    MEU_CADASTRO = d.courier || null;
    if (MEU_CADASTRO && MEU_CADASTRO.pixKey) localStorage.setItem(LS_PIX, MEU_CADASTRO.pixKey);
  } catch { MEU_CADASTRO = null; }
  mostrarPerfil();
}

/* Entrar com a conta de entregador: WhatsApp + senha. */
async function entrarConta() {
  const fone = $('#loginFone').value.replace(/\D/g, '');
  const senha = $('#loginSenha').value;
  if (fone.length < 10) { $('#erroLogin').innerHTML = '<div class="erro">Informe seu WhatsApp com DDD.</div>'; return; }
  if (!senha) { $('#erroLogin').innerHTML = '<div class="erro">Digite sua senha.</div>'; return; }
  try {
    const d = await api('/api/delivery/login', { method: 'POST', body: JSON.stringify({ phone: fone, password: senha }) });
    token = d.token;
    localStorage.setItem(LS_TOKEN, token);
    MEU_CADASTRO = d.courier || null;
    $('#erroLogin').innerHTML = '';
    mostrarLista();
    mostrarPerfil();
    mostrarQrPix();
    await carregarTudo();
    timerOfertas = setInterval(carregarOfertas, 5000);
    timerPedidos = setInterval(carregarPedidos, 10000);
  } catch (e) { $('#erroLogin').innerHTML = `<div class="erro">${esc(e.message)}</div>`; }
}

/* Cadastrar entregador: nome completo, WhatsApp, foto, chave Pix e senha. */
async function cadastrar() {
  const nome = $('#cadNome').value.trim();
  const fone = $('#cadFone').value.replace(/\D/g, '');
  const pix = extrairChavePix($('#cadPix').value);
  const senha = $('#cadSenha').value;
  const senha2 = $('#cadSenha2').value;
  if (nome.length < 2) return erroCad('Informe seu nome completo.');
  if (fone.length < 10) return erroCad('Informe um WhatsApp válido com DDD.');
  if (senha.length < 4) return erroCad('Crie uma senha com pelo menos 4 caracteres.');
  if (senha !== senha2) return erroCad('As senhas não são iguais.');
  const btn = $('#btnCadastrar');
  btn.disabled = true;
  btn.textContent = 'Cadastrando…';
  try {
    const d = await api('/api/delivery/register', {
      method: 'POST',
      body: JSON.stringify({ name: nome, phone: fone, photo: fotoCadastroDataUrl || null, pixKey: pix, password: senha }),
    });
    token = d.token;
    localStorage.setItem(LS_TOKEN, token);
    MEU_CADASTRO = d.courier || null;
    if (pix) localStorage.setItem(LS_PIX, pix);
    $('#erroCadastro').innerHTML = '';
    mostrarLista();
    mostrarPerfil();
    mostrarQrPix();
    await carregarTudo();
    timerOfertas = setInterval(carregarOfertas, 5000);
    timerPedidos = setInterval(carregarPedidos, 10000);
  } catch (e) {
    erroCad(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Cadastrar';
  }
}

/* Oferta: o lugar da entrega + o valor da entrega, para aceitar ou
   recusar. Nada de cliente, itens, quantidade, valor do pedido ou
   pagamento. */
function ofertaHTML(o) {
  return `<div class="oferta-card nova">
    <h2>🛵 Novo pedido para entrega!</h2>
    <p class="oferta-linha">📍 ${esc(o.address || '')}</p>
    <p class="oferta-valor">💰 Valor da entrega: <b>${BRL(o.deliveryFee)}</b></p>
    <div class="oferta-acoes">
      <button class="btn-recusar" data-recusar-oferta="${o.id}" type="button">✕ Recusar</button>
      <button class="btn-aceitar" data-aceitar-oferta="${o.id}" type="button">✓ Aceitar</button>
    </div>
  </div>`;
}

/* Corrida: só a corrida, a rota e os dados do cliente (nome, endereço
   e telefone). Nada de itens, valor do pedido ou pagamento — exceto no
   fim, se o pagamento for dinheiro: aí ele vê quanto tem que receber,
   pedido e entrega separados. */
function cardEntrega(o) {
  const minhas = minhasEntregas();
  const ehMinha = minhas.includes(o.id);
  const fone = String(o.customer.phone || '').replace(/\D/g, '');
  const tel = fone.startsWith('55') ? fone : '55' + fone;
  const destino = `${o.customer.address}, Pindorama, Coruripe - AL`;
  const mapa = MINHA_POS
    ? `https://www.google.com/maps/dir/?api=1&origin=${MINHA_POS.lat},${MINHA_POS.lng}&destination=${encodeURIComponent(destino)}&travelmode=driving`
    : 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(destino);
  const dinheiro = o.cashToReceive
    ? `<div class="entrega-dinheiro">
      <b>💰 Receber em dinheiro</b>
      <div>Pedido: <b>${BRL(o.cashToReceive.orderTotal)}</b></div>
      <div>Entrega: <b>${BRL(o.cashToReceive.deliveryFee)}</b></div>
      <div class="entrega-dinheiro-total">Total a receber: <b>${BRL(o.cashToReceive.total)}</b></div>
    </div>
    <button class="btn verde entrega-btn-recebi" data-recebi="${o.id}" type="button">💰 Recebi o pagamento</button>`
    : '';
  const recebido = o.cashPaid ? '<div class="entrega-coletado">✓ Dinheiro recebido</div>' : '';
  const taxaDinheiro = (!o.cashToReceive && o.deliveryFee != null && o.deliveryFee > 0 && !o.deliveryFeePaid)
    ? `<div class="entrega-dinheiro">
      <b>🛵 Taxa de entrega: ${BRL(o.deliveryFee)}</b>
      <div>Cliente paga no Pix pelo QR Code ou em dinheiro pra você.</div>
    </div>
    <button class="btn verde entrega-btn-taxa-dinheiro" data-taxa-dinheiro="${o.id}" type="button">💵 Pagamento em dinheiro</button>`
    : '';
  return `<article class="entrega-card ${o.etapa === 'saiu' ? 'saiu' : ''}">
    <div class="entrega-linha1"><span class="entrega-num">#${o.dailyNumber}</span><span class="entrega-pilula ${o.etapa === 'saiu' ? 'saiu' : ''}">${ETAPA_TXT[o.etapa] || o.etapa}</span></div>
    ${ehMinha ? '<div class="entrega-minha">★ Minha entrega</div>' : ''}
    <div class="entrega-linha2">👤 ${esc(o.customer.name)}</div>
    <div class="entrega-telefone">📞 <a href="tel:+${tel}">${fmtFoneEntrega(o.customer.phone)}</a></div>
    <div class="entrega-endereco">📍 ${esc(o.customer.address)}</div>
    <div class="entrega-acoes">
      <a class="entrega-btn-ligar" href="tel:+${tel}">📞 Ligar</a>
      <a class="entrega-btn-whats" href="https://wa.me/${fone}" target="_blank" rel="noopener">WhatsApp</a>
      <a class="entrega-btn-mapa" href="${mapa}" target="_blank" rel="noopener">Abrir no mapa</a>
    </div>
    ${!o.courierCollected
      ? `<div class="entrega-retirar">🏪 Retirar pedido na loja</div>
    <button class="btn verde entrega-btn-coletado" data-coletado="${o.id}" type="button">📦 Pedido coletado</button>`
      : !o.courierArrived
        ? `<div class="entrega-coletado">✓ Pedido coletado</div>
    <button class="btn entrega-btn-cheguei" data-cheguei="${o.id}" type="button">📍 Cheguei no cliente</button>`
        : `<div class="entrega-chegou">✓ Cheguei no endereço</div>
    ${dinheiro}
    ${taxaDinheiro}
    ${recebido}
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
    // Enquanto houver oferta esperando resposta, o alerta toca em loop.
    if (ofertas.length) iniciarLoopSomOfertas();
    else pararLoopSomOfertas();
    el.querySelectorAll('[data-aceitar-oferta]').forEach((b) => { b.onclick = () => responderOferta(b.dataset.aceitarOferta, 'accept', b); });
    el.querySelectorAll('[data-recusar-oferta]').forEach((b) => { b.onclick = () => responderOferta(b.dataset.recusarOferta, 'refuse', b); });
  } catch (e) { /* ofertas falham junto com a lista; o erro aparece em carregarPedidos */ }
}

async function responderOferta(id, acao, btn) {
  btn.disabled = true;
  try {
    if (acao === 'accept') {
      const chave = chavePixSalva();
      if (!chave && !MEU_CADASTRO) {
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
    atualizarPagamentoFinal();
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
    document.querySelectorAll('[data-coletado]').forEach((b) => { b.onclick = () => marcarColetado(b.dataset.coletado, b); });
    document.querySelectorAll('[data-recebi]').forEach((b) => { b.onclick = () => marcarRecebi(b.dataset.recebi, b); });
    document.querySelectorAll('[data-taxa-dinheiro]').forEach((b) => { b.onclick = () => marcarTaxaDinheiro(b.dataset.taxaDinheiro, b); });
  } catch (e) {
    if (/401|Código|inválido/i.test(e.message)) {
      token = '';
      localStorage.removeItem(LS_TOKEN);
      mostrarLogin();
      $('#erroCodigo').innerHTML = '<div class="erro">Sessão expirada. Entre de novo.</div>';
    } else {
      $('#listaEntregas').innerHTML = `<div class="erro">${esc(e.message)}</div>`;
    }
  }
}

async function carregarResumo() {
  try {
    const d = await api('/api/delivery/stats');
    const el = $('#resumoCorridas');
    if (!d.registrado) {
      el.innerHTML = '<p>Entre com sua conta de entregador pra ver quantas corridas você fez e quanto acumulou.</p>';
      return;
    }
    const lista = (d.ultimas || []).map((u) =>
      `<div style="display:flex;justify-content:space-between;padding:6px 0;border-top:1px solid #eee"><span>Pedido #${u.numero} · ${u.data.split('-').reverse().join('/')}</span><b>${BRL(u.valor)}</b></div>`).join('');
    el.innerHTML = `
      <div style="display:flex;gap:10px;text-align:center">
        <div style="flex:1"><b style="font-size:22px">${d.corridasHoje}</b><br>corridas hoje</div>
        <div style="flex:1"><b style="font-size:22px">${BRL(d.ganhosHoje)}</b><br>acumulado hoje</div>
      </div>
      <div style="display:flex;gap:10px;text-align:center;margin-top:10px">
        <div style="flex:1"><b style="font-size:22px">${d.corridasTotal}</b><br>corridas no total</div>
        <div style="flex:1"><b style="font-size:22px">${BRL(d.ganhosTotal)}</b><br>acumulado total</div>
      </div>
      ${lista ? `<p style="margin:12px 0 0"><b>Últimas corridas</b></p>${lista}` : '<p>Nenhuma corrida finalizada ainda.</p>'}`;
  } catch (e) { /* resumo é extra, não trava a tela */ }
}

async function carregarTudo() {
  await carregarOfertas();
  await carregarPedidos();
  carregarResumo();
}

async function marcarColetado(id, btn) {
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/collected`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '📦 Pedido coletado';
  }
}

async function marcarRecebi(id, btn) {
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/paid`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '💰 Recebi o pagamento';
  }
}

/* Cliente pagou a taxa de entrega em dinheiro: confirma e finaliza a corrida. */
async function marcarTaxaDinheiro(id, btn) {
  const o = ULTIMAS_ENTREGAS.find((x) => String(x.id) === String(id));
  if (!confirm(`Cliente pagou a entrega em dinheiro${o && o.deliveryFee ? ' (' + BRL(o.deliveryFee) + ')' : ''}? Isso finaliza a corrida #${o ? o.dailyNumber : id}.`)) return;
  btn.disabled = true;
  btn.textContent = 'Salvando…';
  try {
    await api(`/api/delivery/orders/${id}/delivery-fee-paid`, { method: 'POST' });
    await api(`/api/delivery/orders/${id}/delivered`, { method: 'POST' });
    await carregarTudo();
  } catch (e) {
    alert(e.message);
    btn.disabled = false;
    btn.textContent = '💵 Pagamento em dinheiro';
  }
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

async function marcarEntregue(id, btn) {
  const o = ULTIMAS_ENTREGAS.find((x) => String(x.id) === String(id));
  if (!confirm(`Finalizar corrida #${o ? o.dailyNumber : id}?`)) return;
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
$('#btnEntrarConta').onclick = entrarConta;
$('#btnCadastrar').onclick = cadastrar;
$('#btnIrCadastro').onclick = () => mostrarAbaLogin('cadastro');
$('#btnIrCodigo').onclick = () => mostrarAbaLogin('codigo');
$('#btnVoltarLogin').onclick = () => mostrarAbaLogin('conta');
$('#btnVoltarLogin2').onclick = () => mostrarAbaLogin('conta');
$('#loginSenha').addEventListener('keydown', (e) => { if (e.key === 'Enter') entrarConta(); });
$('#cadFoto').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    fotoCadastroDataUrl = await fotoParaDataUrl(file);
    const prev = $('#cadFotoPreview');
    prev.src = fotoCadastroDataUrl;
    prev.classList.remove('hidden');
    $('#erroCadastro').innerHTML = '';
  } catch (err) { erroCad(err.message); }
});
$('#minhaFoto').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file || !MEU_CADASTRO) return;
  try {
    const dataUrl = await fotoParaDataUrl(file);
    const d = await api('/api/delivery/me', { method: 'PUT', body: JSON.stringify({ photo: dataUrl }) });
    MEU_CADASTRO = d.courier;
    mostrarPerfil();
    $('#fotoMsg').innerHTML = '<div class="okmsg">Foto atualizada.</div>';
  } catch (err) { $('#fotoMsg').innerHTML = `<div class="erro">${esc(err.message)}</div>`; }
});
/* Notificação push: alerta vibrando mesmo com app fechado/outra aba. */
function chaveVapidParaBytes(base64) {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const b64 = (base64 + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function ativarNotificacoes() {
  const msg = $('#notifMsg');
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      msg.innerHTML = '<div class="erro">Este aparelho não aceita notificação pelo navegador. No iPhone, salve o app na tela inicial e abra por ele.</div>';
      return;
    }
    const permissao = await Notification.requestPermission();
    if (permissao !== 'granted') {
      msg.innerHTML = '<div class="erro">Permissão negada. Libere as notificações nas configurações do aparelho.</div>';
      return;
    }
    const reg = await navigator.serviceWorker.register('/sw-entregas.js');
    await navigator.serviceWorker.ready;
    const { publicKey } = await api('/api/delivery/push-key');
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: chaveVapidParaBytes(publicKey),
      });
    }
    await api('/api/delivery/push-subscribe', {
      method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }),
    });
    msg.innerHTML = '<div class="okmsg">✓ Notificações ativadas. Quando o SENSHI chamar, o alerta chega vibrando mesmo com o app fechado.</div>';
    $('#btnNotificacoes').textContent = '✓ Notificações ativadas';
  } catch (e) {
    msg.innerHTML = `<div class="erro">Não consegui ativar: ${esc(e.message)}</div>`;
  }
}
$('#btnNotificacoes').onclick = ativarNotificacoes;
/* Botão embaixo do Copiar código Pix: paga a taxa em dinheiro da corrida atual. */
$('#btnTaxaDinheiroPix').onclick = async (e) => {
  const o = (ULTIMAS_ENTREGAS || []).find((x) => x.courierArrived && !x.cashToReceive
    && x.deliveryFee != null && x.deliveryFee > 0 && !x.deliveryFeePaid);
  if (!o) {
    $('#taxaDinheiroMsg').innerHTML = '<div class="erro">Nenhuma entrega aguardando pagamento agora. Esse botão funciona quando você já chegou no cliente.</div>';
    return;
  }
  $('#taxaDinheiroMsg').innerHTML = '';
  await marcarTaxaDinheiro(o.id, e.currentTarget);
  e.currentTarget.disabled = false;
  e.currentTarget.textContent = '💵 Pagamento em dinheiro';
};
if ('Notification' in window && Notification.permission === 'granted' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw-entregas.js').catch(() => {});
  const b = $('#btnNotificacoes');
  if (b) b.textContent = '✓ Notificações ativadas';
}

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
  (async () => { await carregarMe(); mostrarQrPix(); })();
  carregarTudo();
  timerOfertas = setInterval(carregarOfertas, 5000);
  timerPedidos = setInterval(carregarPedidos, 10000);
}
