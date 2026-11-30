// Cliente mínimo da API pública do EasyPanel (2.33+) e a lógica das 3 ferramentas.
// - GET  /api/<operação>?param=valor  (leitura; só parâmetros texto)
// - POST /api/<operação>  corpo JSON  (escrita)
// O projeto vem da configuração, nunca do Claude. Nenhuma operação lê ou altera
// variáveis de ambiente, nem apaga nada.

const SERVICE_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const DEPLOYABLE = new Set(['app', 'compose']);
// O EasyPanel cancela o build em andamento quando chega outro deploy, e às vezes
// nenhum dos dois sobe (visto em produção). Por isso o redeploy
// recusa enquanto o último deploy não terminou.
const EM_ANDAMENTO = /pend|run|progress|queue|build|start|wait/i;
const MAX_LOG_CHARS = 20000;

export class EasyPanel {
  constructor({ url, token, project, fetchImpl = fetch, timeoutMs = 20000 }) {
    this.url = url.replace(/\/+$/, '');
    this.token = token;
    this.project = project;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async call(method, op, input = {}) {
    let url = `${this.url}/api/${op}`;
    const init = {
      method,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs)
    };
    if (method === 'GET') url += '?' + new URLSearchParams(input).toString();
    else init.body = JSON.stringify(input);
    const res = await this.fetch(url, init);
    const text = await res.text();
    if (res.status === 404 && !text.trim().startsWith('{')) {
      throw new Error(`O painel não tem /api/${op}. Este conector usa a API pública do EasyPanel (versão 2.33 ou mais nova).`);
    }
    if (!res.ok) throw new Error(`EasyPanel respondeu HTTP ${res.status} em ${op}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  }

  async services() {
    const data = await this.call('GET', 'inspectProject', { projectName: this.project });
    return (data?.services ?? []).map((s) => ({ name: s.name, type: s.type, enabled: s.enabled }));
  }

  // Confere que o serviço existe NESTE projeto. É a trava que impede chegar em outros projetos.
  async service(serviceName) {
    if (typeof serviceName !== 'string' || !SERVICE_NAME.test(serviceName)) throw new Error('Nome de serviço inválido.');
    const found = (await this.services()).find((s) => s.name === serviceName);
    if (!found) throw new Error(`O serviço "${serviceName}" não existe no projeto ${this.project}.`);
    return found;
  }

  async deployments(serviceName) {
    const list = await this.call('GET', 'listActions', { projectName: this.project, serviceName, type: 'deployment' });
    return (Array.isArray(list) ? list : [])
      .filter((a) => !a.projectName || a.projectName === this.project)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
}

const resumo = (a) => ({ id: a.id, status: a.status, inicio: a.createdAt, fim: a.finishedAt ?? null, descricao: a.description ?? null });

// ---------- Ferramentas ----------

export async function statusDoDeploy(ep, { servico } = {}) {
  const alvos = servico ? [await ep.service(servico)] : (await ep.services()).filter((s) => DEPLOYABLE.has(s.type));
  const out = [];
  for (const s of alvos) {
    const deps = await ep.deployments(s.name);
    out.push({ servico: s.name, tipo: s.type, ultimo_deploy: deps[0] ? resumo(deps[0]) : null, anteriores: deps.slice(1, 5).map(resumo) });
  }
  return { projeto: ep.project, servicos: out };
}

export async function logsDoDeploy(ep, { servico, deploy_id } = {}) {
  await ep.service(servico);
  const deps = await ep.deployments(servico);
  // Só aceita id de deploy deste serviço: um id solto poderia ser de outro projeto.
  const alvo = deploy_id ? deps.find((d) => d.id === deploy_id) : deps[0];
  if (!alvo) throw new Error(deploy_id ? `O deploy ${deploy_id} não é do serviço ${servico}.` : `Nenhum deploy encontrado para ${servico}.`);
  const detalhe = await ep.call('GET', 'getAction', { id: String(alvo.id) });
  let log = typeof detalhe?.log === 'string' ? detalhe.log : '';
  const cortado = log.length > MAX_LOG_CHARS;
  if (cortado) log = log.slice(-MAX_LOG_CHARS);
  return { servico, deploy: resumo(alvo), log_cortado_no_inicio: cortado, log: mascarar(log) };
}

export async function redispararDeploy(ep, { servico } = {}) {
  const s = await ep.service(servico);
  if (!DEPLOYABLE.has(s.type)) throw new Error(`O serviço ${servico} é do tipo ${s.type}, que não tem deploy.`);
  const ultimo = (await ep.deployments(servico))[0];
  if (ultimo && EM_ANDAMENTO.test(String(ultimo.status))) {
    throw new Error(`Já há um deploy em andamento (status "${ultimo.status}", desde ${ultimo.createdAt}). Espere terminar: dois deploys seguidos se cancelam.`);
  }
  await ep.call('POST', s.type === 'compose' ? 'deployComposeService' : 'deployAppService', { projectName: ep.project, serviceName: servico });
  return { servico, resultado: 'deploy disparado', dica: 'Um build limpo leva uns 3 minutos. Consulte o status depois.' };
}

// Log de build pode ecoar variável de ambiente. Mascara o valor de tudo que parece segredo.
export function mascarar(texto) {
  return texto
    .replace(/((?:[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|PASS|SENHA|PRIVATE|CREDENTIAL)[A-Z0-9_]*)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1[oculto]')
    .replace(/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}\b/g, '[jwt oculto]')
    .replace(/\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[\w-]{16,}\b/g, '[chave oculta]')
    .replace(/(https?:\/\/)[^\s:@/]+:[^\s@/]+@/g, '$1[credencial oculta]@');
}
