/**
 * Bolão Mega da Virada: a planilha Google como banco de dados.
 *
 * Na versão da Vercel, a aba "Participações" É o banco: o app chama este
 * script para registrar, listar, contar e excluir participações. Uma linha
 * por pessoa, nas mesmas 14 colunas do CSV da área da organização, então dá
 * para ler a aba direto (e colar nela um CSV exportado do app antigo).
 *
 * Pode corrigir à mão um nome ou uma dezena na aba: o app lê o que estiver
 * lá. Não mude o cabeçalho nem a coluna "id". Para anotações (pagamento
 * etc.), use outra aba ou colunas depois da última (O em diante).
 *
 * Como instalar:
 *   1. Cole este arquivo no editor do Apps Script e preencha SHEET_ID abaixo
 *      (o trecho entre /d/ e /edit no endereço da planilha). Se o script foi
 *      criado pela própria planilha (Extensões > Apps Script), pode deixar vazio.
 *   2. Selecione a função "configurar" e clique em Executar. Autorize o acesso.
 *      O registro de execução mostra o TOKEN: guarde-o (é a senha do app).
 *   3. Implantar > Nova implantação > tipo "App da Web":
 *        Executar como: Eu  ·  Quem pode acessar: Qualquer pessoa
 *      Copie o URL que termina em /exec.
 *   4. No app, defina SHEETS_URL (o URL /exec) e SHEETS_TOKEN (o token).
 *
 * Ao trocar o código depois: Implantar > Gerenciar implantações > lápis >
 * Versão: "Nova versão" > Implantar. O URL /exec continua o mesmo.
 *
 * "Qualquer pessoa" só permite chamar o script; sem o token ele recusa tudo.
 */

const SHEET_ID = '';
const ABA = 'Participações';
const CABECALHO = [
  'id', 'nome', 'celular', 'cotas', 'valor', 'quantidade', 'dezenas',
  'dezena_1', 'dezena_2', 'dezena_3', 'dezena_4', 'dezena_5', 'dezena_6',
  'registrado_em',
];
const MAX_DEZENA = 60;
const MAX_DEZENAS = 6;
const MAX_COTAS = 100;
const COTA_CENTAVOS = 5000;

/**
 * 'banco': a aba é o banco do app na Vercel (padrão).
 * 'espelho': a aba é só uma cópia do app em Rust (Swarm), que a reescreve
 * inteira a cada mudança. Nunca use os dois apps na mesma aba: o espelho
 * apagaria o que a Vercel registrou.
 */
const MODO = 'banco';

/** Executar uma vez pelo editor: cria a aba e o token do app. */
function configurar() {
  const props = PropertiesService.getScriptProperties();
  let token = props.getProperty('SYNC_TOKEN');
  if (!token) {
    token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    props.setProperty('SYNC_TOKEN', token);
  }
  obterAba_();
  Logger.log('Aba "%s" pronta. SHEETS_TOKEN do app: %s', ABA, token);
}

/** Executar pelo editor se o token vazar: o app para de funcionar até receber o novo. */
function trocarToken() {
  PropertiesService.getScriptProperties().deleteProperty('SYNC_TOKEN');
  configurar();
}

/** GET serve só para conferir a implantação no navegador; nunca devolve dados. */
function doGet() {
  return resposta_({ ok: true, servico: 'bolao-megasena', modo: MODO, colunas: CABECALHO.length });
}

function doPost(e) {
  let pedido;
  try {
    pedido = JSON.parse((e && e.postData && e.postData.contents) || '');
  } catch (err) {
    return resposta_({ ok: false, error: 'corpo não é JSON' });
  }

  const token = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN');
  if (!token) return resposta_({ ok: false, error: 'rode a função configurar no editor' });
  if (!iguais_(String(pedido.token || ''), token)) {
    return resposta_({ ok: false, error: 'token inválido' });
  }

  // Qualquer erro vira JSON (sem isso o Google devolve uma página HTML).
  try {
    switch (pedido.action) {
      case 'ping':
        return resposta_({ ok: true });
      case 'estado':
        return resposta_(Object.assign({ ok: true }, estado_(lerParticipacoes_(obterAba_()))));
      case 'listar':
        return resposta_({ ok: true, participacoes: lerParticipacoes_(obterAba_()).map(publica_) });
      case 'registrar':
        return resposta_(comTrava_(() => registrar_(pedido.participacao)));
      case 'excluir':
        return resposta_(comTrava_(() => excluir_(Number(pedido.id))));
      case 'replace_all':
        if (MODO !== 'espelho') {
          return resposta_({ ok: false, error: 'esta aba é o banco do app na Vercel; o espelho está desligado (MODO)' });
        }
        return resposta_(comTrava_(() => espelhar_(pedido)));
      default:
        return resposta_({ ok: false, error: 'ação desconhecida' });
    }
  } catch (err) {
    return resposta_({ ok: false, error: String((err && err.message) || err) });
  }
}

