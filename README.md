# Bolão da Mega da Virada

Página única para reunir as dezenas do bolão (cerca de 30 pessoas), com o histograma das dezenas
mais sorteadas nos últimos 20 anos. Servidor em Rust (axum + SQLite), sem Python e sem etapa de
build no front-end: HTML, CSS e JS puros, com Chart.js embutido.

## O que a página faz

- **Formulário**: nome, celular com DDD e até 6 dezenas em seis casas lado a lado, no estilo da
  tela de código 2FA dos apps autenticadores:
  - pula para a próxima casa ao completar dois dígitos; `7`, `8` e `9` viram `07`, `08`, `09` na hora;
  - `5` seguido de Tab/espaço vira `05`; backspace numa casa vazia volta para a anterior;
  - colar `05 12 33 41 50 60` (ou `051233415060`) preenche tudo de uma vez.
- **Volante 01–60** sincronizado com as casas: tocar numa dezena preenche a próxima casa,
  tocar de novo tira.
- **Surpresinha**: completa as casas vazias com dezenas aleatórias.
- **Confirmação**: depois de registrar, a tela mostra as dezenas da pessoa por 1 minuto (com
  contagem regressiva) e volta sozinha ao formulário vazio, pronta para o próximo registro.
  O botão "Registrar outra pessoa" volta na hora.
- **Leituras no topo**, atualizadas a cada 15 s: participantes, quantas das 60 dezenas já foram
  escolhidas por alguém, a dezena mais escolhida no bolão e a contagem regressiva para o fim das
  inscrições (20/12, 23h59). Depois do prazo o formulário fica bloqueado e a API devolve 403.
- **Histograma** (Chart.js): quantas vezes cada dezena saiu nos últimos 20 anos, com linha da
  média esperada, ordenação por dezena ou por frequência, e tabela acessível. As dezenas que a
  pessoa está escolhendo acendem em laranja no gráfico, e o tooltip diz quantas pessoas do bolão
  escolheram cada uma.

### Regras aplicadas no servidor

| Regra | Como |
|---|---|
| Dezenas de 01 a 60, de 1 a 6 por pessoa, sem repetir dentro da mesma participação | validação na API e chave `(participant_id, number)` no SQLite |
| Pessoas diferentes podem escolher as mesmas dezenas | nada bloqueia a escolha de outra pessoa |
| Uma participação por celular | `participants.phone` é `UNIQUE` |
| Celular brasileiro válido | 11 dígitos, DDD existente, começa com 9 (aceita `+55`, `0` e qualquer máscara) |

Bancos criados por versões anteriores (em que cada dezena só podia ter um dono) são atualizados
automaticamente na primeira inicialização, sem perder as participações.

## Dados

- **Participantes**: SQLite em `$DATA_DIR/megasena.db` (no Swarm, o volume `megasena-dados`).
- **Planilha do bolão**: em `/megasena/admin` (usuário e senha da organização) há a lista com
  celulares, quem escolheu cada dezena, a exclusão de participações e o botão **Baixar planilha (CSV)**:
  separado por `;`, com BOM UTF-8, abre direto no Excel em português. Colunas: `id`, `nome`, `celular`,
  `quantidade`, `dezenas`, `dezena_1`…`dezena_6`, `registrado_em`.
- **Histórico de sorteios**: `data/megasena_historico.csv` traz os resultados oficiais dos concursos
  780 (12/07/2006) a 3092 (29/11/2026), baixados da API pública da Caixa e embutidos no binário. Com
  `CAIXA_SYNC=true`, o servidor busca os concursos novos a cada 6 h e os grava no banco. A janela de
  20 anos é recalculada a cada rodada.

Nomes e celulares nunca saem por rotas públicas nem vão para os logs: a página pública só vê quais
dezenas estão ocupadas e quantas pessoas participam.

## Rodar localmente

Com Docker (não precisa instalar Rust):

