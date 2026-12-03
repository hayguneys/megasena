# Bolão da Mega da Virada

Página para reunir as dezenas do bolão da firma: nome, celular e até 6 dezenas por pessoa, com o
histograma das dezenas mais sorteadas nos últimos 20 anos e o das dezenas escolhidas no bolão.
Servidor em Rust (axum + SQLite); HTML, CSS e JS puros com Chart.js, tudo embutido num binário.

- Dezenas de 01 a 60, sem repetir no mesmo jogo; pessoas diferentes podem escolher as mesmas.
- Cada pessoa escolhe de 0 a 100 cotas de R$ 50,00; a página mostra o total na hora.
- Uma participação por celular. Inscrições até `DEADLINE_AT` (padrão: 20/12/2026, 23h59).
- Histórico oficial da Caixa (concursos 780 a 3092) em `data/`, atualizado sozinho a cada 6 h.

## Rodar

```bash
docker build -t megasena:dev .
docker run --rm -p 8080:8080 -e ADMIN_PASSWORD=teste -v megasena-dev:/data megasena:dev
```

Página em http://localhost:8080 e organização em http://localhost:8080/admin (`admin` / `teste`).
Com Rust instalado: `cargo run --release` e `cargo test`.

## Publicar no Portainer (Swarm)

```bash
docker build -t apps-sevs.recife.pe.gov.br/megasena:<tag> .
docker push apps-sevs.recife.pe.gov.br/megasena:<tag>
printf 'senha-forte' | docker secret create megasena_admin_senha -
```

Crie a stack com [stack.yml](stack.yml) e `MEGASENA_IMAGE_TAG=<tag>`. Fica em `/megasena/`;
a organização entra em `/megasena/admin` (usuário `organizacao`). Uma réplica só, por causa do SQLite.

## Publicar na Vercel (alternativa sem servidor)

A mesma página roda na Vercel com a **planilha Google como banco de dados**: páginas estáticas
geradas por [vercel/build.mjs](vercel/build.mjs), funções em [api/](api/) (mesmas regras e
mensagens do servidor em Rust) e o Apps Script [apps-script/Code.gs](apps-script/Code.gs) lendo e
gravando a aba "Participações". Configuração em [vercel.json](vercel.json).

1. Instale o Apps Script (passos no topo do `Code.gs`, com `MODO = 'banco'`) e anote o URL `/exec`
   e o token.
2. Na Vercel: Add New → Project → importe este repositório (Framework Preset: Other; o resto vem
   do `vercel.json`).
3. Em Environment Variables: `SHEETS_URL`, `SHEETS_TOKEN`, `ADMIN_PASSWORD` (e, se quiser,
   `ADMIN_USER`, `DEADLINE_AT`, `DRAW_AT`, `BOLAO_GROUP`). Deploy.

Mudou uma variável? Faça Redeploy. A página pública é `/`, a organização `/admin` (usuário
`admin` por padrão). Cada redeploy também busca concursos novos na Caixa para o histograma.

## Dados

As participações ficam em `$DATA_DIR/megasena.db` (no Swarm, volume `megasena-dados`). Em `/admin`
dá para ver as cotas e o total a receber, quem escolheu cada dezena, excluir participações e
**baixar a planilha (CSV)**.
Nomes e celulares não aparecem na página pública nem nos logs.

**Cópia numa planilha Google (opcional, só no Swarm).** A cada inscrição ou exclusão o app envia
a lista completa para um Apps Script, que reescreve a aba "Participações". O SQLite continua sendo
a fonte; se o Google falhar, o app tenta de novo e a página não é afetada. Para instalar:

1. Cole [apps-script/Code.gs](apps-script/Code.gs) no editor do Apps Script, preencha `SHEET_ID` e
   troque `MODO` para `'espelho'` (no modo `'banco'`, o da Vercel, o espelho é recusado para não
   apagar o que a Vercel gravou). Nunca ligue os dois apps na mesma aba.
2. Execute a função `configurar` e copie o token que aparece no registro de execução.
3. Implantar → Nova implantação → App da Web (executar como: você; acesso: qualquer pessoa).
4. Defina `SHEETS_URL` (o URL `/exec`) e `SHEETS_TOKEN` no app (no Swarm, veja [stack.yml](stack.yml)).

Edições feitas à mão nessa aba são substituídas na próxima sincronização; use outra aba para anotações.

## Configuração

| Variável | Padrão | Para quê |
|---|---|---|
| `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE` | — | Senha de `/admin` (sem ela, desligado) |
| `ADMIN_USER` | `admin` | Usuário de `/admin` |
| `DEADLINE_AT` | `2026-12-20T23:59:59-03:00` | Fim das inscrições |
| `DRAW_AT` | `2026-12-31T20:00:00-03:00` | Data do sorteio |
| `BOLAO_GROUP` | `Bolão da equipe` | Texto da primeira aba do cabeçalho |
| `DATA_DIR` | `/data` na imagem | Pasta do banco |
| `CAIXA_SYNC` | `true` | Buscar concursos novos na Caixa (`HTTPS_PROXY` se precisar) |
| `SHEETS_URL` + `SHEETS_TOKEN` / `SHEETS_TOKEN_FILE` | — | Cópia na planilha Google (desligada sem os dois) |

O tema visual (verde da Mega-Sena com destaque dourado) fica todo em
[static/theme/megasena.css](static/theme/megasena.css).
