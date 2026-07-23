/**
 * Checklisty — prywatny endpoint kopii zapasowej na Cloudflare Workers.
 *
 * Wymaga:
 *  - Powiązania KV o nazwie zmiennej "TODO_KV" (Workers -> Settings -> Bindings -> KV Namespace).
 *  - Sekretu środowiskowego "BACKUP_TOKEN" (Workers -> Settings -> Variables and Secrets),
 *    ustawionego na dowolne, własne hasło. To samo hasło wpisujesz w appce.
 *
 * GET  -> zwraca ostatnio zapisaną kopię (JSON).
 * POST -> zapisuje przesłaną kopię (treść żądania to cały JSON eksportu appki).
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, X-Backup-Token',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const provided = request.headers.get('X-Backup-Token') || '';
    if (provided !== env.BACKUP_TOKEN) {
      return json({ error: 'unauthorized' }, 401);
    }

    if (request.method === 'GET') {
      const stored = await env.TODO_KV.get('backup');
      if (!stored) {
        return json({ error: 'no backup found' }, 404);
      }
      return new Response(stored, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
      });
    }

    if (request.method === 'POST') {
      const body = await request.text();
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        return json({ error: 'invalid json' }, 400);
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.files || !parsed.meta) {
        return json({ error: 'invalid backup payload' }, 400);
      }

      // Zachowaj poprzednią kopię jako zapasową na wypadek nieudanego zapisu.
      const previous = await env.TODO_KV.get('backup');
      if (previous) {
        await env.TODO_KV.put('backup.bak', previous);
      }

      await env.TODO_KV.put('backup', body);
      return json({ ok: true, savedAt: new Date().toISOString() }, 200);
    }

    return json({ error: 'method not allowed' }, 405);
  },
};