```bash
docker build -t megasena:dev .
docker run --rm -p 8080:8080 -e ADMIN_PASSWORD=teste -v megasena-dev:/data megasena:dev
# http://localhost:8080          página pública
# http://localhost:8080/admin    organização (admin / teste)
```

Com Rust instalado: `cargo run --release` (os dados ficam em `./dados`), e `cargo test` roda os testes.

## Publicar no Portainer (Swarm)

```bash
docker build -t apps-sevs.recife.pe.gov.br/megasena:2026.11.30 .
docker push apps-sevs.recife.pe.gov.br/megasena:2026.11.30
printf 'senha-forte-aqui' | docker secret create megasena_admin_senha -
```

No Portainer, crie a stack com o conteúdo de [stack.yml](stack.yml) e a variável
`MEGASENA_IMAGE_TAG=2026.11.30`. O endereço fica `http://apps-sevs.recife.pe.gov.br/megasena/`
e a organização entra em `/megasena/admin` com o usuário `organizacao` e a senha do segredo.

A stack roda com **uma réplica** (SQLite), fixada no manager e com `stop-first` na atualização.

## Configuração

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `8080` | Porta HTTP |
| `DATA_DIR` | `./dados` (`/data` na imagem) | Onde fica o `megasena.db` |
| `ADMIN_USER` | `admin` | Usuário da área da organização |
| `ADMIN_PASSWORD` / `ADMIN_PASSWORD_FILE` | (nenhum) | Senha da área da organização. Sem ela, `/admin` fica desligado |
| `BOLAO_GROUP` | `Bolão da equipe` | Texto da primeira aba do cabeçalho |
| `DRAW_AT` | `2026-12-31T20:00:00-03:00` | Data/hora do sorteio, mostrada no cabeçalho |
| `DEADLINE_AT` | `2026-12-20T23:59:59-03:00` | Prazo das inscrições: contagem regressiva no topo; depois dele a API recusa novos registros |
| `HISTORY_YEARS` | `20` | Janela do histograma, de 1 a 20 anos |
| `CAIXA_SYNC` | `true` | Buscar concursos novos na API da Caixa |
| `CAIXA_SYNC_HOURS` | `6` | Intervalo da busca |
| `HTTPS_PROXY` | (nenhum) | Proxy de saída para a API da Caixa, se a rede exigir |

## Tema COR

[static/theme/cor-recife.css](static/theme/cor-recife.css) concentra o tema: superfícies escuras de
sala de operações com a identidade do Manual de Marca 2021 da Prefeitura do Recife, que define três
cores institucionais em degradê a −45°: azul `#008AF4→#173DB7` (principal), verde
`#42DA2E→#006E2B` e laranja `#FC9346→#E94E1B`. Também vêm do manual as abas com borda diagonal no
cabeçalho e os rótulos em caixa alta espaçada.
A fonte institucional (BR Omny) é licenciada, então o tema usa Plus Jakarta Sans e JetBrains Mono,
ambas OFL, servidas pelo próprio app. Todas as cores são tokens em `:root`: para ajustar o tema,
mexa só nesse arquivo.

O par azul/laranja do gráfico foi validado para daltonismo (protanopia/deuteranopia) e contraste
sobre o fundo dos cartões.

## Estrutura

```
src/
  main.rs       inicialização, servidor, healthcheck, desligamento gracioso
  routes.rs     página, API pública (/api/state, /api/history, /api/entries), estáticos
  admin.rs      /admin com Basic Auth, exclusão e exportação CSV
  db.rs         SQLite (participantes, dezenas, sorteios)
  history.rs    histórico embutido, estatísticas e sincronização com a Caixa
  validate.rs   regras de nome, celular e dezenas
  timeutil.rs   datas no fuso de Recife (UTC−3, sem horário de verão)
  assets.rs     arquivos embutidos no binário e templates
static/         index.html, admin.html, app.js, admin.js, app.css, tema, fontes, Chart.js
data/           histórico oficial de sorteios (CSV)
```
