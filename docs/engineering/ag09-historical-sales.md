# AG-09 — Qualification des annulations hors période

Refs #30, #27/#28, ADR-0001, EagleFox31/eli-assistant#61.

L'hypothèse initiale de #30 était inexacte pour le code actuel : cancelMovement copie le mouvement d'origine et ne change que occurred_at/created_at, l'auteur, le signe et la référence d'annulation. business_date reste celle de la vente d'origine. Le journal append-only et les triggers de projection attribuent donc la correction à la période d'origine ; listSales utilise business_date, non occurred_at. L'annulation ultérieure doit marquer la vente d'origine comme annulée, même lorsque le gérant annule la vente d'un vendeur. Ce n'est pas une nouvelle écriture de vente dans le mois de l'annulation.

Décision : conserver la sémantique métier ratifiée dans ADR-0001, rendre business_date explicite dans cancelMovement, et qualifier la cohérence via les routes publiques dans le harness D1. Pas de nouveau calcul de comptabilité, aucune migration, aucun recalcul historique de production. Une période close peut être corrigée ultérieurement : les analyses Eli doivent être recalculées depuis Commerce à la demande et ne pas présenter leurs valeurs comme un arrêté comptable immuable.

Le scénario traverse novembre/décembre et jour/semaine/mois, compare listSales aux projections summary (CA, nombre, coût historique, profit, top produits), vérifie auteur et dates du journal, stock, accès étranger et rejeu. CI et recette sur l'environnement réel restent nécessaires ; aucune donnée de production consultée ou modifiée.
