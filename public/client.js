/* SENSHI — site do cliente. Pedido vai direto ao servidor (Postgres);
   o ADM vê o pedido na hora, em qualquer aparelho. */
'use strict';

const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (s) => document.querySelector(s);

let MENU = [];
let STORE = null;
let cart = {}; // id -> qty
let payment = null;
let fulfillment = 'entrega';
let categoriaAtiva = 'Todos';
let pedidoAcompanhado = null;
let timerAcompanhamento = null;

const ETAPAS = [
  { id: 'recebido', nome: 'Recebido' },
  { id: 'preparacao', nome: 'Em preparação' },
  { id: 'saiu', nome: 'Saiu para entrega' },
  { id: 'entregue', nome: 'Entregue' },
];

/* Na retirada as etapas são as mesmas, só muda o nome: "saiu" é o pedido
   pronto para buscar, e "entregue" é o pedido retirado. */
function etapasPara(ful) {
  if (ful === 'retirada') return [
    { id: 'recebido', nome: 'Recebido' },
    { id: 'preparacao', nome: 'Em preparação' },
    { id: 'saiu', nome: 'Pronto para retirada' },
    { id: 'entregue', nome: 'Retirado' },
  ];
  return ETAPAS;
}

/* Acompanhamento do pedido: 4 etapas, a atual marcada, atualizando sozinha. */
function etapasHTML(etapaAtual, ful) {
  const etapas = etapasPara(ful);
  const idx = Math.max(0, etapas.findIndex((e) => e.id === etapaAtual));
  return `<div class="etapas">` + etapas.map((e, i) => {
    const cls = i < idx ? 'feita' : i === idx ? 'atual' : 'futura';
    return `<div class="etapa ${cls}"><span class="etapa-bola">${i < idx ? '✓' : i + 1}</span><span class="etapa-nome">${e.nome}</span></div>`;
  }).join('') + `</div>`;
}

async function atualizarAcompanhamento() {
  if (!pedidoAcompanhado) return;
  const el = $('#acompanhamento');
  try {
    const r = await fetch(`/api/public/orders/${pedidoAcompanhado}`);
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || 'Pedido não encontrado.');
    const chegou = d.courierArrived && d.etapa === 'saiu'
      ? '<p class="chegou-msg">🛵 O entregador chegou no seu endereço!</p>' : '';
    const loc = d.courierLocation && d.etapa === 'saiu'
      ? `<p class="loc-msg">🛵 <a href="https://www.google.com/maps/?q=${d.courierLocation.lat},${d.courierLocation.lng}" target="_blank" rel="noopener">Ver localização do entregador</a></p>` : '';
    let taxaHtml = '';
    if (d.deliveryFee != null && d.deliveryFee > 0) {
      if (d.deliveryFeePaid) {
        taxaHtml = `<div class="taxa-entrega pago"><b>Taxa de entrega: ${BRL(d.deliveryFee)}</b><p>✓ Taxa de entrega paga. Obrigado!</p></div>`;
      } else if (d.courierPixKey) {
        taxaHtml = `<div class="taxa-entrega" id="blocoTaxa">
          <b>Taxa de entrega: ${BRL(d.deliveryFee)}</b>
          <p>Pague a entrega direto pro entregador via Pix:</p>
          <div id="qrTaxa"><p>Carregando QR Code…</p></div>
        </div>`;
      } else {
        taxaHtml = `<div class="taxa-entrega aviso"><b>Taxa de entrega: ${BRL(d.deliveryFee)}</b><p>O entregador ainda não cadastrou a chave Pix. Avise o SENSHI.</p></div>`;
      }
    }
    if (el) el.innerHTML = `<p><b>Pedido #${d.dailyNumber}</b> · Total: ${d.totalFormatted}${d.fulfillment === 'retirada' ? ' · Retirada no local' : ''}</p>` + etapasHTML(d.etapa, d.fulfillment) + chegou + loc + taxaHtml;
    if (d.deliveryFee != null && d.deliveryFee > 0 && !d.deliveryFeePaid && d.courierPixKey) {
      carregarQrTaxa(pedidoAcompanhado);
    }
    if (d.etapa === 'entregue' && timerAcompanhamento) { clearInterval(timerAcompanhamento); timerAcompanhamento = null; }
  } catch (e) {
    if (el && !el.innerHTML) el.innerHTML = `<div class="erro">Não encontrei esse pedido. Confira o link.</div>`;
  }
}

