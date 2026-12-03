// Vercel build: turns static/ into public/ (what Vercel serves).
//
//   public/index.html   the page, with config + 20-year draw statistics
//                       embedded; the live counts come from /api/state
//   public/static/...   CSS, JS, fonts, icon (cached forever, ?v= busts it)
//   public/404.html
//
// Draw history: data/megasena_historico.csv, plus any newer contest Caixa's
// public API returns during the build (best effort: if Caixa is slow or
// blocks the build server, the CSV alone is used). Every redeploy refreshes it.
//
// Run locally with `node vercel/build.mjs`; no npm packages needed.

import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COTA_CENTS,
  MAX_COTAS,
  MAX_NUMBER,
  MAX_PICKS,
  config,
  htmlEscape,
  scriptSafeJson,
  todayIso,
} from './lib.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'static');
const OUT = path.join(ROOT, 'public');
const HISTORY_YEARS = 20;
const CAIXA_URL = 'https://servicebus2.caixa.gov.br/portaldeloterias/api/megasena/';
const TEMPLATES = new Set(['index.html', 'admin.html']);

// ----------------------------------------------------------------- history

function parseCsv(text) {
  const draws = [];
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(',');
    const contest = Number(cols[0]);
    const date = (cols[1] || '').trim();
    const numbers = cols.slice(2, 8).map(Number).sort((a, b) => a - b);
    if (Number.isInteger(contest) && date.length === 10 && validNumbers(numbers)) {
      draws.push({ contest, date, numbers });
    }
  }
  return draws;
}

function validNumbers(n) {
  return (
    n.length === 6 &&
    n.every((x) => Number.isInteger(x) && x >= 1 && x <= MAX_NUMBER) &&
    n.every((x, i) => i === 0 || n[i - 1] < x)
  );
}

async function caixa(contest) {
  const r = await fetch(contest ? `${CAIXA_URL}${contest}` : CAIXA_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  const [d, m, y] = String(j.dataApuracao || '').split('/');
  const numbers = (j.listaDezenas || []).map((s) => Number(s)).sort((a, b) => a - b);
  if (!Number.isInteger(j.numero) || !y || !validNumbers(numbers)) throw new Error('resposta inesperada');
  return { contest: j.numero, date: `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`, numbers };
}

/** Appends contests newer than the CSV; stops at the first failure (a contiguous run only). */
async function withCaixaUpdates(draws) {
  if (/^(0|false|no|nao|não|off)$/i.test(process.env.CAIXA_SYNC || '')) return draws;
  const known = draws.length ? draws[draws.length - 1].contest : 0;
  const started = Date.now();
  try {
    const latest = await caixa(null);
    const fresh = [];
    for (let n = known + 1; n <= latest.contest && Date.now() - started < 40000; n += 1) {
      fresh.push(n === latest.contest ? latest : await caixa(n));
    }
    if (fresh.length) console.log(`Caixa: ${fresh.length} concurso(s) novo(s) até o ${fresh[fresh.length - 1].contest}`);
    else console.log(`Caixa: nenhum concurso novo (último ${known})`);
    return draws.concat(fresh);
  } catch (e) {
    console.warn(`Caixa indisponível no build (${e.message}); usando só o histórico do repositório`);
    return draws;
  }
}

/** First day of an N-year window ending today in Recife, e.g. 20 -> "2006-12-03". */
function windowStart(years) {
  const [y, m, d] = todayIso().split('-').map(Number);
  const year = y - years;
  const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate(); // 29 Feb doesn't exist every year
  return `${year}-${String(m).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`;
}

/** Same shape as the Rust server's history::Stats (camelCase). */
function stats(all, years) {
  const since = windowStart(years);
  const draws = all.filter((d) => d.date >= since).sort((a, b) => a.contest - b.contest);
  const frequencies = new Array(MAX_NUMBER).fill(0);
  for (const d of draws) for (const n of d.numbers) frequencies[n - 1] += 1;
  const first = draws[0];
  const last = draws[draws.length - 1];
  return {
    years,
    since,
    draws: draws.length,
    firstContest: first ? first.contest : null,
    firstDate: first ? first.date : null,
    lastContest: last ? last.contest : null,
    lastDate: last ? last.date : null,
    frequencies,
    mean: (draws.length * 6) / MAX_NUMBER,
  };
}

// ------------------------------------------------------------------- files

function walk(dir) {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const p = path.join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
}

async function main() {
  const cfg = config();

  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(path.join(OUT, 'static'), { recursive: true });

  const hash = createHash('sha256');
  for (const file of walk(STATIC)) {
    const rel = path.relative(STATIC, file);
    hash.update(rel).update(readFileSync(file));
    if (TEMPLATES.has(rel)) continue;
    mkdirSync(path.dirname(path.join(OUT, 'static', rel)), { recursive: true });
    cpSync(file, path.join(OUT, 'static', rel));
  }
  const version = hash.digest('hex').slice(0, 12);

  const draws = await withCaixaUpdates(parseCsv(readFileSync(path.join(ROOT, 'data', 'megasena_historico.csv'), 'utf8')));
  const history = stats(draws, HISTORY_YEARS);

  const initial = {
    config: {
      group: cfg.group,
      drawAt: cfg.drawAt,
      deadlineAt: cfg.deadlineAt,
      maxPicks: MAX_PICKS,
      maxNumber: MAX_NUMBER,
      maxCotas: MAX_COTAS,
      cotaCents: COTA_CENTS,
    },
    // Filled by the page's first call to /api/state.
    state: { participants: 0, counts: new Array(MAX_NUMBER).fill(0), pending: true },
    history,
  };

  const html = readFileSync(path.join(STATIC, 'index.html'), 'utf8')
    .replaceAll('aria-valuenow="{{COBERTAS}}"', 'aria-valuenow="0"')
    .replaceAll('{{V}}', version)
    .replaceAll('{{ANO}}', cfg.drawAt.slice(0, 4))
    .replaceAll('{{GRUPO}}', htmlEscape(cfg.group))
    .replaceAll('{{PARTICIPANTES}}', '—')
    .replaceAll('{{COBERTAS}}', '—')
    .replaceAll('{{ESTADO}}', scriptSafeJson(initial));
  if (html.includes('{{')) throw new Error('index.html ainda tem marcadores {{...}} sem valor');
  writeFileSync(path.join(OUT, 'index.html'), html);

  writeFileSync(
    path.join(OUT, '404.html'),
    '<!doctype html><meta charset="utf-8"><title>Página não encontrada</title><p>Página não encontrada. <a href="/">Voltar para o bolão</a></p>\n',
  );

  console.log(
    `build ok: versão ${version}, ${history.draws} concursos em ${history.years} anos ` +
      `(${history.firstContest} a ${history.lastContest}), prazo ${cfg.deadlineAt}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
