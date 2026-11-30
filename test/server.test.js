// Ponta a ponta: sobe o servidor de verdade contra um EasyPanel simulado, faz o login
// OAuth completo (registro, senha, PKCE, token) e chama as ferramentas por um cliente MCP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { painelFalso } from './painel-falso.js';

const SENHA = 'senha-de-teste-com-mais-de-16';
let painel, app, base, chamadas;

const porta = () =>
  new Promise((ok) => {
    const s = http.createServer().listen(0, () => {
      const p = s.address().port;
      s.close(() => ok(p));
    });
  });

before(async () => {
  const falso = painelFalso();
  chamadas = falso.chamadas;
  painel = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const r = await falso.ep.fetch(`http://painel${req.url}`, { method: req.method, headers: { Authorization: req.headers.authorization }, body: body || undefined });
    res.writeHead(r.status, { 'content-type': 'application/json' }).end(await r.text());
  });
  await new Promise((ok) => painel.listen(0, ok));

  const p = await porta();
  base = `http://localhost:${p}`;
  app = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: {
      ...process.env,
      PORT: String(p),
      PUBLIC_URL: base,
      LOGIN_PASSWORD: SENHA,
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'easypanel-mcp-')),
      EASYPANEL_URL: `http://127.0.0.1:${painel.address().port}`,
      EASYPANEL_TOKEN: 'token-do-painel',
      EASYPANEL_PROJECT: 'meu_app'
    },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  await new Promise((ok) => app.stdout.on('data', (d) => String(d).includes('ouvindo') && ok()));
});

after(() => {
  app?.kill();
  painel?.close();
});

async function login(senha = SENHA) {
  const redirect = 'http://localhost:9999/callback';
  const reg = await (await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: 'teste', token_endpoint_auth_method: 'none' })
  })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const auth = new URL(`${base}/authorize`);
  Object.entries({ response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${base}/mcp` }).forEach(([k, v]) => auth.searchParams.set(k, v));
  const html = await (await fetch(auth)).text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)[1];
  const resp = await fetch(`${base}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ pending, password: senha, action: 'allow' })
  });
  if (resp.status !== 302) return { status: resp.status };
  const code = new URL(resp.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect, resource: `${base}/mcp` })
  })).json();
  return { status: 302, token: tok.access_token };
}

test('health responde e /mcp sem token dá 401 com WWW-Authenticate', async () => {
  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { status: 'ok' });
  const r = await fetch(`${base}/mcp`, { method: 'POST' });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /resource_metadata/);
});

test('senha errada não entra', async () => {
  assert.equal((await login('senha-errada-mas-comprida')).status, 401);
});

test('login completo e as 3 ferramentas pelo cliente MCP', async () => {
  const { token } = await login();
  assert.ok(token);
  const client = new Client({ name: 'teste', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['logs_do_deploy', 'redisparar_deploy', 'status_do_deploy']);

  const status = JSON.parse((await client.callTool({ name: 'status_do_deploy', arguments: {} })).content[0].text);
  assert.equal(status.servicos[0].ultimo_deploy.id, 'a2');

  const logs = await client.callTool({ name: 'logs_do_deploy', arguments: { servico: 'meu_app' } });
  assert.ok(!logs.isError);

  const outro = await client.callTool({ name: 'redisparar_deploy', arguments: { servico: 'outro_projeto' } });
  assert.equal(outro.isError, true);
  assert.match(outro.content[0].text, /não existe no projeto meu_app/);

  const ok = JSON.parse((await client.callTool({ name: 'redisparar_deploy', arguments: { servico: 'meu_app' } })).content[0].text);
  assert.equal(ok.resultado, 'deploy disparado');
  assert.ok(chamadas.some((c) => c.op === 'deployAppService' && c.auth === 'Bearer token-do-painel'));
  // Nenhuma chamada saiu do projeto configurado.
  assert.ok(chamadas.every((c) => !c.q.projectName || c.q.projectName === 'meu_app'));
  await client.close();
});

test('GET em /mcp com token dá 405', async () => {
  const { token } = await login();
  assert.equal((await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
});
