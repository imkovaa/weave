// CRDT de séquence (RGA) pour le texte. Partagé tel quel par le navigateur et le serveur.
//
// Chaque caractère inséré reçoit un identifiant unique `client:seq` et retient son
// « origine » : l'identifiant du caractère qui le précédait au moment de la frappe.
// Les suppressions ne retirent rien, elles marquent le caractère (pierre tombale).
//
// Intégration d'une insertion : on se place juste après l'origine, puis on avance tant
// que le caractère suivant est plus récent (horloge de Lamport, puis client). Deux
// répliques qui ont reçu les mêmes opérations, dans n'importe quel ordre, obtiennent
// donc exactement le même texte.
//
// Livraison causale : une opération n'est appliquée que lorsque la précédente du même
// client et le caractère qu'elle référence sont présents ; sinon elle attend.

const MAX_CLIENT = 64;

export const opId = (op) => `${op.c}:${op.s}`;

export function randomId() {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

const isId = (x) => typeof x === 'string' && x.length > 0 && x.length <= MAX_CLIENT + 20;
const isCount = (x) => Number.isSafeInteger(x) && x >= 1;

/** Vérifie la forme d'une opération reçue du réseau. */
export function validOp(op) {
  if (!op || typeof op !== 'object') return false;
  if (typeof op.c !== 'string' || op.c.length === 0 || op.c.length > MAX_CLIENT || op.c.includes(':')) return false;
  if (!isCount(op.s) || !isCount(op.l)) return false;
  if (op.t === 'i') return typeof op.v === 'string' && op.v.length === 1 && (op.o === null || isId(op.o));
  if (op.t === 'd') return isId(op.x);
  return false;
}

/** `a` passe-t-il avant `b` parmi des insertions concurrentes au même endroit ? */
const newer = (item, op) => item.l > op.l || (item.l === op.l && item.c > op.c);

export class Doc {
  constructor(client = randomId()) {
    this.client = client;
    this.items = []; // ordre du document, pierres tombales comprises
    this.byId = new Map();
    this.vector = {}; // client -> dernier numéro de séquence appliqué
    this.lamport = 0;
    this.log = []; // toutes les opérations appliquées, dans un ordre causal
    this.pending = new Map(); // opérations en attente de leurs dépendances
    this.length = 0; // nombre de caractères visibles
    this.hint = 0;
  }

  static fromOps(ops, client) {
    const doc = new Doc(client);
    doc.applyRemote(ops);
    return doc;
  }

  text() {
    let out = '';
    for (const item of this.items) if (!item.deleted) out += item.v;
    return out;
  }

  stateVector() {
    return { ...this.vector };
  }

  /** Opérations que ne connaît pas une réplique dont on a le vecteur d'état. */
  opsSince(vector = {}) {
    return this.log.filter((op) => op.s > (vector[op.c] ?? 0));
  }

  // ---------------------------------------------------------------- édition locale

  /** Insère `text` à la position visible `pos`. Renvoie les opérations à diffuser. */
  insert(pos, text) {
    let origin = this.anchorAt(pos);
    const ops = [];
    for (let i = 0; i < text.length; i++) {
      const op = { t: 'i', c: this.client, s: this.nextSeq(), l: this.lamport + 1, o: origin, v: text[i] };
      this.integrate(op);
      ops.push(op);
      origin = opId(op);
    }
    return ops;
  }

  /** Supprime `count` caractères visibles à partir de `pos`. */
  delete(pos, count) {
    const targets = [];
    let seen = 0;
    for (const item of this.items) {
      if (item.deleted) continue;
      if (seen >= pos + count) break;
      if (seen >= pos) targets.push(item.id);
      seen++;
    }
    return targets.map((x) => {
      const op = { t: 'd', c: this.client, s: this.nextSeq(), l: this.lamport + 1, x };
      this.integrate(op);
      return op;
    });
  }

  nextSeq() {
    return (this.vector[this.client] ?? 0) + 1;
  }

  // ---------------------------------------------------------------- positions relatives

  /**
   * Position stable : l'identifiant du caractère juste avant `pos` (null = début).
   * Elle suit les modifications des autres, contrairement à un index.
   */
  anchorAt(pos) {
    if (pos <= 0) return null;
    let seen = 0;
    for (const item of this.items) {
      if (item.deleted) continue;
      if (++seen === pos) return item.id;
    }
    return this.items.length ? this.items[this.items.length - 1].id : null;
  }

  /** Index visible correspondant à une ancre (même si son caractère a été supprimé). */
  resolve(anchor) {
    if (anchor === null || anchor === undefined) return 0;
    const target = this.byId.get(anchor);
    if (!target) return 0;
    let seen = 0;
    for (const item of this.items) {
      if (!item.deleted) seen++;
      if (item === target) return seen;
    }
    return seen;
  }

  // ---------------------------------------------------------------- opérations distantes

  seen(op) {
    return (this.vector[op.c] ?? 0) >= op.s;
  }

  ready(op) {
    if ((this.vector[op.c] ?? 0) !== op.s - 1) return false;
    return op.t === 'i' ? op.o === null || this.byId.has(op.o) : this.byId.has(op.x);
  }

  /** Applique des opérations reçues ; renvoie celles qui ont effectivement été appliquées. */
  applyRemote(ops) {
    for (const op of ops) {
      if (!validOp(op)) throw new Error('invalid operation');
      if (!this.seen(op)) this.pending.set(opId(op), op);
    }
    const applied = [];
    let progress = true;
    while (progress && this.pending.size) {
      progress = false;
      for (const [id, op] of this.pending) {
        if (this.seen(op)) {
          this.pending.delete(id);
        } else if (this.ready(op)) {
          this.pending.delete(id);
          this.integrate(op);
          applied.push(op);
          progress = true;
        }
      }
    }
    return applied;
  }

  integrate(op) {
    this.vector[op.c] = op.s;
    this.lamport = Math.max(this.lamport, op.l);
    this.log.push(op);
    if (op.t === 'd') {
      const target = this.byId.get(op.x);
      if (!target.deleted) {
        target.deleted = true;
        this.length--;
      }
      return;
    }
    let i = op.o === null ? 0 : this.indexOf(this.byId.get(op.o)) + 1;
    while (i < this.items.length && newer(this.items[i], op)) i++;
    const item = { id: opId(op), c: op.c, l: op.l, v: op.v, deleted: false };
    this.items.splice(i, 0, item);
    this.byId.set(item.id, item);
    this.length++;
    this.hint = i;
  }

  /** Index d'un élément ; la frappe continue insère juste après le précédent. */
  indexOf(item) {
    for (const i of [this.hint, this.hint + 1, this.hint - 1]) {
      if (this.items[i] === item) return i;
    }
    return this.items.indexOf(item);
  }
}

/**
 * Plus court remplacement qui transforme `before` en `after` : [position, supprimés, insérés].
 * `cursor` (position du curseur après la frappe) lève l'ambiguïté : taper « a » au début de
 * « aa » est une insertion en 0, pas en 2. Cela compte quand d'autres écrivent en même temps.
 */
export function diff(before, after, cursor = after.length) {
  const max = Math.min(before.length, after.length);
  const maxSuffix = Math.max(0, Math.min(max, after.length - cursor));
  let end = 0;
  while (end < maxSuffix && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  let start = 0;
  while (start < max - end && before[start] === after[start]) start++;
  return [start, before.length - start - end, after.slice(start, after.length - end)];
}
