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

Principes : le stock est une projection du journal `movements` (append-only, quantités signées) ; une annulation est un mouvement inverse ; chaque écriture passe par une seule `batch()` D1 atomique qui inclut l'enregistrement d'idempotence.

## Routes

Toutes sous `/v1`, jeton `Authorization: Bearer …`, en-tête `X-Request-Id` repris dans la réponse. `GET /health` est public.

| Appelant | Route | Rôle |
|---|---|---|
| Eli | `POST /accounts` | crée compte, boutique, patron, essai |
| Eli | `GET /members/{phone}` | boutiques et rôle d'un numéro |
| Eli | `POST /shops/{id}/products` | produit, alias, unité, prix, coût, seuil |
| Eli | `POST /shops/{id}/movements` | entrée, sortie, perte, inventaire |
| Eli | `POST /shops/{id}/movements/{mid}/cancel` | annulation par mouvement inverse |
| Eli | `POST /shops/{id}/expenses`, `POST /shops/{id}/debts` | dépenses, dettes |
| Eli | `GET /shops/{id}/stock?q=`, `GET /shops/{id}/summary?period=&date=` | lectures |
| Notify | `POST /jobs/summary` | bilan envoyé aux destinataires |
| Notify | `GET /shops/{id}/schedule` | heure du bilan, destinataires |

Routes ajoutées hors contrat : voir « Écarts » ci-dessous.

Erreurs : `{"error":{"code","message","details?"}}`. Un rejeu d'une requête déjà traitée répond 200 avec la réponse d'origine et `duplicate:true`, sans écrire ; le même `request_id` avec un autre contenu répond 409 `idempotency_conflict`. Compte en `read_only` ou `dormant` : toute écriture répond 403 `read_only`, les lectures restent permises.

## Variables et secrets à créer

Variables (déjà dans `wrangler.jsonc`, à ajuster) :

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

Rien n'a été déployé ni créé côté Cloudflare par ce dépôt.

1. Créer la base : `npx wrangler d1 create trigenys-commerce-db`, puis reporter le `database_id` dans `wrangler.jsonc` (remplacer `REPLACE_AFTER_WRANGLER_D1_CREATE`).
2. Renseigner `NOTIFY_URL`, `ENTITLEMENT_URL` (et `CHARTS_URL` si besoin) dans `wrangler.jsonc`.
3. Appliquer le schéma : `npm run d1:migrate:remote`.
4. Créer les secrets, un par un, avec des valeurs générées au hasard (≥ 32 octets) : `npx wrangler secret put TOKEN_ELI`, puis `TOKEN_NOTIFY`, `NOTIFY_TOKEN`, `ENTITLEMENT_TOKEN`, et `CHARTS_TOKEN` si besoin. Communiquer `TOKEN_ELI` à Eli et `TOKEN_NOTIFY` à Notify par le canal de secrets habituel.
5. Déployer : `npx wrangler deploy`.
6. Vérifier : `GET /health` (200), puis un appel authentifié `GET /v1/members/{numéro}`.
7. Retour arrière : `npx wrangler rollback`. Les migrations sont additives ; ne jamais supprimer la base.

## Écarts avec le contrat

Détail et justification en bas de `contrat-interfaces-mvp.md`, section « Écarts — commerce ». En résumé : routes supplémentaires (boutiques, membres, réglages, liste des dettes), identifiants dérivés du `request_id`, clé Notify suffixée quand il y a plusieurs destinataires, un produit inconnu rejette toute la requête (422), tests en `node:test` + `node:sqlite` au lieu de vitest/miniflare (mémoire de la machine de développement).
