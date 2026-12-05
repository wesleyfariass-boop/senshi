/* SENSHI — site do cliente. Pedido vai direto ao servidor (Postgres);
   o ADM vê o pedido na hora, em qualquer aparelho. */
'use strict';

const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (s) => document.querySelector(s);

let MENU = [];
let STORE = null;
let cart = {}; // id -> qty
let payment = null;
let categoriaAtiva = 'Todos';

const DADOS_KEY = 'senshi-cliente-v1';

function salvarDadosCliente() {
  try {
    localStorage.setItem(DADOS_KEY, JSON.stringify({
      name: $('#nome').value, phone: $('#fone').value, address: $('#endereco').value,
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

function renderMenu() {
  const lista = MENU.filter((m) => categoriaAtiva === 'Todos' || m.category === categoriaAtiva);
  $('#cardapio').innerHTML = [...new Set(lista.map((m) => m.category))].map((cat) => `
    <h2 class="cat">${cat}</h2>
    ${lista.filter((m) => m.category === cat).map((m) => `
      <div class="item">
        <img src="${m.image}" alt="${m.name}" loading="lazy" onerror="this.style.display='none'">
        <div class="info">
          <div class="nome">${m.name}${m.badge ? `<span class="badge">${m.badge}</span>` : ''}</div>
          <div class="desc">${m.description}</div>
          <div class="unidades">${m.units}</div>
          <div class="preco">${BRL(m.price)}</div>
        </div>
        ${STORE.open ? (cart[m.id]
          ? `<div class="qtd"><button type="button" data-menos="${m.id}">−</button><b>${cart[m.id]}</b><button type="button" data-mais="${m.id}">+</button></div>`
          : `<button type="button" class="addbtn" data-add="${m.id}">Adicionar</button>`)
          : `<button type="button" class="addbtn" disabled>Fechado</button>`}
      </div>`).join('')}
  `).join('');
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
    return s + (m ? m.price * q : 0);
  }, 0);
}

function renderCarrinho() {
  const total = totalCarrinho();
  const n = Object.values(cart).reduce((a, b) => a + b, 0);
  $('#carrinhoTxt').textContent = n === 0 ? 'Carrinho vazio' : `${n} ${n === 1 ? 'item' : 'itens'} · ${BRL(total)}`;
  $('#verCarrinho').disabled = n === 0;
  const linhas = Object.entries(cart).map(([id, q]) => {
    const m = MENU.find((x) => x.id === id);
    return m ? `<div>${q}x ${m.name} — ${BRL(m.price * q)}</div>` : '';
  }).join('');
  $('#resumoCarrinho').innerHTML = n === 0
    ? '<p>Seu carrinho está vazio.</p>'
    : `${linhas}<p><b>Total: ${BRL(total)}</b> · Taxa de entrega: a combinar</p>`;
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

$('#copiarPixTopo').onclick = () => copiar(STORE.pixKey).then(() => { $('#copiarPixTopo').textContent = 'Copiado!'; });
$('#copiarPixCheckout').onclick = () => copiar(STORE.pixKey).then(() => { $('#copiarPixCheckout').textContent = 'Copiado!'; });
$('#apagarDados').onclick = () => { localStorage.removeItem(DADOS_KEY); location.reload(); };
$('#verCarrinho').onclick = () => document.getElementById('checkout').scrollIntoView({ behavior: 'smooth' });

$('#btnFinalizar').onclick = async () => {
  const erro = $('#erroCheckout');
  erro.innerHTML = '';
  const customer = { name: $('#nome').value.trim(), phone: $('#fone').value.trim(), address: $('#endereco').value.trim() };
  if (!customer.name || !customer.phone || !customer.address) {
    erro.innerHTML = '<div class="erro">Preencha nome, WhatsApp e endereço.</div>';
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
    $('#txtSucesso').textContent = `Total: ${data.totalFormatted} · Pagamento: ${payment === 'pix' ? 'Pix' : payment}. Seu pedido já está no ADM do SENSHI.`;
    const texto = encodeURIComponent(
      `🍣 *NOVO PEDIDO — SENSHI*\nPedido nº ${data.dailyNumber}\n\n` +
      Object.entries(cart).map(([id, q]) => {
        const m = MENU.find((x) => x.id === id);
        return m ? `• ${q}x ${m.name} — ${BRL(m.price * q)}` : '';
      }).join('\n') +
      `\n\n*Total: ${data.totalFormatted}*\n\n*Nome:* ${customer.name}\n*WhatsApp:* ${customer.phone}\n*Endereço:* ${customer.address}\n*Pagamento:* ${payment}`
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

$('#novoPedido').onclick = () => {
  $('#sucesso').classList.add('hidden');
  $('#checkout').classList.remove('hidden');
};

carregar().catch(() => {
  document.getElementById('cardapio').innerHTML = '<div class="erro">Não consegui carregar o cardápio. Recarregue a página.</div>';
});
