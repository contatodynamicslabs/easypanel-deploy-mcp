// MCP de deploys do EasyPanel com login OAuth 2.1 (base: dynamics-dokploy-mcp-oauth-layer).
// - Servidor de autorização: metadata, /register (DCR), /authorize (tela de senha), /token, /revoke
// - Servidor de recurso: /mcp exige Bearer válido e responde 401 + WWW-Authenticate sem token
// - MCP sem sessão no próprio processo: 3 ferramentas (status, logs e redisparar deploy)
import express from 'express';
import { z } from 'zod';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rateLimit } from 'express-rate-limit';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidTokenError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { EasyPanel, statusDoDeploy, logsDoDeploy, redispararDeploy } from './easypanel.js';

// ---------- Config ----------
function env(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback === undefined) {
      console.error(`[config] variável obrigatória ausente: ${name}`);
      process.exit(1);
    }
    return fallback;
  }
  return v;
}

const PUBLIC_URL = env('PUBLIC_URL').replace(/\/+$/, ''); // ex: https://mcp-easypanel.seudominio.com.br
const EASYPANEL_URL = env('EASYPANEL_URL'); // ex: http://easypanel:3000 (rede interna da VPS)
const EASYPANEL_TOKEN = env('EASYPANEL_TOKEN');
const EASYPANEL_PROJECT = env('EASYPANEL_PROJECT'); // ex: meu_app
const LOGIN_PASSWORD = env('LOGIN_PASSWORD');
const DATA_DIR = env('DATA_DIR', '/data');
const PORT = Number(env('PORT', '8080'));
const ACCESS_TTL = Number(env('ACCESS_TOKEN_TTL_SECONDS', '3600')); // 1h
const REFRESH_TTL = Number(env('REFRESH_TOKEN_TTL_SECONDS', String(30 * 24 * 3600))); // 30 dias
const MAX_CLIENTS = Number(env('MAX_CLIENTS', '200'));

if (LOGIN_PASSWORD.length < 16) {
  console.error('[config] LOGIN_PASSWORD precisa ter pelo menos 16 caracteres');
  process.exit(1);
}
const ISSUER = new URL(PUBLIC_URL + '/');
const RESOURCE = new URL(PUBLIC_URL + '/mcp');
if (ISSUER.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(ISSUER.hostname)) {
  console.error('[config] PUBLIC_URL precisa ser https');
  process.exit(1);
}
const RESOURCE_METADATA_URL = getOAuthProtectedResourceMetadataUrl(RESOURCE);

