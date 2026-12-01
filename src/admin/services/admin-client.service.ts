import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { pageParams } from '../../common/pagination';

@Injectable()
export class AdminClientService {
  constructor(private prisma: PrismaService) {}

  /** A page of the tenant's clients, newest first (R-09, INF-04). */
  async getClients(tenantId: string, query: { page?: string; limit?: string }) {
    const { page, limit, skip } = pageParams(query.page, query.limit, 20);
    const where = {
      tenantId,
      roles: { some: { role: { name: 'CLIENT' } } },
    };
    const [clients, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          status: true,
          createdAt: true,
          _count: {
            select: {
              receipts: true,
              loans: true,
              tradesAsSeller: true,
              tradesAsBuyer: true,
            },
          },
        },
      }),
      this.prisma.user.count({ where }),
    ]);
    return {
      data: clients,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }
}
