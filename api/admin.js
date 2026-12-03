// GET /admin (rewritten here by vercel.json): the organizers' page.
import { adminHtml, requireAdmin } from '../vercel/lib.js';

export async function GET(request) {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  return new Response(adminHtml(), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
