/* Organizers' page: list, delete, and who chose each number. */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const pad = (n) => String(n).padStart(2, '0');
  const firstName = (name) => name.split(' ')[0];
  const MAX_N = 60;
  const COTA_CENTS = 5000; // R$ 50,00, the same as validate::COTA_CENTS
  const brl = (cents) =>
    (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\s/u, ' ');
  const msg = $('#adm-msg');

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function say(text, kind) {
    msg.textContent = text || '';
    msg.classList.remove('ui-msg--error', 'ui-msg--ok');
    if (text && kind) msg.classList.add(`ui-msg--${kind}`);
  }

  async function load() {
    try {
      const r = await fetch('admin/api/entries', { headers: { Accept: 'application/json' }, cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      render(await r.json());
    } catch (_) {
      say('Não foi possível carregar as participações. Recarregue a página.', 'error');
    }
  }

  function render(entries) {
    // number -> names of everyone who chose it (numbers may repeat between people)
    const byNumber = new Map();
    entries.forEach((e) =>
      e.numbers.forEach((n) => {
        if (!byNumber.has(n)) byNumber.set(n, []);
        byNumber.get(n).push(e.name);
      }),
    );

    $('#adm-participantes').textContent = String(entries.length);
    const cotas = entries.reduce((sum, e) => sum + (e.cotas || 0), 0);
    $('#adm-cotas').textContent = String(cotas);
    $('#adm-valor').textContent = ` · ${brl(cotas * COTA_CENTS)}`;
    $('#adm-dezenas').textContent = String(byNumber.size);
    const max = Math.max(0, ...[...byNumber.values()].map((names) => names.length));
    const top =
      max >= 2
        ? [...byNumber.entries()]
            .filter(([, names]) => names.length === max)
            .map(([n]) => n)
            .sort((a, b) => a - b)
            .map(pad)
        : [];
    $('#adm-top').textContent = top.length > 2 ? `${top.slice(0, 2).join(', ')} +${top.length - 2}` : top.join(', ') || '—';
    $('#adm-top-n').textContent = top.length ? ` · ${max} pessoas` : '';

    const tbody = $('#adm-linhas');
    tbody.textContent = '';
    if (!entries.length) {
      const tr = el('tr');
      const td = el('td', 'adm-empty', 'Ninguém se registrou ainda.');
      td.colSpan = 7;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }
    entries.forEach((e, i) => {
      const tr = el('tr');
      tr.appendChild(el('td', 'num', String(i + 1)));
      tr.appendChild(el('td', '', e.name));

      const phone = el('td');
      const wa = el('a', '', e.phoneDisplay);
      wa.href = `https://wa.me/55${e.phone}`;
      wa.target = '_blank';
      wa.rel = 'noopener noreferrer';
      wa.title = 'Abrir conversa no WhatsApp';
      phone.appendChild(wa);
      tr.appendChild(phone);

      const cotasTd = el('td', 'num', String(e.cotas));
      cotasTd.appendChild(el('small', 'adm-valor', ` · ${e.totalDisplay}`));
      tr.appendChild(cotasTd);

      const nums = el('td');
      const chips = el('div', 'chips');
      e.numbers.forEach((n) => chips.appendChild(el('span', 'ui-chip ui-chip--sm', pad(n))));
      nums.appendChild(chips);
      tr.appendChild(nums);

      tr.appendChild(el('td', 'num', e.createdDisplay));

      const actions = el('td');
      const del = el('button', 'ui-btn ui-btn--danger', 'Excluir');
      del.type = 'button';
      del.setAttribute('aria-label', `Excluir a participação de ${e.name}`);
      del.addEventListener('click', () => remove(e));
      actions.appendChild(del);
      tr.appendChild(actions);
      tbody.appendChild(tr);
    });

    const grid = $('#adm-volante');
    grid.textContent = '';
    for (let n = 1; n <= MAX_N; n += 1) {
      const names = byNumber.get(n) || [];
      const cell = el('div', names.length ? 'adm-cell has-picks' : 'adm-cell');
      cell.appendChild(el('b', '', pad(n)));
      const who = names.length === 0 ? 'ninguém' : names.length === 1 ? firstName(names[0]) : `${names.length} pessoas`;
      cell.appendChild(el('span', '', who));
      if (names.length) cell.title = names.join(', ');
      grid.appendChild(cell);
    }
  }

  async function remove(entry) {
    const nums = entry.numbers.map(pad).join(', ');
    if (!window.confirm(`Excluir a participação de ${entry.name} (${entry.cotas} cota(s), dezenas ${nums})?\nA pessoa poderá se registrar de novo.`)) return;
    try {
      const r = await fetch(`admin/api/entries/${encodeURIComponent(entry.id)}`, { method: 'DELETE' });
      if (r.status !== 204) throw new Error(String(r.status));
      say(`Participação de ${entry.name} excluída.`, 'ok');
      load();
    } catch (_) {
      say('Não foi possível excluir. Recarregue a página e tente de novo.', 'error');
    }
  }

  load();
})();
