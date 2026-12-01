import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  Query,
  UseGuards,
  Headers,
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
import { TradesService } from './trades.service';
import {
  CreateTradeDto,
  SettleTradeDto,
  TradeListingDto,
  TradeResponseDto,
  PaginatedTradeResponseDto,
} from './dto/trades.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { ReadScope } from '../common/access-scope';
import type { AccessScope } from '../common/access-scope';
import { effectiveRoles } from '../common/scope.util';

@ApiTags('Trades')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('trades')
export class TradesController {
  constructor(private readonly tradesService: TradesService) {}

  @Get()
  @ApiOperation({
    summary:
      "List trades: a client's own (as seller or buyer), a manager's warehouses', or the whole organisation for admins",
  })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiResponse({ status: 200, type: PaginatedTradeResponseDto })
  getTrades(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
  ) {
    return this.tradesService.getTrades(
      tenantId,
      { status, page, limit, search },
      scope,
    );
  }

  @Get('listings')
  @ApiOperation({
    summary:
      "The marketplace (FLOW-06): open listings in the organisation, newest first, with the seller's name and the price. A warehouse manager sees their warehouses' only.",
  })
  getListings(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
  ) {
    return this.tradesService.getListings(tenantId, scope);
  }

  @Idempotent()
  @Post()
  // Self-service only: the caller lists their own receipt. Warehouse
  // managers list on a client's behalf through /manager/clients.
  @Roles('CLIENT')
  @ApiOperation({
    summary:
      'List a whole receipt for sale at `pricePerUnit` (FLOW-06). Holds the receipt (HELD_TRADE) until it sells, the seller delists it, or it lapses after TRADE_LISTING_TTL_DAYS (default 14).',
  })
  @ApiResponse({ status: 201, type: TradeResponseDto })
  createTrade(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Body() body: CreateTradeDto,
  ) {
    return this.tradesService.createTrade(tenantId, body, userId);
  }

  @Post(':id/settle')
  @Roles('TENANT_ADMIN')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Settle a trade — transfers receipt ownership to buyer, status returns to ACTIVE',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: TradeResponseDto })
  settleTrade(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @Param('id') id: string,
    @Body() body: SettleTradeDto,
  ) {
    return this.tradesService.settleTrade(tenantId, id, body.buyerId, userId);
  }

  @Post(':id/cancel')
  @Roles('TENANT_ADMIN', 'CLIENT')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Take a listing down — returns the receipt to ACTIVE. An admin, or the seller delisting their own (FLOW-06); 409 TRADE_NOT_LISTED once sold, cancelled or lapsed.',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: TradeResponseDto })
  cancelTrade(
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') roles: string[],
    @Headers('x-active-role') activeRole: string | undefined,
    @Param('id') id: string,
  ) {
    return this.tradesService.cancelTrade(tenantId, id, {
      userId,
      roles: effectiveRoles(roles, activeRole),
    });
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get trade detail (own only if CLIENT)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: TradeListingDto })
  getTradeDetail(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('id') id: string,
  ) {
    return this.tradesService.getTradeDetail(tenantId, id, scope);
  }
}