// ---------------------------------------------------------------- banco

/** Linhas da aba como participações; linhas totalmente vazias são ignoradas. */
function lerParticipacoes_(aba) {
  const n = aba.getLastRow() - 1;
  if (n < 1) return [];
  const valores = aba.getRange(2, 1, n, CABECALHO.length).getDisplayValues();
  const lista = [];
  valores.forEach((l, i) => {
    const nome = String(l[1]).trim();
    let celular = String(l[2]).replace(/\D/g, '');
    if (celular.length === 13 && celular.indexOf('55') === 0) celular = celular.slice(2);
    let dezenas = l.slice(7, 13).map(lerDezena_).filter((d) => d !== null);
    if (!dezenas.length) dezenas = String(l[6]).split(/\D+/).map(lerDezena_).filter((d) => d !== null);
    dezenas = dezenas.filter((d, k) => dezenas.indexOf(d) === k).sort((a, b) => a - b);
    if (!nome && !celular && !dezenas.length) return;
    const id = parseInt(l[0], 10);
    const cotas = parseInt(l[3], 10);
    lista.push({
      id: isFinite(id) ? id : null,
      nome: nome,
      celular: celular,
      cotas: isFinite(cotas) && cotas >= 0 ? cotas : 0,
      dezenas: dezenas,
      registrado_em: String(l[13]).trim(),
      linha: i + 2,
    });
  });
  return lista;
}

function lerDezena_(v) {
  const n = parseInt(String(v).trim(), 10);
  return isFinite(n) && n >= 1 && n <= MAX_DEZENA ? n : null;
}

/** O que a página pública pode ver: só contagens, nunca nomes ou celulares. */
function estado_(lista) {
  const contagens = [];
  for (let i = 0; i < MAX_DEZENA; i += 1) contagens.push(0);
  lista.forEach((p) => p.dezenas.forEach((d) => { contagens[d - 1] += 1; }));
  return { participantes: lista.length, contagens: contagens };
}

function publica_(p) {
  return { id: p.id, nome: p.nome, celular: p.celular, cotas: p.cotas, dezenas: p.dezenas, registrado_em: p.registrado_em };
}

/** Acrescenta uma linha. Um celular só entra uma vez (conferido sob trava). */
function registrar_(p) {
  const erro = validar_(p);
  if (erro) return { ok: false, error: erro };

  const aba = obterAba_();
  const lista = lerParticipacoes_(aba);
  if (lista.some((x) => x.celular === p.celular)) {
    return Object.assign({ ok: true, criado: false }, estado_(lista));
  }

  // O id nunca é reaproveitado, nem depois de uma exclusão.
  const props = PropertiesService.getScriptProperties();
  let id = Number(props.getProperty('ULTIMO_ID')) || 0;
  lista.forEach((x) => { if (x.id > id) id = x.id; });
  id += 1;

  const dezenas = p.dezenas.slice().sort((a, b) => a - b);
  const texto = dezenas.map((d) => (d < 10 ? '0' : '') + d);
  const linha = [
    String(id), p.nome, formatarCelular_(p.celular), String(p.cotas), formatarValor_(p.cotas),
    String(texto.length), texto.join(' '),
  ];
  for (let k = 0; k < MAX_DEZENAS; k += 1) linha.push(texto[k] || '');
  linha.push(String(p.registrado_em || ''));

  const r = Math.max(aba.getLastRow(), 1) + 1;
  if (aba.getMaxRows() < r) aba.insertRowsAfter(aba.getMaxRows(), r - aba.getMaxRows());
  const faixa = aba.getRange(r, 1, 1, CABECALHO.length);
  // Texto puro: mantém o zero de "05" e impede que datas e celulares sejam convertidos.
  faixa.setNumberFormat('@');
  faixa.setValues([linha.map(celula_)]);
  props.setProperty('ULTIMO_ID', String(id));

  lista.push({ id: id, nome: p.nome, celular: p.celular, cotas: p.cotas, dezenas: dezenas, registrado_em: p.registrado_em, linha: r });
  return Object.assign({ ok: true, criado: true, id: id }, estado_(lista));
}

