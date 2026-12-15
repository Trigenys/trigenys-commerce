# trigenys-commerce

Service commerce Trigenys : comptes, boutiques, membres et rôles, produits, mouvements de stock idempotents, dépenses, dettes, bilans jour / semaine / mois, alertes de rupture. Cloudflare Worker + D1 (TypeScript).

Il est appelé par Eli (saisie, lectures) et par Notify (jobs planifiés). Il appelle Notify (envoi des bilans et alertes), le service d'abonnement (entitlement) et, si la formule l'autorise, le service de graphiques. Contrat : `contrat-interfaces-mvp.md` §2 à §7.

## Architecture

```
src/core/      cœur métier pur (aucune E/S) : normalisation, stock, totaux, composition des messages, rôles, validation
src/ports.ts   interfaces : Store, NotifyClient, EntitlementClient, ChartsClient, Clock, Ids, Logger
src/app/       service applicatif : orchestration, idempotence, règles d'accès
src/adapters/  D1Store (SQL) et clients HTTP sortants (Notify, abonnement, graphiques)
src/http/      routeur déclaratif : authentification par jeton, portées par appelant, format d'erreur
src/index.ts   point d'entrée Worker : lit l'environnement, assemble les adaptateurs
migrations/    schéma D1
test/unit/     cœur métier, validation, journaux
test/integration/  service + routeur + vraie migration SQL, avec faux clients sortants
```

Principes : le stock est une projection du journal `movements` (append-only, quantités signées) ; une annulation est un mouvement inverse ; chaque écriture passe par une seule `batch()` D1 atomique qui inclut l'enregistrement d'idempotence. Les soldes (stock, dettes, totaux par jour et par produit) sont lus dans des tables de projection tenues uniquement par des triggers `AFTER INSERT`, dans la même transaction que l'écriture du journal ; les journaux refusent `UPDATE` et `DELETE` ([ADR-0001](docs/engineering/adr-0001-etat-des-comptes-materialise.md)).

## Routes

Toutes sous `/v1`, jeton `Authorization: Bearer …`, en-tête `X-Request-Id` repris dans la réponse. `GET /health` est public.

| Appelant | Route | Rôle |
|---|---|---|
| Eli | `POST /accounts` | crée compte, boutique, patron, essai |
| Eli | `GET /members/{phone}` | boutiques, rôle et actions permises d'un numéro (`actions`, pour les menus) |
| Eli | `POST /shops/{id}/products` | produit, alias, unité, prix, coût (exige `author_phone`), seuil |
| Eli | `POST /shops/{id}/movements` | entrée, sortie, perte, inventaire |
| Eli | `POST /shops/{id}/movements/{mid}/cancel` | annulation par mouvement inverse |
| Eli | `POST /shops/{id}/expenses`, `POST /shops/{id}/debts` | dépenses, dettes |
| Eli | `GET /shops/{id}/stock?q=`, `GET /shops/{id}/summary?period=&date=`, `GET /shops/{id}/sales?period=&date=&seller=&product=` | lectures (ventes : le vendeur ne voit que les siennes) |
| Notify | `POST /jobs/summary` | bilan envoyé aux destinataires |
| Notify | `GET /shops/{id}/schedule` | heure du bilan, destinataires |
| Notify | `POST /jobs/schedules/sync?after=&limit=` | rattrapage : repousse le planning de chaque boutique (20 max par appel, suivre `next`) |

Commerce pousse le planning vers Notify (`PUT /v1/tenants/{account_id}/schedules/{shop_id}`, même jeton que `POST /v1/messages`) après la création d'une boutique, un changement d'heure et l'ajout ou le retrait d'un destinataire, une fois D1 écrit. Un échec chez Notify ne bloque pas l'écriture : il est journalisé `schedule_sync_failed` et le rattrapage le rejoue. Un second rattrapage répond `changed: 0`. Le rattrapage répond `{shops, changed, unchanged, removed, failed, failed_shops, next}`. `removed: true` (Notify a retiré sa ligne) compte à part en `removed` et est journalisé `schedule_sync_removed`. Une réponse 2xx sans `changed` booléen compte comme `failed` (`notify_schedule_not_stored`). Ni l'une ni l'autre n'est jamais comptée `unchanged`, et `failed_shops` liste les boutiques concernées. `GET /v1/shops/{id}/schedule` d'une boutique inconnue répond 404 `{"error":{"code":"shop_not_found",…}}` ; une route inconnue répond 404 `not_found`.

