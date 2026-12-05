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
    el.textContent = s.open ? 'Loja aberta — recebendo pedidos' : 'Loja fechada — pedidos pausados';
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
const PAG_TXT = { pix: 'Pix', dinheiro: 'Dinheiro', credito: 'Crédito', debito: 'Débito' };

function pedidoHTML(p) {
  const hora = p.createdAt ? new Date(p.createdAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : '';
  const badge = p.status === 'new' ? '<span class="pill-status novo">NOVO</span>'
    : p.status === 'accepted' ? '<span class="pill-status aceito">ACEITO</span>'
    : p.status === 'delivered' ? '<span class="pill-status aceito">ENTREGUE</span>'
    : '<span class="pill-status recusado">RECUSADO</span>';
  const fone = (p.customer.phone || '').replace(/\D/g, '');
  const msgWhats = encodeURIComponent(`Olá, ${p.customer.name}! Aqui é o SENSHI — seu pedido #${p.dailyNumber} (${BRL(p.total)}) foi aceito. Obrigado!`);
  const linkWhats = `https://wa.me/55${fone}?text=${msgWhats}`;
  const classe = p.status === 'new' ? 'novo' : p.status === 'accepted' ? 'aceito' : p.status === 'delivered' ? 'entregue' : 'recusado';
  return `<div class="pedido ${classe}">
    <div class="pedido-linha1"><b>#${p.dailyNumber} · ${p.customer.name}</b>${badge}</div>
    <div class="pedido-linha2">${hora ? `${hora} · ` : ''}${p.customer.phone}</div>
    <div class="pedido-itens">${p.items.map((i) => `<div class="pedido-item"><span>${i.qty}x ${i.name}</span><b>${BRL(i.price * i.qty)}</b></div>`).join('')}</div>
    <div class="pedido-endereco">${p.customer.address}</div>
    <div class="pedido-rodape">
      <span class="pill-pag">${PAG_TXT[p.paymentMethod] || p.paymentMethod}</span>
      <span class="pill-pag">${p.paymentStatus === 'paid' ? 'PAGO' : 'PENDENTE'}</span>
      <b class="pedido-total">${BRL(p.total)}</b>
    </div>
    <div class="pedido-acoes">
      ${p.status === 'new' ? `<button class="btn-recusar" data-recusar="${p.id}">✕ Recusar pedido</button><button class="btn-aceitar" data-aceitar="${p.id}">✓ Aceitar pedido</button>` : ''}
      ${p.status === 'accepted' ? `<button class="btn-entregue" data-entregar="${p.id}">Marcar entregue</button><a class="btn-whats" href="${linkWhats}" target="_blank" rel="noopener">Enviar pro WhatsApp</a>` : ''}
      ${p.status === 'delivered' ? `<a class="btn-whats" href="${linkWhats}" target="_blank" rel="noopener">Enviar pro WhatsApp</a>` : ''}
    </div>
    <div class="pedido-acoes-sec">
      <button class="btn-sec" data-pago="${p.id}">${p.paymentStatus === 'paid' ? 'Voltar para a receber' : 'Marcar como pago'}</button>
      <button class="btn-sec" data-imprimir="${p.id}">Imprimir comanda</button>
      <button class="btn-sec" data-baixar="${p.id}">Baixar comanda .txt</button>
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
    const novos = data.orders.filter((p) => p.status === 'new');
    const aceitos = data.orders.filter((p) => p.status === 'accepted' || p.status === 'delivered');
    const recusados = data.orders.filter((p) => p.status === 'rejected');
    let html = '';
    if (novos.length) html += `<h3 class="secao-titulo vermelho">NOVOS — ESPERANDO SUA RESPOSTA (${novos.length})</h3>` + novos.map(pedidoHTML).join('');
    if (aceitos.length) html += `<h3 class="secao-titulo">ACEITOS E ENTREGUES</h3>` + aceitos.map(pedidoHTML).join('');
    if (recusados.length) html += `<h3 class="secao-titulo">RECUSADOS</h3>` + recusados.map(pedidoHTML).join('');
    el.innerHTML = html || '<p>Nenhum pedido neste dia.</p>';
    ligarBotoesPedido(el);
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
      $('#alertaDetalhes').innerHTML = `${p.items.map((i) => `${i.qty}x ${i.name} — ${BRL(i.price * i.qty)}`).join('<br>')}<br>${p.customer.address} · ${PAG_TXT[p.paymentMethod] || p.paymentMethod}`;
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
        <div class="acoes">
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
    $('#cfgHoras').innerHTML = DIAS.map((d, i) => {
      const h = s.hours[i] || { open: '11:00', close: '22:00', closed: false };
      return `<div class="horas"><b>${d}</b>
        <input type="time" value="${h.open}" data-hora-abre="${i}">
        <input type="time" value="${h.close}" data-hora-fecha="${i}">
        <label><input type="checkbox" ${h.closed ? 'checked' : ''} data-hora-fechado="${i}"> Fechado</label></div>`;
    }).join('');
  } catch (e) { $('#msgCfg').innerHTML = `<div class="erro">${e.message}</div>`; }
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
        storeOpen: $('#cfgModo').value, hours: horas,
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
  carregarCaixa();
}

if (token) {
  api('/api/admin/settings').then(() => mostrarPainel()).catch(() => {
    localStorage.removeItem(TOKEN_KEY); token = '';
  });
}
