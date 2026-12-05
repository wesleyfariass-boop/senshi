/* SENSHI — painel ADM. */
'use strict';

const BRL = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (s) => document.querySelector(s);
const TOKEN_KEY = 'senshi-adm-token';
const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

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
}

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
    ['pedidos', 'cardapio', 'caixa', 'relatorios', 'config'].forEach((a) => {
      document.getElementById(`aba-${a}`).classList.toggle('hidden', a !== b.dataset.aba);
    });
    if (b.dataset.aba === 'caixa') carregarCaixa();
    if (b.dataset.aba === 'relatorios') carregarRelatorios();
    if (b.dataset.aba === 'config') carregarConfig();
  };
});

async function carregarStatus() {
  try {
    const s = await api('/api/public/store');
    const el = $('#statusLoja');
    el.textContent = s.open ? 'Loja aberta' : `Loja fechada · ${s.openReason}`;
    el.classList.toggle('fechado', !s.open);
  } catch { /* mantém o último status */ }
}

function comandaHTML(p) {
  const linhas = p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('<br>');
  return `<div style="max-width:320px;margin:0 auto">
    <h2 style="text-align:center;font-size:32px;margin:0">PEDIDO #${p.dailyNumber}</h2>
    <p style="text-align:center">${p.date} · ${new Date(p.createdAt).toLocaleTimeString('pt-BR')}</p>
    <hr>${linhas}<hr>
    <p><b>Total: ${BRL(p.total)}</b><br>Pagamento: ${p.paymentMethod}${p.pixConfirmed ? ' (Pix confirmado)' : ''}<br>
    Cliente: ${p.customer.name}<br>WhatsApp: ${p.customer.phone}<br>Endereço: ${p.customer.address}</p>
  </div>`;
}

function imprimirComanda(p) {
  $('#print-area').innerHTML = comandaHTML(p);
  window.print();
}
function baixarComanda(p) {
  const txt = `SENSHI — PEDIDO #${p.dailyNumber}\n${p.date}\n\n` +
    p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('\n') +
    `\n\nTotal: ${BRL(p.total)}\nPagamento: ${p.paymentMethod}\nCliente: ${p.customer.name}\nWhatsApp: ${p.customer.phone}\nEndereço: ${p.customer.address}\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain' }));
  a.download = `comanda-pedido-${p.dailyNumber}.txt`;
  a.click();
}

const STATUS_TXT = { new: 'Novo', accepted: 'Aceito', rejected: 'Recusado', delivered: 'Entregue' };

function pedidoHTML(p) {
  return `<div class="pedido ${p.status === 'accepted' ? 'aceito' : p.status === 'delivered' ? 'entregue' : p.status === 'rejected' ? 'recusado' : ''}">
    <div class="num">#${p.dailyNumber}</div>
    <div><b>${p.customer.name}</b> · ${p.customer.phone}<br>${p.customer.address}</div>
    <ul>${p.items.map((i) => `<li>${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}</li>`).join('')}</ul>
    <div><b>Total: ${BRL(p.total)}</b> · ${p.paymentMethod} · ${p.paymentStatus === 'paid' ? 'Pago' : 'A receber'} · ${STATUS_TXT[p.status] || p.status}</div>
    <div>
      ${p.status === 'new' ? `<button class="btn pequeno verde" data-aceitar="${p.id}">Aceitar pedido</button><button class="btn pequeno vermelho" data-recusar="${p.id}">Recusar pedido</button>` : ''}
      ${p.status === 'accepted' ? `<button class="btn pequeno" data-entregar="${p.id}">Marcar como entregue</button>` : ''}
      <button class="btn pequeno" data-pago="${p.id}">${p.paymentStatus === 'paid' ? 'Voltar para a receber' : 'Marcar como pago'}</button>
      <button class="btn pequeno" data-imprimir="${p.id}">Imprimir comanda</button>
      <button class="btn pequeno" data-baixar="${p.id}">Baixar comanda .txt</button>
    </div>
  </div>`;
}

function ligarBotoesPedido(container) {
  container.querySelectorAll('[data-aceitar]').forEach((b) => { b.onclick = () => mudarPedido(b.dataset.aceitar, { status: 'accepted' }); });
  container.querySelectorAll('[data-recusar]').forEach((b) => { b.onclick = () => { if (confirm('Recusar este pedido?')) mudarPedido(b.dataset.recusar, { status: 'rejected' }); }; });
  container.querySelectorAll('[data-entregar]').forEach((b) => { b.onclick = () => mudarPedido(b.dataset.entregar, { status: 'delivered' }); });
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
    el.innerHTML = data.orders.length ? data.orders.map(pedidoHTML).join('') : '<p>Nenhum pedido neste dia.</p>';
    ligarBotoesPedido(el);
    const novos = data.orders.filter((p) => p.status === 'new');
    const maxId = data.orders.length ? Math.max(...data.orders.map((p) => p.id)) : 0;
    if (ultimoPedidoId && maxId > ultimoPedidoId && novos.length) {
      const p = data.orders.find((x) => x.id === maxId);
      $('#alertaTxt').textContent = `Pedido #${p.dailyNumber} — ${p.customer.name} · ${BRL(p.total)}.`;
      $('#alertaNovo').classList.remove('hidden');
      try { new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=').play().catch(() => {}); } catch { /* sem som */ }
      if (navigator.vibrate) navigator.vibrate(200);
    }
    ultimoPedidoId = Math.max(ultimoPedidoId, maxId);
  } catch (e) {
    $('#listaPedidos').innerHTML = `<div class="erro">${e.message}</div>`;
  }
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
        <div>
          <button class="btn pequeno" data-salvar-item="${m.id}">Salvar</button>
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

