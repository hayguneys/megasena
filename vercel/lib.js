// Shared code for the Vercel version: the functions in api/ and the build
// script both import it. It mirrors the Rust server (src/): same validation
// rules, messages and JSON shapes, so static/app.js and static/admin.js run
// unchanged. The Google Sheet (through apps-script/Code.gs) is the database.

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_NUMBER = 60;
export const MAX_PICKS = 6;
export const MAX_COTAS = 100;
export const COTA_CENTS = 5000; // R$ 50,00
const MAX_NAME_CHARS = 60;
const DEFAULT_DRAW = '2026-12-31T20:00:00-03:00';
const DEFAULT_DEADLINE = '2026-12-20T23:59:59-03:00';
const RECIFE_OFFSET_S = -3 * 3600; // no DST in Recife

/** Area codes (DDD) currently in use in Brazil. */
const DDDS = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38, 41, 42, 43,
  44, 45, 46, 47, 48, 49, 51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69, 71, 73, 74, 75, 77,
  79, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92, 93, 94, 95, 96, 97, 98, 99,
]);

// ------------------------------------------------------------------ config

const env = (name) => {
  const v = process.env[name];
  return v && v.trim() ? v.trim() : null;
};

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/;

function isoEnv(name, fallback) {
  const v = env(name);
  if (!v) return fallback;
  if (ISO_RE.test(v) && !Number.isNaN(Date.parse(v))) return v;
  console.warn(`${name} inválido (${JSON.stringify(v)}); usando ${fallback}`);
  return fallback;
}

/** Environment variables (set in Vercel > Settings > Environment Variables). */
export function config() {
  const deadlineAt = isoEnv('DEADLINE_AT', DEFAULT_DEADLINE);
  return {
    group: env('BOLAO_GROUP') || 'Bolão da equipe',
    drawAt: isoEnv('DRAW_AT', DEFAULT_DRAW),
    deadlineAt,
    deadlineTs: Math.floor(Date.parse(deadlineAt) / 1000),
    adminUser: env('ADMIN_USER') || 'admin',
    adminPassword: env('ADMIN_PASSWORD'),
    sheetsUrl: env('SHEETS_URL'),
    sheetsToken: env('SHEETS_TOKEN'),
  };
}

export const nowUnix = () => Math.floor(Date.now() / 1000);

// ------------------------------------------------------------ formatting

export const pad2 = (n) => String(n).padStart(2, '0');

function recife(ts) {
  return new Date((ts + RECIFE_OFFSET_S) * 1000);
}

