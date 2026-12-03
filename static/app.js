/* Bolão Mega da Virada: public page. Plain JS, no build step; Chart.js is
   the only dependency. All URLs are relative so the app works behind a path
   prefix (e.g. /megasena/). */
(() => {
  'use strict';

  // ---------------------------------------------------------------- helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const pad = (n) => String(n).padStart(2, '0');
  const nf = new Intl.NumberFormat('pt-BR');
  const pf = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const joinPt = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} e ${xs[xs.length - 1]}`);
  const brDate = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
  const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const FONT_SANS = '"Plus Jakarta Sans", system-ui, sans-serif';
  const FONT_MONO = '"JetBrains Mono", ui-monospace, monospace';

  const initial = JSON.parse($('#estado-inicial').textContent);
  const cfg = initial.config;
  const MAX_PICKS = cfg.maxPicks;
  const MAX_N = cfg.maxNumber;
  const history = initial.history;
  // How many people chose each number (index 0 = 01). Numbers may repeat
  // between people, so this is information only and never blocks a choice.
  let counts = initial.state.counts;
  let participants = initial.state.participants;
  // The static (Vercel) page ships without live counts: they arrive with the
  // first /api/state call. Until then the readouts show "—", not a fake 0.
  let stateLoaded = !initial.state.pending;
  // After a successful registration the confirmation stays up this long,
  // then the form comes back empty for the next registration.
  const RETURN_AFTER_S = 60;

  // --------------------------------------------------------------- elements
  const form = $('#form-aposta');
  const nameInput = $('#nome');
  const nameMsg = $('#nome-msg');
  const phoneInput = $('#celular');
  const phoneMsg = $('#celular-msg');
  const otp = $('#otp');
  const boxes = $$('.otp-box', otp);
  const otpMsg = $('#otp-msg');
  const otpCount = $('#otp-count');
  const volante = $('#volante');
  const formMsg = $('#form-msg');
  const submitBtn = $('#btn-enviar');
  const submitText = $('#btn-enviar-texto');
  const success = $('#sucesso');
  const cotasSel = $('#cotas');
  const cotasMsg = $('#cotas-msg');
  const cotasConta = $('#cotas-conta');

  function setMsg(el, text, kind) {
    el.textContent = text || '';
    el.classList.remove('ui-msg--error', 'ui-msg--ok', 'ui-msg--info');
    if (text && kind) el.classList.add(`ui-msg--${kind}`);
  }

  function fieldError(input, msgEl, text) {
    setMsg(msgEl, text, 'error');
    input.setAttribute('aria-invalid', text ? 'true' : 'false');
  }

  // ------------------------------------------------------- shares (cotas)
  const COTA_CENTS = cfg.cotaCents || 5000;
  const brl = (cents) =>
    (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/u, ' ');

  for (let n = 0; n <= (cfg.maxCotas ?? 100); n += 1) {
    const o = document.createElement('option');
    o.value = String(n);
    o.textContent = String(n);
    cotasSel.appendChild(o);
  }
  $('#cotas-preco').textContent = brl(COTA_CENTS);

  function selectedCotas() {
    return cotasSel.value === '' ? null : Number(cotasSel.value);
  }

  function renderCotas() {
    const n = selectedCotas();
    cotasSel.classList.toggle('is-filled', n !== null);
    cotasConta.textContent = n === null ? '' : `= ${brl(n * COTA_CENTS)}`;
  }

  function validateCotas() {
    const n = selectedCotas();
    fieldError(cotasSel, cotasMsg, n === null ? 'Escolha quantas cotas você vai querer.' : '');
    return n;
  }

  cotasSel.addEventListener('change', () => {
    renderCotas();
    validateCotas();
  });

  // ------------------------------------------------------- Pix key copy
  // The Clipboard API needs https (or localhost); older and in-app browsers
  // fall back to a hidden textarea + execCommand, which also works on iOS.
  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      /* fall through */
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (_) {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  const pixBtn = $('#pix-chave');
  const pixAcao = $('#pix-acao');
  const pixStatus = $('#pix-status');
  let pixTimer = null;
  pixBtn.addEventListener('click', async () => {
    const ok = await copyText(pixBtn.dataset.chave);
    clearTimeout(pixTimer);
    pixBtn.classList.toggle('is-copied', ok);
    pixAcao.textContent = ok ? 'Copiada!' : 'Copie à mão';
    pixStatus.textContent = ok ? 'Chave Pix copiada.' : 'Não foi possível copiar: selecione a chave e copie.';
    if (!ok) {
      // leave the key selected so a long-press / Ctrl+C finishes the job
      const range = document.createRange();
      range.selectNodeContents(pixBtn.querySelector('.pix-chave__texto'));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    pixTimer = setTimeout(() => {
      pixBtn.classList.remove('is-copied');
      pixAcao.textContent = 'Copiar';
      pixStatus.textContent = '';
    }, 2500);
  });

  // ------------------------------------------------- OTP-style number boxes
  // A box holds '', one digit (still typing) or two digits.
  function boxInfo(box) {
    const v = box.value;
    if (v === '') return { status: 'empty' };
    if (v.length === 1) return { status: 'partial' };
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > MAX_N) return { status: 'range', n };
    return { status: 'ok', n };
  }

  // Per-box status; a number may appear only once within the same entry.
  function evaluate() {
    const infos = boxes.map(boxInfo);
    const count = new Map();
    infos.forEach((i) => i.status === 'ok' && count.set(i.n, (count.get(i.n) || 0) + 1));
    infos.forEach((i) => {
      if (i.status === 'ok' && count.get(i.n) > 1) i.status = 'dup';
    });
    return infos;
  }

  const isError = (s) => s === 'range' || s === 'dup';

  // Repaints boxes, message, volante, counter and chart highlight.
  function render() {
    const infos = evaluate();
    boxes.forEach((box, k) => {
      const s = infos[k].status;
      box.classList.toggle('is-filled', s === 'ok');
      box.classList.toggle('is-invalid', isError(s));
      box.setAttribute('aria-invalid', String(isError(s)));
    });

    const dupNs = [...new Set(infos.filter((i) => i.status === 'dup').map((i) => pad(i.n)))];
    let msg = '';
    if (dupNs.length) msg = `A dezena ${joinPt(dupNs)} está repetida: cada casa precisa de uma dezena diferente.`;
    else if (infos.some((i) => i.status === 'range')) msg = 'As dezenas vão de 01 a 60.';
    setMsg(otpMsg, msg, msg ? 'error' : '');

    const picks = infos.filter((i) => i.status === 'ok').map((i) => i.n);
    otpCount.textContent = `${picks.length} de ${MAX_PICKS}`;
    otpCount.classList.toggle('is-full', picks.length === MAX_PICKS);
    updateSubmitLabel(picks.length);
    renderVolante(picks);
    setChartPicks(picks);
    return { infos, picks };
  }

  let submitting = false;
  function updateSubmitLabel(count) {
    if (submitting) return;
    submitText.textContent =
      count === 0 ? 'Registrar minhas dezenas' : count === 1 ? 'Registrar 1 dezena' : `Registrar ${count} dezenas`;
  }

  function focusBox(k) {
    const box = boxes[Math.max(0, Math.min(boxes.length - 1, k))];
    box.focus();
    box.select();
  }

  // After a complete number: jump to the next empty box to the right.
  function advanceFrom(k) {
    const next = boxes.findIndex((b, j) => j > k && b.value === '');
    if (next >= 0) focusBox(next);
  }

  // "5" + leaving the box means 05. A lone "0" becomes "00" so the error shows.
  function padSingle(box) {
    if (box.value.length === 1) box.value = `0${box.value}`;
  }

  // "05 12 33", "5,12,33" or "051233" → [5, 12, 33]
  function extractNumbers(text) {
    const out = [];
    for (const token of String(text).match(/\d+/g) || []) {
      if (token.length <= 2) out.push(Number(token));
      else for (let k = 0; k + 1 < token.length; k += 2) out.push(Number(token.slice(k, k + 2)));
    }
    return out;
  }

  function distribute(text, start) {
    let k = start;
    for (const n of extractNumbers(text)) {
      if (k >= boxes.length) break;
      boxes[k].value = pad(n);
      k += 1;
    }
    render();
    focusBox(k < boxes.length ? k : boxes.length - 1);
  }

  const caretAtStart = (box) => box.selectionStart === 0 && box.selectionEnd === 0;
  const caretAtEnd = (box) => box.selectionStart === box.value.length;

  function onBoxInput(box, k) {
    const digits = box.value.replace(/\D/g, '');
    if (digits.length > 2) {
      // autofill or a keyboard that dumped several digits at once: treat like a paste
      box.value = '';
      distribute(digits, k);
      return;
    }
    box.value = digits;
    // 7, 8, 9 can't start a two-digit number ≤ 60, so they mean 07, 08, 09
    if (digits.length === 1 && Number(digits) > Math.floor(MAX_N / 10)) box.value = `0${digits}`;
    render();
    if (box.value.length === 2 && boxInfo(box).status === 'ok') advanceFrom(k);
  }

  boxes.forEach((box, k) => {
    // Select synchronously; a deferred select can land after the next keystrokes.
    box.addEventListener('focus', () => box.select());
    // A click would otherwise collapse that selection into a caret.
    box.addEventListener('mouseup', (e) => e.preventDefault());

    // Typing over a complete number starts a new one, as in authenticator apps,
    // even when the selection was lost (some mobile browsers drop it).
    box.addEventListener('beforeinput', (e) => {
      if (e.inputType !== 'insertText' || !e.data) return;
      if (box.value.length >= 2 && box.selectionStart === box.selectionEnd) {
        e.preventDefault();
        box.value = e.data;
        onBoxInput(box, k);
      }
    });

    box.addEventListener('input', () => onBoxInput(box, k));

    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && box.value === '' && k > 0) {
        e.preventDefault();
        boxes[k - 1].value = '';
        render();
        focusBox(k - 1);
      } else if (e.key === 'ArrowLeft' && k > 0 && (caretAtStart(box) || box.selectionEnd - box.selectionStart === box.value.length)) {
        e.preventDefault();
        focusBox(k - 1);
      } else if (e.key === 'ArrowRight' && k < boxes.length - 1 && caretAtEnd(box)) {
        e.preventDefault();
        focusBox(k + 1);
      } else if ([' ', ',', '.', ';', '-', '/'].includes(e.key)) {
        // separator typed after a single digit confirms it: "5 " → 05
        e.preventDefault();
        padSingle(box);
        render();
        if (box.value.length === 2) advanceFrom(k);
      }
    });

    box.addEventListener('blur', () => {
      padSingle(box);
      render();
    });

    box.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData).getData('text');
      if (!text) return;
      e.preventDefault();
      distribute(text, k);
    });
  });

  // ------------------------------------------------------------------ volante
  function buildVolante() {
    const frag = document.createDocumentFragment();
    for (let n = 1; n <= MAX_N; n += 1) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vol-cell';
      b.dataset.n = String(n);
      b.textContent = pad(n);
      b.tabIndex = n === 1 ? 0 : -1; // roving tabindex: arrows move inside
      frag.appendChild(b);
    }
    volante.appendChild(frag);

    volante.addEventListener('click', (e) => {
      const b = e.target.closest('.vol-cell');
      if (b) toggleNumber(Number(b.dataset.n));
    });

    volante.addEventListener('keydown', (e) => {
      const b = e.target.closest('.vol-cell');
      if (!b) return;
      const i = Number(b.dataset.n) - 1;
      const row = Math.floor(i / 10) * 10;
      const moves = { ArrowRight: i + 1, ArrowLeft: i - 1, ArrowDown: i + 10, ArrowUp: i - 10, Home: row, End: row + 9 };
      if (!(e.key in moves)) return;
      const j = moves[e.key];
      if (j < 0 || j >= MAX_N) return;
      e.preventDefault();
      volante.children[i].tabIndex = -1;
      volante.children[j].tabIndex = 0;
      volante.children[j].focus();
    });
  }

  function renderVolante(picks) {
    const mine = new Set(picks);
    for (const b of volante.children) {
      const n = Number(b.dataset.n);
      const isMine = mine.has(n);
      b.classList.toggle('is-mine', isMine);
      b.setAttribute('aria-pressed', String(isMine));
      b.title = isMine ? 'Sua dezena: toque para tirar' : 'Toque para escolher';
    }
  }

  function shake() {
    if (reduceMotion) return;
    otp.classList.remove('is-shaking');
    void otp.offsetWidth; // restart the animation
    otp.classList.add('is-shaking');
  }

  function toggleNumber(n) {
    const existing = boxes.findIndex((b) => b.value.length === 2 && Number(b.value) === n);
    if (existing >= 0) {
      boxes[existing].value = '';
      render();
      return;
    }
    let target = boxes.findIndex((b) => b.value === '');
    if (target < 0) target = evaluate().findIndex((i) => i.status !== 'ok');
    if (target < 0) {
      setMsg(otpMsg, `Você já escolheu ${MAX_PICKS} dezenas. Toque numa delas no volante para liberar a casa.`, 'info');
      shake();
      return;
    }
    boxes[target].value = pad(n);
    render();
  }

  // Fisher–Yates with crypto randomness for the "Surpresinha" button.
  function shuffle(list) {
    const a = list.slice();
    const rnd = new Uint32Array(1);
    for (let i = a.length - 1; i > 0; i -= 1) {
      crypto.getRandomValues(rnd);
      const j = rnd[0] % (i + 1);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function surpresinha() {
    const infos = evaluate();
    const mine = new Set(infos.filter((i) => i.status === 'ok').map((i) => i.n));
    const targets = boxes.map((_, k) => k).filter((k) => infos[k].status !== 'ok');
    if (!targets.length) {
      setMsg(otpMsg, `Suas ${MAX_PICKS} casas já estão preenchidas. Use "Limpar" para sortear de novo.`, 'info');
      return;
    }
    const pool = shuffle(Array.from({ length: MAX_N }, (_, i) => i + 1).filter((n) => !mine.has(n)));
    targets.forEach((k, idx) => {
      boxes[k].value = pad(pool[idx]);
    });
    render();
  }

  $('#btn-surpresinha').addEventListener('click', surpresinha);
  $('#btn-limpar').addEventListener('click', () => {
    boxes.forEach((b) => (b.value = ''));
    render();
    focusBox(0);
  });

  // ------------------------------------------------------------ phone mask
  function phoneDigits(v) {
    let d = String(v).replace(/\D/g, '');
    if (d.length > 11 && d.startsWith('55')) d = d.slice(2);
    if (d.length > 11 && d.startsWith('0')) d = d.slice(1);
    return d.slice(0, 11);
  }

  function formatPhone(d) {
    if (!d) return '';
    if (d.length <= 2) return `(${d}`;
    if (d.length <= 3) return `(${d.slice(0, 2)}) ${d.slice(2)}`;
    if (d.length <= 7) return `(${d.slice(0, 2)}) ${d.slice(2, 3)} ${d.slice(3)}`;
    return `(${d.slice(0, 2)}) ${d.slice(2, 3)} ${d.slice(3, 7)}-${d.slice(7)}`;
  }

  phoneInput.addEventListener('input', (e) => {
    // don't fight backspace over the mask characters
    if (e.inputType && e.inputType.startsWith('delete')) return;
    phoneInput.value = formatPhone(phoneDigits(phoneInput.value));
  });
  phoneInput.addEventListener('blur', () => {
    phoneInput.value = formatPhone(phoneDigits(phoneInput.value));
    if (phoneInput.value) validatePhone();
  });
  nameInput.addEventListener('blur', () => {
    nameInput.value = nameInput.value.trim().replace(/\s+/g, ' ');
    if (nameInput.value) validateName();
  });

  function validateName() {
    const name = nameInput.value.trim().replace(/\s+/g, ' ');
    const letters = (name.match(/\p{L}/gu) || []).length;
    const ok = letters >= 2 && /^\p{L}/u.test(name);
    fieldError(nameInput, nameMsg, ok ? '' : 'Informe seu nome (pelo menos 2 letras).');
    return ok ? name : null;
  }

  function validatePhone() {
    const d = phoneDigits(phoneInput.value);
    const ok = d.length === 11 && d[2] === '9' && d[0] !== '0';
    fieldError(phoneInput, phoneMsg, ok ? '' : 'Informe um celular com DDD, por exemplo (81) 9 9999-9999.');
    return ok ? d : null;
  }

  // ------------------------------------------------------- live state / KPIs
  function renderKpis() {
    if (!stateLoaded) return;
    const covered = counts.filter((c) => c > 0).length;
    $('#kpi-participantes').textContent = nf.format(participants);
    $('#kpi-cobertas').textContent = String(covered);
    const meter = $('#kpi-meter');
    meter.setAttribute('aria-valuenow', String(covered));
    meter.firstElementChild.style.width = `${(100 * covered) / MAX_N}%`;

    // The group's favourite: only meaningful once two people agree on a number.
    const max = Math.max(0, ...counts);
    const top = max >= 2 ? counts.map((c, i) => (c === max ? pad(i + 1) : null)).filter(Boolean) : [];
    $('#kpi-top').textContent = top.length > 2 ? `${top.slice(0, 2).join(', ')} +${top.length - 2}` : top.join(', ') || '—';
    $('#kpi-top-n').textContent = top.length ? ` · ${max} pessoas` : '';
  }

  // Others' choices never block anyone, so new state only refreshes the
  // readouts (and the chart tooltips, which read `counts` when shown).
  function applyState(s) {
    if (!s) return;
    stateLoaded = true;
    counts = s.counts;
    participants = s.participants;
    renderKpis();
    updateBolaoChart();
  }

  function setLive(ok) {
    $('#live').classList.toggle('is-off', !ok);
    $('#live-label').textContent = ok ? 'Ao vivo' : 'Reconectando…';
  }

  async function refreshState() {
    try {
      // No `cache: 'no-store'`: the server already forbids browser caching, and
      // the request header it adds would bypass the CDN cache on Vercel.
      const r = await fetch('api/state', { headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(String(r.status));
      applyState(await r.json());
      setLive(true);
    } catch (_) {
      setLive(false);
    }
  }

  setInterval(() => {
    if (document.visibilityState === 'visible') refreshState();
  }, 15000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshState();
  });

  // ------------------------------------------------------- clock & countdown
  // The readout counts down to the registration deadline, not to the draw.
  const drawAt = new Date(cfg.drawAt);
  const deadline = new Date(cfg.deadlineAt);
  const hasDeadline = !Number.isNaN(deadline.getTime());
  const tz = { timeZone: 'America/Recife' };
  const clockFmt = new Intl.DateTimeFormat('pt-BR', { ...tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const dayFmt = new Intl.DateTimeFormat('pt-BR', { ...tz, day: 'numeric', month: 'long', year: 'numeric' });
  const shortFmt = new Intl.DateTimeFormat('pt-BR', { ...tz, day: '2-digit', month: '2-digit' });
  const hourFmt = new Intl.DateTimeFormat('pt-BR', { ...tz, hour: '2-digit', minute: '2-digit', hour12: false });
  const deadlineText = hasDeadline ? `${shortFmt.format(deadline)} às ${hourFmt.format(deadline).replace(':', 'h')}` : '';

  if (!Number.isNaN(drawAt.getTime())) {
    const hm = hourFmt.format(drawAt).replace(':00', 'h').replace(':', 'h');
    const until = hasDeadline ? ` · inscrições até ${shortFmt.format(deadline)}` : '';
    $('#sorteio-quando').textContent = `Sorteio em ${dayFmt.format(drawAt)} · ${hm}${until}`;
  }
  if (hasDeadline) $('#kpi-prazo').textContent = `Inscrições até ${shortFmt.format(deadline)}`;

  // After the deadline the form can't be sent (the server refuses it too).
  let closed = false;
  function setClosed(next) {
    if (next === closed) return;
    closed = next;
    submitBtn.disabled = closed || submitting;
    setMsg(formMsg, closed ? `As inscrições terminaram em ${deadlineText}. Para qualquer ajuste, fale com a organização.` : '', 'info');
  }

  function tick() {
    const now = new Date();
    const clock = $('#relogio');
    clock.textContent = clockFmt.format(now);
    clock.dateTime = now.toISOString();
    const out = $('#kpi-contagem');
    const ms = deadline.getTime() - now.getTime();
    if (Number.isNaN(ms)) out.textContent = '—';
    else if (ms <= 0) {
      out.textContent = 'Encerradas';
      setClosed(true);
    } else {
      const d = Math.floor(ms / 864e5);
      const h = Math.floor((ms % 864e5) / 36e5);
      const m = Math.floor((ms % 36e5) / 6e4);
      out.textContent = d > 0 ? `${d}d ${pad(h)}h` : `${pad(h)}h ${pad(m)}min`;
    }
  }

  // -------------------------------------------------------------- submit
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitBtn.disabled) return;
    setMsg(formMsg, '');
    boxes.forEach(padSingle);
    const { infos, picks } = render();

    const name = validateName();
    const phone = validatePhone();
    const cotas = validateCotas();
    let numbersOk = !infos.some((i) => isError(i.status));
    if (numbersOk && picks.length === 0) {
      setMsg(otpMsg, 'Escolha pelo menos uma dezena.', 'error');
      shake();
      numbersOk = false;
    }
    if (!name) return nameInput.focus();
    if (!phone) return phoneInput.focus();
    if (cotas === null) return cotasSel.focus();
    if (!numbersOk) {
      const bad = infos.findIndex((i) => isError(i.status));
      return focusBox(bad >= 0 ? bad : 0);
    }

    submitBtn.disabled = true;
    submitText.textContent = 'Registrando…';
    submitting = true;
    try {
      const r = await fetch('api/entries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ name, phone, cotas, numbers: picks, hp: $('#hp-campo').value }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.status === 201) {
        boxes.forEach((b) => (b.value = ''));
        if (data.state) applyState(data.state);
        showSuccess(data.entry || { name, numbers: picks, cotas });
        return;
      }
      if (data.state) applyState(data.state);
      if (data.field === 'name') fieldError(nameInput, nameMsg, data.error);
      else if (data.field === 'phone') {
        fieldError(phoneInput, phoneMsg, data.error);
        phoneInput.focus();
      } else if (data.field === 'cotas') {
        fieldError(cotasSel, cotasMsg, data.error);
        cotasSel.focus();
      } else if (data.field === 'numbers') {
        render();
        setMsg(otpMsg, data.error, 'error');
        shake();
      } else setMsg(formMsg, data.error || 'Não foi possível registrar agora. Tente de novo em instantes.', 'error');
    } catch (_) {
      setMsg(formMsg, 'Sem conexão com o servidor. Confira sua internet e tente de novo.', 'error');
    } finally {
      // no render() here: it would replace the server's message
      submitting = false;
      submitBtn.disabled = closed;
      updateSubmitLabel(evaluate().filter((i) => i.status === 'ok').length);
    }
  });

  // ------------------------------------------------- confirmation & return
  let returnTimer = null;

  function showSuccess(entry) {
    const first = String(entry.name || '').split(' ')[0];
    $('#sucesso-texto').textContent = `${first}, estas são as suas dezenas no bolão:`;
    const chips = $('#sucesso-dezenas');
    chips.textContent = '';
    for (const n of entry.numbers) {
      const s = document.createElement('span');
      s.className = 'ui-chip';
      s.textContent = pad(n);
      chips.appendChild(s);
    }
    const c = Number(entry.cotas);
    $('#sucesso-cotas').textContent = Number.isInteger(c)
      ? `${c} ${c === 1 ? 'cota' : 'cotas'} × ${brl(COTA_CENTS)} = ${brl(c * COTA_CENTS)}`
      : '';
    form.hidden = true;
    success.hidden = false;
    success.focus();
    // keep this person's numbers lit in the chart while the confirmation shows
    setChartPicks(entry.numbers, true);
    startReturnCountdown();
  }

  // Counted against the clock rather than ticks, so a throttled background
  // tab still returns on time.
  function startReturnCountdown() {
    stopReturnCountdown();
    const endsAt = Date.now() + RETURN_AFTER_S * 1000;
    const label = $('#sucesso-volta');
    const bar = $('#sucesso-barra');
    bar.classList.remove('is-running');
    void bar.offsetWidth; // restart the CSS animation
    bar.style.animationDuration = `${RETURN_AFTER_S}s`;
    bar.classList.add('is-running');
    const update = () => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      label.textContent = `Esta tela volta para um novo registro em ${left} s.`;
      if (left === 0) resetForm(false);
    };
    update();
    returnTimer = setInterval(update, 1000);
  }

  function stopReturnCountdown() {
    clearInterval(returnTimer);
    returnTimer = null;
  }

  // Back to an empty form for the next registration. Only the button moves
  // focus: the automatic return must not scroll the page or open a keyboard.
  function resetForm(byClick) {
    stopReturnCountdown();
    form.reset();
    boxes.forEach((b) => (b.value = ''));
    [nameInput, phoneInput, cotasSel].forEach((i) => i.setAttribute('aria-invalid', 'false'));
    [nameMsg, phoneMsg, cotasMsg, otpMsg, formMsg].forEach((m) => setMsg(m, ''));
    renderCotas();
    success.hidden = true;
    form.hidden = false;
    render();
    refreshState();
    if (byClick) nameInput.focus();
  }

  $('#btn-outra').addEventListener('click', () => resetForm(true));

  // --------------------------------------------------------------- histogram
  let chart = null;
  // Default: most drawn first. The toggle above the chart switches to 01–60.
  let order = 'freq';
  let currentIdx = [];
  let chartPicks = new Set();
  const freq = history.frequencies;

  function chartOrder() {
    const idx = Array.from({ length: MAX_N }, (_, i) => i);
    if (order === 'freq') idx.sort((a, b) => freq[b] - freq[a] || a - b);
    return idx;
  }

  function barColors(hover) {
    const base = cssVar(hover ? '--chart-bar-hover' : '--chart-bar');
    const mine = cssVar(hover ? '--chart-mine-hover' : '--chart-mine');
    return currentIdx.map((i) => (chartPicks.has(i + 1) ? mine : base));
  }

  function paintBars() {
    if (!chart) return;
    const ds = chart.data.datasets[0];
    ds.backgroundColor = barColors(false);
    ds.hoverBackgroundColor = barColors(true);
  }

  function setChartPicks(picks, force) {
    const next = new Set(picks);
    // after a successful submit the form is hidden: keep its numbers lit
    if (!force && !success.hidden) return;
    const same = next.size === chartPicks.size && [...next].every((n) => chartPicks.has(n));
    if (same) return;
    chartPicks = next;
    $('#legenda-suas').classList.toggle('is-hidden', !chartPicks.size);
    $('#legenda-demais').classList.toggle('is-hidden', !chartPicks.size);
    $$('#tabela-freq tr').forEach((tr) => tr.classList.toggle('is-mine', chartPicks.has(Number(tr.dataset.n))));
    $('#bolao-legenda-suas').classList.toggle('is-hidden', !chartPicks.size);
    $('#bolao-legenda-demais').classList.toggle('is-hidden', !chartPicks.size);
    if (bolaoChart) {
      paintBolaoBars();
      bolaoChart.update('none');
    }
    if (chart) {
      paintBars();
      chart.update('none');
    }
  }

  // Reference line at the expected count per number (draws × 6 / 60). Its
  // value lives in the legend, so no label sits on top of the bars.
  const meanLine = {
    id: 'meanLine',
    afterDatasetsDraw(c) {
      if (!history.mean) return;
      const { ctx, chartArea: a } = c;
      const y = Math.round(c.scales.y.getPixelForValue(history.mean)) + 0.5;
      ctx.save();
      ctx.strokeStyle = cssVar('--text-2');
      ctx.globalAlpha = 0.85;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(a.left, y);
      ctx.lineTo(a.right, y);
      ctx.stroke();
      ctx.restore();
    },
  };

  // Value on top of the person's own bars only; skipped when two would collide,
  // and kept inside the plot at the edges (the table has every value).
  const pickLabels = {
    id: 'pickLabels',
    afterDatasetsDraw(c) {
      if (!chartPicks.size) return;
      const { ctx, chartArea: a } = c;
      const placed = [];
      ctx.save();
      ctx.font = `700 11px ${FONT_MONO}`;
      ctx.fillStyle = cssVar('--text');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      c.getDatasetMeta(0).data.forEach((bar, k) => {
        const n = currentIdx[k] + 1;
        if (!chartPicks.has(n)) return;
        const text = nf.format(freq[n - 1]);
        const half = ctx.measureText(text).width / 2 + 3;
        const x = Math.min(Math.max(bar.x, a.left + half), a.right - half);
        if (placed.some((p) => x + half > p.l && x - half < p.r)) return;
        placed.push({ l: x - half, r: x + half });
        ctx.fillText(text, x, bar.y - 5);
      });
      ctx.restore();
    },
  };

  function buildChart() {
    const canvas = $('#grafico');
    if (!window.Chart || !canvas.getContext) {
      canvas.hidden = true;
      $('#grafico-fallback').hidden = false;
      return;
    }
    const Chart = window.Chart;
    Chart.defaults.font.family = FONT_SANS;
    Chart.defaults.color = cssVar('--text-2');
    currentIdx = chartOrder();
    const draws = history.draws || 1;

    chart = new Chart(canvas, {
      type: 'bar',
      data: {
        labels: currentIdx.map((i) => pad(i + 1)),
        datasets: [
          {
            label: 'Vezes sorteada',
            data: currentIdx.map((i) => freq[i]),
            backgroundColor: barColors(false),
            hoverBackgroundColor: barColors(true),
            borderRadius: 4,
            borderSkipped: 'start',
            barPercentage: 0.78,
            categoryPercentage: 1,
            maxBarThickness: 24,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 350 },
        layout: { padding: { top: 6, right: 4 } },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            grid: { display: false },
            border: { color: cssVar('--chart-axis') },
            ticks: {
              color: cssVar('--text-2'),
              font: { family: FONT_MONO, size: 10.5 },
              // sorted labels aren't predictable, so stand them up: twice as many fit
              minRotation: order === 'freq' ? 90 : 0,
              maxRotation: order === 'freq' ? 90 : 0,
              autoSkipPadding: 6,
            },
          },
          y: {
            beginAtZero: true,
            grace: '8%',
            border: { display: false },
            grid: { color: cssVar('--chart-grid'), lineWidth: 1 },
            ticks: { color: cssVar('--text-2'), font: { family: FONT_MONO, size: 10.5 }, maxTicksLimit: 6, precision: 0, callback: (v) => nf.format(v) },
            title: { display: true, text: 'vezes sorteada', color: cssVar('--text-2'), font: { family: FONT_SANS, size: 11.5 } },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            displayColors: false,
            backgroundColor: cssVar('--surface-3'),
            borderColor: cssVar('--line-strong'),
            borderWidth: 1,
            titleColor: cssVar('--text'),
            bodyColor: cssVar('--text-2'),
            footerColor: cssVar('--text-2'),
            titleFont: { family: FONT_SANS, size: 15, weight: '700' },
            bodyFont: { family: FONT_SANS, size: 12.5 },
            footerFont: { family: FONT_SANS, size: 12, weight: '600' },
            padding: 12,
            cornerRadius: 10,
            caretPadding: 6,
            callbacks: {
              title: (items) => `${nf.format(items[0].parsed.y)} vezes`,
              label: (item) => `Dezena ${pad(currentIdx[item.dataIndex] + 1)} · ${pf.format((100 * item.parsed.y) / draws)}% dos concursos`,
              footer: (items) => {
                const n = currentIdx[items[0].dataIndex] + 1;
                if (chartPicks.has(n)) return 'Uma das suas dezenas';
                const k = counts[n - 1] || 0;
                if (!k) return 'Ninguém do bolão escolheu ainda';
                return `Escolhida por ${k} ${k === 1 ? 'pessoa' : 'pessoas'} do bolão`;
              },
            },
          },
        },
      },
      plugins: [meanLine, pickLabels],
    });
  }

  function reorder(next) {
    order = next;
    $$('#seg-hist button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.order === order)));
    currentIdx = chartOrder();
    renderTable();
    if (!chart) return;
    chart.data.labels = currentIdx.map((i) => pad(i + 1));
    chart.data.datasets[0].data = currentIdx.map((i) => freq[i]);
    paintBars();
    // Sorted labels aren't predictable, so stand them up: twice as many fit.
    const ticks = chart.options.scales.x.ticks;
    ticks.minRotation = order === 'freq' ? 90 : 0;
    ticks.maxRotation = ticks.minRotation;
    chart.update();
  }

  $$('#seg-hist button').forEach((b) => b.addEventListener('click', () => reorder(b.dataset.order)));

  function renderTable() {
    const tbody = $('#tabela-freq');
    const draws = history.draws || 1;
    const frag = document.createDocumentFragment();
    for (const i of currentIdx.length ? currentIdx : chartOrder()) {
      const tr = document.createElement('tr');
      tr.dataset.n = String(i + 1);
      tr.classList.toggle('is-mine', chartPicks.has(i + 1));
      const th = document.createElement('th');
      th.scope = 'row';
      th.textContent = pad(i + 1);
      const tdCount = document.createElement('td');
      tdCount.textContent = nf.format(freq[i]);
      const tdPct = document.createElement('td');
      tdPct.textContent = `${pf.format((100 * freq[i]) / draws)}%`;
      tr.append(th, tdCount, tdPct);
      frag.appendChild(tr);
    }
    tbody.textContent = '';
    tbody.appendChild(frag);
  }

  function renderSummary() {
    const max = Math.max(...freq);
    const min = Math.min(...freq);
    const withCount = (v) => freq.map((f, i) => (f === v ? pad(i + 1) : null)).filter(Boolean);
    const tiles = [
      ['Mais sorteada', joinPt(withCount(max)), `${nf.format(max)} vezes`],
      ['Menos sorteada', joinPt(withCount(min)), `${nf.format(min)} vezes`],
    ];
    const box = $('#tiles');
    box.textContent = '';
    for (const [label, value, note] of tiles) {
      const tile = document.createElement('div');
      tile.className = 'tile';
      [['tile__label', label], ['tile__value', value], ['tile__note', note]].forEach(([cls, text]) => {
        const el = document.createElement('div');
        el.className = cls;
        el.textContent = text;
        tile.appendChild(el);
      });
      box.appendChild(tile);
    }
    $('#hist-sub').textContent = `Últimos ${history.years} anos`;
    $('#legenda-media').textContent = `Média esperada: ${pf.format(history.mean)} vezes por dezena`;
    $('#fonte').textContent =
      `Fonte: resultados oficiais da Caixa Econômica Federal, concursos ${history.firstContest} a ${history.lastContest} ` +
      `(${brDate(history.firstDate)} a ${brDate(history.lastDate)}).`;
    $('#grafico').setAttribute(
      'aria-label',
      `Histograma de quantas vezes cada dezena saiu em ${nf.format(history.draws)} concursos. ` +
        `A mais sorteada foi ${joinPt(withCount(max))}, com ${nf.format(max)} vezes; ` +
        `a menos sorteada, ${joinPt(withCount(min))}, com ${nf.format(min)}. A tabela abaixo traz todos os valores.`,
    );
  }

  // ---------------------------------------------- bolão picks histogram (03)
  // How many people chose each number in this bolão, from the live `counts`.
  let bolaoChart = null;
  let bolaoOrder = 'freq';
  let bolaoIdx = [];

  // "Mais escolhidas" shows only numbers someone chose, so each bar keeps its
  // label instead of being squeezed by dozens of empty slots; "Por dezena" shows all 60.
  function bolaoOrderIdx() {
    const idx = Array.from({ length: MAX_N }, (_, i) => i);
    if (bolaoOrder !== 'freq') return idx;
    const chosen = idx.filter((i) => counts[i] > 0).sort((a, b) => counts[b] - counts[a] || a - b);
    return chosen.length ? chosen : idx;
  }

  function bolaoColors(hover) {
    const base = cssVar(hover ? '--chart-bar-hover' : '--chart-bar');
    const mine = cssVar(hover ? '--chart-mine-hover' : '--chart-mine');
    return bolaoIdx.map((i) => (chartPicks.has(i + 1) ? mine : base));
  }

  function paintBolaoBars() {
    const ds = bolaoChart.data.datasets[0];
    ds.backgroundColor = bolaoColors(false);
    ds.hoverBackgroundColor = bolaoColors(true);
  }

  function describeBolao() {
    if (!stateLoaded) {
      $('#bolao-sub').textContent = 'Carregando…';
      $('#bolao-vazio').hidden = true;
      return;
    }
    const covered = counts.filter((c) => c > 0).length;
    $('#bolao-sub').textContent =
      `${nf.format(participants)} ${participants === 1 ? 'participante' : 'participantes'} · ` +
      `${covered} de ${MAX_N} dezenas escolhidas por alguém`;
    $('#bolao-vazio').hidden = participants > 0;
    const max = Math.max(0, ...counts);
    const top = counts.map((c, i) => (c === max && max > 0 ? pad(i + 1) : null)).filter(Boolean);
    $('#grafico-bolao').setAttribute(
      'aria-label',
      max > 0
        ? `Histograma de quantas pessoas escolheram cada dezena. A mais escolhida: ${joinPt(top.slice(0, 5))}, por ${max} ${max === 1 ? 'pessoa' : 'pessoas'}.`
        : 'Histograma de quantas pessoas escolheram cada dezena. Ninguém escolheu ainda.',
    );
  }

  function buildBolaoChart() {
    const canvas = $('#grafico-bolao');
    describeBolao();
    if (!window.Chart || !canvas.getContext) return;
    bolaoIdx = bolaoOrderIdx();
    const sorted = bolaoOrder === 'freq';
    bolaoChart = new window.Chart(canvas, {
      type: 'bar',
      data: {
        labels: bolaoIdx.map((i) => pad(i + 1)),
        datasets: [
          {
            label: 'Pessoas',
            data: bolaoIdx.map((i) => counts[i]),
            backgroundColor: bolaoColors(false),
            hoverBackgroundColor: bolaoColors(true),
            borderRadius: 4,
            borderSkipped: 'start',
            barPercentage: 0.78,
            categoryPercentage: 1,
            maxBarThickness: 24,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduceMotion ? false : { duration: 350 },
        layout: { padding: { top: 6, right: 4 } },
        interaction: { mode: 'index', intersect: false },
        scales: {
          x: {
            grid: { display: false },
            border: { color: cssVar('--chart-axis') },
            ticks: {
              color: cssVar('--text-2'),
              font: { family: FONT_MONO, size: 10.5 },
              // the sorted view rotates its labels only once there are too many to fit
              minRotation: 0,
              maxRotation: sorted ? 90 : 0,
              autoSkipPadding: 6,
            },
          },
          y: {
            beginAtZero: true,
            // whole people only, and some headroom while counts are tiny
            suggestedMax: 3,
            border: { display: false },
            grid: { color: cssVar('--chart-grid'), lineWidth: 1 },
            ticks: { color: cssVar('--text-2'), font: { family: FONT_MONO, size: 10.5 }, precision: 0, maxTicksLimit: 6 },
            title: { display: true, text: 'pessoas', color: cssVar('--text-2'), font: { family: FONT_SANS, size: 11.5 } },
          },
        },
        plugins: {
          legend: { display: false },
          tooltip: {
            displayColors: false,
            backgroundColor: cssVar('--surface-3'),
            borderColor: cssVar('--line-strong'),
            borderWidth: 1,
            titleColor: cssVar('--text'),
            bodyColor: cssVar('--text-2'),
            footerColor: cssVar('--text-2'),
            titleFont: { family: FONT_SANS, size: 15, weight: '700' },
            bodyFont: { family: FONT_SANS, size: 12.5 },
            footerFont: { family: FONT_SANS, size: 12, weight: '600' },
            padding: 12,
            cornerRadius: 10,
            caretPadding: 6,
            callbacks: {
              title: (items) => {
                const k = items[0].parsed.y;
                return k === 0 ? 'Ninguém' : `${nf.format(k)} ${k === 1 ? 'pessoa' : 'pessoas'}`;
              },
              label: (item) => `Dezena ${pad(bolaoIdx[item.dataIndex] + 1)}`,
              footer: (items) => (chartPicks.has(bolaoIdx[items[0].dataIndex] + 1) ? 'Uma das suas dezenas' : ''),
            },
          },
        },
      },
    });
  }

  // New counts (polling or after a registration) or a new order.
  function updateBolaoChart() {
    describeBolao();
    if (!bolaoChart) return;
    bolaoIdx = bolaoOrderIdx();
    bolaoChart.data.labels = bolaoIdx.map((i) => pad(i + 1));
    bolaoChart.data.datasets[0].data = bolaoIdx.map((i) => counts[i]);
    paintBolaoBars();
    bolaoChart.options.scales.x.ticks.maxRotation = bolaoOrder === 'freq' ? 90 : 0;
    bolaoChart.update();
  }

  $$('#seg-bolao button').forEach((b) =>
    b.addEventListener('click', () => {
      bolaoOrder = b.dataset.order;
      $$('#seg-bolao button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      updateBolaoChart();
    }),
  );

  // ------------------------------------------------------------------ start
  buildVolante();
  renderKpis();
  renderSummary();
  render();
  renderTable();
  tick();
  setInterval(tick, 1000);
  if (!stateLoaded) refreshState();

  // Canvas text needs the web fonts loaded before the first draw.
  const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
  Promise.race([fontsReady, new Promise((r) => setTimeout(r, 1500))]).then(() => {
    buildChart();
    buildBolaoChart();
  });
})();
