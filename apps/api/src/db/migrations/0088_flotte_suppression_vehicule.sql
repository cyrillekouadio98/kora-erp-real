-- Flotte : un véhicule créé par erreur peut être supprimé tant qu'aucune de ses dépenses n'est en trésorerie.
-- Ses échéances, dépenses de suivi et relevés de compteur partent avec lui (clés étrangères en cascade).
GRANT DELETE ON fleet_vehicle TO kora_app;
