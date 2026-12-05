# SENSHI — sistema de pedidos com servidor (Railway + Postgres)

Site do cliente + painel ADM no mesmo sistema, com o mesmo banco Postgres.
O pedido que o cliente faz em qualquer celular cai direto em **Pedidos** no ADM,
e o que o dono muda no ADM (preço, horário, abrir/fechar) aparece na hora no
site do cliente.

> **Importante:** o dono só tem iPhone (sem computador). Os passos abaixo foram
> pensados para serem feitos pelo celular, um de cada vez.

## O que vem neste pacote

| Arquivo | Para quê |
|---|---|
| `server.js` | Servidor Node.js (Express + Postgres): site, ADM e API |
| `public/index.html` + `public/client.js` | Site do cliente (cardápio, carrinho, checkout Pix/dinheiro/cartão) |
| `public/admin.html` + `public/admin.js` | Painel ADM (login, pedidos, cardápio, caixa, relatórios, config) |
| `public/styles.css` | Visual do site e do ADM |
| `public/images/` | Fotos reais dos 27 itens do cardápio |
| `menu.json` | Cardápio inicial (27 itens) usado no seed do banco |
| `package.json` | Dependências (`express`, `pg`) |
| `railway.json` | Configuração de deploy na Railway (healthcheck em `/api/health`) |
| `Dockerfile` | Alternativa de deploy por Docker |
| `.env.example` | Variáveis de ambiente (sem segredos reais) |

## Regras já embutidas (confirmadas pelo dono)

- **Abre às 11h todos os dias**; fecha 22h, exceto **quarta e domingo (23h30)**.
- **Combo 01: 21 peças, R$ 62** (5 cru, 5 hot, 3 jow, 5 hossomaki, 3 dragon).
- WhatsApp de pedidos: **82 99111-6249** · Chave Pix: **82991116249**.
- Pedidos numerados por dia, **do 1**, zerando no dia seguinte.
- Pix: o pedido só é enviado depois que o cliente confirma que fez o Pix
  (é declaração do cliente — o servidor não confere o Pix no banco).
- Preço e total são calculados **no servidor**, nunca no navegador.
- Relatórios ficam **salvos por dia**, com opção de imprimir (impressão normal
  do sistema, funciona no iPhone — sem Bluetooth).
- Impressora térmica: Web Bluetooth **não funciona no iPhone** (nem no Chrome
  do iPhone); só no Chrome no Android ou no computador. No iPhone, use
  "Imprimir comanda" em cada pedido.

## Deploy na Railway — passo a passo (pelo celular)

O projeto **"Senshi API"** já existe na conta do dono na Railway e já tem um
**Postgres online**. Não crie um projeto novo: o plano Trial bloqueia a
criação de projeto novo ("Free plan resource creation exceeded") e oferece
upgrade pago. Use o projeto que já existe.

### 1. Colocar este código no GitHub

1. No celular, abra o GitHub e crie um repositório novo chamado `senshi`
   (público ou privado, tanto faz).
2. Suba todos os arquivos desta pasta para ele (pelo app do GitHub ou pelo
   site, em "Add file → Upload files").
3. **Não** suba o arquivo `.env` (ele nem existe aqui — só o `.env.example`).

### 2. Criar o serviço dentro do projeto "Senshi API"

1. Abra a Railway e entre no projeto **"Senshi API"**.
2. Toque em **+ New → GitHub Repo** e escolha o repositório `senshi`.
3. A Railway detecta o Node.js e instala as dependências sozinha
   (`npm ci` + `npm start`, via `railway.json`).

### 3. Ligar o banco Postgres ao serviço

1. Dentro do serviço novo, vá em **Variables**.
2. Toque em **Add a Variable Reference** e escolha o Postgres →
   `DATABASE_URL`. É essa variável que o servidor usa para criar as tabelas
   (`settings`, `menu_items`, `orders`, `daily_reports`) e semear o cardápio.
