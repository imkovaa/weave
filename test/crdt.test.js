import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diff, Doc, validOp } from '../shared/crdt.js';

/** Générateur pseudo-aléatoire reproductible (mulberry32). */
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(list, random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Synchronise complètement des répliques entre elles. */
function syncAll(docs) {
  for (const a of docs) for (const b of docs) if (a !== b) b.applyRemote(a.opsSince(b.stateVector()));
}

test('édition locale simple', () => {
  const doc = new Doc('a');
  doc.insert(0, 'hello world');
  doc.delete(5, 6);
  doc.insert(5, ', weave');
  assert.equal(doc.text(), 'hello, weave');
  assert.equal(doc.length, 12);
});

test('insertions concurrentes au même endroit : même résultat partout', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  b.applyRemote(a.insert(0, 'ac'));
  const fromA = a.insert(1, 'X');
  const fromB = b.insert(1, 'Y');
  a.applyRemote(fromB);
  b.applyRemote(fromA);
  assert.equal(a.text(), b.text());
  assert.match(a.text(), /^a(XY|YX)c$/);
});

test('les mots tapés en même temps ne sont pas entrelacés', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  const opsA = a.insert(0, 'hello');
  const opsB = b.insert(0, 'world');
  a.applyRemote(opsB);
  b.applyRemote(opsA);
  assert.equal(a.text(), b.text());
  assert.ok(['helloworld', 'worldhello'].includes(a.text()), a.text());
});

test("une insertion dans un passage supprimé par un autre survit", () => {
  const a = new Doc('a');
  const b = new Doc('b');
  b.applyRemote(a.insert(0, 'the quick fox'));
  const del = a.delete(4, 6); // supprime « quick »
  const ins = b.insert(9, ' brown'); // ajoute après « quick »
  a.applyRemote(ins);
  b.applyRemote(del);
  assert.equal(a.text(), 'the  brownfox');
  assert.equal(b.text(), a.text());
});

test('livraison dans le désordre : les opérations attendent leurs dépendances', () => {
  const a = new Doc('a');
  const ops = [...a.insert(0, 'abc'), ...a.delete(1, 1), ...a.insert(2, 'Z')];
  const b = new Doc('b');
  const reversed = [...ops].reverse();
  assert.deepEqual(b.applyRemote(reversed.slice(0, 3)), []);
  assert.equal(b.pending.size, 3);
  b.applyRemote(reversed.slice(3));
  assert.equal(b.text(), a.text());
  assert.equal(b.pending.size, 0);
});

test('les doublons sont ignorés', () => {
  const a = new Doc('a');
  const ops = a.insert(0, 'abc');
  const b = new Doc('b');
  assert.equal(b.applyRemote(ops).length, 3);
  assert.equal(b.applyRemote(ops).length, 0);
  assert.equal(b.applyRemote([...ops, ...ops]).length, 0);
  assert.equal(b.text(), 'abc');
});

test('les ancres suivent les modifications des autres', () => {
  const a = new Doc('a');
  const b = new Doc('b');
  b.applyRemote(a.insert(0, 'hello world'));
  const cursor = b.anchorAt(6); // juste avant « world »
  a.applyRemote(b.delete(0, 0));
  b.applyRemote(a.insert(0, '>>> '));
  assert.equal(b.resolve(cursor), 10);
  b.applyRemote(a.delete(4, 6)); // « hello » et l'espace supprimés, ancre comprise
  assert.equal(b.resolve(cursor), 4);
  assert.equal(b.text().slice(b.resolve(cursor)), 'world');
});

test('opsSince ne renvoie que ce qui manque', () => {
  const a = new Doc('a');
  a.insert(0, 'abc');
  const b = Doc.fromOps(a.log, 'b');
  a.insert(3, 'de');
  assert.equal(a.opsSince(b.stateVector()).length, 2);
  assert.equal(a.opsSince({}).length, 5);
});

test('validOp rejette les opérations mal formées', () => {
  assert.ok(validOp({ t: 'i', c: 'a', s: 1, l: 1, o: null, v: 'x' }));
  assert.ok(validOp({ t: 'd', c: 'a', s: 2, l: 2, x: 'a:1' }));
  for (const bad of [
    null,
    {},
    { t: 'i', c: 'a', s: 0, l: 1, o: null, v: 'x' },
    { t: 'i', c: 'a', s: 1, l: 1, o: null, v: 'xy' },
    { t: 'i', c: 'a:b', s: 1, l: 1, o: null, v: 'x' },
    { t: 'i', c: 'a', s: 1.5, l: 1, o: null, v: 'x' },
    { t: 'd', c: 'a', s: 1, l: 1 },
    { t: 'z', c: 'a', s: 1, l: 1 },
  ]) {
    assert.equal(validOp(bad), false, JSON.stringify(bad));
  }
  assert.throws(() => new Doc().applyRemote([{ t: 'i' }]));
});

test('diff trouve le plus petit remplacement', () => {
  assert.deepEqual(diff('hello', 'hello!'), [5, 0, '!']);
  assert.deepEqual(diff('hello', 'help'), [3, 2, 'p']);
  assert.deepEqual(diff('aaa', 'aaaa'), [3, 0, 'a']);
  assert.deepEqual(diff('abc', 'abc'), [3, 0, '']);
  assert.deepEqual(diff('', 'x'), [0, 0, 'x']);
  // Avec la position du curseur, l'insertion est placée là où l'on a tapé.
  assert.deepEqual(diff('aa', 'aaa', 1), [0, 0, 'a']);
  assert.deepEqual(diff('abab', 'ab', 0), [0, 2, '']);
});

test('convergence sous éditions concurrentes et livraisons aléatoires (200 scénarios)', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const random = rng(seed);
    const docs = ['a', 'b', 'c', 'd'].map((c) => new Doc(c));
    for (let round = 0; round < 25; round++) {
      for (const doc of docs) {
        const edits = Math.floor(random() * 3);
        for (let e = 0; e < edits; e++) {
          if (doc.length > 0 && random() < 0.35) {
            const pos = Math.floor(random() * doc.length);
            doc.delete(pos, 1 + Math.floor(random() * Math.min(4, doc.length - pos)));
          } else {
            const word = 'abcxyz'.slice(0, 1 + Math.floor(random() * 5));
            doc.insert(Math.floor(random() * (doc.length + 1)), word);
          }
        }
      }
      // Livraison partielle, dans le désordre, entre paires au hasard.
      for (const target of docs) {
        for (const source of docs) {
          if (source === target || random() < 0.5) continue;
          const missing = shuffle(source.opsSince(target.stateVector()), random);
          target.applyRemote(missing.slice(0, Math.floor(random() * (missing.length + 1))));
        }
      }
    }
    syncAll(docs);
    const text = docs[0].text();
    for (const doc of docs) {
      assert.equal(doc.text(), text, `seed ${seed}`);
      assert.equal(doc.pending.size, 0, `seed ${seed}`);
      assert.equal(doc.length, text.length, `seed ${seed}`);
    }
  }
});

test('un collage de 20 000 caractères reste rapide', () => {
  const doc = new Doc('a');
  doc.insert(0, 'x'.repeat(5000));
  const started = performance.now();
  const ops = doc.insert(2500, 'y'.repeat(20000));
  const other = Doc.fromOps(doc.log, 'b');
  assert.equal(ops.length, 20000);
  assert.equal(other.text(), doc.text());
  assert.ok(performance.now() - started < 2000);
});
