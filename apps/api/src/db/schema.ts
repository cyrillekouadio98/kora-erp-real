import type { ColumnType, Generated } from 'kysely';

type Ts = ColumnType<Date, Date | string | undefined, Date | string>;
type TsNullable = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
type Num = ColumnType<string, number | string, number | string>;
type Json<T = unknown> = ColumnType<T, T | string, T | string>;
type JsonDefault<T = unknown> = ColumnType<T, T | string | undefined, T | string>;

export interface UserAccountTable {
  id: Generated<string>; email: string; password_hash: string; full_name: string; phone: string | null;
  mfa_enabled: Generated<boolean>; totp_secret_enc: string | null; totp_last_step: number | null; failed_logins: Generated<number>;
  locked_until: TsNullable; last_login_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface PlatformRoleAssignmentTable { user_id: string; role: string; granted_by: string | null; created_at: Generated<Date>; }
export interface UserSessionTable {
  id: Generated<string>; user_id: string; token_hash: string; active_company_id: string | null; mfa_verified: Generated<boolean>;
  ip: string | null; user_agent: string | null; created_at: Generated<Date>; last_seen_at: Generated<Date>; expires_at: Ts; revoked_at: TsNullable;
  active_site_id: string | null;
}
export interface CompanyTable {
  id: string; name: string; legal_form: string | null; rccm: string | null; tax_id: string | null; tax_regime: string | null;
  address: string | null; city: string | null; phone: string | null; email: string | null; country_code: Generated<string>;
  currency: Generated<string>; logo_key: string | null; activity: Generated<'trade' | 'services' | 'mixed'>; status: Generated<'active' | 'suspended' | 'closed'>; status_reason: string | null; cnps_employer_number?: string | null; accounting_locked_until: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface CompanyMembershipTable {
  company_id: string; id: Generated<string>; user_id: string; status: Generated<'active' | 'disabled'>; valid_until: ColumnType<string | null, string | null | undefined, string | null>;
  is_owner: Generated<boolean>; is_integrator: Generated<boolean>; site_ids: string[] | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface RoleTable {
  company_id: string; id: Generated<string>; key: string; name: string; description: string | null; is_system: Generated<boolean>;
  permissions: string[]; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface MembershipRoleTable { company_id: string; membership_id: string; role_id: string; }
export interface InvitationTable {
  company_id: string; id: Generated<string>; email: string; role_ids: string[]; token_hash: string; invited_by: string;
  expires_at: Ts; accepted_at: TsNullable; revoked_at: TsNullable; created_at: Generated<Date>; employee_id: Generated<string | null>;
  site_ids: string[] | null; is_owner: Generated<boolean>;
}
export interface CompanySetupTable {
  company_id: string; owner_name: string | null; owner_email: string | null; users: JsonDefault; trial_days: number | null; notes: string | null;
  prepared_by: string; handed_over_at: TsNullable; handed_over_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface PlanTable { id: Generated<string>; code: string; name: string; is_public: Generated<boolean>; sort_order: Generated<number>; created_at: Generated<Date>; }
export interface PlanVersionTable {
  id: Generated<string>; plan_id: string; version: number; currency: Generated<string>; price_monthly: Num; price_yearly: Num;
  trial_days: Generated<number>; grace_days: Generated<number>; entitlements: Json; published_at: TsNullable; created_at: Generated<Date>;
}
export type SubscriptionStatus = 'trialing' | 'active' | 'grace' | 'suspended' | 'cancelled' | 'archived';
export interface SubscriptionTable {
  id: Generated<string>; company_id: string; plan_version_id: string; status: SubscriptionStatus; billing_cycle: Generated<'monthly' | 'yearly'>;
  current_period_start: Ts; current_period_end: Ts; grace_until: TsNullable; cancel_at_period_end: Generated<boolean>;
  cancelled_at: TsNullable; auto_renew: Generated<boolean>; overrides: JsonDefault<Record<string, unknown>>; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface SubscriptionEventTable {
  id: Generated<string>; subscription_id: string; company_id: string; type: string; from_status: string | null; to_status: string | null;
  data: JsonDefault; created_at: Generated<Date>;
}
export interface PlatformInvoiceTable {
  id: Generated<string>; number: string; company_id: string; subscription_id: string; kind: 'invoice' | 'credit_note';
  status: 'open' | 'paid' | 'void'; currency: string; amount: Num; lines: Json; period_start: TsNullable; period_end: TsNullable;
  issued_at: Generated<Date>; due_at: Ts; paid_at: TsNullable;
}
export interface PlatformPaymentTable {
  id: Generated<string>; invoice_id: string; company_id: string; provider: string; provider_ref: string; amount: Num; currency: string;
  status: 'succeeded' | 'unapplied' | 'refunded'; unapplied_reason: string | null; received_at: Generated<Date>;
}
export interface PaymentWebhookEventTable {
  id: Generated<string>; provider: string; event_id: string; payload: Json; received_at: Generated<Date>; processed_at: TsNullable; outcome: string | null;
}
export interface NotificationTable { id: Generated<string>; company_id: string | null; type: string; dedupe_key: string; payload: JsonDefault; created_at: Generated<Date>; sent_at: TsNullable; }
export interface SupportAccessGrantTable {
  company_id: string; id: Generated<string>; requested_by: string; reason: string; scope: string[]; duration_minutes: number;
  status: Generated<'requested' | 'approved' | 'denied' | 'revoked'>; decided_by: string | null; decided_at: TsNullable; expires_at: TsNullable; created_at: Generated<Date>;
}
export interface AuditLogTable {
  id: Generated<string>; company_id: string | null; actor_type: 'user' | 'support' | 'platform' | 'system'; actor_id: string | null;
  action: string; entity_type: string | null; entity_id: string | null; data: JsonDefault; ip: string | null; created_at: Generated<Date>;
}
export interface NumberingSequenceTable { company_id: string; doc_type: string; year: number; prefix: string; next_value: Generated<string>; }
/** Numéros de pièces supprimées après numérotation, repris par la prochaine pièce émise la même année. */
export interface NumberingFreedTable { company_id: string; doc_type: string; year: number; value: ColumnType<string, number, number>; number: string; freed_by: string | null; freed_at: Generated<Date>; }
export interface OutboxEventTable { company_id: string; id: Generated<string>; type: string; payload: Json; dedupe_key: string; created_at: Generated<Date>; processed_at: TsNullable; }

type NumCol = ColumnType<string, number | string, number | string>;
type NumOpt = ColumnType<string | null, number | null | undefined, number | null>;
export interface PosConfigTable {
  company_id: string; id: Generated<string>; site_id: string; name: string; warehouse_id: string; cash_account_id: string;
  ticket_prefix: string; last_ticket_seq: Generated<number>; max_discount_pct: NumDefault; printer_width: Generated<number>; auto_print: Generated<boolean>;
  receipt_header: string | null; receipt_footer: string | null; archived_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export type PosMethodType = 'cash' | 'card' | 'mobile_money' | 'bank_transfer';
export type MobileOperator = 'orange' | 'mtn' | 'moov' | 'wave';
export interface PaymentMethodTable {
  company_id: string; id: Generated<string>; name: string; type: PosMethodType; operator: MobileOperator | null; treasury_account_id: string | null;
  position: Generated<number>; archived_at: TsNullable; created_at: Generated<Date>;
}
export interface PosConfigPaymentMethodTable { company_id: string; config_id: string; payment_method_id: string; }
export interface PosSessionTable {
  company_id: string; id: Generated<string>; site_id: string; config_id: string; number: string; status: Generated<'open' | 'closing' | 'closed'>;
  opening_float: NumDefault; opened_by: string; opened_at: Generated<Date>; expected_cash: NumOpt; counted_cash: NumOpt; difference: NumOpt;
  closing_note: string | null; closed_by: string | null; closed_at: TsNullable; counted_by: string | null; counted_at: TsNullable; entry_id: string | null; legacy: Generated<boolean>;
}
export interface PosOrderTable {
  company_id: string; id: Generated<string>; client_uuid: string; site_id: string; config_id: string; session_id: string; seq: number; number: string;
  type: 'sale' | 'refund'; origin_order_id: string | null; contact_id: string | null; cashier_id: string; approved_by: string | null; reason: string | null; restock: Generated<boolean>;
  total_discount: NumDefault; total_ht: NumCol; total_vat: NumCol; total_ttc: NumCol; change_given: NumDefault; public_token: string; sold_at: ColumnType<Date, Date | string, Date | string>;
  offline: Generated<boolean>; created_at: Generated<Date>; deposit_total: NumDefault;
}
export interface PosOrderLineTable {
  company_id: string; id: Generated<string>; order_id: string; position: number; product_id: string; product_kind: 'good' | 'service'; description: string; unit: string | null;
  quantity: NumCol; list_price: NumCol; unit_price: NumCol; discount_pct: NumDefault; discount_amount: NumDefault; vat_rate: NumCol;
  total_ht: NumCol; total_vat: NumCol; total_ttc: NumCol; origin_line_id: string | null;
}
export interface PosPaymentTable {
  company_id: string; id: Generated<string>; order_id: string; payment_method_id: string; amount: NumCol; tendered: NumOpt; reference: string | null;
}
export interface PosCashMoveTable {
  company_id: string; id: Generated<string>; site_id: string; session_id: string; direction: 'in' | 'out'; category: string; amount: NumCol; reason: string;
  created_by: string; created_at: Generated<Date>;
}
/** Emballage consigné (casier, bouteille) et sa consigne unitaire. */
export interface DepositItemTable { company_id: string; id: Generated<string>; name: string; unit_price: NumDefault; archived_at: TsNullable; created_at: Generated<Date>; }
/** Mouvement d'emballages consignés : reçus du fournisseur ou prêtés au client (out), rendus (return). */
export interface DepositMoveTable {
  company_id: string; id: Generated<string>; date: string; side: 'customer' | 'supplier'; kind: 'out' | 'return'; contact_id: string | null; item_id: string;
  quantity: number; unit_price: Num; amount: Num; account_id: string | null; treasury_movement_id: string | null; pos_session_id: string | null; pos_cash_move_id: string | null;
  note: string | null; created_by: string | null; created_at: Generated<Date>; cancelled_at: TsNullable; cancelled_by: string | null; pos_order_id: Generated<string | null>;
}
/** Emballage consigné d'un article : quantité d'emballages par unité vendue. */
export interface ProductDepositTable { company_id: string; product_id: string; item_id: string; quantity: NumDefault; updated_at: Generated<Date>; }
/** Addition ouverte au point de vente : articles ajoutés au fil du service, encaissée en une vente. */
export interface PosTabTable {
  company_id: string; id: Generated<string>; site_id: string; config_id: string; name: string; contact_id: string | null; lines: Json; total_ttc: NumDefault;
  status: Generated<'open' | 'paid' | 'cancelled'>; order_id: string | null; reason: string | null; opened_by: string; opened_at: Generated<Date>;
  updated_by: string | null; updated_at: Generated<Date>; closed_by: string | null; closed_at: TsNullable;
}
export interface PosPinTable { company_id: string; user_id: string; pin_hash: string; failures: Generated<number>; locked_until: TsNullable; updated_at: Generated<Date>; }
export interface ContactTable {
  company_id: string; id: Generated<string>; code: string; kind: 'customer' | 'supplier' | 'both'; legal_type: Generated<'company' | 'individual'>;
  name: string; tax_id: string | null; rccm: string | null; email: string | null; phone: string | null; address: string | null; city: string | null;
  country_code: Generated<string>; payment_terms_days: Generated<number>; notes: string | null; archived_at: TsNullable;
  site_id: ColumnType<string | null, string | null | undefined, string | null>; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
  price_list_id?: string | null;
  salesperson_id?: string | null;
  /** Administration publique : facturée en B2G sur la plateforme FNE. */
  public_body?: Generated<boolean>;
}

type DateCol = ColumnType<string, string | undefined, string>;
type DateNullable = ColumnType<string | null, string | null | undefined, string | null>;

export interface ProductTable {
  company_id: string; id: Generated<string>; code: string; kind: Generated<'good' | 'service'>; name: string; description: string | null;
  unit: Generated<string>; sale_price: ColumnType<string, number | string | undefined, number | string>; purchase_price: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  vat_rate: ColumnType<string, number | string | undefined, number | string>; archived_at: TsNullable; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
  track_lots: Generated<boolean>; track_stock: Generated<boolean>; barcode: ColumnType<string | null, string | null | undefined, string | null>; min_stock: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  stock_qty: NumDefault; stock_value: NumDefault; avg_cost: NumDefault; site_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Catégorie : valeurs par défaut (TVA, unité, comptes) et onglet de la grille de la caisse. */
  category_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Fournisseur habituel (réapprovisionnement). */
  supplier_id: ColumnType<string | null, string | null | undefined, string | null>;
  /** Proposé à la caisse. */
  pos_available: Generated<boolean>;
}
export interface ProductCategoryTable {
  company_id: string; id: Generated<string>; name: string; kind: Generated<'good' | 'service'>; vat_rate: ColumnType<string, number | string | undefined, number | string>;
  unit: Generated<string>; sales_account: Generated<string>; purchase_account: Generated<string>; position: Generated<number>; archived_at: TsNullable; created_at: Generated<Date>;
}
export interface ProductPhotoTable { company_id: string; product_id: string; mime: string; data: Buffer; updated_at: Generated<Date>; }
export type SalesDocType = 'quote' | 'order' | 'invoice' | 'credit_note';
export type SalesDocStatus = 'draft' | 'sent' | 'accepted' | 'refused' | 'ordered' | 'invoiced' | 'confirmed' | 'cancelled' | 'issued' | 'partially_paid' | 'paid' | 'credited';
type NumDefault = ColumnType<string, number | string | undefined, number | string>;
/** Montant en devise (multi-devises) : vide pour un document en francs CFA. */
type FxNum = ColumnType<string | null, number | string | null | undefined, number | string | null>;
export interface SalesDocumentTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; type: SalesDocType; status: Generated<SalesDocStatus>; number: string | null; contact_id: string;
  customer: JsonDefault<Record<string, unknown>>; issue_date: DateCol; due_date: DateNullable; valid_until: DateNullable; currency: Generated<string>; notes: string | null;
  total_ht: NumDefault; total_vat: NumDefault; total_ttc: NumDefault; paid_amount: NumDefault; credited_amount: NumDefault; refunded_amount: NumDefault; restock: Generated<boolean>; source_quote_id: string | null; source_invoice_id: string | null;
  source_order_id: string | null; delivery_date: DateNullable; customer_ref: string | null; warehouse_id: string | null;
  fx_rate: FxNum; fx_total_ht: FxNum; fx_total_vat: FxNum; fx_total_ttc: FxNum; fx_paid_amount: NumDefault; fx_credited_amount: NumDefault;
  pos_session_id: ColumnType<string | null, string | null | undefined, string | null>; cash_tendered: ColumnType<string | null, number | null | undefined, number | null>;
  salesperson_id?: string | null;
  contract_id?: string | null; lease_id?: string | null; period_start?: string | null; period_end?: string | null;
  online_decision_at?: TsNullable; online_decision_name?: string | null; online_decision_comment?: string | null;
  project_id?: string | null;
  retention_pct?: NumNullable; retention_amount?: NumDefault; retention_released_at?: TsNullable; retention_held?: ColumnType<string, never, never>; advance_recovery?: NumDefault;
  fne_reference?: string | null; fne_verify_url?: string | null; fne_invoice_id?: string | null; fne_items?: ColumnType<unknown, string | null | undefined, string | null>;
  fne_environment?: 'test' | 'prod' | null; fne_template?: FneTemplate | null; fne_payment_method?: string | null; fne_amount?: NumNullable; fne_certified_at?: TsNullable; fne_certified_by?: string | null;
  validated_at: TsNullable; validated_by: string | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export type FneTemplate = 'B2B' | 'B2C' | 'B2G' | 'B2F';
export interface FneSettingsTable {
  company_id: string; environment: Generated<'test' | 'prod'>; api_key_enc: string | null; api_key_hint: string | null; zero_vat_code: Generated<'TVAC' | 'TVAD'>;
  sticker_balance: number | null; sticker_warning: Generated<boolean>; balance_at: TsNullable; updated_by: string | null; updated_at: Generated<Date>;
}
export interface FneSiteTable { company_id: string; site_id: string; establishment: string; point_of_sale: string; }
export interface SalesDocumentLineTable {
  company_id: string; id: Generated<string>; document_id: string; position: number; product_id: string | null; description: string;
  quantity: Num; unit: string | null; unit_price: Num; discount_pct: NumDefault; discount_amount: NumDefault; list_price?: NumNullable; vat_rate: Num; total_ht: Num; total_vat: Num;
  /** Coefficient vers l'unité de stock de l'article (1 : unité de l'article). */
  unit_factor: NumDefault;
  fx_unit_price: FxNum; fx_discount_amount: FxNum; fx_total_ht: FxNum; fx_total_vat: FxNum;
}
export type PaymentMethod = 'cash' | 'mobile_money' | 'bank_transfer' | 'cheque' | 'card';
export interface SalesPaymentTable {
  company_id: string; id: Generated<string>; document_id: string; amount: Num; paid_on: DateCol; method: PaymentMethod; reference: string | null;
  fx_amount: FxNum; fx_rate: FxNum; fx_difference: NumDefault;
  created_by: string | null; created_at: Generated<Date>;
}

export type ReminderChannel = 'phone' | 'whatsapp' | 'sms' | 'email' | 'letter' | 'visit';
export interface SalesReminderTable {
  company_id: string; id: Generated<string>; document_id: string; channel: ReminderChannel; note: string | null; promised_on: DateNullable;
  created_by: string | null; created_at: Generated<Date>;
  /** Étape de la relance automatique (vide : relance saisie à la main). */
  auto_step?: number | null;
}

export type PurchaseDocType = 'order' | 'invoice';
export type PurchaseDocStatus = 'draft' | 'sent' | 'cancelled' | 'invoiced' | 'to_pay' | 'partially_paid' | 'paid';
export interface PurchaseDocumentTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; type: PurchaseDocType; status: Generated<PurchaseDocStatus>; number: string | null; contact_id: string;
  supplier: JsonDefault<Record<string, unknown>>; supplier_ref: string | null; issue_date: DateCol; due_date: DateNullable; expected_date: DateNullable;
  currency: Generated<string>; notes: string | null; total_ht: NumDefault; total_vat: NumDefault; total_ttc: NumDefault; paid_amount: NumDefault;
  fx_rate: FxNum; fx_total_ht: FxNum; fx_total_vat: FxNum; fx_total_ttc: FxNum; fx_paid_amount: NumDefault;
  source_order_id: string | null; warehouse_id: string | null; validated_at: TsNullable; validated_by: string | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
  approval_status: ColumnType<'pending' | 'approved' | 'rejected' | null, 'pending' | 'approved' | 'rejected' | null | undefined, 'pending' | 'approved' | 'rejected' | null>; approval_round: Generated<number>;
  project_id?: string | null;
}
/** Validation des achats : paliers de montant TTC confiés à un rôle, et historique des soumissions, accords et refus. */
export interface PurchaseApprovalLevelTable { company_id: string; id: Generated<string>; min_amount: string | number; role_id: string; created_at: Generated<Date>; }
export interface PurchaseApprovalTable {
  company_id: string; id: Generated<string>; document_id: string; round: number; action: 'submitted' | 'approved' | 'rejected';
  level_amount: string | number | null; role_name: string | null; comment: string | null; user_id: string; created_at: Generated<Date>;
}
export type PurchaseDocumentLineTable = SalesDocumentLineTable & { lot_number: ColumnType<string | null, string | null | undefined, string | null>; expiry_date: ColumnType<string | null, string | null | undefined, string | null> };
export type PurchasePaymentTable = SalesPaymentTable;

export type TreasuryKind = 'cash' | 'bank' | 'mobile_money';
export interface TreasuryAccountTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; kind: TreasuryKind; name: string; bank_name: string | null; account_number: string | null; ledger_code: string;
  opening_balance: NumDefault; opening_date: ColumnType<string, string | undefined, string>; opening_counterpart: ColumnType<string, string | undefined, string>; archived_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export type MovementSource = 'sales_payment' | 'purchase_payment' | 'sales_refund' | 'payroll' | 'expense' | 'income' | 'transfer' | 'cash_count' | 'stock_purchase' | 'formation' | 'pos_session' | 'reversal' | 'year_end_adjustment' | 'year_end_reversal' | 'deposit';
export interface TreasuryMovementTable {
  company_id: string; id: Generated<string>; account_id: string; date: DateCol; direction: 'in' | 'out'; amount: Num; category: string; label: string;
  contact_id: string | null; source_type: MovementSource; source_id: string | null; transfer_id: string | null; reversal_of: string | null; reversed_by: string | null;
  reference: string | null; counterpart_code: Generated<string | null>; status: Generated<'posted' | 'draft'>; fx_difference: NumDefault; created_by: string | null; created_at: Generated<Date>;
}

export interface CompanyFormationTable {
  company_id: string; legal_form: string; formation_date: DateCol; capital: Num; nature: Generated<any>; cash_paid: NumDefault; deposit: Generated<'bank' | 'notary'>;
  bank_account_id: string | null; updated_by: string | null; updated_at: Generated<Date>;
}
export interface CompanyFormationStepTable {
  company_id: string; id: Generated<string>; step: string; date: DateCol; amount: NumDefault; data: Generated<any>; entry_ids: Generated<string[]>; movement_ids: Generated<string[]>;
  created_by: string | null; created_at: Generated<Date>; cancelled_by: string | null; cancelled_at: TsNullable;
}

export interface LedgerAccountTable { company_id: string; code: string; name: string; is_system: Generated<boolean>; archived_at: TsNullable; created_at: Generated<Date>; }
export interface JournalTable { company_id: string; code: string; name: string; }
export type EntrySource = 'manual' | 'sales_document' | 'purchase_document' | 'treasury_movement' | 'treasury_opening' | 'stock_opening' | 'stock_variation' | 'payroll_run' | 'year_closing' | 'formation' | 'fixed_asset' | 'pos_session' | 'reversal' | 'year_end_adjustment' | 'year_end_reversal' | 'tax_return' | 'fx_revaluation' | 'retention_release' | 'result_appropriation' | 'income_tax';
export interface JournalEntryTable {
  company_id: string; site_id: string | null; id: Generated<string>; journal_code: string; number: string | null; date: string; label: string; reference: string | null;
  status: Generated<'draft' | 'posted'>; source_type: EntrySource; source_id: string | null; reversal_of: string | null; reversed_by: string | null;
  created_by: string | null; posted_by: string | null; posted_at: TsNullable; created_at: Generated<Date>;
}
export interface JournalLineTable {
  company_id: string; id: Generated<string>; entry_id: string; position: number; account_code: string; contact_id: string | null; label: string; debit: NumDefault; credit: NumDefault;
}

export type StockReason = 'opening' | 'purchase' | 'sale' | 'sale_return' | 'adjustment' | 'receipt' | 'issue' | 'transfer' | 'cancellation';
export interface StockMovementTable {
  company_id: string; id: Generated<string>; product_id: string; warehouse_id: string; date: DateCol; direction: 'in' | 'out'; quantity: Num; value: Num;
  qty_after: Num; value_after: Num; wh_qty_after: Num; reason: StockReason; source_id: string | null; document_id: string | null; label: string; created_by: string | null; created_at: Generated<Date>;
}
export interface WarehouseTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; code: string; name: string; address: string | null; is_default: Generated<boolean>;
  archived_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface StockLevelTable { company_id: string; product_id: string; warehouse_id: string; quantity: NumDefault; }
export type StockDocType = 'receipt' | 'issue' | 'transfer' | 'inventory';
export interface StockDocumentTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; type: StockDocType; status: Generated<'draft' | 'done'>; number: string | null; date: DateCol;
  warehouse_id: string; dest_warehouse_id: string | null; reason: string; contact_id: string | null; treasury_account_id: string | null; treasury_movement_id: string | null;
  reference: string | null; notes: string | null; total_value: NumDefault; validated_at: TsNullable; validated_by: string | null; created_by: string | null;
  created_at: Generated<Date>; updated_at: Generated<Date>;
  project_id?: string | null;
}
export interface StockDocumentLineTable {
  company_id: string; id: Generated<string>; document_id: string; position: number; product_id: string;
  quantity: ColumnType<string | null, number | string | null | undefined, number | string | null>; expected: ColumnType<string | null, number | string | null | undefined, number | string | null>;
  unit_cost: ColumnType<string | null, number | string | null | undefined, number | string | null>; value: ColumnType<string | null, number | string | null | undefined, number | string | null>; note: string | null;
  lot_number: ColumnType<string | null, string | null | undefined, string | null>; expiry_date: ColumnType<string | null, string | null | undefined, string | null>;
}

type NumNullable = ColumnType<string | null, number | string | null | undefined, number | string | null>;
export interface EmployeeTable {
  company_id: string; site_id: Generated<string>; id: Generated<string>; number: string; first_name: string; last_name: string; job_title: string | null; department: string | null;
  hire_date: string; end_date: DateNullable; contract_type: Generated<'cdi' | 'cdd' | 'stage' | 'journalier' | 'occasionnel'>; cnps_number: string | null;
  marital_status: Generated<'single' | 'married' | 'divorced' | 'widowed'>; children: Generated<number>; parts_override: NumNullable;
  base_salary: NumDefault; housing_allowance: NumDefault; transport_allowance: NumDefault; other_allowances: NumDefault;
  category: string | null; target_net: NumNullable; extra_salary: NumDefault;
  payment_method: Generated<'cash' | 'bank_transfer' | 'mobile_money'>; bank_details_enc: string | null; phone: string | null; email: string | null;
  user_id: string | null; leave_opening_balance: NumDefault; leave_opening_date: DateNullable; manager_id: Generated<string | null>;
  created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface EmployeePhotoTable { company_id: string; employee_id: string; mime: string; data: Buffer; updated_at: Generated<Date>; }
export interface SiteTable {
  company_id: string; id: Generated<string>; code: string; name: string; address: string | null; city: string | null; phone: string | null;
  is_default: Generated<boolean>; archived_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export type AppointmentKind = 'meeting' | 'call' | 'visit' | 'delivery' | 'other';
export interface AppointmentTable {
  company_id: string; id: Generated<string>; site_id: Generated<string>; title: string; kind: Generated<AppointmentKind>; start_at: Date; end_at: Date; all_day: Generated<boolean>;
  location: string | null; notes: string | null; contact_id: string | null; status: Generated<'planned' | 'done' | 'cancelled'>;
  reminder_minutes: number | null; reminded_at: TsNullable; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface AppointmentAttendeeTable { company_id: string; appointment_id: string; user_id: string; }
export interface EvaluationCampaignTable {
  company_id: string; id: Generated<string>; name: string; period_start: string; period_end: string; due_date: DateNullable; criteria: Json;
  status: Generated<'open' | 'closed'>; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface EvaluationTable {
  company_id: string; id: Generated<string>; campaign_id: string; employee_id: string; evaluator_id: string | null; scores: JsonDefault; score: NumNullable;
  strengths: string | null; improvements: string | null; goals: string | null; comment: string | null;
  status: Generated<'draft' | 'submitted' | 'approved' | 'refused'>; submitted_at: TsNullable;
  bonus_amount: NumDefault; bonus_period: string | null; new_base_salary: NumNullable; previous_base_salary: NumNullable; raise_period: string | null; raise_applied_at: TsNullable;
  proposed_bonus: NumNullable; proposed_raise_percent: NumNullable;
  decided_by: string | null; decided_at: TsNullable; decision_note: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface ContactLogoTable { company_id: string; contact_id: string; mime: string; data: Buffer; updated_at: Generated<Date>; }
export interface CompanyLogoTable { company_id: string; mime: string; data: Buffer; updated_at: Generated<Date>; }
export type LeaveType = 'annual' | 'sick' | 'maternity' | 'family_event' | 'unpaid' | 'other';
export interface LeaveRequestTable {
  company_id: string; id: Generated<string>; employee_id: string; type: LeaveType; start_date: string; end_date: string; days: Num; reason: string | null;
  status: Generated<'pending' | 'approved' | 'refused' | 'cancelled'>; decided_by: string | null; decided_at: TsNullable; decision_note: string | null;
  created_by: string | null; created_at: Generated<Date>;
}
export interface PayrollSettingsTable { company_id: string; params: Json; notes: JsonDefault<unknown[]>; updated_by: string | null; updated_at: Generated<Date>; }
export interface PayrollRunTable {
  company_id: string; id: Generated<string>; period: string; status: Generated<'draft' | 'validated'>; params: Json;
  validated_at: TsNullable; validated_by: string | null; created_by: string | null; created_at: Generated<Date>;
}
export interface PayslipTable {
  company_id: string; id: Generated<string>; run_id: string; employee_id: string; employee: Json; inputs: Json; lines: Json; totals: Json;
  gross: Num; taxable: Num; net: Num; employer_cost: Num; paid_at: DateNullable;
}

export interface EmailMessageTable {
  id: Generated<string>; company_id: string | null; to_address: string; reply_to: string | null; from_name: string; subject: string; text_body: string; html_body: string;
  kind: string; entity_id: string | null; status: Generated<'queued' | 'sent' | 'failed'>; attempts: Generated<number>; next_attempt_at: Generated<Date>;
  last_error: string | null; sent_at: TsNullable; created_by: string | null; created_at: Generated<Date>;
}
export interface PasswordResetTable { id: Generated<string>; user_id: string; token_hash: string; expires_at: Ts; used_at: TsNullable; ip: string | null; created_at: Generated<Date>; }
export interface DocumentShareTable {
  company_id: string; id: Generated<string>; document_id: string; token_hash: string; expires_at: Ts; views: Generated<number>; last_viewed_at: TsNullable;
  created_by: string | null; created_at: Generated<Date>;
}

/** Calcul de l'impôt sur le résultat d'un exercice (IS / BIC et IMF), comptabilisé au 31/12 ; un seul actif par exercice. */
export interface IncomeTaxComputationTable {
  company_id: string; id: Generated<string>; year: number; data: Json; tax_due: Num; entry_id: string | null;
  created_by: string | null; created_at: Generated<Date>; cancelled_at: TsNullable; cancelled_by: string | null;
}
/** Affectation du résultat d'un exercice clôturé, décidée en assemblée ; une seule active par exercice. */
export interface ResultAppropriationTable {
  company_id: string; id: Generated<string>; year: number; decided_on: string; result: Num; data: Json; entry_id: string | null;
  created_by: string | null; created_at: Generated<Date>; cancelled_at: TsNullable; cancelled_by: string | null;
}
/** Note annexe saisie de la liasse fiscale (textes et tableau), par exercice. */
export interface FinancialStatementNoteTable { company_id: string; year: number; note_key: string; content: Json; updated_by: string | null; updated_at: Generated<Date>; }
/** Liasse fiscale figée à la clôture (ou régénérée à la demande), par exercice et version. */
export interface FinancialStatementArchiveTable {
  company_id: string; id: Generated<string>; year: number; version: number; data: Json; trigger: 'closing' | 'manual'; generated_by: string | null; generated_at: Generated<Date>;
}
export interface FiscalYearClosingTable {
  company_id: string; year: number; result: Num; entry_id: string | null; warnings: JsonDefault<unknown[]>; closed_by: string | null; closed_at: Generated<Date>;
}

/** Serveur d'envoi des e-mails réglé depuis la console éditeur (une seule ligne). */
export interface PlatformMailSettingsTable {
  id: Generated<boolean>; host: string; port: number; secure: boolean; username: string; password_enc: string; from_address: string;
  updated_by: string | null; updated_at: Generated<Date>;
}

export interface CompanyModuleTable { company_id: string; module: string; enabled: boolean; changed_by: string | null; changed_at: Generated<Date>; }
export interface CompanyFeatureTable { company_id: string; feature: string; enabled_by: string | null; enabled_at: Generated<Date>; }

/** Lot d'un article dans un entrepôt : quantité restante et date limite (fonctionnalité stock_lots). */
export interface StockLotTable {
  company_id: string; id: Generated<string>; product_id: string; warehouse_id: string; lot_number: string; expiry_date: string | null; quantity: Num; created_at: Generated<Date>;
}
export interface StockMovementLotTable { company_id: string; movement_id: string; lot_id: string; quantity: Num; }

/** Autre unité d'un article (sac, carton…) et son coefficient vers l'unité de stock (fonctionnalité units). */
export interface ProductUnitTable {
  company_id: string; id: Generated<string>; product_id: string; name: string; factor: Num; sale_price: NumNullable; purchase_price: NumNullable; archived_at: TsNullable; created_at: Generated<Date>;
}

/** Liste de prix (grossiste, demi-gros…) et ses prix par article et palier (fonctionnalité price_lists). */
export interface PriceListTable { company_id: string; id: Generated<string>; name: string; discount_pct: NumDefault; notes: string | null; archived_at: TsNullable; created_at: Generated<Date>; }
export interface PriceListItemTable { company_id: string; id: Generated<string>; list_id: string; product_id: string; unit_id: string | null; min_quantity: NumDefault; price: Num; }

/** Ligne de relevé bancaire importée, pointée avec un mouvement de trésorerie (fonctionnalité bank_reconciliation). */
export interface BankStatementLineTable {
  company_id: string; id: Generated<string>; account_id: string; date: DateCol; label: string; amount: Num; reference: string | null;
  movement_id: string | null; ignored_at: TsNullable; matched_by: string | null; matched_at: TsNullable; imported_by: string | null; imported_at: Generated<Date>;
}

/** Immobilisation et ses dotations aux amortissements (fonctionnalité fixed_assets). */
export interface FixedAssetTable {
  company_id: string; id: Generated<string>; code: string; name: string; category: string; asset_account: string; depreciation_account: string; expense_account: string;
  acquisition_date: DateCol; in_service_date: DateCol; cost: Num; duration_months: number; prior_depreciation: NumDefault; posting: 'none' | 'supplier' | 'opening';
  acquisition_entry_id: string | null; disposed_on: string | null; disposal_entry_id: string | null; notes: string | null; created_by: string | null; created_at: Generated<Date>;
}
export interface FixedAssetDepreciationTable { company_id: string; id: Generated<string>; asset_id: string; year: number; amount: Num; entry_id: string; created_at: Generated<Date>; }

/** Opportunité commerciale et ses actions (fonctionnalité crm). */
export interface OpportunityTable {
  company_id: string; id: Generated<string>; code: string; title: string; contact_id: string | null; prospect_name: string | null; prospect_phone: string | null; prospect_email: string | null;
  stage: Generated<'new' | 'qualified' | 'quote' | 'negotiation' | 'won' | 'lost'>; amount: NumDefault; expected_close: string | null; owner_id: string | null; source: string | null;
  quote_id: string | null; lost_reason: string | null; notes: string | null; closed_at: TsNullable; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface OpportunityActivityTable {
  company_id: string; id: Generated<string>; opportunity_id: string; kind: 'call' | 'meeting' | 'email' | 'note' | 'task'; note: string; due_date: string | null; done_at: TsNullable; user_id: string | null; created_at: Generated<Date>;
}

/** Règles de relance automatique des factures en retard (fonctionnalité auto_reminders). */
export interface DunningSettingsTable { company_id: string; enabled: Generated<boolean>; steps: Json; copy_to: string | null; last_run_on: string | null; updated_by: string | null; updated_at: Generated<Date>; }

/** Note de frais et son justificatif (fonctionnalité expenses). */
export interface ExpenseClaimTable {
  company_id: string; id: Generated<string>; code: string; user_id: string; date: DateCol; category: string; label: string; amount: Num;
  status: Generated<'submitted' | 'approved' | 'rejected' | 'paid'>; decided_by: string | null; decided_at: TsNullable; reject_reason: string | null;
  movement_id: string | null; paid_at: TsNullable; created_at: Generated<Date>;
  project_id?: string | null;
}
export interface ExpenseReceiptTable { company_id: string; claim_id: string; mime: string; data: Buffer; updated_at: Generated<Date>; }

export interface TaskTable {
  company_id: string; id: Generated<string>; title: string; notes: string | null; priority: Generated<'low' | 'normal' | 'high'>; due_date: DateNullable;
  created_by: string; assignee_id: string; done_at: TsNullable; done_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface TaskItemTable { company_id: string; id: Generated<string>; task_id: string; label: string; done: Generated<boolean>; position: Generated<number>; created_at: Generated<Date>; }
export interface TaskCommentTable { company_id: string; id: Generated<string>; task_id: string; author_id: string; body: string; created_at: Generated<Date>; }
export interface LetteringTable {
  company_id: string; id: Generated<string>; account_code: string; contact_id: string | null; code: string; amount: Num; auto: Generated<boolean>; created_by: string | null; created_at: Generated<Date>;
}
export interface YearEndAdjustmentTable {
  company_id: string; id: Generated<string>; year: number; kind: 'prepaid_expense' | 'deferred_revenue' | 'supplier_pending' | 'customer_pending' | 'accrued_expense';
  account_code: string; counterpart_code: string; contact_id: string | null; label: string; amount: Num; status: Generated<'draft' | 'posted'>;
  entry_id: string | null; reversal_entry_id: string | null; created_by: string | null; posted_by: string | null; posted_at: TsNullable; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface PurchaseAttachmentTable {
  company_id: string; id: Generated<string>; document_id: string; file_name: string; mime: string; size: number; data: Buffer; uploaded_by: string | null; created_at: Generated<Date>;
}
export interface JournalAttachmentTable {
  company_id: string; id: Generated<string>; entry_id: string; file_name: string; mime: string; size: number; data: Buffer; uploaded_by: string | null; created_at: Generated<Date>;
}
export interface LetteringLineTable { company_id: string; line_id: string; lettering_id: string; }
export interface AnalyticAxisTable { company_id: string; id: Generated<string>; name: string; archived_at: TsNullable; created_at: Generated<Date>; }
export interface AnalyticSectionTable { company_id: string; id: Generated<string>; axis_id: string; code: string; name: string; archived_at: TsNullable; created_at: Generated<Date>; }
export interface AnalyticAllocationTable { company_id: string; id: Generated<string>; line_id: string; axis_id: string; section_id: string; amount: Num; auto: Generated<boolean>; created_by: string | null; created_at: Generated<Date>; }
export interface TaxReturnTable {
  company_id: string; id: Generated<string>; kind: 'vat' | 'payroll_tax'; period: string; amount: NumDefault; credit: NumDefault; details: Json; entry_id: string | null;
  reference: string | null; filed_on: DateNullable; created_by: string | null; created_at: Generated<Date>;
}
export interface ExchangeRateTable { company_id: string; id: Generated<string>; currency: string; date: DateCol; rate: Num; created_by: string | null; created_at: Generated<Date>; }
export interface FxRevaluationTable {
  company_id: string; id: Generated<string>; year: number; rates: Json; details: Json; entry_id: string | null; reversal_id: string | null; provision_entry_id: string | null;
  created_by: string | null; created_at: Generated<Date>;
}
export interface BudgetTable { company_id: string; id: Generated<string>; name: string; year: number; axis_id: string | null; section_id: string | null; archived_at: TsNullable; created_by: string | null; created_at: Generated<Date>; }
export interface BudgetLineTable { company_id: string; id: Generated<string>; budget_id: string; position: Generated<number>; account: string; months: ColumnType<string[], number[], number[]>; }
export interface AnalyticRuleTable { company_id: string; id: Generated<string>; axis_id: string; account: string; section_id: string; created_at: Generated<Date>; }
export interface ConversationTable {
  company_id: string; id: Generated<string>; kind: 'direct' | 'group' | 'channel'; title: string | null; scope: 'company' | 'department' | 'team' | null; scope_value: string | null;
  direct_key: string | null; created_by_employee_id: string | null; last_message_at: TsNullable; archived_at: TsNullable; created_at: Generated<Date>;
}
export interface ConversationMemberTable {
  company_id: string; conversation_id: string; employee_id: string; role: Generated<'member' | 'admin'>; joined_at: Generated<Date>; left_at: TsNullable; last_read_at: TsNullable;
}
export interface ConversationMessageTable { company_id: string; id: Generated<string>; conversation_id: string; sender_employee_id: string; sender_user_id: string | null; body: Generated<string>; created_at: Generated<Date>; }
export interface AnnouncementTable { company_id: string; id: Generated<string>; author_employee_id: string; author_user_id: string | null; title: string; body: string; archived_at: TsNullable; created_at: Generated<Date>; }
export interface AnnouncementRecipientTable { company_id: string; announcement_id: string; employee_id: string; read_at: TsNullable; }
export interface MessageAttachmentTable {
  company_id: string; id: Generated<string>; message_id: string | null; announcement_id: string | null; file_name: string; mime: string; size: number; data: Buffer; created_at: Generated<Date>;
}

/** Commissions des commerciaux (fonctionnalité commissions). */
export interface CommissionPlanTable { company_id: string; employee_id: string; rate: Num; active: Generated<boolean>; created_at: Generated<Date>; updated_at: Generated<Date>; }
export interface CommissionRateTable { company_id: string; employee_id: string; category_id: string; rate: Num; }
export interface CommissionStatementTable {
  company_id: string; id: Generated<string>; employee_id: string; period: string; collected: Num; base: Num; amount: Num; lines: Json;
  payroll_period: string; approved_by: string; approved_at: Generated<Date>;
}
/** Contrats et abonnements clients (fonctionnalité contracts). */
export type ContractPeriodicity = 'monthly' | 'quarterly' | 'semiannual' | 'yearly';
export interface RentalPropertyTable {
  company_id: string; id: Generated<string>; name: string; address: string | null; city: string | null; site_id: Generated<string>; notes: string | null;
  created_by: string | null; created_at: Generated<Date>;
}
export interface RentalUnitTable {
  company_id: string; id: Generated<string>; property_id: string; name: string; kind: Generated<string>; area: NumNullable; rent: NumNullable; charges: NumNullable;
  notes: string | null; archived_at: TsNullable; created_at: Generated<Date>;
}
export interface RentalLeaseTable {
  company_id: string; id: Generated<string>; number: string; unit_id: string; contact_id: string; site_id: string; start_date: string; end_date: string | null;
  periodicity: Generated<'monthly' | 'quarterly'>; rent: Num; charges: NumDefault; vat_rate: NumDefault; payment_days: Generated<number>; deposit: NumDefault;
  deposit_movement_id: string | null; deposit_refund_movement_id: string | null; periods_billed: Generated<number>; next_date: string; status: Generated<'active' | 'ended'>;
  notes: string | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface FleetVehicleTable {
  company_id: string; id: Generated<string>; plate: string; kind: Generated<string>; make: string | null; model: string | null; fuel: Generated<string>; year: number | null;
  site_id: Generated<string>; driver_id: string | null; fixed_asset_id: string | null; initial_odometer: Generated<number>; service_interval_km: number | null;
  status: Generated<'active' | 'repair' | 'retired'>; notes: string | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface FleetDocumentTable {
  company_id: string; id: Generated<string>; vehicle_id: string; kind: string; label: string | null; reference: string | null; start_date: DateNullable; expires_on: string;
  created_by: string | null; created_at: Generated<Date>;
}
export interface FleetCostTable {
  company_id: string; id: Generated<string>; vehicle_id: string; date: string; kind: string; label: string; amount: Num; liters: NumNullable; odometer: number | null;
  supplier: string | null; movement_id: string | null; created_by: string | null; created_at: Generated<Date>;
}
export interface FleetOdometerTable {
  company_id: string; id: Generated<string>; vehicle_id: string; date: string; odometer: number; note: string | null; created_by: string | null; created_at: Generated<Date>;
}
export interface SalesContractTable {
  company_id: string; id: Generated<string>; number: string; contact_id: string; site_id: string | null; title: string; periodicity: ContractPeriodicity;
  start_date: string; end_date: string | null; periods_billed: Generated<number>; next_date: string; status: Generated<'active' | 'suspended' | 'ended'>; notes: string | null;
  created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
}
export interface SalesContractLineTable {
  company_id: string; id: Generated<string>; contract_id: string; position: number; product_id: string | null; description: string;
  quantity: Num; unit_price: Num; discount_pct: NumDefault; vat_rate: Num;
}
/** Projets et suivi du temps (fonctionnalité projects). */
export interface ProjectTable {
  company_id: string; id: Generated<string>; number: string; contact_id: string; site_id: string | null; title: string; billing_mode: 'fixed' | 'time';
  fixed_amount: NumNullable; hourly_rate: NumNullable; vat_rate: NumDefault; budget_hours: NumNullable; start_date: string; end_date: string | null;
  status: Generated<'active' | 'closed'>; notes: string | null; created_by: string | null; created_at: Generated<Date>; updated_at: Generated<Date>;
  retention_pct: NumNullable; advance_pct: NumNullable; advance_invoice_id: ColumnType<string | null, string | null | undefined, string | null>;
  reception_date: DateNullable; retention_release_date: DateNullable; retention_released_at: TsNullable;
}
export interface ProjectMilestoneTable { company_id: string; id: Generated<string>; project_id: string; position: number; label: string; pct: Num; invoice_id: string | null; }
export interface ProjectCostRateTable { company_id: string; employee_id: string; hourly_cost: Num; updated_at: Generated<Date>; }
export interface ProjectTimeEntryTable {
  company_id: string; id: Generated<string>; project_id: string; employee_id: string; date: string; hours: Num; note: string | null; billable: Generated<boolean>;
  invoice_id: string | null; created_by: string | null; created_at: Generated<Date>;
}
export interface DB {
  project: ProjectTable; project_milestone: ProjectMilestoneTable; project_cost_rate: ProjectCostRateTable; project_time_entry: ProjectTimeEntryTable;
  fne_settings: FneSettingsTable; fne_site: FneSiteTable;
  user_account: UserAccountTable; platform_role_assignment: PlatformRoleAssignmentTable; user_session: UserSessionTable;
  company: CompanyTable; company_membership: CompanyMembershipTable; role: RoleTable; membership_role: MembershipRoleTable;
  invitation: InvitationTable; company_setup: CompanySetupTable; plan: PlanTable; plan_version: PlanVersionTable; subscription: SubscriptionTable;
  subscription_event: SubscriptionEventTable; platform_invoice: PlatformInvoiceTable; platform_payment: PlatformPaymentTable;
  payment_webhook_event: PaymentWebhookEventTable; notification: NotificationTable; support_access_grant: SupportAccessGrantTable;
  audit_log: AuditLogTable; numbering_sequence: NumberingSequenceTable; numbering_freed: NumberingFreedTable; outbox_event: OutboxEventTable; contact: ContactTable;
  pos_config: PosConfigTable; pos_session: PosSessionTable; payment_method: PaymentMethodTable; pos_config_payment_method: PosConfigPaymentMethodTable; pos_order: PosOrderTable; pos_order_line: PosOrderLineTable; pos_payment: PosPaymentTable; pos_cash_move: PosCashMoveTable; pos_pin: PosPinTable; product_category: ProductCategoryTable; product_photo: ProductPhotoTable; company_formation: CompanyFormationTable; company_formation_step: CompanyFormationStepTable;
  product: ProductTable; sales_document: SalesDocumentTable; sales_document_line: SalesDocumentLineTable; sales_payment: SalesPaymentTable; sales_reminder: SalesReminderTable;
  purchase_document: PurchaseDocumentTable; purchase_document_line: PurchaseDocumentLineTable; purchase_payment: PurchasePaymentTable;
  treasury_account: TreasuryAccountTable; treasury_movement: TreasuryMovementTable;
  ledger_account: LedgerAccountTable; journal: JournalTable; journal_entry: JournalEntryTable; journal_line: JournalLineTable;
  stock_movement: StockMovementTable; warehouse: WarehouseTable; stock_level: StockLevelTable; stock_document: StockDocumentTable; stock_document_line: StockDocumentLineTable;
  sales_contract: SalesContractTable; sales_contract_line: SalesContractLineTable;
  fleet_vehicle: FleetVehicleTable; rental_property: RentalPropertyTable; rental_unit: RentalUnitTable; rental_lease: RentalLeaseTable; fleet_document: FleetDocumentTable; fleet_cost: FleetCostTable; fleet_odometer: FleetOdometerTable;
  commission_plan: CommissionPlanTable; commission_rate: CommissionRateTable; commission_statement: CommissionStatementTable;
  employee: EmployeeTable; employee_photo: EmployeePhotoTable; contact_logo: ContactLogoTable; company_logo: CompanyLogoTable; site: SiteTable; appointment: AppointmentTable; appointment_attendee: AppointmentAttendeeTable; evaluation_campaign: EvaluationCampaignTable; evaluation: EvaluationTable; payroll_settings: PayrollSettingsTable; payroll_run: PayrollRunTable; payslip: PayslipTable;
  email_message: EmailMessageTable; platform_mail_settings: PlatformMailSettingsTable; company_feature: CompanyFeatureTable; company_module: CompanyModuleTable; stock_lot: StockLotTable; product_unit: ProductUnitTable; price_list: PriceListTable; price_list_item: PriceListItemTable; bank_statement_line: BankStatementLineTable; fixed_asset: FixedAssetTable; fixed_asset_depreciation: FixedAssetDepreciationTable; opportunity: OpportunityTable; opportunity_activity: OpportunityActivityTable; dunning_settings: DunningSettingsTable; expense_claim: ExpenseClaimTable; expense_receipt: ExpenseReceiptTable; stock_movement_lot: StockMovementLotTable; password_reset: PasswordResetTable; document_share: DocumentShareTable; fiscal_year_closing: FiscalYearClosingTable; financial_statement_archive: FinancialStatementArchiveTable; financial_statement_note: FinancialStatementNoteTable; result_appropriation: ResultAppropriationTable; income_tax_computation: IncomeTaxComputationTable; pos_tab: PosTabTable; deposit_item: DepositItemTable; deposit_move: DepositMoveTable; product_deposit: ProductDepositTable; leave_request: LeaveRequestTable;
  task: TaskTable; task_item: TaskItemTable; task_comment: TaskCommentTable; lettering: LetteringTable; lettering_line: LetteringLineTable; analytic_axis: AnalyticAxisTable; analytic_section: AnalyticSectionTable; analytic_allocation: AnalyticAllocationTable; analytic_rule: AnalyticRuleTable; budget: BudgetTable; tax_return: TaxReturnTable; exchange_rate: ExchangeRateTable; fx_revaluation: FxRevaluationTable; budget_line: BudgetLineTable; year_end_adjustment: YearEndAdjustmentTable; journal_attachment: JournalAttachmentTable; purchase_attachment: PurchaseAttachmentTable; purchase_approval_level: PurchaseApprovalLevelTable; purchase_approval: PurchaseApprovalTable;
  conversation: ConversationTable; conversation_message: ConversationMessageTable; conversation_member: ConversationMemberTable; announcement: AnnouncementTable; announcement_recipient: AnnouncementRecipientTable; message_attachment: MessageAttachmentTable;
}
