import { SetMetadata } from '@nestjs/common';
import { sql } from 'kysely';
import type { Trx } from '../db/database.service';

/**
 * Nouveautés activées entreprise par entreprise depuis la console éditeur (désactivées par défaut).
 * Tant qu'une fonctionnalité n'est pas activée, ses écrans sont masqués et ses routes refusées :
 * l'entreprise garde exactement le comportement qu'elle connaissait.
 */
export interface FeatureDef {
  key: string; label: string; description: string; version: string;
  /** La fonctionnalité sert-elle déjà dans l'entreprise ? Elle ne peut alors plus être désactivée. */
  inUse?: (trx: Trx, companyId: string) => Promise<boolean>;
}

export const FEATURES: FeatureDef[] = [
  {
    key: 'stock_lots', version: '1.2', label: 'Lots et dates de péremption',
    description: "Numéro de lot et date limite à chaque entrée en stock, alerte avant péremption, sortie du lot le plus ancien en premier.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('stock_lot').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'units', version: '1.2', label: 'Unités de mesure',
    description: "Acheter et vendre un article dans plusieurs unités (sac, carton, kg…), avec conversion automatique vers l'unité de stock et un prix par unité.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('product_unit').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'price_lists', version: '1.2', label: 'Listes de prix',
    description: "Prix grossiste, demi-gros ou détail par client : prix par article, paliers de quantité et remise générale, proposés automatiquement sur les devis et factures.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('price_list').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'bank_reconciliation', version: '1.2', label: 'Rapprochement bancaire',
    description: "Import du relevé de la banque ou du mobile money (Excel, CSV ou PDF) et pointage de chaque ligne avec les mouvements de Kora, automatiquement quand le montant et la date concordent.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('bank_statement_line').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'fixed_assets', version: '1.2', label: 'Immobilisations et amortissements',
    description: "Registre des biens durables (véhicules, matériel, mobilier, logiciels), plan d'amortissement linéaire, dotations annuelles passées en comptabilité et sortie de l'actif.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('fixed_asset').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'social_declarations', version: '1.3', label: 'Déclarations CNPS, ITS et DISA',
    description: "États préparatoires des déclarations à partir des bulletins validés : cotisations CNPS par salarié (mensuelles ou trimestrielles), ITS et taxes patronales, DISA annuelle ; impression et export CSV.",
  },
  {
    key: 'crm', version: '1.3', label: 'CRM',
    description: "Module CRM : opportunités du prospect au devis gagné sur un tableau par étapes, actions et relances à faire de chaque commercial, analyse du taux de réussite, des motifs de perte et des résultats par commercial et par origine.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('opportunity').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'auto_reminders', version: '1.3', label: 'Relances automatiques',
    description: "Les factures en retard sont relancées par e-mail chaque matin selon les étapes choisies (par exemple 3, 15 et 30 jours après l'échéance), sauf promesse de paiement en cours.",
  },
  {
    key: 'restock', version: '1.3', label: 'Réapprovisionnement',
    description: "Les articles sous leur seuil sont regroupés par fournisseur habituel, avec la quantité conseillée et le dernier prix d'achat : un bon de commande en brouillon par fournisseur, en un clic.",
  },
  {
    key: 'expenses', version: '1.3', label: 'Notes de frais',
    description: "Chaque utilisateur déclare ses dépenses avancées avec la photo du justificatif ; un responsable les valide ou les refuse, puis les rembourse depuis la caisse, la banque ou le mobile money.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('expense_claim').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'odoo_import', version: '1.3', label: 'Reprise depuis Odoo',
    description: "Assistant de reprise des exports Excel d'Odoo, dans l'ordre : contacts, articles avec leur stock, factures non soldées, soldes des comptes ; contrôle final par le compte d'attente 471000.",
  },
  {
    key: 'internal_messages', version: '1.4', label: 'Messagerie interne',
    description: "Communication entre tous les employés : messages directs, groupes, canaux (toute l'entreprise, par service, par équipe), annonces d'un responsable à toute son équipe avec suivi des lectures, pièces jointes (photo ou PDF) et pastille des messages non lus.",
    // Fonction de la base : la plateforme sait si la messagerie a servi sans pouvoir lire les messages.
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT messages_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'todo', version: '1.5', label: 'Tâches (To-do)',
    description: "Chaque utilisateur tient sa liste de tâches et peut en confier à un collègue : échéance, priorité, sous-tâches à cocher, commentaires, et rappel des tâches du jour et en retard sur l'accueil.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT tasks_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'lettering', version: '1.6', label: 'Lettrage des comptes de tiers',
    description: "Rapproche les factures de leurs règlements et avoirs sur les comptes clients, fournisseurs et autres comptes de tiers : lettrage manuel, lettrage automatique (montants égaux, solde nul), délettrage, et suivi des lignes restant ouvertes par tiers.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT lettering_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'year_end_adjustments', version: '1.6', label: 'Régularisations de fin d’exercice',
    description: "Charges et produits constatés d'avance, factures non parvenues, factures à établir et autres charges à payer : saisie par exercice, écriture au 31/12 et extourne automatique au 01/01, rappel dans la liste de contrôle de la clôture.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT year_end_adjustments_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'entry_attachments', version: '1.6', label: 'Pièces justificatives des écritures',
    description: "Joindre à chaque écriture comptable sa pièce justificative (photo ou PDF de la facture, du reçu, du relevé…) : trombone dans la liste des écritures, aperçu, téléchargement ; les pièces d'une période clôturée restent archivées.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT entry_attachments_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'cash_flow', version: '1.6', label: 'Tableau des flux de trésorerie',
    description: "Tableau des flux de trésorerie du SYSCOHADA révisé (méthode indirecte, rubriques FA à FQ) calculé depuis la comptabilité : CAFG, variation du BFR, investissements, financement, trésorerie d'ouverture et de clôture, comparaison avec l'exercice précédent, impression.",
  },
  {
    key: 'opening_balance_import', version: '1.6', label: "Import de la balance d'ouverture",
    description: "Reprise d'une comptabilité tenue ailleurs : import Excel ou CSV de la balance au jour de démarrage (comptes, soldes, détail par tiers), création des comptes manquants, écriture d'à-nouveaux en brouillon qui tient compte des soldes déjà enregistrés (caisse, banque, stock).",
  },
  {
    key: 'sage_export', version: '1.6', label: 'Export vers Sage 100',
    description: "Export des écritures validées d'une période pour Sage 100 Comptabilité : fichier à colonnes pour un modèle d'import paramétrable, ou fichier au format Sage (.PNM), encodés en Windows-1252, codes tiers adaptés à Sage.",
  },
  {
    key: 'dsf_help', version: '1.8', label: 'Aide à la DSF',
    description: "Liasse fiscale SYSCOHADA révisé, système normal ou système minimal de trésorerie (SMT : bilan, compte de résultat, recettes et dépenses de trésorerie, créances et dettes, proposé selon le chiffre d'affaires). Système normal : fiche d'identification, bilan actif et passif, compte de résultat aux références de la liasse (N et N-1), tableau des flux de trésorerie, notes annexes calculées depuis la comptabilité (immobilisations, stocks, créances, dettes, capitaux propres, charges et produits, provisions…), fiche de synthèse, résultats des cinq derniers exercices, contrôles de cohérence ; liasse figée et archivée automatiquement à la clôture de l'exercice ; impression et export Excel.",
  },
  {
    key: 'analytics', version: '1.6', label: 'Comptabilité analytique',
    description: "Axes analytiques (activité, projet, site…) et leurs sections, ventilation des charges et des produits validés (ligne entière ou répartie), règles de ventilation automatique par compte, résultat analytique par section avec le non-ventilé, impression et export.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT analytics_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'budgets', version: '1.6', label: 'Budgets',
    description: "Budgets annuels de charges et de produits par compte ou racine de compte, montants mensuels, éventuellement par section analytique ; initialisation depuis le réalisé de l'année précédente ou un autre budget (avec un pourcentage d'évolution) ; suivi budget / réalisé à date avec écarts, taux de consommation, dépenses hors budget et alertes de dépassement.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT budgets_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'tax_returns', version: '1.6', label: 'Déclarations fiscales mensuelles',
    description: "Préparation des déclarations du mois : TVA (chiffre d'affaires par taux, TVA brute, TVA déductible, crédit antérieur, TVA due ou crédit à reporter) avec l'écriture de liquidation, ITS et taxes sur salaires repris des paies validées ; calendrier de l'année, suivi des dépôts, impression et export.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT tax_returns_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'accountant_dashboard', version: '1.6', label: 'Tableau de bord du comptable',
    description: "Page d'accueil de la comptabilité : trésorerie, créances, dettes, résultat de l'exercice et TVA due ; travaux en attente (brouillons, opérations non comptabilisées, comptes d'attente, rapprochement bancaire, lettrage, déclarations du mois, périodes et exercice à clôturer) ; balance âgée clients et fournisseurs ; activité des six derniers mois.",
  },
  {
    key: 'cash_forecast', version: '1.6', label: 'Trésorerie prévisionnelle',
    description: "Solde de trésorerie projeté semaine par semaine sur 13 semaines ou mois par mois sur 12 mois : soldes actuels des comptes, encaissements des factures clients et paiements des factures fournisseurs à leur échéance (retards comptés dans la période en cours ou écartés), avec la période la plus tendue et le premier solde négatif.",
  },
  {
    key: 'multi_currency', version: '1.6', label: 'Multi-devises',
    description: "Devis, commandes et factures de vente ou d'achat en devise étrangère (euro, dollar…) avec leur cours ; cours de change de l'entreprise (parité fixe de l'euro) ; règlements en devise au cours du jour avec gains et pertes de change ; réévaluation des créances et dettes en devise à la clôture (écarts de conversion, provision des pertes latentes, extourne au 1er janvier).",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT multi_currency_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'supplier_invoice_capture', version: '1.6', label: 'Chargement des factures fournisseurs',
    description: "Le PDF de la facture reçue est lu dans le navigateur (rien n'est envoyé à un service extérieur) : fournisseur reconnu par son NCC ou son nom, référence, dates, lignes, totaux et TVA préremplis dans un brouillon à vérifier, doublons signalés ; le fichier reste joint à la facture fournisseur.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT supplier_invoice_capture_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'purchase_approvals', version: '1.6', label: 'Validation des achats',
    description: "Paliers de montant TTC confiés chacun à un rôle (par ex. responsable dès 500 000 FCFA, direction dès 5 000 000 FCFA) : au-delà, le bon de commande ou la facture fournisseur doit être approuvé palier par palier avant d'être validé ; les valideurs sont prévenus par e-mail et chaque accord ou refus est conservé.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT purchase_approvals_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'profitability', version: '1.6', label: 'Rentabilité par client et par article',
    description: "Marge réalisée sur une période (chiffre d'affaires HT moins coût des articles vendus au coût moyen du stock, ou prix d'achat à défaut) par client et par article, avec les plus et les moins rentables et les ventes à perte.",
  },
  {
    key: 'commissions', version: '1.6', label: 'Commissions des commerciaux',
    description: "Chaque commercial (employé) a un taux de commission, avec des taux particuliers par catégorie d'articles ; il est attaché au client et repris sur ses devis, commandes et factures. La commission est due sur l'encaissé du mois (part HT), l'état mensuel est approuvé puis reporté dans les primes du bulletin de paie.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT commissions_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'contracts', version: '1.6', label: 'Contrats et abonnements clients',
    description: "Contrats de maintenance, locations et abonnements : des lignes facturées chaque mois, trimestre, semestre ou année, à échoir. Au début de chaque période, Kora prépare la facture en brouillon, à vérifier puis émettre ; suspension, reprise et fin de contrat.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT contracts_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'quote_acceptance', version: '1.6', label: 'Acceptation des devis en ligne',
    description: "Le client accepte (« Bon pour accord ») ou refuse le devis directement depuis le lien reçu par e-mail, en indiquant son nom ; le devis passe en accepté ou refusé, la décision est conservée et l'expéditeur du devis est prévenu par e-mail.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT quote_acceptance_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'projects', version: '1.6', label: 'Projets et suivi du temps',
    description: "Chantiers, missions et prestations : facturation au forfait par jalons (acompte, situations, solde) ou en régie (heures × taux horaire, en fin de mois). Les employés saisissent leurs heures ; le coût réunit les heures, les factures fournisseurs, les notes de frais et les sorties de stock rattachées, d'où la marge de chaque projet.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT projects_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'fne', version: '1.6', label: 'Facture normalisée électronique (FNE)',
    description: "Certification des factures et avoirs émis sur la plateforme FNE de la DGI par API : type de client déduit du tiers (B2B, B2C, B2G, B2F), sticker sur la facture (numéro FNE, QR code de vérification, logo), avoirs par quantités reprises, solde de stickers ; clé API chiffrée, environnement de test puis de production.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT fne_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'fleet', version: '1.6', label: 'Gestion de flotte',
    description: "Véhicules et engins de l'entreprise : conducteur, site, kilométrage ; échéances (assurance, visite technique, vignette, carte de transport…) avec alerte avant expiration ; carburant, entretien, réparations et autres dépenses par véhicule, payées depuis la caisse, la banque ou le mobile money ; consommation aux 100 km, coût au kilomètre et prochaine vidange.",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT fleet_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
  {
    key: 'deposits', version: '1.8', label: "Consignes d'emballages",
    description: "Casiers et bouteilles consignés : emballages reçus des dépôts et brasseries (consigne payée), vides rendus aux fournisseurs, emballages prêtés aux clients (consigne encaissée, au tiroir de la caisse ou sur un compte), vides rendus par les clients et remboursés. Parc d'emballages, emballages dus à chaque fournisseur et chez chaque client ; écritures aux comptes 4094 et 4194.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('deposit_move').select('id').where('company_id', '=', companyId).limit(1).executeTakeFirst()),
  },
  {
    key: 'pos_tabs', version: '1.8', label: 'Additions ouvertes',
    description: "Au point de vente, une table ou un client garde son addition ouverte : on y ajoute des articles au fil du service depuis n'importe quelle caisse du site, puis on l'encaisse en une seule vente. Liste des additions en cours avec leur montant ; annulation d'une addition avec son motif.",
    inUse: async (trx, companyId) => !!(await trx.selectFrom('pos_tab').select('id').where('company_id', '=', companyId).where('status', '=', 'open').limit(1).executeTakeFirst()),
  },
  {
    key: 'income_tax', version: '1.8', label: "Calcul de l'impôt sur le résultat",
    description: "Avant la clôture : passage du résultat comptable au résultat fiscal (réintégrations, déductions, déficits antérieurs), impôt sur les bénéfices (IS / BIC), impôt minimum forfaitaire (IMF sur le chiffre d'affaires TTC, avec minimum et maximum), impôt dû égal au plus élevé des deux, acomptes déjà versés ; écriture au 31/12 (891 ou 895 par 441) passée automatiquement et annulable, note 37 de la liasse pré-remplie. Taux modifiables.",
  },
  {
    key: 'result_appropriation', version: '1.8', label: 'Affectation du résultat',
    description: "Après l'assemblée qui approuve les comptes d'un exercice clôturé : répartition du bénéfice (apurement du report à nouveau débiteur, réserve légale calculée selon l'OHADA, réserves statutaires et libres, report à nouveau, dividendes avec la retenue IRVM, ou compte de l'exploitant) ou imputation de la perte, écriture d'OD passée automatiquement, annulable par contre-passation ; reprise dans la note 31 de la liasse.",
  },
  {
    key: 'rentals', version: '1.6', label: 'Gestion locative',
    description: "Location des biens de l'entreprise : immeubles et lots (appartements, magasins, bureaux…), baux avec loyer, charges, TVA et caution ; appels de loyer mensuels ou trimestriels préparés en factures puis émis, quittances une fois payés, loyers impayés, taux d'occupation, encaissement et restitution des cautions (compte 165).",
    inUse: async (trx, companyId) => (await sql<{ used: boolean }>`SELECT rentals_in_use(${companyId}) AS used`.execute(trx)).rows[0]?.used === true,
  },
];

export const featureKeys = () => FEATURES.map((f) => f.key);
export const META_FEATURE = 'kora:feature';
/** Route d'une nouveauté : refusée tant que la fonctionnalité n'est pas activée pour l'entreprise. */
export const RequireFeature = (key: string) => SetMetadata(META_FEATURE, key);
