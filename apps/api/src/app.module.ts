import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AccessGuard } from './common/access.guard';
import { HttpExceptionFilter } from './common/http-exception.filter';
import { DatabaseModule } from './db/database.module';
import { AuditController } from './modules/audit/audit.controller';
import { AuditService } from './modules/audit/audit.service';
import { AuthController } from './modules/auth/auth.controller';
import { AuthService } from './modules/auth/auth.service';
import { SessionService } from './modules/auth/session.service';
import { BillingController, DevController, WebhooksController } from './modules/billing/billing.controller';
import { BillingScheduler } from './modules/billing/billing.scheduler';
import { BillingService } from './modules/billing/billing.service';
import { EntitlementService } from './modules/billing/entitlement.service';
import { QuotaService } from './modules/billing/quota.service';
import { ProductsController } from './modules/sales/products.controller';
import { PriceListsController } from './modules/sales/price-lists.controller';
import { DunningController } from './modules/sales/dunning.controller';
import { DunningService } from './modules/sales/dunning.service';
import { SalesController } from './modules/sales/sales.controller';
import { SalesService } from './modules/sales/sales.service';
import { PosController, PosPublicController } from './modules/pos/pos.controller';
import { PosTabsController } from './modules/pos/pos-tabs.controller';
import { DepositsController } from './modules/pos/deposits.controller';
import { ProductCategoriesController } from './modules/sales/product-categories.controller';
import { PosService } from './modules/pos/pos.service';
import { PurchasesController } from './modules/purchases/purchases.controller';
import { CashForecastController } from './modules/treasury/forecast.controller';
import { InvoiceCaptureController } from './modules/purchases/invoice-capture.controller';
import { PurchasesService } from './modules/purchases/purchases.service';
import { PurchaseApprovalsService } from './modules/purchases/approvals.service';
import { PurchaseApprovalsController } from './modules/purchases/approvals.controller';
import { ProfitabilityController } from './modules/reports/profitability.controller';
import { TreasuryController } from './modules/treasury/treasury.controller';
import { ReconciliationController } from './modules/treasury/reconciliation.controller';
import { ExpensesController } from './modules/treasury/expenses.controller';
import { FleetController } from './modules/fleet/fleet.controller';
import { RentalsController } from './modules/rentals/rentals.controller';
import { MessagesController } from './modules/messages/messages.controller';
import { TasksController } from './modules/tasks/tasks.controller';
import { AssetsController } from './modules/assets/assets.controller';
import { OpportunitiesController } from './modules/crm/opportunities.controller';
import { TreasuryService } from './modules/treasury/treasury.service';
import { FormationService } from './modules/accounting/formation.service';
import { AccountingController } from './modules/accounting/accounting.controller';
import { LetteringController } from './modules/accounting/lettering.controller';
import { YearEndController } from './modules/accounting/year-end.controller';
import { OpeningBalanceController } from './modules/accounting/opening-balance.controller';
import { SageExportController } from './modules/accounting/sage-export.controller';
import { DsfController } from './modules/accounting/dsf.controller';
import { AppropriationController } from './modules/accounting/appropriation.controller';
import { IncomeTaxController } from './modules/accounting/income-tax.controller';
import { AnalyticsController } from './modules/accounting/analytics.controller';
import { BudgetsController } from './modules/accounting/budgets.controller';
import { TaxReturnsController } from './modules/accounting/tax-returns.controller';
import { ExchangeRatesController, FxRevaluationController } from './modules/accounting/fx.controller';
import { AccountantDashboardController } from './modules/accounting/accountant-dashboard.controller';
import { AttachmentsController } from './modules/accounting/attachments.controller';
import { CashFlowService } from './modules/accounting/cash-flow.service';
import { LiasseService } from './modules/accounting/liasse.service';
import { AccountingService } from './modules/accounting/accounting.service';
import { BalancesService } from './modules/accounting/balances.service';
import { FinancialService } from './modules/accounting/financial.service';
import { StockController } from './modules/stock/stock.controller';
import { RestockController } from './modules/stock/restock.controller';
import { StockService } from './modules/stock/stock.service';
import { PayrollController } from './modules/payroll/payroll.controller';
import { DeclarationsController } from './modules/payroll/declarations.controller';
import { PayrollInsightsService } from './modules/payroll/payroll-insights.service';
import { PayrollService } from './modules/payroll/payroll.service';
import { CommissionsController } from './modules/sales/commissions.controller';
import { ContractsController } from './modules/sales/contracts.controller';
import { ContractsService } from './modules/sales/contracts.service';
import { ProjectsController } from './modules/sales/projects.controller';
import { FneController } from './modules/sales/fne.controller';
import { FneService } from './modules/sales/fne.service';
import { ProjectsService } from './modules/sales/projects.service';
import { CommissionsService } from './modules/sales/commissions.service';
import { MailService } from './modules/mail/mail.service';
import { EmailsController } from './modules/mail/emails.controller';
import { PublicDocumentsController } from './modules/sales/public.controller';
import { LeaveController } from './modules/leave/leave.controller';
import { LeaveService } from './modules/leave/leave.service';
import { DashboardController } from './modules/dashboard/dashboard.controller';
import { DashboardService } from './modules/dashboard/dashboard.service';
import { JobsController } from './modules/jobs/jobs.controller';
import { ReportsController } from './modules/reports/reports.controller';
import { ReportsService } from './modules/reports/reports.service';
import { ContactsController } from './modules/contacts/contacts.controller';
import { SitesController } from './modules/sites/sites.controller';
import { SitesService } from './modules/sites/sites.service';
import { CalendarController } from './modules/calendar/calendar.controller';
import { CalendarService } from './modules/calendar/calendar.service';
import { EvaluationsController } from './modules/evaluations/evaluations.controller';
import { EvaluationsService } from './modules/evaluations/evaluations.service';
import { CompaniesController } from './modules/companies/companies.controller';
import { ProvisioningService } from './modules/companies/provisioning.service';
import { ExportController } from './modules/exports/export.controller';
import { HealthController } from './modules/platform/health.controller';
import { PlatformController } from './modules/platform/platform.controller';
import { MailSettingsController } from './modules/platform/mail-settings.controller';
import { FeaturesController, FeaturesOverviewController, ModulesController, ProfilesController } from './modules/platform/features.controller';
import { SetupController } from './modules/platform/setup.controller';
import { SetupService } from './modules/platform/setup.service';
import { MembersController } from './modules/rbac/members.controller';
import { RolesController } from './modules/rbac/roles.controller';
import { PlatformSupportController, SupportAccessController } from './modules/support/support.controller';