/* QR Code do Pix do entregador com o valor da entrega. */
async function carregarQrTaxa(id) {
  const area = $('#qrTaxa');
  if (!area) return;
  if (qrTaxaCache && qrTaxaCache.pedidoId === id) {
    area.innerHTML = qrTaxaCache.html;
    ligarBotoesQrTaxa(id);
    return;
  }
  try {
    const r = await fetch(`/api/public/orders/${id}/delivery-qr`);
    const q = await r.json();
    if (!r.ok) throw new Error(q.error || 'Não consegui gerar o QR.');
    const html = `<img src="${q.qrDataUrl}" alt="QR Code Pix da entrega" class="qr-taxa-img">
      <p>Chave Pix do entregador: <b>${q.pixKey}</b></p>
      <button class="btn" id="btnCopiarQrTaxa" type="button">Copiar código Pix</button>
      <button class="btn verde" id="btnPagueiTaxa" type="button" style="width:100%">Já fiz o Pix da entrega</button>
      <div id="msgTaxa"></div>`;
    qrTaxaCache = { pedidoId: id, html, payload: q.payload };
    if ($('#qrTaxa')) { $('#qrTaxa').innerHTML = html; ligarBotoesQrTaxa(id); }
  } catch (e) {
    if ($('#qrTaxa')) $('#qrTaxa').innerHTML = `<div class="erro">${e.message}</div>`;
  }
}

function ligarBotoesQrTaxa(id) {
  const copiar = $('#btnCopiarQrTaxa');
  if (copiar) copiar.onclick = async () => {
    const payload = qrTaxaCache && qrTaxaCache.payload;
    if (!payload) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(payload);
        $('#msgTaxa').innerHTML = '<div class="okmsg">Código Pix copiado.</div>';
      }
    } catch { $('#msgTaxa').innerHTML = '<div class="erro">Não consegui copiar sozinho — copie o código manualmente.</div>'; }
  };
  const paguei = $('#btnPagueiTaxa');
  if (paguei) paguei.onclick = async () => {
    try {
      const r = await fetch(`/api/public/orders/${id}/delivery-fee-paid`, { method: 'POST' });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'Não consegui confirmar.');
      qrTaxaCache = null;
      atualizarAcompanhamento();
    } catch (e) {
      if ($('#msgTaxa')) $('#msgTaxa').innerHTML = `<div class="erro">${e.message}</div>`;
    }
  };
}

function iniciarAcompanhamento(id) {
  pedidoAcompanhado = id;
  qrTaxaCache = null;
  if (timerAcompanhamento) clearInterval(timerAcompanhamento);
  timerAcompanhamento = setInterval(atualizarAcompanhamento, 10000);
  atualizarAcompanhamento();
}

function pararAcompanhamento() {
  pedidoAcompanhado = null;
  if (timerAcompanhamento) { clearInterval(timerAcompanhamento); timerAcompanhamento = null; }
}

const DADOS_KEY = 'senshi-cliente-v1';

function salvarDadosCliente() {
  try {
    localStorage.setItem(DADOS_KEY, JSON.stringify({
      name: $('#nome').value, phone: $('#fone').value,
      // Na retirada não há endereço — não apaga o endereço salvo da entrega.
      address: fulfillment === 'entrega' ? $('#endereco').value : (JSON.parse(localStorage.getItem(DADOS_KEY) || 'null') || {}).address || '',
    }));
  } catch { /* sem armazenamento: segue sem salvar */ }
}
function carregarDadosCliente() {
  try {
    const d = JSON.parse(localStorage.getItem(DADOS_KEY) || 'null');
    if (d) {
      if (d.name) $('#nome').value = d.name;
      if (d.phone) $('#fone').value = d.phone;
      if (d.address) $('#endereco').value = d.address;
      $('#dadosSalvos').classList.remove('hidden');
    }
  } catch { /* ignora */ }
}