3. Adicione também:
   - `ADMIN_PASSWORD` — senha inicial do ADM (se deixar vazio, é `senshi123`;
     troque depois no ADM → Config. → Senha).
   - `ADMIN_TOKEN_SECRET` — qualquer frase longa e aleatória (só para
     assinar as sessões do ADM).

### 4. Gerar o domínio público

1. No serviço, vá em **Settings → Networking → Generate Domain**.
2. O endereço gerado (algo como `https://senshi-....up.railway.app`) é o
   **link do site do cliente** — é esse link que vai para a bio do Instagram
   (@senshi_pindorama). O ADM fica no mesmo endereço, em `/admin`.

### 5. Testar antes de trocar o link da bio

1. Abra o link num celular e faça um pedido de teste (Combo 01, dinheiro).
2. Abra `/admin` no mesmo endereço, entre com a senha e veja se o pedido
   aparece em **Pedidos** como **#1**, com aceitar/recusar.
3. Aceite o pedido e imprima a comanda pelo botão "Imprimir comanda".
4. Só depois que o teste passar, troque o link da bio.

## Rodar local (para testar antes de subir)

```bash
npm install
# Suba um Postgres local ou aponte DATABASE_URL para um banco de teste:
DATABASE_URL=postgresql://user:senha@localhost:5432/senshi \
ADMIN_PASSWORD=senshi123 \
ADMIN_TOKEN_SECRET=troque-este-valor \
npm start
# Site: http://localhost:3000  ·  ADM: http://localhost:3000/admin
```

Sem `DATABASE_URL` o servidor não sobe (ele precisa do banco para criar as
tabelas). O healthcheck `GET /api/health` retorna `{ "ok": true }` quando o
banco está acessível.

## Endpoints principais

| Método | Rota | Para quê |
|---|---|---|
| GET | `/api/health` | Healthcheck da Railway |
| GET | `/api/public/store` | Loja aberta?, WhatsApp, Pix, horários |
| GET | `/api/public/menu` | Cardápio público (só itens disponíveis) |
| POST | `/api/public/orders` | Cliente finaliza o pedido |
| POST | `/api/admin/login` | Login do ADM (retorna token, válido 30 dias) |
| GET/PUT | `/api/admin/settings` | WhatsApp, Pix, horários, abrir/fechar |
| GET | `/api/admin/orders?date=` | Pedidos do dia |
| PATCH | `/api/admin/orders/:id` | Aceitar/recusar/entregar, pago/a receber |
| GET/POST/PUT/DELETE | `/api/admin/menu[/:id]` | Cardápio do ADM |
| GET | `/api/admin/cash?date=` | Caixa do dia |
| GET | `/api/admin/reports?period=&date=` | Relatório diário/semanal/mensal/anual |
| POST | `/api/admin/reports/save` | Salva o relatório do dia |
| GET | `/api/admin/reports/saved` | Relatórios salvos (salva dias passados sozinho) |

## O que ainda falta para ficar no ar

1. **Subir este código para o GitHub** (passo 1 acima) — não foi feito aqui:
   não foi criado repositório nem feito deploy, a pedido da tarefa.
2. **Criar o serviço no projeto "Senshi API"** e referenciar o `DATABASE_URL`
   do Postgres que já existe lá.
3. **Gerar o domínio público** e testar o pedido de ponta a ponta.
4. **Atenção ao limite do plano Trial:** restavam US$ 4,98 de US$ 5,00, com
   1 GB de RAM / 2 vCPU / 1 GB de disco. Adicionar o serviço pode esbarrar
   no mesmo limite que bloqueou o projeto novo — se bloquear, as opções são
   apagar um projeto que não usa mais (só com autorização do dono) ou fazer
   o upgrade para o plano Hobby (pago).
5. **Trocar a senha do ADM** depois do primeiro login (`senshi123` é só a
   inicial) e guardar `ADMIN_TOKEN_SECRET` só na Railway.
