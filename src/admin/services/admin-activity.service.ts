import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { pageParams } from '../../common/pagination';

@Injectable()
export class AdminActivityService {
  constructor(private prisma: PrismaService) {}

  async getActivities(
    tenantId: string,
    filters: { page?: string; limit?: string },
  ) {
    // Bounded: at most 100 a page, and no NaN or negative values (R-09).
    const { page, limit, skip } = pageParams(filters.page, filters.limit, 20);

    const [logs, total] = await Promise.all([
      this.prisma.activityLog.findMany({
        where: { tenantId },
        include: {
          user: { select: { firstName: true, lastName: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.activityLog.count({ where: { tenantId } }),
    ]);

    return {
      data: logs,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async log(data: {
    tenantId: string;
    userId?: string;
    action: string;
    entityType: string;
    entityId?: string;
    description?: string;
    metadata?: any;
  }) {
    return this.prisma.activityLog.create({
      data: {
        tenantId: data.tenantId,
        userId: data.userId,
        action: data.action,
        entityType: data.entityType,
        entityId: data.entityId,
        description: data.description,
        metadata: data.metadata,
      },
    });
  }
}
