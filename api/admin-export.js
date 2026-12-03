// GET /admin/export.csv: the full dataset for Excel (pt-BR).
import { buildCsv, listEntries, requireAdmin, sheetsFailure, todayIso } from '../vercel/lib.js';

export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    const csv = buildCsv(await listEntries());
    return new Response(csv, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="bolao-megasena-${todayIso()}.csv"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (e) {
    return sheetsFailure(e, 'exportar');
  }
}