@Module({
  imports: [
    DatabaseModule,
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: Number(process.env.AUTH_RATE_LIMIT ?? 10) }]),
  ],
  controllers: [
    HealthController, AuthController, CompaniesController, MembersController, RolesController, BillingController, WebhooksController,
    DevController, AuditController, SupportAccessController, PlatformSupportController, PlatformController, MailSettingsController, FeaturesController, FeaturesOverviewController, ModulesController, ProfilesController, SetupController, ExportController,
    ContactsController, ProductsController, ProductCategoriesController, PriceListsController, DunningController, CommissionsController, ContractsController, ProjectsController, FneController, SalesController, InvoiceCaptureController, PurchaseApprovalsController, PurchasesController, CashForecastController, TreasuryController, ReconciliationController, ExpensesController, FleetController, RentalsController, MessagesController, TasksController, AssetsController, OpportunitiesController, AccountingController, LetteringController, YearEndController, OpeningBalanceController, SageExportController, DsfController, AppropriationController, IncomeTaxController, AnalyticsController, BudgetsController, TaxReturnsController, ExchangeRatesController, FxRevaluationController, AccountantDashboardController, AttachmentsController, RestockController, StockController, PayrollController, DeclarationsController, PublicDocumentsController, EmailsController, LeaveController, DashboardController, JobsController, ProfitabilityController, ReportsController, SitesController, CalendarController, EvaluationsController, PosController, PosTabsController, DepositsController, PosPublicController,
  ],
  providers: [
    AuditService, SessionService, AuthService, ProvisioningService, EntitlementService, QuotaService, BillingService, BillingScheduler, SalesService, PurchasesService, PurchaseApprovalsService, TreasuryService, AccountingService, FinancialService, CashFlowService, LiasseService, FormationService, BalancesService, StockService, PayrollService, PayrollInsightsService, CommissionsService, ContractsService, ProjectsService, FneService, MailService, DunningService, LeaveService, DashboardService, ReportsService, CalendarService, EvaluationsService, SitesService, SetupService, PosService,
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule {}