async function carregar() {
  const [store, menu] = await Promise.all([
    fetch('/api/public/store').then((r) => r.json()),
    fetch('/api/public/menu').then((r) => r.json()),
  ]);
  STORE = store;
  MENU = menu.filter((m) => m.available);
  renderStatus();
  renderCats();
  renderMenu();
  renderCarrinho();
  carregarDadosCliente();
  // Link do pedido (?pedido=ID): abre direto o acompanhamento.
  const pedidoUrl = new URLSearchParams(location.search).get('pedido');
  if (pedidoUrl) {
    $('#checkout').classList.add('hidden');
    $('#sucesso').classList.remove('hidden');
    $('#numPedido').textContent = 'Acompanhando seu pedido';
    $('#txtSucesso').textContent = 'A etapa atualiza sozinha a cada 10 segundos.';
    iniciarAcompanhamento(pedidoUrl);
  }
}

function renderStatus() {
  const el = $('#status');
  el.textContent = STORE.open ? 'Aberto agora — peça já!' : `Fechado agora · ${STORE.openReason}`;
  el.classList.toggle('fechado', !STORE.open);
  $('#pixTopo').textContent = STORE.pixKey;
  $('#pixCheckout').textContent = STORE.pixKey;
  const wa = `https://wa.me/${STORE.whatsapp}`;
  $('#linkWhats').href = wa;
  const t = STORE.today;
  $('#rodape').textContent = t.closed
    ? 'Hoje a loja está fechada.'
    : `Hoje: ${t.open} às ${t.close} · Entrega média de 1h · Pindorama, Coruripe – AL`;
  if (!STORE.open) {
    $('#avisoLoja').innerHTML = `<div class="aviso"><b>Loja fechada agora.</b> ${STORE.openReason}.<br>Horário de hoje: ${t.closed ? 'fechada' : `${t.open} às ${t.close}`}.</div>`;
  }
}

function copiar(texto) {
  if (navigator.clipboard) return navigator.clipboard.writeText(texto);
  const ta = document.createElement('textarea');
  ta.value = texto; document.body.appendChild(ta); ta.select();
  document.execCommand('copy'); ta.remove();
  return Promise.resolve();
}

function renderCats() {
  const cats = ['Todos', ...new Set(MENU.map((m) => m.category))];
  $('#cats').innerHTML = cats.map((c) =>
    `<button type="button" data-cat="${c}" class="${c === categoriaAtiva ? 'ativo' : ''}">${c}</button>`).join('');
  document.querySelectorAll('#cats button').forEach((b) => {
    b.onclick = () => { categoriaAtiva = b.dataset.cat; renderCats(); renderMenu(); };
  });
}

/* Preço que o cliente paga: o promocional, quando há promoção ativa. */
function precoItem(m) { return m.promoPrice != null ? m.promoPrice : m.price; }

function cardItem(m) {
  const emPromo = m.promoPrice != null;
  return `
    <div class="item">
      <img src="${m.image}" alt="${m.name}" loading="lazy" onerror="this.style.display='none'">
      <div class="info">
        <div class="nome">${m.name}${m.featured ? '<span class="badge badge-destaque">★ DESTAQUE</span>' : ''}${m.badge ? `<span class="badge">${m.badge}</span>` : ''}${emPromo ? '<span class="badge badge-promo">PROMOÇÃO</span>' : ''}</div>
        <div class="desc">${m.description}</div>
        <div class="unidades">${m.units}</div>
        <div class="preco">${emPromo ? `<span class="preco-antigo">${BRL(m.price)}</span>${BRL(m.promoPrice)}` : BRL(m.price)}</div>
      </div>
      ${STORE.open ? (cart[m.id]
        ? `<div class="qtd"><button type="button" data-menos="${m.id}">−</button><b>${cart[m.id]}</b><button type="button" data-mais="${m.id}">+</button></div>`
        : `<button type="button" class="addbtn" data-add="${m.id}">Adicionar</button>`)
        : `<button type="button" class="addbtn" disabled>Fechado</button>`}
    </div>`;
}

