/**
 * Bolão Mega da Virada: espelho das participações numa planilha Google.
 *
 * O app (servidor em Rust) continua guardando tudo no SQLite e, a cada
 * participação registrada ou excluída, envia a lista COMPLETA para este
 * script, que reescreve a aba "Participações". Reenviar tudo (são poucas
 * dezenas de linhas) mantém a planilha sempre igual ao app, mesmo depois de
 * uma falha de rede: a próxima sincronização corrige o que faltou.
 *
 * A aba é reescrita pelo app: edições feitas à mão nela são substituídas na
 * próxima sincronização. Anotações da organização (pagamento etc.) devem
 * ficar em outra aba.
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
 * "Qualquer pessoa" só permite chamar o script; sem o token ele recusa tudo e
 * nunca devolve dados da planilha.
 */

const SHEET_ID = '';
const ABA = 'Participações';
const CABECALHO = [
  'id', 'nome', 'celular', 'cotas', 'valor', 'quantidade', 'dezenas',
  'dezena_1', 'dezena_2', 'dezena_3', 'dezena_4', 'dezena_5', 'dezena_6',
  'registrado_em',
];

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

/** Executar pelo editor se o token vazar: o app para de sincronizar até receber o novo. */
function trocarToken() {
  PropertiesService.getScriptProperties().deleteProperty('SYNC_TOKEN');
  configurar();
}

/** GET serve só para conferir a implantação no navegador; nunca devolve dados. */
function doGet() {
  return resposta_({ ok: true, servico: 'bolao-megasena' });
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

  if (pedido.action === 'ping') return resposta_({ ok: true });
  if (pedido.action !== 'replace_all') return resposta_({ ok: false, error: 'ação desconhecida' });

  const linhas = pedido.rows;
  const formatoOk =
    Array.isArray(linhas) &&
    linhas.every((l) => Array.isArray(l) && l.length === CABECALHO.length);
  if (!formatoOk) {
    return resposta_({ ok: false, error: `cada linha precisa de ${CABECALHO.length} colunas` });
  }

  const trava = LockService.getScriptLock();
  if (!trava.tryLock(30000)) return resposta_({ ok: false, error: 'planilha ocupada, tente de novo' });
  try {
    escrever_(linhas, String(pedido.generated_at || ''));
  } finally {
    trava.releaseLock();
  }
  return resposta_({ ok: true, rows: linhas.length });
}

/** Substitui as linhas de dados (a partir da 2) pelas recebidas. */
function escrever_(linhas, quando) {
  const aba = obterAba_();
  const largura = CABECALHO.length;

  const total = aba.getMaxRows();
  if (total > 1) aba.getRange(2, 1, total - 1, largura).clearContent();
  if (aba.getMaxRows() < linhas.length + 1) {
    aba.insertRowsAfter(aba.getMaxRows(), linhas.length + 1 - aba.getMaxRows());
  }

  if (linhas.length) {
    const faixa = aba.getRange(2, 1, linhas.length, largura);
    // Texto puro: mantém o zero de "05" e impede que datas e celulares sejam convertidos.
    faixa.setNumberFormat('@');
    faixa.setValues(linhas.map((l) => l.map(celula_)));
  }
  aba.getRange(1, 1).setNote(`Atualizado pelo app do bolão em ${quando}`);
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
