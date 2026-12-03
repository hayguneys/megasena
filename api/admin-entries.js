// GET    /admin/api/entries      -> every participation, with phones
// DELETE /admin/api/entries/{id} -> removes one (vercel.json passes ?id=)
import { apiError, callSheets, json, listEntries, rememberState, requireAdmin, sheetsFailure } from '../vercel/lib.js';

export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    return json(200, await listEntries());
  } catch (e) {
    return sheetsFailure(e, 'listar');
  }
}

export async function DELETE(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  const url = new URL(request.url);
  const raw = url.searchParams.get('id') || url.pathname.split('/').pop();
  const id = /^\d+$/.test(raw || '') ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id)) return apiError(404, null, 'Participação não encontrada.');
  let d;
  try {
    d = await callSheets('excluir', { id });
  } catch (e) {
    return sheetsFailure(e, 'excluir');
  }
  if (!d.excluido) return apiError(404, null, 'Participação não encontrada.');
  rememberState(null);
  console.log(`participação #${id} excluída pela organização`);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
