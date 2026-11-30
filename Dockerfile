# syntax=docker/dockerfile:1
#
# Imagem do Bolão da Mega da Virada: um binário Rust estático (musl), com
# páginas, fontes, Chart.js e o histórico de sorteios embutidos.
#
#   docker build -t apps-sevs.recife.pe.gov.br/megasena:2026.11.30 .

# ---- build ---------------------------------------------------------------------
FROM rust:1-alpine AS build
# musl-dev: o SQLite embutido (rusqlite "bundled") e o TLS são compilados em C
RUN apk add --no-cache musl-dev
WORKDIR /src

# Dependências numa camada própria: só recompilam quando Cargo.toml/Cargo.lock mudam.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs \
 && cargo build --release --locked \
 && rm -rf src

COPY src ./src
COPY static ./static
COPY data ./data
# touch: garante que o cargo recompile o crate depois do main.rs provisório
RUN touch src/main.rs && cargo build --release --locked

# ---- runtime -------------------------------------------------------------------
FROM alpine:3.22
RUN addgroup -S -g 10001 app \
 && adduser -S -D -H -u 10001 -G app app \
 && mkdir -p /data \
 && chown app:app /data
COPY --from=build /src/target/release/megasena /usr/local/bin/megasena

ENV PORT=8080 \
    DATA_DIR=/data
EXPOSE 8080
USER app
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["megasena", "healthcheck"]
ENTRYPOINT ["megasena"]
