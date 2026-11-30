import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EasyPanel, statusDoDeploy, logsDoDeploy, redispararDeploy, mascarar } from '../easypanel.js';
import { painelFalso } from './painel-falso.js';

test('status lista só os serviços com deploy do projeto configurado', async () => {
  const { ep, chamadas } = painelFalso();
  const r = await statusDoDeploy(ep);
  assert.equal(r.projeto, 'meu_app');
  assert.deepEqual(r.servicos.map((s) => s.servico), ['meu_app']);
  assert.equal(r.servicos[0].ultimo_deploy.id, 'a2');
  assert.equal(r.servicos[0].anteriores[0].id, 'a1');
  assert.ok(chamadas.every((c) => c.auth === 'Bearer t'));
});

test('serviço de outro projeto é recusado', async () => {
  const { ep } = painelFalso();
  await assert.rejects(statusDoDeploy(ep, { servico: 'outro_projeto' }), /não existe no projeto meu_app/);
  await assert.rejects(logsDoDeploy(ep, { servico: 'outro_projeto' }), /não existe no projeto/);
  await assert.rejects(redispararDeploy(ep, { servico: 'outro_projeto' }), /não existe no projeto/);
});

test('nome de serviço com caracteres estranhos é recusado antes de chamar o painel', async () => {
  const { ep, chamadas } = painelFalso();
  await assert.rejects(ep.service('../meu_app'), /inválido/);
  await assert.rejects(ep.service('a&projectName=outro_projeto'), /inválido/);
  assert.equal(chamadas.length, 0);
});

test('logs: último deploy, segredo mascarado, e id de deploy de outro serviço recusado', async () => {
  const { ep } = painelFalso({ log: 'step 1\nDATABASE_PASSWORD=abc123\nok' });
  const r = await logsDoDeploy(ep, { servico: 'meu_app' });
  assert.equal(r.deploy.id, 'a2');
  assert.match(r.log, /DATABASE_PASSWORD=\[oculto\]/);
  assert.doesNotMatch(r.log, /abc123/);
  await assert.rejects(logsDoDeploy(ep, { servico: 'meu_app', deploy_id: 'x9' }), /não é do serviço/);
  assert.equal((await logsDoDeploy(ep, { servico: 'meu_app', deploy_id: 'a1' })).deploy.id, 'a1');
});

test('logs muito grandes ficam só com o final', async () => {
  const { ep } = painelFalso({ log: 'x'.repeat(30000) + 'FIM' });
  const r = await logsDoDeploy(ep, { servico: 'meu_app' });
  assert.equal(r.log_cortado_no_inicio, true);
  assert.ok(r.log.endsWith('FIM'));
  assert.equal(r.log.length, 20000);
});

test('redisparar chama deployAppService do serviço certo', async () => {
  const { ep, chamadas } = painelFalso();
  const r = await redispararDeploy(ep, { servico: 'meu_app' });
  assert.equal(r.resultado, 'deploy disparado');
  const deploy = chamadas.find((c) => c.op === 'deployAppService');
  assert.equal(deploy.method, 'POST');
  assert.deepEqual(deploy.body, { projectName: 'meu_app', serviceName: 'meu_app' });
});

test('redisparar recusa com deploy em andamento e para serviço sem deploy', async () => {
  for (const status of ['running', 'pending', 'in_progress']) {
    const { ep, chamadas } = painelFalso({ statusUltimo: status });
    await assert.rejects(redispararDeploy(ep, { servico: 'meu_app' }), /em andamento/);
    assert.ok(!chamadas.some((c) => c.op === 'deployAppService'));
  }
  const { ep } = painelFalso();
  await assert.rejects(redispararDeploy(ep, { servico: 'cache' }), /não tem deploy/);
});

test('painel antigo (sem API pública) dá erro claro', async () => {
  const ep = new EasyPanel({ url: 'http://p', token: 't', project: 'meu_app', fetchImpl: async () => new Response('<html>', { status: 404 }) });
  await assert.rejects(ep.services(), /2\.33 ou mais nova/);
});

test('mascarar cobre os formatos comuns', () => {
  const t = mascarar('API_KEY: "x1"\nSUPABASE_SERVICE_ROLE_KEY=eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.abcdefghijklmnop\ngit https://user:pass@github.com/x\nsk-ant-abcdefghijklmnopqrstu\nnormal=1');
  assert.doesNotMatch(t, /x1|eyJhbGci|user:pass|sk-ant-abc/);
  assert.match(t, /normal=1/);
});
