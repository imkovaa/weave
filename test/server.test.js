import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { Doc } from '../shared/crdt.js';
import { createServer } from '../server/index.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'weave-test-'));
let app;
let base;

before(async () => {
  app = createServer({ dataDir });
  const { port } = await app.listen(0);
  base = `127.0.0.1:${port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Attend qu'une condition devienne vraie. */
async function until(check, ms = 3000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Client de test : même logique que le navigateur, sans l'interface. */
class Client {
  constructor(docName, name = 'test') {
    this.docName = docName;
    this.name = name;
    this.doc = new Doc();
    this.peers = new Map();
    this.ready = false;
  }

  connect() {
    this.ready = false;
    this.ws = new WebSocket(`ws://${base}/ws`);
    this.ws.addEventListener('open', () => {
      this.ws.send(JSON.stringify({ type: 'hello', doc: this.docName, vector: this.doc.stateVector(), user: { name: this.name, color: '#336699' } }));
    });
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'welcome') {
        this.id = msg.id;
        this.doc.applyRemote(msg.ops);
        for (const p of msg.peers) this.peers.set(p.id, p);
        const missing = this.doc.opsSince(msg.vector);
        if (missing.length) this.ws.send(JSON.stringify({ type: 'ops', ops: missing }));
        this.ready = true;
      } else if (msg.type === 'ops') {
        this.doc.applyRemote(msg.ops);
      } else if (msg.type === 'join' || msg.type === 'presence') {
        this.peers.set(msg.id, { ...this.peers.get(msg.id), ...msg });
      } else if (msg.type === 'leave') {
        this.peers.delete(msg.id);
      }
    });
    return until(() => this.ready);
  }

  edit(ops) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'ops', ops }));
  }

  insert(pos, text) {
    this.edit(this.doc.insert(pos, text));
  }

  delete(pos, n) {
    this.edit(this.doc.delete(pos, n));
  }

  disconnect() {
    this.ws.close();
    return until(() => this.ws.readyState === WebSocket.CLOSED);
  }
}

test('deux clients convergent en temps réel', async () => {
  const a = new Client('realtime', 'A');
  const b = new Client('realtime', 'B');
  await a.connect();
  await b.connect();
  a.insert(0, 'Bonjour');
  await until(() => b.doc.text() === 'Bonjour');
  b.insert(7, ' le monde');
  a.insert(0, '> ');
  await until(() => a.doc.text() === b.doc.text() && a.doc.text().length === 18);
  assert.equal(a.doc.text(), '> Bonjour le monde');
  await a.disconnect();
  await b.disconnect();
});

test('éditions hors ligne fusionnées à la reconnexion', async () => {
  const a = new Client('offline');
  const b = new Client('offline');
  await a.connect();
  await b.connect();
  a.insert(0, 'abc');
  await until(() => b.doc.text() === 'abc');

  await b.disconnect();
  b.insert(3, ' (hors ligne)');
  a.insert(0, 'en ligne: ');
  await b.connect();
  await until(() => a.doc.text() === b.doc.text() && a.doc.length === 26);
  assert.equal(a.doc.text(), 'en ligne: abc (hors ligne)');
  await a.disconnect();
  await b.disconnect();
});

test('présence : arrivée, curseur, départ', async () => {
  const a = new Client('presence', 'Alice');
  const b = new Client('presence', 'Bob');
  await a.connect();
  await b.connect();
  await until(() => a.peers.size === 1);
  assert.equal([...a.peers.values()][0].user.name, 'Bob');
  assert.equal([...b.peers.values()][0].user.name, 'Alice');

  a.insert(0, 'hello');
  await until(() => b.doc.text() === 'hello');
  const anchor = a.doc.anchorAt(3);
  a.ws.send(JSON.stringify({ type: 'presence', cursor: { anchor, head: anchor } }));
  await until(() => b.peers.get(a.id)?.cursor);
  assert.equal(b.doc.resolve(b.peers.get(a.id).cursor.anchor), 3);

  await b.disconnect();
  await until(() => a.peers.size === 0);
  await a.disconnect();
});

test('le document survit au redémarrage du serveur', async () => {
  const a = new Client('persist');
  await a.connect();
  a.insert(0, 'à conserver');
  a.delete(0, 2);
  await until(() => app.rooms.get('persist')?.doc.length === 9);
  await a.disconnect();

  const second = createServer({ dataDir });
  const { port } = await second.listen(0);
  const docs = await (await fetch(`http://127.0.0.1:${port}/api/docs`)).json();
  const entry = docs.find((d) => d.name === 'persist');
  assert.equal(entry.preview, 'conserver');
  assert.equal(entry.chars, 9);
  await second.close();
});

test('les messages invalides ferment la connexion', async () => {
  const ws = new WebSocket(`ws://${base}/ws`);
  const closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
  await new Promise((r) => ws.addEventListener('open', r));
  ws.send(JSON.stringify({ type: 'hello', doc: '../etc/passwd' }));
  assert.equal(await closed, 1008);
});

test('fichiers statiques et protection des chemins', async () => {
  const home = await fetch(`http://${base}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  const shared = await fetch(`http://${base}/shared/crdt.js`);
  assert.equal(shared.status, 200);
  assert.equal((await fetch(`http://${base}/doc/notes`)).status, 200);
  assert.equal((await fetch(`http://${base}/..%2fpackage.json`)).status, 404);
  assert.equal((await fetch(`http://${base}/shared/..%2f..%2fpackage.json`)).status, 404);
});

/** Envoie des trames brutes pour tester l'implémentation WebSocket elle-même. */
test('protocole WebSocket : fragmentation, ping, trames non masquées', async () => {
  const socket = net.connect(Number(base.split(':')[1]), '127.0.0.1');
  await new Promise((r) => socket.once('connect', r));
  socket.write(
    'GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
  );
  let received = Buffer.alloc(0);
  socket.on('data', (d) => (received = Buffer.concat([received, d])));
  await until(() => received.includes('\r\n\r\n'));
  // Valeur de référence de la RFC 6455.
  assert.match(received.toString(), /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/);
  received = Buffer.alloc(0);

  const frame = (fin, opcode, payload, masked = true) => {
    const mask = Buffer.from([1, 2, 3, 4]);
    const body = Buffer.from(payload);
    if (masked) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
    return Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | opcode, (masked ? 0x80 : 0) | body.length]), masked ? mask : Buffer.alloc(0), body]);
  };
  // Ping : le serveur répond pong avec la même charge.
  socket.write(frame(true, 0x9, 'hi'));
  await until(() => received.length >= 4);
  assert.deepEqual([...received.subarray(0, 4)], [0x8a, 2, 0x68, 0x69]);
  received = Buffer.alloc(0);

  // Un hello découpé en trois fragments est réassemblé.
  const hello = JSON.stringify({ type: 'hello', doc: 'frames', vector: {}, user: { name: 'raw' } });
  socket.write(frame(false, 0x1, hello.slice(0, 10)));
  socket.write(frame(false, 0x0, hello.slice(10, 30)));
  socket.write(frame(true, 0x0, hello.slice(30)));
  await until(() => received.toString().includes('welcome'));
  received = Buffer.alloc(0);

  // Une trame non masquée est une erreur de protocole (code 1002).
  socket.write(frame(true, 0x1, '{}', false));
  await until(() => received.length >= 4);
  assert.equal(received[0], 0x88);
  assert.equal(received.readUInt16BE(2), 1002);
  socket.destroy();
});
