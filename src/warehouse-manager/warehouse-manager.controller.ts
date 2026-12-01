import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  Header,
  Headers,
} from '@nestjs/common';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import { Throttle } from '@nestjs/throttler';
import { CODE_REQUEST, IDENTITY_LOOKUP } from '../common/throttling/limits';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiQuery,
  ApiBody,
} from '@nestjs/swagger';
import { WarehouseManagerService } from './warehouse-manager.service';
import {
  CreateClientDto,
  UpdateClientDto,
  CreateDepositDto,
  EditDepositDto,
  PreviewGradingDto,
  GetMovementDto,
  AttachClientDto,
  DetachClientDto,
  LookupClientDto,
} from './dto/wm.dto';
import { CreateWithdrawalDto } from '../withdrawals/dto/withdrawals.dto';
import { CreateLoanDto } from '../loans/dto/loans.dto';
import { CreateTradeDto } from '../trades/dto/trades.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { RequestDepositorOtpDto } from '../security/dto/request-otp.dto';

@ApiTags('Warehouse Manager')
@ApiBearerAuth()
@Roles('WAREHOUSE_MANAGER', 'TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('manager')
export class WarehouseManagerController {
  constructor(private readonly service: WarehouseManagerService) {}

  @Get('warehouses')
  @ApiOperation({ summary: "Warehouses assigned to the current manager (+ accepted commodities)" })
  getMyWarehouses(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.service.getMyWarehouses(tenantId, userId);
  }

  @Get('dashboard')
  @ApiOperation({
    summary:
      'Dashboard summary (warehouse-scoped, live): cards + status overview + distribution + capacity + recent activity + movement',
  })
  getDashboard(@CurrentUser('tenantId') tenantId: string) {
    return this.service.getDashboard(tenantId);
  }

  @Get('dashboard/movement')
  @ApiOperation({
    summary:
      "Filtered commodity-movement chart data. Three filter axes: ?period (preset window: 7d|30d|90d|6m|1y|ytd|all|custom), ?granularity (bucket size: day|week|month|quarter|year), and ?commodityIds (csv or repeated). When period=custom, pass ?from=YYYY-MM-DD&to=YYYY-MM-DD. Defaults: period=6m, granularity=month, all commodities — same numbers as the main dashboard's `commodityMovement`.",
  })
  @ApiQuery({ name: 'period', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'granularity', required: false })
  @ApiQuery({
    name: 'commodityIds',
    required: false,
    description: 'comma-separated list of commodity ids',
  })
  getCommodityMovement(
    @CurrentUser('tenantId') tenantId: string,
    @Query() query: GetMovementDto,
  ) {
    return this.service.getCommodityMovement(tenantId, query);
  }

  @Get('clients')
  @ApiOperation({ summary: 'List clients' })
  listClients(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('search') search?: string,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listClients(tenantId, userId, {
      search,
      type,
      page,
      limit,
    });
  }

  @Get('clients/stats')
  @ApiOperation({ summary: 'Client stat cards: total / active / inactive' })
  getClientStats(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.service.getClientStats(tenantId, userId);
  }

  @Throttle(IDENTITY_LOOKUP)
  @Post('clients/lookup')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Look up an existing client by NIN / BVN / national ID / ID number, with the identifier in the body (R-08). Same answer, hardening and limit as the GET, which it replaces.',
  })
  lookupClient(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: LookupClientDto,
    @CurrentUser('warehouseId') deskWarehouseId?: string,
  ) {
    return this.service.lookupClientByIdentifier(
      tenantId,
      userId,
      body.identifier,
      body.warehouseId ?? deskWarehouseId ?? null,
    );
  }

  /** Deprecated: puts the identifier in the URL. Use POST clients/lookup. */
  @Throttle(IDENTITY_LOOKUP)
  @Get('clients/lookup')
  @Header('Deprecation', 'true')
  @Header('Link', '</store/v1/manager/clients/lookup>; rel="successor-version"')
  @ApiOperation({
    deprecated: true,
    summary:
      'Deprecated: use POST /manager/clients/lookup. Look up an EXISTING client in this tenant by NIN / BVN / national ID / generic ID number. Used by the "add existing client to another warehouse" flow — a WM types the identifier, we return a slim identity envelope so the FE can render a preview card before the WM commits to attaching.',
    description:
      'Uniform-shape response regardless of hit/miss/out-of-scope + a 200ms wall-clock floor + audit-log write + 10-per-minute rate limit. All four are anti-probing hardening — without them, an operator could enumerate NIN/BVN existence via timing or error-shape differences. `warehouseId` (optional) is the warehouse the WM is currently signed into; when provided, it\'s excluded from the `presentInOtherWarehouses` count so the number reads correctly from the WM\'s perspective.',
  })
  @ApiQuery({
    name: 'identifier',
    required: true,
    description: 'The NIN / BVN / national ID value to search for',
  })
  @ApiQuery({
    name: 'warehouseId',
    required: false,
    description:
      "The warehouse the WM is currently working in. Excluded from `presentInOtherWarehouses` so the count reads as 'other warehouses'. Defaults to a desk session's warehouse.",
  })
  lookupClientByIdentifier(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('identifier') identifier: string,
    @Query('warehouseId') warehouseId?: string,
    @CurrentUser('warehouseId') deskWarehouseId?: string,
  ) {
    // AUTH-03: a desk session defaults to the warehouse it was opened at.
    return this.service.lookupClientByIdentifier(
      tenantId,
      userId,
      identifier,
      warehouseId ?? deskWarehouseId ?? null,
    );
  }

  @Post('warehouses/:warehouseId/clients/attach')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary:
      'Attach an EXISTING tenant client to this warehouse. Called after GET /manager/clients/lookup returns `canAttach: true` and the WM confirms the preview.',
    description:
      'Creates a ClientWarehouseAttachment row that makes the client immediately visible in this warehouse\'s client list — no receipt needed. Returns 409 { code: "CLIENT_ALREADY_ATTACHED", attachmentId } if an active attachment already exists (the FE should treat this as success and navigate to the client detail).',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['clientId'],
      properties: {
        clientId: {
          type: 'string',
          description: 'User id of the client (from lookup.identity.id)',
        },
        reason: {
          type: 'string',
          description:
            'Optional free-text note (e.g. "moved from Lagos to Ibadan branch")',
        },
      },
    },
  })
  attachClientToWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('warehouseId') warehouseId: string,
    @Body() body: AttachClientDto,
  ) {
    return this.service.attachClientToWarehouse(
      tenantId,
      userId,
      warehouseId,
      body.clientId,
      body.reason,
    );
  }

  @Delete('warehouses/:warehouseId/clients/:clientId/attach')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Detach a client from this warehouse (soft — the row survives for audit). The client's historical receipts remain queryable, they just stop appearing in this warehouse's client list.",
  })
  detachClientFromWarehouse(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('warehouseId') warehouseId: string,
    @Param('clientId') clientId: string,
    @Body() body: DetachClientDto,
  ) {
    return this.service.detachClientFromWarehouse(
      tenantId,
      userId,
      warehouseId,
      clientId,
      body.reason,
    );
  }

  @Get('clients/:id')
  @ApiOperation({
    summary:
      'Client detail + receipt stats. SCOPED to this WM: returns 404 if the caller has no visibility (no receipts in their warehouses, not the registrar, no active attachment). Previously this returned any client in the tenant by id — that leak is now closed.',
  })
  getClient(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.service.getClient(tenantId, id, userId);
  }

  @Get('clients/:id/kyc')
  @ApiOperation({
    summary:
      "The client's identifiers in full (NIN, BVN, ID numbers, account number, mother's maiden name), for the edit form: the detail masks them (B-12). Same scope as the detail; every read is audited.",
  })
  getClientKyc(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.service.getClientKyc(tenantId, id, userId);
  }

  @Post('clients/:id/password-link')
  @ApiOperation({
    summary:
      "Email a client in your scope a link to set their password: an invite if they've never signed in, else a reset. No password is returned or set here (SEC-09). Audited.",
  })
  sendClientPasswordLink(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.service.sendClientPasswordLink(tenantId, id, userId);
  }

  @Get('clients/:id/receipts')
  @ApiOperation({
    summary:
      "List a client's receipts (tree-backed; ?group=ACTIVE|LIENED|CANCELLED, ?search, ?page, ?limit)",
  })
  getClientReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('group') group?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getClientReceipts(tenantId, id, {
      group,
      search,
      page,
      limit,
    });
  }

  @Get('clients/:id/transactions')
  @ApiOperation({
    summary:
      "A client's unified transaction history (?type=DEPOSIT|WITHDRAWAL|LOAN|TRADE, ?page, ?limit)",
  })
  getClientTransactions(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.getClientTransactions(tenantId, id, {
      type,
      page,
      limit,
    });
  }

  @Idempotent()
  @Post('clients')
  @ApiOperation({ summary: 'Register a new client (returns login credentials ONCE)' })
  createClient(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: CreateClientDto,
  ) {
    return this.service.createClient(tenantId, userId, dto);
  }

  @Patch('clients/:id')
  @ApiOperation({
    summary:
      'Update a client profile. SCOPED to this WM — 404 if the client is not in the caller\'s visibility (same rules as GET /manager/clients/:id).',
  })
  updateClient(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() dto: UpdateClientDto,
  ) {
    return this.service.updateClient(tenantId, id, dto, userId);
  }

  @Get('commodities/:id/grading-parameters')
  @ApiOperation({
    summary:
      "Grading parameters for a commodity — drives the deposit form's dynamic inputs (one per parameter id)",
  })
  getCommodityGradingParameters(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getCommodityGradingParameters(tenantId, id);
  }

  @Get('receipts/:id')
  @ApiOperation({
    summary:
      'Explicit receipt detail: node + provenance (path-to-root) + descendants + ledger timeline',
  })
  getReceiptDetail(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getReceiptDetail(tenantId, id);
  }

  @Post('withdrawals/:id/dispatch')
  @ApiOperation({
    summary:
      'Dispatch (complete) an admin-approved withdrawal — fires CONSUMED on the ledger and recomputes fees at dispatch time. Alias for /withdrawals/:id/complete with WM scope assertion.',
  })
  dispatchWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') managerUserId: string,
    @Param('id') id: string,
  ) {
    return this.service.dispatchWithdrawal(tenantId, managerUserId, id);
  }

  @Get('withdrawals')
  @ApiOperation({
    summary:
      'Withdrawal requests list (?tab=all|pending|completed, ?status, ?search, ?page, ?limit)',
  })
  listWithdrawals(
    @CurrentUser('tenantId') tenantId: string,
    @Query('tab') tab?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listWithdrawals(tenantId, {
      tab,
      status,
      search,
      page,
      limit,
    });
  }

  @Get('withdrawals/stats')
  @ApiOperation({
    summary: 'Withdrawal cards: all / pending / approved / completed / rejected',
  })
  getWithdrawalStats(@CurrentUser('tenantId') tenantId: string) {
    return this.service.getWithdrawalStats(tenantId);
  }

  @Get('withdrawals/:id')
  @ApiOperation({
    summary:
      'Explicit withdrawal detail: request + receipt lineage + ledger trail',
  })
  getWithdrawalDetail(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getWithdrawalDetail(tenantId, id);
  }

  @Get('transactions')
  @ApiOperation({
    summary:
      'Transaction report list (?type=DEPOSIT|WITHDRAWAL|LOAN|PLEDGE|TRADE, ?search, ?page, ?limit)',
  })
  listTransactions(
    @CurrentUser('tenantId') tenantId: string,
    @Query('type') type?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listTransactions(tenantId, {
      type,
      search,
      page,
      limit,
    });
  }

  @Get('transactions/stats')
  @ApiOperation({
    summary: 'Transaction cards: total / deposit / pledges / dispatches',
  })
  getTransactionStats(@CurrentUser('tenantId') tenantId: string) {
    return this.service.getTransactionStats(tenantId);
  }

  @Get('transactions/:type/:id')
  @ApiOperation({
    summary:
      'Explicit transaction detail (record + receipt lineage + ledger trail)',
  })
  getTransactionDetail(
    @CurrentUser('tenantId') tenantId: string,
    @Param('type') type: string,
    @Param('id') id: string,
  ) {
    return this.service.getTransactionDetail(tenantId, type, id);
  }

  @Get('commodity-stats')
  @ApiOperation({
    summary: 'Commodity Management cards: total volume / deposits / withdrawals',
  })
  getCommodityStats(@CurrentUser('tenantId') tenantId: string) {
    return this.service.getCommodityStats(tenantId);
  }

  @Get('commodity-receipts')
  @ApiOperation({
    summary:
      'Registered receipts (?status=ACTIVE|CANCELLED|PLEDGE, ?commodityId, ?search, ?page, ?limit)',
  })
  listCommodityReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @Query('status') status?: string,
    @Query('commodityId') commodityId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.listCommodityReceipts(tenantId, {
      status,
      commodityId,
      search,
      page,
      limit,
    });
  }

  @Get('commodities')
  @ApiOperation({ summary: 'Commodities (+ active volume) — filter dropdown / overview' })
  listCommodities(@CurrentUser('tenantId') tenantId: string) {
    return this.service.listCommodities(tenantId);
  }

  @Get('commodities/:id')
  @ApiOperation({
    summary: 'Commodity detail + summary (total / withdrawn / loaned / traded)',
  })
  getCommodityDetail(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getCommodityDetail(tenantId, id);
  }

  // ── on-behalf transactions (manager acting for a client) ─────────────────

  @Get('financiers')
  @ApiOperation({ summary: 'List financiers available for loans' })
  listFinanciers(@CurrentUser('tenantId') tenantId: string) {
    return this.service.listFinanciers(tenantId);
  }

  @Get('clients/:id/eligible-receipts')
  @ApiOperation({
    summary: "Client's receipts eligible for a withdrawal (ACTIVE+APPROVED leaves in your warehouses)",
  })
  getClientEligibleReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.service.getClientEligibleReceipts(tenantId, id);
  }

  @Get('clients/:id/pledgeable-receipts')
  @ApiOperation({
    summary: "Client's receipts pledgeable for a loan (?commodity= optional filter)",
  })
  getClientPledgeableReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Query('commodity') commodity?: string,
  ) {
    return this.service.getClientPledgeableReceipts(tenantId, id, commodity);
  }

  @Throttle(CODE_REQUEST)
  @Post('clients/:id/transactions/request-otp')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Request the client's OTP for an on-behalf withdrawal, trade or loan on one receipt (`resourceId`), with its terms: `quantity` for a withdrawal, `pricePerUnit` for a listing, `amount` for a loan. The code always goes to the CLIENT, whatever their 2FA setting (AZ-08): the email says what it approves, and the client reads it back to the WM. It works only for that receipt and those terms.",
  })
  requestClientTransactionOtp(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') managerUserId: string,
    @Param('id') clientUserId: string,
    @Body() dto: RequestDepositorOtpDto,
  ) {
    return this.service.requestClientTransactionOtp(
      tenantId,
      managerUserId,
      clientUserId,
      dto,
    );
  }

  @Idempotent()
  @Post('clients/:id/withdrawals')
  @ApiOperation({ summary: 'Create a withdrawal request on a client’s behalf' })
  createWithdrawalOnBehalf(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') managerUserId: string,
    @Param('id') id: string,
    @Body() dto: CreateWithdrawalDto,
  ) {
    return this.service.createWithdrawalOnBehalf(
      tenantId,
      id,
      managerUserId,
      dto,
    );
  }

  @Post('clients/:id/loans')
  @ApiOperation({ summary: 'Create a loan application on a client’s behalf (pledges the receipt)' })
  createLoanOnBehalf(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') managerUserId: string,
    @Param('id') id: string,
    @Body() dto: CreateLoanDto,
  ) {
    return this.service.createLoanOnBehalf(tenantId, id, managerUserId, dto);
  }

  @Idempotent()
  @Post('clients/:id/trades')
  @ApiOperation({ summary: 'Push a client’s receipt to the exchange (trade) on their behalf' })
  createTradeOnBehalf(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') managerUserId: string,
    @Param('id') id: string,
    @Body() dto: CreateTradeDto,
  ) {
    return this.service.createTradeOnBehalf(tenantId, id, managerUserId, dto);
  }

  @Post('deposits/preview-grading')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Stateless preview of the computed grade for a set of measurements — call this on the deposit review screen so the WM (and client) see the grade BEFORE submit. Uses the same scoring as `POST /manager/deposits`, so preview/submit can't disagree.",
  })
  previewGrading(
    @CurrentUser('tenantId') tenantId: string,
    @Body() dto: PreviewGradingDto,
  ) {
    return this.service.previewGrading(tenantId, dto);
  }

  @Idempotent()
  @Post('deposits')
  @ApiOperation({
    summary:
      'Create a graded deposit for a client (scoped to the manager’s warehouse + accepted commodity). Result is PENDING_APPROVAL.',
  })
  createDeposit(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Body() dto: CreateDepositDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.service.createDeposit(
      tenantId,
      userId,
      roles ?? [],
      dto,
      idempotencyKey,
    );
  }

  @Patch('deposits/:receiptId')
  @ApiOperation({
    summary:
      "Edit a deposit the WM filed. Permitted ONLY while the receipt is PENDING_APPROVAL — once a tenant admin has approved it, further corrections are the TA's responsibility via PATCH /admin/receipts/:id/deposit-edit. All deposit fields are editable in this state: quantity, commodityId, warehouseId, grade, dateOfDeposit, measurements. If measurements are supplied without an explicit grade, the deposit is re-scored and the new computed grade is stamped. Every edit writes an ActivityLog row with before/after of changed fields.",
  })
  editDeposit(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Param('receiptId') receiptId: string,
    @Body() dto: EditDepositDto,
  ) {
    return this.service.editDeposit(
      tenantId,
      userId,
      roles ?? [],
      receiptId,
      dto,
    );
  }
}
