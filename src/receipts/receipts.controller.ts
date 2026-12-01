import {
  Controller,
  Get,
  NotImplementedException,
  Param,
  Query,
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
import { ReceiptsService } from './receipts.service';
import {
  ReceiptDetailsDto,
  ReceiptStatsDto,
  PaginatedReceiptResponseDto,
} from './dto/receipts.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { ReadScope } from '../common/access-scope';
import type { AccessScope } from '../common/access-scope';

@ApiTags('Warehouse Receipts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('receipts')
export class ReceiptsController {
  constructor(private readonly receiptsService: ReceiptsService) {}

  @Get()
  @ApiOperation({
    summary:
      "List receipts (auto-scoped to the caller if they're a CLIENT). The `status` query drives the four UI tabs: ALL · ACTIVE · LIENED · CANCELLED. SPLIT internal nodes are excluded everywhere. Each row carries `group` (the bucket), the raw `status` + `approvalStatus`, and — for liened rows — the `request` object describing the withdrawal/loan/trade holding the receipt.",
  })
  @ApiQuery({
    name: 'status',
    required: false,
    description:
      'ALL | ACTIVE | LIENED (alias PLEDGE) | CANCELLED, or a raw ReceiptStatus value',
  })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({
    name: 'pledgeable',
    required: false,
    description:
      'true: only receipts that can be pledged now (active and approved), for the new-pledge picker (R-74).',
  })
  @ApiResponse({ status: 200, type: PaginatedReceiptResponseDto })
  getReceipts(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('pledgeable') pledgeable?: string,
  ) {
    return this.receiptsService.getReceipts(
      tenantId,
      { status, page, limit, search, pledgeable: pledgeable === 'true' },
      scope,
    );
  }

  @Get('stats')
  @ApiOperation({ summary: 'Aggregate receipt stats (auto-scoped if CLIENT)' })
  @ApiResponse({ status: 200, type: ReceiptStatsDto })
  getReceiptStats(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
  ) {
    return this.receiptsService.getReceiptStats(tenantId, scope);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get receipt details (own only if CLIENT)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 200, type: ReceiptDetailsDto })
  getReceiptDetail(
    @CurrentUser('tenantId') tenantId: string,
    @ReadScope() scope: AccessScope,
    @Param('id') id: string,
  ) {
    return this.receiptsService.getReceiptDetail(tenantId, id, scope);
  }

  // Receipt documents are decision D-14. Until they exist these answer 501
  // with a code, not a 200 with placeholder text (R-13).
  @Get(':id/pdf')
  @ApiOperation({ summary: 'Receipt as a PDF (not available yet)' })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 501, description: 'NOT_IMPLEMENTED' })
  streamPdf(): never {
    throw receiptDocumentsNotAvailable();
  }

  @Get(':id/download')
  @ApiOperation({
    summary: 'Download the receipt as a PDF (not available yet)',
  })
  @ApiParam({ name: 'id' })
  @ApiResponse({ status: 501, description: 'NOT_IMPLEMENTED' })
  downloadDepositReceipt(): never {
    throw receiptDocumentsNotAvailable();
  }
}

function receiptDocumentsNotAvailable() {
  return new NotImplementedException({
    code: 'NOT_IMPLEMENTED',
    message: 'Receipt documents are not available yet.',
  });
}
