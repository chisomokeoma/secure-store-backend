import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { toCsv } from '../../common/csv';
import {
  TRANSACTION_CSV_COLUMNS,
  WarehouseManagerService,
} from '../../warehouse-manager/warehouse-manager.service';

/**
 * Tenant-admin transaction reports. Delegates to the single canonical
 * collector (`WarehouseManagerService.listTransactions`) so admins and
 * managers share one definition of "a transaction" — no parallel
 * implementations, no drift.
 *
 * Admins (whScope = null) get the full tenant view; managers calling the WM
 * endpoint get their warehouse-scoped view. Same data shape on both.
 */
@Injectable()
export class AdminTransactionsService {
  constructor(
    private prisma: PrismaService,
    private wm: WarehouseManagerService,
  ) {}

  async getTransactions(
    tenantId: string,
    query: {
      type?: string;
      warehouseId?: string;
      clientId?: string;
      search?: string;
      from?: string;
      to?: string;
      page?: string;
      limit?: string;
    },
  ) {
    return this.wm.listTransactions(tenantId, {
      type: query.type,
      search: query.search,
      clientId: query.clientId,
      warehouseId: query.warehouseId,
      fromDate: query.from,
      toDate: query.to,
      page: query.page,
      limit: query.limit,
    });
  }

  async exportTransactions(
    tenantId: string,
    query: {
      format?: string;
      type?: string;
      warehouseId?: string;
      search?: string;
      from?: string;
      to?: string;
    },
  ) {
    // Every matching row: the paginated list caps a page at 200.
    const data = await this.wm.findTransactions(tenantId, {
      type: query.type,
      search: query.search,
      warehouseId: query.warehouseId,
      fromDate: query.from,
      toDate: query.to,
    });
    // Quoted per RFC 4180, with formula cells defused (FLOW-10).
    if (query.format === 'csv') return toCsv(TRANSACTION_CSV_COLUMNS, data);
    return data;
  }
}