// ---------- Helpers ----------
const now = () => Math.floor(Date.now() / 1000);
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const hashKey = (s) => sha256(s).toString('hex');
const PASSWORD_DIGEST = sha256(LOGIN_PASSWORD);
const passwordOk = (input) => crypto.timingSafeEqual(sha256(String(input ?? '')), PASSWORD_DIGEST);
const sameResource = (a, b) => String(a).replace(/#.*$/, '').replace(/\/$/, '') === String(b).replace(/#.*$/, '').replace(/\/$/, '');
const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Persistência (JSON no volume, relido do disco quando muda) ----------
// Nada que precise sobreviver entre requisições fica só na memória do processo: durante um
// redeploy o Dokploy roda o container novo e o antigo ao mesmo tempo e o Traefik reparte as
// requisições entre eles. Tokens e códigos são guardados só como hash SHA-256.
fs.mkdirSync(DATA_DIR, { recursive: true });
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const EMPTY = () => ({ clients: {}, accessTokens: {}, refreshTokens: {}, codes: {} });
let state = EMPTY();
let stateMtime = -1;
function fresh() {
  let st;
  try {
    st = fs.statSync(STATE_FILE);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[state] stat falhou:', e.message);
    return state;
  }
  if (st.mtimeMs === stateMtime) return state;
  try {
    state = { ...EMPTY(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
    stateMtime = st.mtimeMs;
  } catch (e) {
    console.warn('[state] não consegui ler state.json:', e.message);
  }
  return state;
}
function save() {
  const tmp = `${STATE_FILE}.${process.pid}.${randomToken(6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
  try {
    stateMtime = fs.statSync(STATE_FILE).mtimeMs;
  } catch {}
}
fresh();
try {
  fs.accessSync(DATA_DIR, fs.constants.W_OK);
} catch {
  console.error(`[state] SEM PERMISSÃO DE ESCRITA em ${DATA_DIR}: logins vão falhar. Use um volume (não bind mount) ou ajuste o dono para o usuário node.`);
}
function purgeExpired() {
  fresh();
  const t = now();
  let changed = false;
  for (const bucket of [state.accessTokens, state.refreshTokens, state.codes]) {
    for (const [k, v] of Object.entries(bucket)) {
      if (v.expiresAt < t) {
        delete bucket[k];
        changed = true;
      }
    }
  }
  if (changed) save();
}
setInterval(purgeExpired, 10 * 60 * 1000).unref();

// O pedido de login viaja assinado (HMAC) dentro do próprio formulário, sem estado no servidor.
const LOGIN_TTL = 30 * 60;
const SIGNING_KEY = sha256('easypanel-deploy-mcp:login:' + (process.env.SIGNING_SECRET || LOGIN_PASSWORD));
function sign(obj) {
  const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const mac = crypto.createHmac('sha256', SIGNING_KEY).update(payload).digest('base64url');
  return `${payload}.${mac}`;
}
function unsign(token) {
  if (typeof token !== 'string') return null;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return null;
  const expected = crypto.createHmac('sha256', SIGNING_KEY).update(payload).digest();
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function issueTokens(clientId, scopes) {
  fresh();
  const accessToken = randomToken();
  const refreshToken = randomToken();
  const t = now();
  state.accessTokens[hashKey(accessToken)] = { clientId, scopes, expiresAt: t + ACCESS_TTL };
  state.refreshTokens[hashKey(refreshToken)] = { clientId, scopes, expiresAt: t + REFRESH_TTL };
  save();
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: ACCESS_TTL,
    refresh_token: refreshToken,
    scope: scopes.length ? scopes.join(' ') : undefined
  };
}

function checkResource(resource) {
  if (resource && !sameResource(resource, RESOURCE)) {
    throw new InvalidTargetError(`resource deve ser ${RESOURCE.href}`);
  }
}

// ---------- Provider OAuth ----------
const clientsStore = {
  getClient(clientId) {
    return fresh().clients[clientId];
  },
  registerClient(client) {
    // DCR é aberto (exigência do Claude), mas registrar cliente não dá acesso a nada sem a senha.
    fresh();
    const ids = Object.keys(state.clients);
    if (ids.length >= MAX_CLIENTS) {
      ids
        .sort((a, b) => (state.clients[a].client_id_issued_at ?? 0) - (state.clients[b].client_id_issued_at ?? 0))
        .slice(0, ids.length - MAX_CLIENTS + 1)
        .forEach((id) => delete state.clients[id]);
    }
    state.clients[client.client_id] = client;
    save();
    return client;
  }
};

const provider = {
  get clientsStore() {
    return clientsStore;
  },

  async authorize(client, params, res) {
    checkResource(params.resource);
    const id = sign({
      c: client.client_id,
      r: params.redirectUri,
      s: params.state ?? null,
      ch: params.codeChallenge,
      res: params.resource?.href ?? null,
      sc: params.scopes ?? [],
      e: now() + LOGIN_TTL
    });
    renderLogin(res, id, client, params.redirectUri);
  },

  async challengeForAuthorizationCode(client, code) {
    const c = fresh().codes[hashKey(code)];
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError('código inválido');
    return c.codeChallenge;
  },

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri, resource) {
    fresh();
    const key = hashKey(code);
    const c = state.codes[key];
    if (c) {
      delete state.codes[key]; // uso único
      save();
    }
    if (!c || c.clientId !== client.client_id || c.expiresAt < now()) throw new InvalidGrantError('código inválido ou expirado');
    if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri não confere');
    checkResource(resource);
    return issueTokens(client.client_id, c.scopes);
  },

  async exchangeRefreshToken(client, refreshToken, scopes, resource) {
    const key = hashKey(refreshToken);
    const rt = fresh().refreshTokens[key];
    if (!rt || rt.clientId !== client.client_id || rt.expiresAt < now()) throw new InvalidGrantError('refresh token inválido');
    checkResource(resource);
    delete state.refreshTokens[key]; // rotação: o antigo morre aqui
    const granted = scopes?.length ? scopes.filter((s) => rt.scopes.includes(s)) : rt.scopes;
    return issueTokens(client.client_id, granted);
  },

  async verifyAccessToken(token) {
    const at = fresh().accessTokens[hashKey(token)];
    if (!at) throw new InvalidTokenError('token inválido');
    return { token, clientId: at.clientId, scopes: at.scopes, expiresAt: at.expiresAt, resource: RESOURCE };
  },

  async revokeToken(client, { token }) {
    const key = hashKey(token);
    fresh();
    for (const bucket of [state.accessTokens, state.refreshTokens]) {
      if (bucket[key]?.clientId === client.client_id) delete bucket[key];
    }
    save();
  }
};

// ---------- Tela de login ----------
function renderLogin(res, id, client, redirectUri, error) {
  let redirectHost = '';
  let redirectOrigin = '';
  try {
    const u = new URL(redirectUri);
    redirectHost = u.host;
    redirectOrigin = u.origin;
  } catch {}
  res
    .status(error ? 401 : 200)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'`,
      'Referrer-Policy': 'no-referrer'
    })
    .send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Autorizar acesso aos deploys do EasyPanel</title>
<style>
body{font-family:system-ui,sans-serif;background:#0b0b0c;color:#e8e8ea;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{max-width:420px;width:100%;background:#151517;border:1px solid #2a2a2e;border-radius:12px;padding:28px}
h1{font-size:18px;margin:0 0 12px}p{color:#a8a8ad;font-size:14px;line-height:1.5}
code{background:#222226;padding:2px 6px;border-radius:4px;color:#e8e8ea}
input{width:100%;box-sizing:border-box;padding:10px 12px;margin:8px 0 16px;border-radius:8px;border:1px solid #333;background:#0f0f11;color:#fff;font-size:15px}
.row{display:flex;flex-direction:row-reverse;gap:8px}button{flex:1;padding:10px;border-radius:8px;border:0;font-size:15px;cursor:pointer}
.ok{background:#e8e8ea;color:#111}.no{background:#2a2a2e;color:#e8e8ea}.err{color:#ff7b7b}
</style></head><body><main>
<h1>Autorizar acesso aos deploys do EasyPanel</h1>
<p><strong>${escapeHtml(client.client_name || 'Cliente sem nome')}</strong> quer ver e redisparar os deploys do projeto <code>${escapeHtml(EASYPANEL_PROJECT)}</code>.<br>
Depois do login, você será enviado para <code>${escapeHtml(redirectHost)}</code>. Só continue se reconhecer esse endereço.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="pending" value="${escapeHtml(id)}">
<label for="pw">Senha</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
<div class="row"><button class="ok" name="action" value="allow">Autorizar</button><button class="no" name="action" value="deny" formnovalidate>Negar</button></div>
</form></main></body></html>`);
}

// ---------- MCP ----------
const easypanel = new EasyPanel({ url: EASYPANEL_URL, token: EASYPANEL_TOKEN, project: EASYPANEL_PROJECT });

function ferramenta(fn) {
  return async (args) => {
    try {
      return { content: [{ type: 'text', text: JSON.stringify(await fn(easypanel, args), null, 2) }] };
    } catch (e) {
      console.warn('[mcp] erro na ferramenta:', e.message);
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    }
  };
}

function buildMcpServer() {
  const server = new McpServer({ name: 'easypanel-deploys', version: '1.0.0' });
  const servico = z.string().describe(`Nome do serviço no projeto ${EASYPANEL_PROJECT} (ex.: meu_app)`);
  server.registerTool(
    'status_do_deploy',
    {
      title: 'Status do deploy',
      description: `Mostra o último deploy (e os 4 anteriores) dos serviços do projeto ${EASYPANEL_PROJECT} no EasyPanel: status, início e fim. Sem serviço, lista todos.`,
      inputSchema: { servico: servico.optional() },
      annotations: { readOnlyHint: true }
    },
    ferramenta(statusDoDeploy)
  );
  server.registerTool(
    'logs_do_deploy',
    {
      title: 'Logs do deploy',
      description: 'Mostra o log do último deploy de um serviço (ou de um deploy específico pelo id), com o final do log e valores que parecem segredo ocultos.',
      inputSchema: { servico, deploy_id: z.string().optional().describe('Id de um deploy listado em status_do_deploy') },
      annotations: { readOnlyHint: true }
    },
    ferramenta(logsDoDeploy)
  );
  server.registerTool(
    'redisparar_deploy',
    {
      title: 'Redisparar o deploy',
      description: 'Refaz o build e o deploy do último commit de um serviço, como o botão Implantar do EasyPanel. Recusa se já houver um deploy em andamento.',
      inputSchema: { servico },
      annotations: { destructiveHint: false, idempotentHint: false }
    },
    ferramenta(redispararDeploy)
  );
  return server;
}

// Sem sessão: cada POST cria servidor e transporte e os descarta no fim. Assim um
// redeploy deste app (dois containers no ar por um tempo) não quebra conversa nenhuma.
async function handleMcp(req, res) {
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error('[mcp] erro:', e.message);
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'erro interno' }, id: null });
  }
}

// ---------- App ----------
const app = express();
app.set('trust proxy', 1); // atrás do Traefik
app.disable('x-powered-by');

app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// /mcp protegido. Só POST: sem sessão, não há stream de GET nem DELETE.
const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: RESOURCE_METADATA_URL, expectedResource: RESOURCE });
app.post('/mcp', bearer, express.json({ limit: '256kb' }), handleMcp);
app.all('/mcp', bearer, (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'method_not_allowed' }));

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
app.post('/login', loginLimiter, express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
  const p = unsign(req.body.pending);
  if (!p || p.e < now()) return res.status(400).type('text/plain').send('Pedido de login expirado (mais de 30 minutos). Volte ao Claude e tente conectar de novo.');
  const client = clientsStore.getClient(p.c);
  if (!client) return res.status(400).type('text/plain').send('Cliente desconhecido. Remova o conector no Claude e adicione de novo.');

  const redirect = new URL(p.r);
  if (p.s) redirect.searchParams.set('state', p.s);

  if (req.body.action === 'deny') {
    redirect.searchParams.set('error', 'access_denied');
    return res.redirect(302, redirect.href);
  }
  if (!passwordOk(req.body.password)) {
    console.warn(`[login] senha incorreta de ${req.ip}`);
    return renderLogin(res, req.body.pending, client, p.r, 'Senha incorreta.');
  }

  const code = randomToken();
  fresh();
  state.codes[hashKey(code)] = {
    clientId: client.client_id,
    codeChallenge: p.ch,
    redirectUri: p.r,
    resource: p.res,
    scopes: p.sc ?? [],
    expiresAt: now() + 5 * 60
  };
  save();
  redirect.searchParams.set('code', code);
  console.log(`[login] autorizado: ${client.client_name || client.client_id}`);
  res.redirect(302, redirect.href);
});

app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: ISSUER,
    resourceServerUrl: RESOURCE,
    resourceName: 'Deploys do EasyPanel'
  })
);

app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

app.listen(PORT, () => {
  console.log(`[mcp] ouvindo na porta ${PORT}`);
  console.log(`[mcp] URL do conector: ${RESOURCE.href}`);
  console.log(`[mcp] EasyPanel: ${EASYPANEL_URL} · projeto: ${EASYPANEL_PROJECT}`);
  // Confere no boot se o painel responde com este token e projeto: o erro aparece no log do deploy.
  easypanel
    .services()
    .then((s) => console.log(`[mcp] painel ok: ${s.length} serviço(s) em ${EASYPANEL_PROJECT}: ${s.map((x) => x.name).join(', ')}`))
    .catch((e) => console.error(`[mcp] painel NÃO respondeu: ${e.message}`));
});