Routes ajoutées hors contrat : voir « Écarts » ci-dessous.

Autorisation : chaque écriture relit le rôle actuel de `author_phone` dans la boutique visée au moment où elle s'exécute. Les `actions` de `GET /members/{phone}` (dérivées de `src/core/roles.ts`, jamais stockées) ne servent qu'à construire les menus et n'accordent rien. Un prix d'achat (`cost`) sans `author_phone` répond 403 `author_required`.

Erreurs : `{"error":{"code","message","details?"}}`. Un rejeu d'une requête déjà traitée répond 200 avec la réponse d'origine et `duplicate:true`, sans écrire ; le même `request_id` avec un autre contenu répond 409 `idempotency_conflict`. Compte en `read_only` ou `dormant` : toute écriture répond 403 `read_only`, les lectures restent permises.

## Variables et secrets à créer

Variables (dans `wrangler.jsonc` en local, `wrangler.production.jsonc` en production) :

| Nom | Défaut | Rôle |
|---|---|---|
| `NOTIFY_URL` | vide | URL de base de Notify |
| `ENTITLEMENT_URL` | vide | URL de base du service d'abonnement. Vide = contrôle désactivé |
| `CHARTS_URL` | vide | URL de base des graphiques. Vide = jamais de graphique |
| `CANCEL_WINDOW_MINUTES` | `10` | délai d'annulation par le vendeur |
| `QUIET_START` / `QUIET_END` | `21:30` / `07:00` | aucune alerte dans cette plage (heure de Douala) |
| `DEFAULT_COUNTRY_CODE` | `237` | indicatif des numéros locaux |
| `ENTITLEMENT_FAIL_MODE` | `open` | service d'abonnement injoignable : `open` laisse passer, `closed` répond 503 |

Secrets (jamais dans le dépôt) :

| Nom | Rôle |
|---|---|
| `TOKEN_ELI` | jeton que présente Eli |
| `TOKEN_NOTIFY` | jeton que présente Notify |
| `NOTIFY_TOKEN` | jeton pour appeler Notify |
| `ENTITLEMENT_TOKEN` | jeton pour appeler le service d'abonnement |
| `CHARTS_TOKEN` | jeton pour appeler les graphiques (optionnel) |

## Développement local

```powershell
npm ci
npm run check        # type-check + tests unitaires et d'intégration
npm run bundle:check # construit le bundle Worker sans déployer
```

Les tests d'intégration appliquent les vrais fichiers `migrations/*.sql` sur une base SQLite en mémoire (`node:sqlite`) derrière une interface compatible D1 ; les services sortants sont simulés. Node 24 ou plus (exécution native de TypeScript).

## Procédure de déploiement (à ne lancer qu'avec l'accord explicite du responsable)

Le provisionnement passe par AppFactory (recette `typescript-wrangler` + porte `d1`), comme `trigenys-storage` : aucun identifiant Cloudflare dans ce dépôt, aucun `wrangler d1 create` manuel.

- `.appfactory/worker.json` : demande (Worker `trigenys-commerce-api`, racine `/`, `d1.recipe = migrations`).
- `.github/workflows/appfactory-infrastructure.yml` : appelle `POST /infrastructure/worker` avec l'identité OIDC GitHub (sur `main`, quand `worker.json` ou le workflow changent, ou à la demande).
- `wrangler.production.jsonc` : config de production. Garder le placeholder `database_id` : AppFactory crée ou retrouve la base `trigenys-commerce-db`, injecte son UUID dans une copie temporaire, applique les migrations (`d1 migrations apply --remote`) puis déploie. `wrangler.jsonc` reste la config de développement local.

