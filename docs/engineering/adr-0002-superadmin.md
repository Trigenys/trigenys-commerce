# ADR-0002 — Rôle Superadmin de la plateforme

- **Statut** : proposé (2026-12-13). Valeur de production de `SUPERADMIN_PHONES` posée au déploiement, avec l'accord du propriétaire.
- **Migration** : `migrations/0004_admin_audit.sql` (nouvelle table seulement ; `0003` et les projections ne changent pas).

## 1. Contexte

Le propriétaire de la plateforme doit pouvoir, depuis WhatsApp (Eli), ouvrir un compte pour un commerçant, importer son catalogue avec le stock de départ, ajouter ses gérants et vendeurs, et valider une formule payée hors ligne. Aujourd'hui chaque écriture exige que l'auteur soit membre de la boutique, avec un rôle suffisant. Ce besoin est **au-dessus** des boutiques : ce n'est ni un patron ni un gérant.

## 2. Décision

1. **Qui** : la variable wrangler `SUPERADMIN_PHONES` (liste E.164 séparée par des virgules). Ce n'est pas un secret. Aucune route ne l'écrit, aucune commande WhatsApp ne l'accorde, la changer exige un déploiement. Une entrée mal formée n'accorde rien ; une liste vide signifie « personne » (valeur par défaut dans `wrangler.jsonc`).
2. **Routes** `POST /v1/admin/*`, appelant `eli` seulement :

   | Route | Action | Réutilise |
   |---|---|---|
   | `/v1/admin/accounts` | compte + première boutique pour `owner_phone` | création de compte (essai, planning) |
   | `/v1/admin/shops/{id}/products/import` | `items[]` (≤ 200) : produits + stock initial | règles de création de produit (doublons, unités) |
   | `/v1/admin/shops/{id}/members` | ajoute un `manager` ou un `seller` | ajout de membre (doublon, limite de formule, boutique en lecture seule) |
   | `/v1/admin/accounts/{id}/plan` | `plan`, `months` (1–36), `reason` | Abonnement `POST /v1/entitlements/{id}/grant` |

   Chaque commande revérifie `author_phone` contre la liste : sinon **403 `not_superadmin`**. Les règles owner / manager / seller ne changent pas ; le Superadmin ne contourne ni les limites de formule ni l'état de la boutique, et ne donne jamais le rôle de patron.
3. **Idempotence** : chaque commande passe par le registre d'idempotence existant, avec sa propre portée (`admin:*`). Même `request_id` et même commande : 200 `duplicate`, zéro écriture ; commande différente : 409.
4. **Import** : tout ou rien. Lignes validées avant toute lecture ; un doublon (déjà en base ou dans le fichier) refuse l'ensemble. Le stock initial s'écrit comme des mouvements `in` (source `admin_import`, un seul `batch_id`) : les triggers de `0003` tiennent les projections, rien ne les écrit directement.
5. **Formule** : Commerce envoie `{request_id, plan, months, granted_by, reason}` ; Abonnement fixe `payment_ref = manual:<request_id>` et dédoublonne sur `request_id`. Nouveau scope `grant` pour l'appelant `commerce`, même jeton qu'aujourd'hui. Si Abonnement est injoignable, la commande échoue (aucune validation supposée) et peut être rejouée.
6. **Journal** : table `admin_audit` en ajout seul (triggers qui refusent `UPDATE` et `DELETE`), écrite **dans le même lot D1** que l'action. Un refus 403 est journalisé seul (`outcome = denied`).
7. **Lecture** : `GET /v1/members/{phone}` ajoute `superadmin: true` et `admin_actions` seulement pour un numéro listé ; un numéro listé sans boutique reçoit `{superadmin, admin_actions, shops: []}` au lieu de 404. La réponse des autres numéros ne change pas.

## 3. Conséquences

- Accès plateforme révocable par un simple déploiement ; aucune donnée en base ne donne ce droit.
- Le côté Abonnement doit exposer la route `grant` et le scope `grant` avant l'usage de `/plan` en production (sinon l'appel échoue proprement).
- Eli doit appeler les routes `/v1/admin/*` et lire `superadmin` dans `GET /v1/members`.

## 4. Hors périmètre

Accès admin permanent hors de la liste de config, modification de WAHA, nouveau service ou conteneur, suppression de compte ou de membre par le Superadmin.