async function carregarCaixa() {
  try {
    const c = await api(`/api/admin/cash?date=${hojeISO()}`);
    $('#kpisCaixa').innerHTML = `
      <div class="kpi"><b>${BRL(c.total)}</b><span>Total vendido hoje</span></div>
      <div class="kpi"><b>${c.orderCount}</b><span>Pedidos</span></div>
      <div class="kpi"><b>${BRL(c.amountToReceive)}</b><span>Valor a receber</span></div>
      <div class="kpi"><b>${BRL(c.paid)}</b><span>Já recebido</span></div>
      ${Object.entries(c.byPayment).map(([k, v]) => `<div class="kpi"><b>${BRL(v)}</b><span>${k}</span></div>`).join('')}`;
    const el = $('#listaCaixa');
    el.innerHTML = c.allOrders.length ? c.allOrders.map(pedidoHTML).join('') : '<p>Nenhum pedido hoje.</p>';
    ligarBotoesPedido(el);
  } catch (e) { $('#listaCaixa').innerHTML = `<div class="erro">${e.message}</div>`; }
}

async function carregarRelatorios() {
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
    $('#cfgHoras').innerHTML = DIAS.map((d, i) => {
      const h = s.hours[i] || { open: '11:00', close: '22:00', closed: false };
      return `<div class="horas"><b>${d}</b>
        <input type="time" value="${h.open}" data-hora-abre="${i}">
        <input type="time" value="${h.close}" data-hora-fecha="${i}">
        <label><input type="checkbox" ${h.closed ? 'checked' : ''} data-hora-fechado="${i}"> Fechado</label></div>`;
    }).join('');
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
}

$('#btnSalvarCfg').onclick = async () => {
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
        storeOpen: $('#cfgModo').value, hours: horas,
      }),
    });
    $('#msgCfg').innerHTML = '<div class="okmsg">Configurações salvas. Já valem no site do cliente.</div>';
    carregarStatus();
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
};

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
$('#btnSalvarNp').onclick = async () => {
  const itens = $('#npItens').value.split('\n').map((l) => {
    const [id, qty] = l.split(',').map((x) => x.trim());
    return { id, qty: Number(qty) || 1 };
  }).filter((x) => x.id);
  try {
    await api('/api/admin/orders', {
      method: 'POST',
      body: JSON.stringify({
        customer: { name: $('#npNome').value, phone: $('#npFone').value, address: $('#npEndereco').value },
        items: itens, paymentMethod: $('#npPag').value,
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
}

if (token) {
  api('/api/admin/settings').then(() => mostrarPainel()).catch(() => {
    localStorage.removeItem(TOKEN_KEY); token = '';
  });
}