function renderMenu() {
  const lista = MENU.filter((m) => categoriaAtiva === 'Todos' || m.category === categoriaAtiva);
  const emDestaque = lista.filter((m) => m.featured);
  const resto = lista.filter((m) => !m.featured);
  let html = '';
  if (emDestaque.length) html += `<h2 class="cat">★ Destaques</h2>` + emDestaque.map(cardItem).join('');
  html += [...new Set(resto.map((m) => m.category))].map((cat) => `
    <h2 class="cat">${cat}</h2>
    ${resto.filter((m) => m.category === cat).map(cardItem).join('')}
  `).join('');
  $('#cardapio').innerHTML = html;
  document.querySelectorAll('[data-add]').forEach((b) => { b.onclick = () => { cart[b.dataset.add] = 1; renderMenu(); renderCarrinho(); }; });
  document.querySelectorAll('[data-mais]').forEach((b) => { b.onclick = () => { cart[b.dataset.mais]++; renderMenu(); renderCarrinho(); }; });
  document.querySelectorAll('[data-menos]').forEach((b) => {
    b.onclick = () => {
      cart[b.dataset.menos]--;
      if (cart[b.dataset.menos] <= 0) delete cart[b.dataset.menos];
      renderMenu(); renderCarrinho();
    };
  });
}

function totalCarrinho() {
  return Object.entries(cart).reduce((s, [id, q]) => {
    const m = MENU.find((x) => x.id === id);
    return s + (m ? precoItem(m) * q : 0);
  }, 0);
}

