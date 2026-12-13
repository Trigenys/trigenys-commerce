-- Client facultatif sur un mouvement (vente) : nom libre tel que dit par le commerçant, NULL si non donné.
-- Additif : les lignes existantes gardent NULL, aucun contrat existant ne change.
ALTER TABLE movements ADD COLUMN customer TEXT;
