import { EasyPanel } from '../easypanel.js';

// EasyPanel simulado: dois projetos no painel, só meu_app pode ser alcançado.
export function painelFalso({ statusUltimo = 'done', log = 'build ok' } = {}) {
  const chamadas = [];
  const projetos = {
    meu_app: [{ name: 'meu_app', type: 'app', enabled: true }, { name: 'cache', type: 'redis', enabled: true }],
    outro_projeto: [{ name: 'outro_projeto', type: 'app', enabled: true }]
  };
  const acoes = [
    { id: 'a2', projectName: 'meu_app', serviceName: 'meu_app', type: 'deployment', status: statusUltimo, createdAt: '2026-11-30T12:00:00Z' },
    { id: 'a1', projectName: 'meu_app', serviceName: 'meu_app', type: 'deployment', status: 'done', createdAt: '2026-11-29T12:00:00Z' },
    { id: 'x9', projectName: 'outro_projeto', serviceName: 'outro_projeto', type: 'deployment', status: 'done', createdAt: '2026-11-30T13:00:00Z' }
  ];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const op = u.pathname.replace('/api/', '');
    const q = Object.fromEntries(u.searchParams);
    const body = init.body ? JSON.parse(init.body) : null;
    chamadas.push({ method: init.method, op, q, body, auth: init.headers.Authorization });
    const json = (d, status = 200) => new Response(JSON.stringify(d), { status });
    if (op === 'inspectProject') return json({ project: { name: q.projectName }, services: projetos[q.projectName] ?? [] });
    if (op === 'listActions') return json(acoes.filter((a) => a.projectName === q.projectName && a.serviceName === q.serviceName));
    if (op === 'getAction') return json({ ...acoes.find((a) => a.id === q.id), log });
    if (op === 'deployAppService') return json(null);
    return new Response('not found', { status: 404 });
  };
  return { ep: new EasyPanel({ url: 'http://painel', token: 't', project: 'meu_app', fetchImpl }), chamadas };
}
