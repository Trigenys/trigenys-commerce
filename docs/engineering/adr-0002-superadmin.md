# ADR-0002 — Rôle Superadmin de la plateforme

- **Statut** : proposé (2026-12-13). Valeur de production de `SUPERADMIN_PHONES` posée au déploiement, avec l'accord du propriétaire.
- **Migration** : `migrations/0004_admin_audit.sql` (nouvelle table seulement ; `0003` et les projections ne changent pas).

## 1. Contexte

Le propriétaire de la plateforme doit pouvoir, depuis WhatsApp (Eli), ouvrir un compte pour un commerçant, importer son catalogue avec le stock de départ, ajouter ses gérants et vendeurs, et valider une formule payée hors ligne. Aujourd'hui chaque écriture exige que l'auteur soit membre de la boutique, avec un rôle suffisant. Ce besoin est **au-dessus** des boutiques : ce n'est ni un patron ni un gérant.

## 2. Décision

1. **Qui** : la variable wrangler `SUPERADMIN_PHONES` (liste E.164 séparée par des virgules). Ce n'est pas un secret. Aucune route ne l'écrit, aucune commande WhatsApp ne l'accorde, la changer exige un déploiement. Une entrée mal formée n'accorde rien ; une liste vide signifie « personne » (valeur par défaut dans `wrangler.jsonc`).
2. **Routes** `/v1/admin/*`, appelant `eli` seulement (détail des brouillons : « Additif : brouillons ») :

   | Route | Action | Réutilise |
   |---|---|---|
   | `/v1/admin/drafts` (+ `/{id}`, `/lines`, `/cancel`) | brouillon d'inscription : patron, boutique, lignes (≤ 200) | rien n'est créé avant le commit |
   | `/v1/admin/drafts/{id}/commit` | compte, boutique, membres, produits, historique, stock d'ouverture en un lot | création de compte (essai, planning), règles produit et membre |
   | `/v1/admin/drafts/{id}/welcome` (+ `/send`) | aperçu puis envoi unique du message de bienvenue | Notify |
   | `/v1/admin/accounts/{id}/plan` | `plan`, `months` (1–24), `reason` | Abonnement `POST /v1/entitlements/{id}/grant` |

   Chaque commande revérifie `author_phone` (corps des écritures, en-tête `X-Author-Phone` des lectures) contre la liste : sinon **403 `not_superadmin`**. Les règles owner / manager / seller ne changent pas ; le Superadmin ne contourne ni les limites de formule ni l'état de la boutique, et ne donne jamais le rôle de patron.
3. **Idempotence** : chaque commande passe par le registre d'idempotence existant, avec sa propre portée (`admin:*`). Même `request_id` et même commande : 200 `duplicate`, zéro écriture ; commande différente : 409.
4. **Import** : tout ou rien, par le commit d'un brouillon (les routes d'import par morceaux sont retirées). L'historique s'écrit à ses dates d'origine (`source = onboarding`, `batch_id` = id du brouillon), puis un mouvement `adjust` par produit amène le stock au stock déclaré : les triggers de `0003` tiennent les projections, rien ne les écrit directement.
5. **Formule** : Commerce envoie `{request_id, plan, months, granted_by, reason}` ; Abonnement fixe `payment_ref = manual:<request_id>` et dédoublonne sur `request_id`. Nouveau scope `grant` pour l'appelant `commerce`, même jeton qu'aujourd'hui. Si Abonnement est injoignable, la commande échoue (aucune validation supposée) et peut être rejouée.
6. **Journal** : table `admin_audit` en ajout seul (triggers qui refusent `UPDATE` et `DELETE`), écrite **dans le même lot D1** que l'action. Un refus 403 est journalisé seul (`outcome = denied`).
7. **Lecture** : `GET /v1/members/{phone}` ajoute `superadmin: true` et `admin_actions` seulement pour un numéro listé ; un numéro listé sans boutique reçoit `{superadmin, admin_actions, shops: []}` au lieu de 404. La réponse des autres numéros ne change pas.

## 3. Conséquences

- Accès plateforme révocable par un simple déploiement ; aucune donnée en base ne donne ce droit.
- Le côté Abonnement doit exposer la route `grant` et le scope `grant` avant l'usage de `/plan` en production (sinon l'appel échoue proprement).
- Eli doit appeler les routes `/v1/admin/*` et lire `superadmin` dans `GET /v1/members`.

## 4. Hors périmètre

Accès admin permanent hors de la liste de config, modification de WAHA, nouveau service ou conteneur, suppression de compte ou de membre par le Superadmin.