Étapes :
1. Fusionner la PR sur `main` (accord explicite requis) : le workflow provisionne la base, applique `migrations/` puis déploie. `NOTIFY_URL`, `CHARTS_URL` et `ENTITLEMENT_URL` sont renseignés en production. Sans le secret `CHARTS_TOKEN`, aucun graphique n'est demandé ; sans `ENTITLEMENT_TOKEN`, l'abonnement n'est pas consulté.
2. Créer les secrets, un par un, avec des valeurs générées au hasard (≥ 32 octets) : `npx wrangler secret put TOKEN_ELI`, puis `TOKEN_NOTIFY`, `NOTIFY_TOKEN`, `CHARTS_TOKEN` (même valeur que l'entrée `commerce:` de `CHARTS_TOKENS` côté charts), et `ENTITLEMENT_TOKEN` (même valeur que le secret `SERVICE_TOKEN_COMMERCE` du Worker d'abonnement). Communiquer `TOKEN_ELI` à Eli et `TOKEN_NOTIFY` à Notify par le canal de secrets habituel. `--keep-vars` ne touche pas aux secrets déjà posés.
3. Vérifier : `GET /health` (200), puis un appel authentifié `GET /v1/members/{numéro}`.
4. Retour arrière : `npx wrangler rollback`. Les migrations sont additives ; ne jamais supprimer la base.

Prérequis côté AppFactory (hors de ce dépôt) : jeton de build « appfactory-api build token » enregistrés avec D1 Edit et Workers Scripts Edit. Le premier déploiement réel qualifie la recette chez Cloudflare.

## Écarts avec le contrat

Détail et justification en bas de `contrat-interfaces-mvp.md`, section « Écarts — commerce ». En résumé : routes supplémentaires (boutiques, membres, réglages, liste des dettes), identifiants dérivés du `request_id`, clé Notify suffixée quand il y a plusieurs destinataires, un produit inconnu rejette toute la requête (422), tests en `node:test` + `node:sqlite` au lieu de vitest/miniflare (mémoire de la machine de développement).

### Authentification Charts

Commerce appelle directement Charts pour les bilans déclenchés par Notify (`POST /v1/jobs/summary`). Le secret `CHARTS_TOKEN` de Commerce correspond à l'entrée `commerce` de `CHARTS_TOKENS` du Worker Charts. Ces deux secrets ont été créés côté Cloudflare le 10 décembre 2026 ; aucune valeur n'est versionnée. Eli et Notify n'ont pas besoin de jeton Charts pour ce flux. La qualification du rendu et de la lecture de l'image signée reste à faire après déploiement.

### Authentification Entitlement

Commerce lit l'abonnement (`GET /v1/entitlements/{account_id}`) et crée l'essai à l'ouverture d'un compte (`POST /v1/entitlements`). Le secret `ENTITLEMENT_TOKEN` de Commerce correspond au secret dédié `SERVICE_TOKEN_COMMERCE` du Worker d'abonnement, jamais à une entrée ajoutée dans `SERVICE_TOKENS` (secret partagé : le réécrire révoquerait les autres services). Les droits (`read`, `create`) sont fixés par `callerScopes` côté abonnement. Le graphique du bilan n'est demandé que si l'abonnement renvoie `features.charts: true` (forfait `pro` ou essai). La même image est renvoyée par `GET /shops/{id}/summary` dans `chart_url` (lien signé) ; `chart_url` vaut `null` sans vente sur la période, sans `features.charts`, abonnement indisponible ou charts en panne, sans jamais faire échouer la lecture. Un compte sans abonnement (404) reçoit l'essai au premier accès, puis suit ses limites. Seule une panne d'Entitlement (réseau, 5xx) laisse passer en mode `open`, sans graphique.
