# Bolão da Mega da Virada

Página para reunir as dezenas do bolão da firma: nome, celular e até 6 dezenas por pessoa, com o
histograma das dezenas mais sorteadas nos últimos 20 anos e o das dezenas escolhidas no bolão.
Servidor em Rust (axum + SQLite); HTML, CSS e JS puros com Chart.js, tudo embutido num binário.

- Dezenas de 01 a 60, sem repetir no mesmo jogo; pessoas diferentes podem escolher as mesmas.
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

## Dados

As participações ficam em `$DATA_DIR/megasena.db` (no Swarm, volume `megasena-dados`). Em `/admin`
dá para ver quem escolheu cada dezena, excluir participações e **baixar a planilha (CSV)**.
Nomes e celulares não aparecem na página pública nem nos logs.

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

O tema visual (paleta do Manual de Marca 2021 da Prefeitura do Recife) fica todo em
[static/theme/recife.css](static/theme/recife.css).
