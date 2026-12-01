import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiQuery,
  ApiParam,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { LoansService } from './loans.service';
import {
  FinancierDto,
  PledgeableReceiptDto,
  CalculateLoanDto,
  CreateLoanDto,
  EditLoanDto,
  LoanCalculationResponseDto,
  LoanResponseDto,
  RejectLoanDto,
} from './dto/loans.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { ReadScope } from '../common/access-scope';
import type { AccessScope } from '../common/access-scope';

@ApiTags('Loans')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('loans')
export class LoansController {
  constructor(private readonly loansService: LoansService) {}

  @Get('financiers')
  @ApiOperation({ summary: 'Get list of available financiers' })
  @ApiResponse({ status: 200, type: [FinancierDto] })
  getFinanciers(@CurrentUser('tenantId') tenantId: string) {
    return this.loansService.getFinanciers(tenantId);
  }

  @Get('pledgeable-receipts')
  @ApiOperation({ summary: 'Get receipts available to be pledged for a loan' })
  @ApiQuery({ name: 'commodity', required: false })
  @ApiResponse({ status: 200, type: [PledgeableReceiptDto] })
  getPledgeableReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Query('commodity') commodity?: string,
  ) {
    return this.loansService.getPledgeableReceipts(tenantId, userId, commodity);
  }

  @Post('calculate')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Calculate loan terms' })
  @ApiResponse({ status: 200, type: LoanCalculationResponseDto })
  calculateLoan(
    @CurrentUser('tenantId') tenantId: string,
    @Body() body: CalculateLoanDto,
  ) {
    return this.loansService.calculateLoan(tenantId, body);
  }

  @Post()
  // Self-service only: the caller pledges their own receipt. Warehouse
  // managers apply on a client's behalf through /manager/clients.
  @Roles('CLIENT')
  @ApiOperation({
    summary: 'Create a new loan application — pledges the collateral receipt',
  })
  @ApiResponse({ status: 201, type: LoanResponseDto })
  createLoan(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: CreateLoanDto,
  ) {
    return this.loansService.createLoan(tenantId, body, userId);
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      "Edit a previously-filed loan. Permission: the owning client, a tenant admin, or a WM assigned to the pledged receipt's warehouse. State rules: non-admins can only edit while the loan is PENDING; admins can edit through PENDING / APPROVED / ACTIVE but not terminal states (REPAID, DEFAULTED, REJECTED, CANCELLED). amount + financierId are edit-locked after PENDING; notes remain editable. When amount or financierId change in PENDING, totalInterest / monthlyPayment / tenureMonths are recomputed.",
  })
  editLoan(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Param('id') id: string,
    @Body() body: EditLoanDto,
  ) {
    return this.loansService.editLoan({
      tenantId,
      loanId: id,
      actorUserId: userId,
      actorRoles: roles ?? [],
      dto: body,
    });
  }

  @Post(':id/approve')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Approve loan — moves PENDING → ACTIVE' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: LoanResponseDto })
  approveLoan(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.loansService.approveLoan(tenantId, id, userId);
  }

  @Post(':id/reject')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reject loan — returns pledged receipt to ACTIVE',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: LoanResponseDto })
  rejectLoan(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: RejectLoanDto,
  ) {
    return this.loansService.rejectLoan(tenantId, id, userId, body.reason);
  }

  @Post(':id/repay')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Mark loan as repaid — releases the pledged receipt',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: LoanResponseDto })
  repayLoan(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
  ) {
    return this.loansService.repayLoan(tenantId, id, userId);
  }

  @Get(':id')
  @ApiOperation({
    summary: "Get loan details: a client's own, or in a manager's warehouses",
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: LoanResponseDto })
  getLoanDetail(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('id') id: string,
  ) {
    return this.loansService.getLoanDetail(tenantId, id, scope);
  }
}
