// POST /api/entries: registers one participation (name, phone, cotas, numbers).
import {
  FieldError,
  apiError,
  callSheets,
  config,
  formatBr,
  formatBrlCotas,
  json,
  normalizeCotas,
  normalizeName,
  normalizeNumbers,
  normalizePhone,
  nowUnix,
  rememberState,
  sheetsFailure,
  toState,
} from '../vercel/lib.js';

export async function POST(request) {
  let input;
  try {
    const text = await request.text();
    if (text.length > 16 * 1024) throw new Error('corpo grande demais');
    input = JSON.parse(text);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('formato');
  } catch {
    return apiError(400, null, 'Não foi possível ler os dados enviados. Recarregue a página e tente de novo.');
  }

  // Honeypot: invisible to people, bots tend to fill it.
  if (typeof input.hp === 'string' && input.hp !== '') {
    console.warn('envio descartado pelo honeypot');
    return json(201, { ok: true });
  }

  const cfg = config();
  const now = nowUnix();
  if (now > cfg.deadlineTs) {
    return apiError(
      403,
      null,
      `As inscrições terminaram em ${formatBr(cfg.deadlineTs)}. Para qualquer ajuste, fale com a organização.`,
    );
  }

  let name, phone, cotas, numbers;
  try {
    name = normalizeName(input.name);
    phone = normalizePhone(input.phone);
    cotas = normalizeCotas(input.cotas);
    numbers = normalizeNumbers(input.numbers);
  } catch (e) {
    if (e instanceof FieldError) return apiError(422, e.field, e.message);
    throw e;
  }

  let d;
  try {
    d = await callSheets('registrar', {
      participacao: { nome: name, celular: phone, cotas, dezenas: numbers, registrado_em: formatBr(now) },
    });
  } catch (e) {
    return sheetsFailure(e, 'registrar');
  }
  const state = toState(d);
  rememberState(state);

  if (!d.criado) {
    return json(409, {
      error: 'Este celular já registrou dezenas no bolão. Para mudar algo, fale com a organização.',
      field: 'phone',
      state,
    });
  }
  // No names or phones in the logs (LGPD): id and counts are enough.
  console.log(`participação #${d.id} registrada (${numbers.length} dezena(s), ${cotas} cota(s))`);
  return json(201, { ok: true, entry: { name, numbers, cotas, total: formatBrlCotas(cotas) }, state });
}