/** O app já valida tudo; isto só impede lixo caso o token vaze. */
function validar_(p) {
  if (!p || typeof p !== 'object') return 'participação ausente';
  if (typeof p.nome !== 'string' || !p.nome.trim() || p.nome.length > 80) return 'nome inválido';
  if (!/^\p{L}/u.test(p.nome)) return 'nome precisa começar com letra';
  if (typeof p.celular !== 'string' || !/^\d{11}$/.test(p.celular)) return 'celular inválido';
  if (!Number.isInteger(p.cotas) || p.cotas < 0 || p.cotas > MAX_COTAS) return 'cotas inválidas';
  const d = p.dezenas;
  if (!Array.isArray(d) || !d.length || d.length > MAX_DEZENAS) return 'dezenas inválidas';
  if (!d.every((x) => Number.isInteger(x) && x >= 1 && x <= MAX_DEZENA)) return 'dezenas inválidas';
  if (d.some((x, k) => d.indexOf(x) !== k)) return 'dezena repetida';
  return '';
}

function excluir_(id) {
  if (!isFinite(id)) return { ok: false, error: 'id inválido' };
  const aba = obterAba_();
  const alvo = lerParticipacoes_(aba).find((x) => x.id === id);
  if (!alvo) return { ok: true, excluido: false };
  // A planilha não deixa apagar a última linha abaixo do cabeçalho congelado.
  if (aba.getMaxRows() > 2) aba.deleteRow(alvo.linha);
  else aba.getRange(alvo.linha, 1, 1, CABECALHO.length).clearContent();
  return { ok: true, excluido: true };
}

/** MODO 'espelho': substitui todas as linhas pelas recebidas do app em Rust. */
function espelhar_(pedido) {
  const linhas = pedido.rows;
  const formatoOk =
    Array.isArray(linhas) && linhas.every((l) => Array.isArray(l) && l.length === CABECALHO.length);
  if (!formatoOk) return { ok: false, error: `cada linha precisa de ${CABECALHO.length} colunas` };

  const aba = obterAba_();
  const largura = CABECALHO.length;
  const total = aba.getMaxRows();
  if (total > 1) aba.getRange(2, 1, total - 1, largura).clearContent();
  if (aba.getMaxRows() < linhas.length + 1) {
    aba.insertRowsAfter(aba.getMaxRows(), linhas.length + 1 - aba.getMaxRows());
  }
  if (linhas.length) {
    const faixa = aba.getRange(2, 1, linhas.length, largura);
    faixa.setNumberFormat('@');
    faixa.setValues(linhas.map((l) => l.map(celula_)));
  }
  aba.getRange(1, 1).setNote(`Atualizado pelo app do bolão em ${String(pedido.generated_at || '')}`);
  return { ok: true, rows: linhas.length };
}

// ------------------------------------------------------------- utilidades

function comTrava_(fn) {
  const trava = LockService.getScriptLock();
  if (!trava.tryLock(20000)) return { ok: false, error: 'planilha ocupada, tente de novo' };
  try {
    return fn();
  } finally {
    trava.releaseLock();
  }
}

/** Abre a planilha e garante a aba com cabeçalho. */
function obterAba_() {
  const planilha = SHEET_ID
    ? SpreadsheetApp.openById(SHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  if (!planilha) throw new Error('Preencha SHEET_ID no topo do script.');

  const aba = planilha.getSheetByName(ABA) || planilha.insertSheet(ABA);
  const cab = aba.getRange(1, 1, 1, CABECALHO.length);
  if (cab.getValues()[0].join('|') !== CABECALHO.join('|')) {
    cab.setValues([CABECALHO]).setFontWeight('bold').setBackground('#209869').setFontColor('#ffffff');
    aba.setFrozenRows(1);
  }
  return aba;
}

/** "81999998888" -> "(81) 99999-8888" */
function formatarCelular_(d) {
  return `(${d.slice(0, 2)}) ${d.slice(2, 7)}-${d.slice(7)}`;
}

/** 3 -> "R$ 150,00"; 100 -> "R$ 5.000,00" */
function formatarValor_(cotas) {
  const centavos = cotas * COTA_CENTAVOS;
  const reais = String(Math.floor(centavos / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const resto = centavos % 100;
  return `R$ ${reais},${resto < 10 ? '0' : ''}${resto}`;
}

/** Valor como texto; um "=" ou "+" inicial viraria fórmula, então ganha apóstrofo. */
function celula_(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

/** Comparação em tempo constante para não vazar o token pela duração da resposta. */
function iguais_(a, b) {
  if (a.length !== b.length) return false;
  let dif = 0;
  for (let i = 0; i < a.length; i += 1) dif |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return dif === 0;
}

function resposta_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
