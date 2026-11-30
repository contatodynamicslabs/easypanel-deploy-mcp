# easypanel-deploy-mcp

Conector MCP com login próprio para o desenvolvedor do cliente acompanhar e redisparar, pelo Claude, os deploys de **um** projeto do EasyPanel, sem acesso ao painel e sem liberar IP.

```
Claude ──HTTPS──▶ este app (domínio público, login por senha) ──rede interna da VPS──▶ EasyPanel (/api)
```

A base é o [dynamics-dokploy-mcp-oauth-layer](https://github.com/contatodynamicslabs/dynamics-dokploy-mcp-oauth-layer): OAuth 2.1, registro dinâmico de cliente, PKCE S256, refresh token com rotação e tokens guardados só como hash. A diferença é que aqui o MCP roda no próprio processo, sem um segundo container.

## O que ele faz (e só isso)

| Ferramenta | O que faz |
|---|---|
| `status_do_deploy` | Último deploy (e os 4 anteriores) de cada serviço do projeto: status, início e fim |
| `logs_do_deploy` | Log do último deploy de um serviço (ou de um deploy pelo id), só o final, com valores que parecem segredo ocultos |
| `redisparar_deploy` | Refaz o build do último commit, como o botão **Implantar**. Recusa se já houver deploy em andamento, porque dois deploys seguidos se cancelam no EasyPanel |

Travas:
- **Só um projeto:** o projeto vem de `EASYPANEL_PROJECT`, nunca do Claude. Todo serviço é conferido contra a lista desse projeto antes de qualquer chamada. Um id de deploy só é aceito se for desse serviço.
- **Não lê nem altera variáveis de ambiente,** não apaga nada, não para nem cria serviços. O código chama só `inspectProject`, `listActions`, `getAction` e `deployAppService`/`deployComposeService`.
- **Logs mascarados:** valores de `*_KEY`, `*_TOKEN`, `*_SECRET`, `*PASSWORD`, JWT, chaves `sk-…` e credenciais em URL viram `[oculto]`.

Requer o EasyPanel **2.33 ou mais novo** (API pública em `/api/<operação>`). Num painel antigo, as ferramentas respondem com esse aviso.

## Variáveis de ambiente

| Variável | Obrigatória | Exemplo / padrão |
|---|---|---|
| `PUBLIC_URL` | sim | `https://mcp.seu-dominio` (sem barra no fim) |
| `LOGIN_PASSWORD` | sim | mínimo 16 caracteres (é a senha digitada ao conectar) |
| `EASYPANEL_URL` | sim | `http://easypanel:3000` (rede interna; ver abaixo) |
| `EASYPANEL_TOKEN` | sim | token de API do EasyPanel |
| `EASYPANEL_PROJECT` | sim | `meu_app` (o único projeto que o conector enxerga) |
| `DATA_DIR` | não | `/data` |
| `PORT` | não | `8080` |
| `ACCESS_TOKEN_TTL_SECONDS` | não | `3600` |
| `REFRESH_TOKEN_TTL_SECONDS` | não | `2592000` (30 dias) |

## Deploy no EasyPanel

1. **Projeto novo** (ex.: `mcp`), separado do projeto monitorado, para este app não aparecer na própria lista.
2. **Serviço App**: origem GitHub, este repositório, branch `main`, build `Dockerfile`.
3. **Environment:** as cinco variáveis obrigatórias acima.
4. **Mounts:** um volume em `/data`. Sem ele, todo redeploy obriga a reconectar.
5. **Domains:** o domínio do serviço, porta `8080`, HTTPS ligado.
6. **Deploy.** No log, procure `[mcp] painel ok: … serviço(s) em meu_app`. Se aparecer `painel NÃO respondeu`, confira `EASYPANEL_URL` e o token.
7. **Teste:**
   ```bash
   curl https://SEU_HOST/health              # {"status":"ok"}
   curl -i -X POST https://SEU_HOST/mcp      # 401 + WWW-Authenticate
   ```

`EASYPANEL_URL`: os serviços do EasyPanel ficam na mesma rede Docker do painel, então `http://easypanel:3000` deve funcionar. Se o log disser que o painel não respondeu, tente `http://IP-DA-VPS:3000`.

## Conectar

- **claude.ai / Claude Desktop:** Configurações → Conectores → Adicionar conector personalizado → URL `https://SEU_HOST/mcp`. Deixe os campos de OAuth em branco. Abre a tela de senha: digite a senha e clique em **Autorizar**.
- **Claude Code:** `claude mcp add --transport http easypanel-deploys https://SEU_HOST/mcp` e, na primeira chamada, faça o login.

## Revogar tudo

Apague `/data/state.json` (ou o volume) e reinicie: todos os tokens e clientes somem. Para trocar a senha, mude `LOGIN_PASSWORD` e reimplante. Os tokens antigos continuam válidos até expirar, então apague o `state.json` junto.

## Testes

```bash
npm ci
npm test
```

O teste de ponta a ponta sobe o servidor contra um EasyPanel simulado, faz o login OAuth completo e chama as três ferramentas por um cliente MCP.