## Additif : brouillons

- **Pourquoi** : l'inscription assistée se fait en plusieurs messages. Créer compte, membres puis produits pièce à pièce laissait des boutiques à moitié faites. Le brouillon (`onboarding_drafts`, migration `0005`) garde les lignes ; rien n'existe côté boutique avant le commit.
- **Lignes** : `product`, `sale`, `purchase`, `expense`, `debt`, `member`. Les opérations `add` / `set` / `remove` (1 à 50 par appel) portent la `version` lue. Une version périmée donne 409 `version_conflict`, et un trigger la refuse aussi en cas de course. Le brouillon compte au plus 200 lignes, sinon 400 `too_many_lines`.
- **Dates** : pas dans le futur (`date_in_future`), ni plus anciennes que `IMPORT_MAX_AGE_MONTHS` (24 par défaut, `date_too_old`). Le jour de référence est celui de Douala.
- **Récapitulatif** : totaux par mois (`sales`, `purchases`, `expenses` hors salaires, `salaries`), dettes, et `problems` (produit inconnu, doublon de produit, quantité fractionnaire, membre en double). Un brouillon avec des problèmes ne se valide pas (400 `draft_invalid`).
- **Commit** : un seul lot D1, qui contient compte, boutique, patron, membres, produits, historique, ajustements, brouillon `committed` et journal. Le lot ne déclenche ni alerte ni message ; seuls l'essai et le planning suivent, comme `POST /v1/accounts`. Après le commit, l'API rapports retrouve mois par mois ventes, achats et dépenses (= `expenses + salaries`). Le jour du commit reste à zéro : un `adjust` ne compte ni en ventes ni en achats.
- **Borne de lot** : un brouillon de 200 produits stockés produit environ 600 instructions. La limite D1 « requêtes par invocation » (50 en Free, 1000 en Paid) compte un `batch()` comme **une** requête (developers.cloudflare.com/d1/platform/limits, « Batch limits »). Restent les limites par instruction : 100 Ko de SQL et 100 paramètres liés, toutes deux respectées.
- **Bienvenue** : le texte s'affiche avant l'envoi. L'envoi n'est possible qu'après le commit, une seule fois (`welcome_already_sent`, aussi garanti par un trigger). Si Notify échoue, la réponse est 502 `notify_failed` et l'envoi peut être rejoué.
- **Colonnes `source`** : ajoutées à `expenses` et `debt_entries`, nullables. Les écritures courantes ne les renseignent pas, ce qui les garde compatibles avec un schéma pas encore migré.

## Additif : recherche de client

`POST /v1/admin/accounts/search`, corps `{request_id?, author_phone, query}` (le nom ou le numéro ne passe jamais dans l'URL ; `request_id`, s'il est présent, est une chaîne non vide). `query` fait 2 à 60 caractères après `trim`, sinon 400. Une requête d'au moins 3 chiffres, faite seulement de chiffres, espaces, `+`, `-` et `.`, cherche les boutiques dont le patron actif a un numéro qui contient ces chiffres ; sinon, `nameKey(nom)` doit contenir `nameKey(query)` (casse et accents ignorés). Réponse 200, même sans résultat : `{accounts: [{account_id, shop_name, owner_phone, status}], truncated}`, une entrée par compte (sa première boutique trouvée), 10 au plus, correspondance exacte d'abord puis par nom. `owner_phone` est complet (le Superadmin en a besoin) ; `status` est l'état Abonnement (`state`) lu sans créer d'essai, `null` si Abonnement est désactivé, sans abonnement ou injoignable. C'est une lecture : pas d'idempotence, une seule ligne `admin_audit` (`admin.accounts.search`, `ok` ou `denied`), et la requête n'est ni journalisée ni conservée. Raccourci : lecture complète de `shops` filtrée en TypeScript ; ajouter une colonne `name_key` indexée quand les boutiques se comptent en milliers.

## Additif : coordonnées différées

Le nom de boutique est requis, `owner_phone` et `owner_name` sont facultatifs à la création. Migration 0006 : colonne nullable, copie intégrale et rétablissement des triggers, CHECK pour l'état committed. POST `/v1/admin/drafts/{id}/contact` : auteur Superadmin, request_id, version, owner_phone valide et owner_name facultatif (omis = conserver). Même verrou optimiste, journal et idempotence. Refus de compte existant ou numéro déjà membre du brouillon ; commit refuse `owner_phone_required` avant toute création, essai ou envoi. Aucun numéro fictif. Déployer la migration et l'API avant d'autoriser l'option différée dans Eli.
