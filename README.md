# weave

Éditeur de texte collaboratif en temps réel, **sans aucune dépendance** : un CRDT de
séquence écrit de zéro, un serveur WebSocket (RFC 6455) implémenté à la main sur le
module `http` de Node, et une interface en JavaScript natif.

Ouvrez le même document dans deux onglets : chaque frappe apparaît dans l'autre, avec
le curseur et la sélection de chaque participant. Coupez le réseau, écrivez des deux
côtés, reconnectez : les deux versions fusionnent sans conflit.

## Démarrer

```sh
npm start                     # http://127.0.0.1:8080
node server/index.js --port 3000 --host 0.0.0.0 --data ./data
npm test
```

Node 22 ou plus récent. Rien à installer.

## Fonctionnalités

- **Édition simultanée** sans verrou ni conflit, quel que soit l'ordre d'arrivée des modifications.
- **Présence** : avatars, curseurs et sélections des autres, qui suivent le texte.
- **Hors ligne** : bouton pour couper le réseau ; les éditions sont gardées dans le
  navigateur (elles survivent à un rechargement) et envoyées à la reconnexion.
- **Historique** : un curseur rejoue le document opération par opération.
- **Persistance** : journal des opérations par document côté serveur (`data/*.jsonl`).

## Comment ça marche

**Le CRDT (`shared/crdt.js`).** Chaque caractère reçoit un identifiant unique
`client:seq`, une horloge de Lamport et une *origine* : le caractère qui le précédait
au moment de la frappe. Une suppression marque le caractère sans le retirer. Pour
intégrer une insertion, on se place après son origine, puis on avance tant que le
caractère suivant est plus récent (Lamport, puis identifiant du client). Cette règle
donne le même ordre sur toutes les répliques, quel que soit l'ordre de réception (RGA).

**Livraison causale.** Une opération n'est appliquée que lorsque l'opération précédente
du même client et le caractère qu'elle référence sont présents ; sinon elle attend.
Les doublons sont ignorés.

**Synchronisation.** Chaque réplique tient un vecteur d'état (dernier numéro vu par
client). À la connexion, client et serveur échangent leurs vecteurs et s'envoient
uniquement ce qui manque à l'autre : c'est le même mécanisme pour la première
connexion, la reconnexion après une coupure et les éditions faites hors ligne.

**Curseurs.** Les positions sont des *ancres* (l'identifiant du caractère avant le
curseur) plutôt que des index : elles restent justes quand d'autres modifient le texte
avant elles, y compris si le caractère ancré est supprimé.

**Le serveur** est une réplique comme les autres : il applique chaque opération (ce qui
la valide), l'ajoute au journal, puis la relaie. Le WebSocket gère la poignée de main,
les trames masquées, la fragmentation, ping/pong, la fermeture et la taille maximale.

## Tests

19 tests (`node --test`) :

- convergence sur **200 scénarios aléatoires** : 4 répliques éditent en parallèle et
  reçoivent les opérations des autres partiellement et dans le désordre ;
- intentions préservées (insertion dans un passage supprimé par un autre, mots non entrelacés) ;
- serveur de bout en bout : temps réel, fusion après coupure, présence, redémarrage ;
- protocole WebSocket au niveau des trames : valeur de référence de la RFC 6455,
  fragmentation, ping/pong, refus des trames non masquées.

## Limites

Pas de compaction du journal (les pierres tombales restent), un caractère par
opération, texte brut seulement, pas d'authentification.

## Licence

MIT