/** "30/11/2026 14:32" in Recife time. */
export function formatBr(ts) {
  const d = recife(ts);
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** Today in Recife, "2026-11-30". */
export function todayIso(ts = nowUnix()) {
  const d = recife(ts);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** "81999998888" -> "(81) 99999-8888". */
export function formatPhone(d) {
  return /^\d{11}$/.test(d) ? `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}` : d;
}

/** Amount due for `cotas` shares: 3 -> "R$ 150,00", 100 -> "R$ 5.000,00". */
export function formatBrlCotas(cotas) {
  const cents = cotas * COTA_CENTS;
  const reais = String(Math.floor(cents / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `R$ ${reais},${pad2(cents % 100)}`;
}

export function htmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** JSON that can't close the surrounding <script> element. */
export function scriptSafeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

// ------------------------------------------------------------ validation

export class FieldError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

const isLetter = (c) => /\p{Alphabetic}/u.test(c);

/** Trims and collapses whitespace; must start with a letter (no spreadsheet formulas). */
export function normalizeName(raw) {
  const name = (typeof raw === 'string' ? raw : '').split(/\s+/u).filter(Boolean).join(' ');
  const chars = [...name];
  if (chars.filter(isLetter).length < 2) throw new FieldError('name', 'Informe seu nome (pelo menos 2 letras).');
  if (chars.length > MAX_NAME_CHARS) {
    throw new FieldError('name', `O nome pode ter no máximo ${MAX_NAME_CHARS} caracteres.`);
  }
  if (!isLetter(chars[0])) throw new FieldError('name', 'O nome precisa começar com uma letra.');
  const allowed = (c) => isLetter(c) || " '’-.".includes(c) || (c >= '\u0300' && c <= '\u036f');
  if (!chars.every(allowed)) {
    throw new FieldError('name', 'Use apenas letras, espaços, hífen, ponto ou apóstrofo no nome.');
  }
  return name;
}

/** Any formatting in, 11 digits out: DDD + 9 + 8 digits. */
export function normalizePhone(raw) {
  let d = (typeof raw === 'string' ? raw : '').replace(/[^0-9]/g, '');
  if (d.length === 13 && d.startsWith('55')) d = d.slice(2);
  if (d.length === 12 && d.startsWith('0')) d = d.slice(1);
  const invalid = () => new FieldError('phone', 'Informe um celular válido com DDD, por exemplo (81) 9 9999-9999.');
  if (d.length !== 11) throw invalid();
  const ddd = Number(d.slice(0, 2));
  if (!DDDS.has(ddd)) throw new FieldError('phone', `O DDD ${ddd} não existe. Confira o número.`);
  if (d[2] !== '9') {
    throw new FieldError('phone', 'Celulares começam com 9 depois do DDD, por exemplo (81) 9 9999-9999.');
  }
  return d;
}

/** Required; 0 to MAX_COTAS. */
export function normalizeCotas(raw) {
  if (raw === undefined || raw === null) throw new FieldError('cotas', 'Escolha quantas cotas você vai querer.');
  if (!Number.isInteger(raw) || raw < 0 || raw > MAX_COTAS) {
    throw new FieldError('cotas', `As cotas vão de 0 a ${MAX_COTAS}.`);
  }
  return raw;
}

/** 1 to 6 distinct numbers in 1..60, returned sorted. */
export function normalizeNumbers(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new FieldError('numbers', 'Escolha pelo menos uma dezena.');
  if (raw.length > MAX_PICKS) {
    throw new FieldError('numbers', `Cada pessoa pode escolher no máximo ${MAX_PICKS} dezenas.`);
  }
  const out = [];
  for (const n of raw) {
    if (!Number.isInteger(n) || n < 1 || n > MAX_NUMBER) throw new FieldError('numbers', 'As dezenas vão de 01 a 60.');
    if (out.includes(n)) throw new FieldError('numbers', `A dezena ${pad2(n)} aparece duas vezes.`);
    out.push(n);
  }
  return out.sort((a, b) => a - b);
}

// ------------------------------------------------------------- responses

export function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

/** `{"error": "...", "field": "name"|"phone"|"cotas"|"numbers"|null}` like the Rust server. */
export const apiError = (status, field, message) => json(status, { error: message, field: field ?? null });

// ----------------------------------------------------- Google Sheet (Apps Script)

export class SheetsError extends Error {}

/**
 * Calls the Apps Script web app. Google answers the POST with a 302 to the
 * result, which fetch follows as a GET (that is what the script expects).
 * Error messages never include the URL or the token.
 */
export async function callSheets(action, extra = {}) {
  const { sheetsUrl, sheetsToken } = config();
  if (!sheetsUrl || !sheetsToken) throw new SheetsError('SHEETS_URL e SHEETS_TOKEN não estão definidos');
  let r;
  try {
    r = await fetch(sheetsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: sheetsToken, action, ...extra }),
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    });
  } catch (e) {
    const why = e && e.name === 'TimeoutError' ? 'tempo esgotado' : (e && e.cause && e.cause.code) || 'falha de rede';
    throw new SheetsError(`sem resposta do Apps Script (${why})`);
  }
  if (!r.ok) throw new SheetsError(`Apps Script respondeu HTTP ${r.status}`);
  let data;
  try {
    data = JSON.parse(await r.text());
  } catch {
    throw new SheetsError('a resposta do Apps Script não é JSON: confira se a implantação é "App da Web" com acesso "Qualquer pessoa"');
  }
  if (!data || data.ok !== true) throw new SheetsError(`o script recusou: ${(data && data.error) || 'sem detalhe'}`);
  return data;
}

export function sheetsFailure(e, where) {
  console.error(`planilha (${where}): ${e instanceof SheetsError ? e.message : (e && e.stack) || e}`);
  return apiError(503, null, 'Não foi possível falar com a planilha agora. Tente de novo em instantes.');
}

/** Public state from a script reply: counts only, never names or phones. */
export function toState(d) {
  const raw = Array.isArray(d.contagens) ? d.contagens : [];
  const counts = Array.from({ length: MAX_NUMBER }, (_, i) => Math.max(0, Number(raw[i]) || 0));
  return { participants: Math.max(0, Number(d.participantes) || 0), counts };
}

// A warm function instance reuses this for a few seconds, so pages polling
// every 15 s don't each become a call to Google.
let cachedState = null;
const STATE_TTL_MS = 5000;

export async function getState() {
  if (cachedState && Date.now() - cachedState.at < STATE_TTL_MS) return cachedState.state;
  const state = toState(await callSheets('estado'));
  cachedState = { at: Date.now(), state };
  return state;
}

export function rememberState(state) {
  cachedState = state ? { at: Date.now(), state } : null;
}

/** Rows from the sheet in the shape the admin page uses. */
export async function listEntries() {
  const d = await callSheets('listar');
  return (Array.isArray(d.participacoes) ? d.participacoes : []).map((p) => {
    const cotas = Number.isInteger(p.cotas) ? p.cotas : 0;
    const phone = String(p.celular || '');
    return {
      id: p.id,
      name: String(p.nome || ''),
      phone,
      phoneDisplay: formatPhone(phone),
      numbers: Array.isArray(p.dezenas) ? p.dezenas : [],
      cotas,
      totalDisplay: formatBrlCotas(cotas),
      createdDisplay: String(p.registrado_em || ''),
    };
  });
}

// ------------------------------------------------------------ admin auth

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest();
const sameText = (a, b) => timingSafeEqual(sha256(a), sha256(b));

/** null when the request carries the right Basic credentials, else the response to send. */
export async function requireAdmin(request) {
  const { adminUser, adminPassword } = config();
  if (!adminPassword) {
    return new Response(
      'Área da organização desativada. Defina ADMIN_PASSWORD nas variáveis de ambiente da Vercel e faça um novo deploy.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } },
    );
  }
  const header = request.headers.get('authorization') || '';
  const space = header.indexOf(' ');
  if (space > 0 && header.slice(0, space).toLowerCase() === 'basic') {
    const text = Buffer.from(header.slice(space + 1).trim(), 'base64').toString('utf8');
    const colon = text.indexOf(':');
    if (colon >= 0) {
      // Non-short-circuiting `&`: compare both parts every time.
      const ok = sameText(text.slice(0, colon), adminUser) & sameText(text.slice(colon + 1), adminPassword);
      if (ok) return null;
    }
  }
  // Slows down password guessing without any bookkeeping.
  await new Promise((r) => setTimeout(r, 600));
  return new Response('Acesso restrito à organização do bolão.', {
    status: 401,
    headers: {
      'WWW-Authenticate': 'Basic realm="Bolao - organizacao", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

// ------------------------------------------------------------ pages & CSV

function readStatic(name) {
  const candidates = [new URL(`../static/${name}`, import.meta.url), path.join(process.cwd(), 'static', name)];
  for (const p of candidates) {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      /* try the next one */
    }
  }
  throw new Error(`static/${name} não encontrado`);
}

/** Cache-busting tag for asset URLs: changes on every deploy. */
function assetVersion() {
  const id = process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA || 'dev';
  return id.replace(/[^A-Za-z0-9]/g, '').slice(-12) || 'dev';
}

export function adminHtml() {
  const cfg = config();
  return readStatic('admin.html')
    .replaceAll('{{V}}', assetVersion())
    .replaceAll('{{ANO}}', cfg.drawAt.slice(0, 4))
    .replaceAll('{{GRUPO}}', htmlEscape(cfg.group));
}

/** Columns of the exported dataset; the same as the sheet's header. */
export const EXPORT_HEADER = [
  'id', 'nome', 'celular', 'cotas', 'valor', 'quantidade', 'dezenas',
  'dezena_1', 'dezena_2', 'dezena_3', 'dezena_4', 'dezena_5', 'dezena_6', 'registrado_em',
];

export function exportRow(e) {
  const nums = e.numbers.map(pad2);
  const cols = [
    e.id === null || e.id === undefined ? '' : String(e.id),
    e.name,
    e.phoneDisplay,
    String(e.cotas),
    e.totalDisplay,
    String(nums.length),
    nums.join(' '),
  ];
  for (let i = 0; i < MAX_PICKS; i += 1) cols.push(nums[i] || '');
  cols.push(e.createdDisplay);
  return cols;
}

function csvField(s) {
  // The sheet can be edited by hand, so never let a cell become a formula.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[;"\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** `;`-separated with a UTF-8 BOM so Excel in pt-BR opens it with a double click. */
export function buildCsv(entries) {
  let out = `\uFEFF${EXPORT_HEADER.join(';')}\r\n`;
  for (const e of entries) out += `${exportRow(e).map(csvField).join(';')}\r\n`;
  return out;
}
