// Serveur weave : fichiers statiques, liste des documents et salles WebSocket.
//
// Le serveur est une réplique comme les autres : il applique chaque opération reçue à
// sa copie du document (ce qui la valide), l'ajoute au journal sur disque, puis la
// relaie aux autres participants. À la connexion, client et serveur échangent leurs
// vecteurs d'état et s'envoient uniquement ce qui manque à l'autre.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Doc, randomId, validOp } from '../shared/crdt.js';
import { acceptUpgrade } from './websocket.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DOC_NAME = /^[\w-]{1,64}$/;
const MAX_OPS_PER_MESSAGE = 100_000;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

export function createServer({ dataDir = path.join(ROOT, 'data') } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const rooms = new Map();

  function room(name) {
    let r = rooms.get(name);
    if (!r) {
      const file = path.join(dataDir, `${name}.jsonl`);
      const doc = new Doc(`server-${randomId()}`);
      if (fs.existsSync(file)) {
        const ops = fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return []; // dernière ligne tronquée par un arrêt brutal
            }
          });
        doc.applyRemote(ops.filter(validOp));
      }
      r = { name, doc, file, peers: new Map() };
      rooms.set(name, r);
    }
    return r;
  }

  function broadcast(r, message, except) {
    const data = JSON.stringify(message);
    for (const [id, peer] of r.peers) if (id !== except) peer.ws.send(data);
  }

  function listDocs() {
    const names = new Set(rooms.keys());
    for (const f of fs.readdirSync(dataDir)) if (f.endsWith('.jsonl')) names.add(f.slice(0, -6));
    return [...names]
      .filter((n) => DOC_NAME.test(n))
      .map((name) => {
        const r = room(name);
        const stat = fs.existsSync(r.file) ? fs.statSync(r.file) : null;
        return {
          name,
          chars: r.doc.length,
          ops: r.doc.log.length,
          peers: r.peers.size,
          updated: stat ? stat.mtime.toISOString() : null,
          preview: r.doc.text().slice(0, 140),
        };
      })
      .sort((a, b) => (b.updated ?? '').localeCompare(a.updated ?? ''));
  }

  function serveStatic(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/docs') {
      res.writeHead(200, { 'content-type': TYPES['.json'], 'cache-control': 'no-store' });
      return res.end(JSON.stringify(listDocs()));
    }
    let file;
    if (url.pathname === '/' || url.pathname.startsWith('/doc/')) file = path.join(ROOT, 'public', 'index.html');
    else if (url.pathname.startsWith('/shared/')) file = path.join(ROOT, url.pathname);
    else file = path.join(ROOT, 'public', url.pathname);
    const allowed = [path.join(ROOT, 'public') + path.sep, path.join(ROOT, 'shared') + path.sep];
    const resolved = path.resolve(file);
    if (!allowed.some((dir) => resolved.startsWith(dir)) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(resolved)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(resolved).pipe(res);
  }

  const server = http.createServer(serveStatic);

  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://localhost').pathname !== '/ws') return socket.destroy();
    const ws = acceptUpgrade(req, socket, head);
    if (!ws) return;
    const id = randomId();
    let r = null;
    let user = null;

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return ws.close(1007, 'invalid JSON');
      }
      try {
        if (!r) {
          if (msg.type !== 'hello' || !DOC_NAME.test(msg.doc ?? '')) return ws.close(1008, 'expected hello');
          r = room(msg.doc);
          user = {
            name: String(msg.user?.name ?? 'Anonyme').slice(0, 40),
            color: /^#[0-9a-f]{6}$/i.test(msg.user?.color) ? msg.user.color : '#888888',
          };
          const vector = msg.vector && typeof msg.vector === 'object' ? msg.vector : {};
          const peers = [...r.peers].map(([pid, p]) => ({ id: pid, user: p.user, cursor: p.cursor }));
          r.peers.set(id, { ws, user, cursor: null });
          ws.send(JSON.stringify({ type: 'welcome', id, ops: r.doc.opsSince(vector), vector: r.doc.stateVector(), peers }));
          broadcast(r, { type: 'join', id, user }, id);
          return;
        }
        if (msg.type === 'ops') {
          if (!Array.isArray(msg.ops) || msg.ops.length > MAX_OPS_PER_MESSAGE || !msg.ops.every(validOp)) {
            return ws.close(1008, 'invalid operations');
          }
          const applied = r.doc.applyRemote(msg.ops);
          if (applied.length) {
            fs.appendFileSync(r.file, JSON.stringify(applied) + '\n');
            broadcast(r, { type: 'ops', ops: applied }, id);
          }
        } else if (msg.type === 'presence') {
          const c = msg.cursor;
          const anchor = (x) => x === null || (typeof x === 'string' && x.length <= 90);
          const cursor = c && anchor(c.anchor) && anchor(c.head) ? { anchor: c.anchor, head: c.head } : null;
          r.peers.get(id).cursor = cursor;
          broadcast(r, { type: 'presence', id, user, cursor }, id);
        }
      } catch (err) {
        ws.close(1011, 'server error');
        console.error(err);
      }
    });

    ws.on('close', () => {
      if (r?.peers.delete(id)) broadcast(r, { type: 'leave', id });
    });
  });

  return {
    server,
    rooms,
    listen(port = 8080, host = '127.0.0.1') {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address())));
    },
    close() {
      for (const r of rooms.values()) for (const p of r.peers.values()) p.ws.close(1001, 'server shutting down');
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(`--${name}`);
    return i > 0 ? process.argv[i + 1] : fallback;
  };
  const app = createServer({ dataDir: path.resolve(arg('data', path.join(ROOT, 'data'))) });
  const address = await app.listen(Number(arg('port', process.env.PORT ?? 8080)), arg('host', '127.0.0.1'));
  console.log(`weave sur http://${address.address}:${address.port}`);
}