const TAXAS_ENTREGA=[['pindorama',3],['botafogo',7],['santa terezinha',8],['santa teresinha',8],['bom sucesso',7]];
function taxaEntrega(){ if(fulfillment==='retirada') return 0; const e=($('#endereco')?.value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase(); const t=TAXAS_ENTREGA.find(([b])=>e.includes(b)); return t?t[1]:null; }
function renderCarrinho() {
  const total = totalCarrinho();
  const n = Object.values(cart).reduce((a, b) => a + b, 0);
  $('#carrinhoTxt').textContent = n === 0 ? 'Carrinho vazio' : `${n} ${n === 1 ? 'item' : 'itens'} · ${BRL(total)}`;
  $('#verCarrinho').disabled = n === 0;
  const linhas = Object.entries(cart).map(([id, q]) => {
    const m = MENU.find((x) => x.id === id);
    return m ? `<div>${q}x ${m.name} — ${BRL(precoItem(m) * q)}</div>` : '';
  }).join('');
  $('#resumoCarrinho').innerHTML = n === 0
    ? '<p>Seu carrinho está vazio.</p>'
    : `${linhas}<p>Subtotal: ${BRL(total)}<br>${fulfillment==='retirada'?'Retirada no local — sem taxa de entrega':(taxaEntrega()==null?'Taxa de entrega: informe o bairro no endereço (Pindorama, Botafogo, Santa Terezinha ou Bom Sucesso)':`Taxa de entrega: <b>${BRL(taxaEntrega())}</b>`)}<br><b>Total: ${BRL(total+(taxaEntrega()||0))}</b></p>`;
  atualizarFinalizar();
}

function atualizarFinalizar() {
  const btn = $('#btnFinalizar');
  if (!payment) { btn.classList.add('hidden'); return; }
  if (!STORE.open) { btn.classList.add('hidden'); return; }
  btn.classList.remove('hidden');
  btn.textContent = payment === 'pix' ? 'Já fiz o Pix — enviar meu pedido' : 'Finalizar pedido';
}

document.querySelectorAll('#pagamentos button').forEach((b) => {
  b.onclick = () => {
    payment = b.dataset.pag;
    document.querySelectorAll('#pagamentos button').forEach((x) => x.classList.toggle('sel', x === b));
    $('#pixBox').classList.toggle('hidden', payment !== 'pix');
    $('#trocoBox').classList.toggle('hidden', payment !== 'dinheiro');
    atualizarFinalizar();
  };
});

/* Entrega ou retirada: na retirada some o endereço e o pedido vai sem taxa. */
document.querySelectorAll('#entregaRetirada button').forEach((b) => {
  b.onclick = () => {
    fulfillment = b.dataset.ful;
    document.querySelectorAll('#entregaRetirada button').forEach((x) => x.classList.toggle('sel', x === b));
    $('#enderecoBox').classList.toggle('hidden', fulfillment === 'retirada');
    $('#retiradaInfo').classList.toggle('hidden', fulfillment === 'entrega');
    renderCarrinho();
  };
});

$('#endereco').addEventListener('input',renderCarrinho);
$('#copiarPixTopo').onclick = () => copiar(STORE.pixKey).then(() => { $('#copiarPixTopo').textContent = 'Copiado!'; });
$('#copiarPixCheckout').onclick = () => copiar(STORE.pixKey).then(() => { $('#copiarPixCheckout').textContent = 'Copiado!'; });
$('#apagarDados').onclick = () => { localStorage.removeItem(DADOS_KEY); location.reload(); };
$('#verCarrinho').onclick = () => document.getElementById('checkout').scrollIntoView({ behavior: 'smooth' });

$('#btnFinalizar').onclick = async () => {
  const erro = $('#erroCheckout');
  erro.innerHTML = '';
  const customer = { name: $('#nome').value.trim(), phone: $('#fone').value.trim(), address: $('#endereco').value.trim() };
  if (!customer.name || !customer.phone || (fulfillment === 'entrega' && !customer.address)) {
    erro.innerHTML = fulfillment === 'retirada'
      ? '<div class="erro">Preencha nome e WhatsApp.</div>'
      : '<div class="erro">Preencha nome, WhatsApp e endereço.</div>';
    return;
  }
  if (!Object.keys(cart).length) {
    erro.innerHTML = '<div class="erro">Escolha pelo menos um item do cardápio.</div>';
    return;
  }
  const btn = $('#btnFinalizar');
  btn.disabled = true;
  btn.textContent = 'Enviando…';
  try {
    const r = await fetch('/api/public/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer,
        items: Object.entries(cart).map(([id, qty]) => ({ id, qty })),
        paymentMethod: payment,
        fulfillment,
        pixConfirmed: payment === 'pix',
        changeFor: payment === 'dinheiro' && $('#troco').value ? Number($('#troco').value) : null,
      }),
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || 'Não foi possível enviar o pedido.');
    salvarDadosCliente();
    $('#checkout').classList.add('hidden');
    $('#sucesso').classList.remove('hidden');
    $('#numPedido').textContent = `#${data.dailyNumber}`;
    $('#txtSucesso').textContent = fulfillment === 'retirada'
      ? `Total: ${data.totalFormatted} · Pagamento: ${payment === 'pix' ? 'Pix' : payment}. Retire seu pedido no SENSHI, em Pindorama.`
      : `Total: ${data.totalFormatted} · Pagamento: ${payment === 'pix' ? 'Pix' : payment}. Seu pedido já está no ADM do SENSHI.`;
    const linkPedido = `${location.origin}/?pedido=${data.id}`;
    $('#linkPedido').href = linkPedido;
    $('#linkPedido').textContent = linkPedido;
    $('#linhaLinkPedido').classList.remove('hidden');
    iniciarAcompanhamento(data.id);
    const texto = encodeURIComponent(
      `🍣 *NOVO PEDIDO — SENSHI*\nPedido nº ${data.dailyNumber}${fulfillment === 'retirada' ? ' — RETIRADA NO LOCAL' : ''}\n\n` +
      Object.entries(cart).map(([id, q]) => {
        const m = MENU.find((x) => x.id === id);
        return m ? `• ${q}x ${m.name} — ${BRL(precoItem(m) * q)}` : '';
      }).join('\n') +
      `\n\n*Total: ${data.totalFormatted}*\n\n*Nome:* ${customer.name}\n*WhatsApp:* ${customer.phone}\n${fulfillment === 'retirada' ? '*Retirada no local*\n' : `*Endereço:* ${customer.address}\n*Taxa de entrega:* ${data.deliveryFee!=null?BRL(data.deliveryFee):'a combinar'}\n`}*Pagamento:* ${payment}`
    );
    $('#btnWhatsSucesso').href = `https://wa.me/${STORE.whatsapp}?text=${texto}`;
    cart = {};
    renderMenu(); renderCarrinho();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch (e) {
    erro.innerHTML = `<div class="erro">${e.message}</div>`;
  } finally {
    btn.disabled = false;
    atualizarFinalizar();
  }
};

$('#copiarLinkPedido').onclick = () => copiar($('#linkPedido').href).then(() => { $('#copiarLinkPedido').textContent = 'Copiado!'; });
$('#novoPedido').onclick = () => {
  pararAcompanhamento();
  $('#sucesso').classList.add('hidden');
  $('#checkout').classList.remove('hidden');
};

carregar().catch(() => {
  document.getElementById('cardapio').innerHTML = '<div class="erro">Não consegui carregar o cardápio. Recarregue a página.</div>';
});
