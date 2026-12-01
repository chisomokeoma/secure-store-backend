import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  Headers,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Idempotent } from '../common/idempotency/idempotent.decorator';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { WithdrawalsService } from './withdrawals.service';
import {
  CalculateWithdrawalDto,
  CancelWithdrawalDto,
  CreateWithdrawalDto,
  RejectWithdrawalDto,
  EditWithdrawalDto,
  WithdrawalCalculationResponseDto,
  WithdrawalResponseDto,
  PaginatedWithdrawalResponseDto,
} from './dto/withdrawals.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { ReadScope } from '../common/access-scope';
import { effectiveRoles } from '../common/scope.util';
import type { AccessScope } from '../common/access-scope';

@ApiTags('Withdrawals')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('withdrawals')
export class WithdrawalsController {
  constructor(private readonly withdrawalsService: WithdrawalsService) {}

  @Get()
  @ApiOperation({
    summary:
      "List withdrawal requests: a client's own, a manager's warehouses', or the whole organisation for admins",
  })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiResponse({ status: 200, type: PaginatedWithdrawalResponseDto })
  getWithdrawals(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.withdrawalsService.getWithdrawals(
      tenantId,
      { status, page, limit, search },
      scope,
    );
  }

  @Get('eligible-receipts')
  @ApiOperation({
    summary:
      "Caller's receipts eligible for withdrawal (filter by ?warehouseId= and ?commodityId= for the 3-step selection flow)",
  })
  @ApiQuery({ name: 'warehouseId', required: false })
  @ApiQuery({ name: 'commodityId', required: false })
  @ApiResponse({ status: 200, description: 'List of eligible receipts' })
  getEligibleReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('warehouseId') warehouseId?: string,
    @Query('commodityId') commodityId?: string,
  ) {
    return this.withdrawalsService.getEligibleReceipts(
      tenantId,
      userId,
      warehouseId ? [warehouseId] : undefined,
      commodityId,
    );
  }

  @Get('receipts/:receiptId/prefill')
  @ApiOperation({ summary: 'Prefill withdrawal data for a receipt' })
  @ApiParam({ name: 'receiptId' })
  @ApiResponse({ status: 200, description: 'Prefill data' })
  getReceiptPrefill(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('receiptId') receiptId: string,
  ) {
    return this.withdrawalsService.getReceiptPrefill(
      tenantId,
      receiptId,
      scope,
    );
  }

  @Post('calculate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Calculate fees for a proposed withdrawal' })
  @ApiResponse({ status: 200, type: WithdrawalCalculationResponseDto })
  calculateWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Body() body: CalculateWithdrawalDto,
  ) {
    return this.withdrawalsService.calculateWithdrawal(tenantId, body, scope);
  }

  @Idempotent()
  @Post()
  // Self-service only: the caller withdraws from their own receipt.
  // Warehouse managers file on-behalf withdrawals through /manager/clients.
  @Roles('CLIENT')
  @ApiOperation({ summary: 'Create a new withdrawal request' })
  @ApiResponse({ status: 201, type: WithdrawalResponseDto })
  createWithdrawalRequest(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: CreateWithdrawalDto,
  ) {
    return this.withdrawalsService.createWithdrawalRequest(
      tenantId,
      body,
      userId,
    );
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      "Edit a previously-filed withdrawal. Permission: the owning client, a tenant admin, or a WM assigned to the held receipt's warehouse. State rules: non-admins can only edit while the withdrawal is PENDING_PAYMENT; admins can edit through PENDING_PAYMENT / PAID_PENDING_APPROVAL / APPROVED but not COMPLETED or REJECTED (terminal). Quantity is NOT editable here — reject and refile if it's wrong.",
  })
  editWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Param('id') id: string,
    @Body() body: EditWithdrawalDto,
  ) {
    return this.withdrawalsService.editWithdrawal({
      tenantId,
      withdrawalId: id,
      actorUserId: userId,
      actorRoles: roles ?? [],
      dto: body,
    });
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Cancel a withdrawal before it's paid (FLOW-03). The owning client, a tenant admin, or a warehouse manager assigned to the receipt's warehouse. PENDING_PAYMENT only (409 WITHDRAWAL_NOT_PENDING_PAYMENT otherwise); closes it as REJECTED with the reason, as the expiry job does. Nothing is held before payment, so the receipt is unchanged.",
  })
  @ApiParam({ name: 'id' })
  cancelWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Headers('x-active-role') activeRole: string | undefined,
    @Param('id') id: string,
    @Body() body: CancelWithdrawalDto,
  ) {
    return this.withdrawalsService.cancelWithdrawal(
      tenantId,
      id,
      userId,
      effectiveRoles(roles, activeRole),
      body.reason,
    );
  }

  @Post(':id/confirm-payment')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Confirm payment — moves PENDING_PAYMENT → PAID_PENDING_APPROVAL. Callable by the withdrawal's owning client (self-attestation: 'I made the transfer') OR by a tenant admin (e.g. cash payment confirmed at the desk). The admin's `approve` step is the actual verification.",
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: WithdrawalResponseDto })
  confirmPayment(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Param('id') id: string,
  ) {
    return this.withdrawalsService.confirmPayment(
      tenantId,
      id,
      userId,
      roles ?? [],
    );
  }

  @Post(':id/approve')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Approve withdrawal — moves PAID_PENDING_APPROVAL → APPROVED',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: WithdrawalResponseDto })
  approveWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.withdrawalsService.approveWithdrawal(tenantId, id, userId);
  }

  @Post(':id/reject')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reject withdrawal' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: WithdrawalResponseDto })
  rejectWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: RejectWithdrawalDto,
  ) {
    // The rejecter and the reason are kept, and the reason told to the
    // client (AUD-01, P2-45).
    return this.withdrawalsService.rejectWithdrawal(
      tenantId,
      id,
      userId,
      body.reason,
    );
  }

  @Post(':id/complete')
  // Warehouse managers dispatch through /manager/withdrawals/:id/dispatch,
  // which checks they are assigned to the holding warehouse.
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Complete withdrawal — cancels source receipt, issues child receipt for remainder',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, description: 'Completion details' })
  completeWithdrawal(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.withdrawalsService.completeWithdrawal(tenantId, id, userId);
  }

  @Get(':id/fee-quote')
  @ApiOperation({
    summary:
      "What dispatching RIGHT NOW would charge: the fee on the withdrawal stands (it's locked through the planned date at payment), and dispatching after that adds a late fee, shown as `delta` and `projectedAtNow.lateFee`, with the fee terms used.",
  })
  @ApiParam({ name: 'id' })
  getFeeQuote(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('id') id: string,
  ) {
    return this.withdrawalsService.getFeeQuote(tenantId, id, scope);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      "Get withdrawal details: a client's own, or in a manager's warehouses",
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: WithdrawalResponseDto })
  getWithdrawalDetail(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('id') id: string,
  ) {
    return this.withdrawalsService.getWithdrawalDetail(tenantId, id, scope);
  }
}
