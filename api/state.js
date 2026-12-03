// GET /api/state: how many people joined and how many chose each number.
// Polled every 15 s by every open page, so Vercel's CDN keeps each answer
// for 10 s and the Google Sheet is read at most a few times a minute.
import { getState, json, sheetsFailure } from '../vercel/lib.js';

export async function GET() {
  try {
    // Browsers never cache it (json() sends no-store); only Vercel's CDN does,
    // through the targeted header, which Vercel removes before the browser.
    return json(200, await getState(), {
      'Vercel-CDN-Cache-Control': 'max-age=10, stale-while-revalidate=50',
    });
  } catch (e) {
    return sheetsFailure(e, 'estado');
  }
}
