/**
 * Sert l'application web compilée (apps/web/dist) depuis le même serveur que l'API :
 * une seule adresse, un seul certificat, pas de CORS. Les routes inconnues hors /api renvoient index.html (PWA).
 */
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function registerWebApp(app: FastifyInstance, dir: string) {
  const root = resolve(dir);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  app.setNotFoundHandler(async (req, reply) => {
    if (req.method !== 'GET' || req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Introuvable' });
    let path: string;
    try {
      path = decodeURIComponent(req.url.split('?')[0]);
    } catch {
      return reply.code(400).send({ error: 'URL invalide' });
    }
    let file = normalize(join(root, path));
    if (file !== root && !file.startsWith(rootPrefix)) return reply.code(404).send();
    const isFile = await stat(file).then((s) => s.isFile()).catch(() => false);
    if (!isFile) file = join(root, 'index.html');
    const ext = extname(file);
    reply.header('content-type', TYPES[ext] ?? 'application/octet-stream');
    // Fichiers versionnés (hash dans le nom) : cache long ; le reste (index.html, sw.js) : toujours revalidé
    reply.header('cache-control', /\/assets\//.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.send(await readFile(file));
  });
}
