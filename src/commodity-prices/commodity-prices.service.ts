import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SetReferencePriceDto } from './dto/reference-price.dto';

/** A little slack for clocks when a price is set to take effect "now". */
const PAST_TOLERANCE_MS = 5 * 60_000;

/**
 * Newest first. Of two prices starting at the same moment (two set for the
 * same day), the one set later wins.
 */
const PRICE_ORDER: Prisma.CommodityPriceOrderByWithRelationInput[] = [
  { effectiveAt: 'desc' },
  { createdAt: 'desc' },
];

const priceView = {
  id: true,
  pricePerUnit: true,
  unit: true,
  currency: true,
  effectiveAt: true,
  source: true,
  createdAt: true,
  setBy: { select: { id: true, firstName: true, lastName: true } },
} as const;

type PriceRow = Prisma.CommodityPriceGetPayload<{ select: typeof priceView }>;

function projectPrice(p: PriceRow) {
  return {
    id: p.id,
    pricePerUnit: p.pricePerUnit.toFixed(2),
    unit: p.unit,
    currency: p.currency,
    effectiveFrom: p.effectiveAt,
    source: p.source,
    setBy: { id: p.setBy.id, name: `${p.setBy.firstName} ${p.setBy.lastName}` },
    createdAt: p.createdAt,
  };
}

/**
 * Reads (and — later — writes) commodity reference prices.
 *
 * Q2 decision: pledge valuation is looked up automatically per current
 * market data. In v1 the DB table (`CommodityPrice`) is populated
 * manually by a TA (or seed). A future sync job can insert rows with
 * `source != 'MANUAL'` without any change to this reader — we always
 * pick the latest effective row.
 *
 * `lookupValuation` is the pledge-time entry point: given a
 * (tenantId, commodityId, quantity), return the reference monetary
 * value in NGN. Null when no price is on file — the pledge still
 * succeeds, just with `valuationAtPledge = null` on the row and a
 * "—" in the FE column.
 */
@Injectable()
export class CommodityPricesService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The latest CommodityPrice row whose effectiveAt <= now for a given
   * (tenant, commodity). Returns null when no price is on file.
   *
   * Uses the composite index (tenantId, commodityId, effectiveAt DESC)
   * so this is a single index scan even on a large price history.
   */
  async currentPrice(tenantId: string, commodityId: string) {
    return this.prisma.commodityPrice.findFirst({
      where: {
        tenantId,
        commodityId,
        effectiveAt: { lte: new Date() },
      },
      orderBy: PRICE_ORDER,
    });
  }

  /**
   * Multiply the current per-unit price by the pledged quantity to get
   * the reference valuation. Both `pricePerUnit` and `quantity` are
   * Prisma Decimals so the multiplication is exact (no float drift).
   *
   * Returns `{ value, currency }` when a price exists; null otherwise.
   * Caller stores the value on Pledge.valuationAtPledge and the
   * currency on Pledge.currency (defaults to NGN when missing).
   */
  async lookupValuation(args: {
    tenantId: string;
    commodityId: string;
    quantity: Prisma.Decimal | string | number;
  }): Promise<{ value: Prisma.Decimal; currency: string } | null> {
    const price = await this.currentPrice(args.tenantId, args.commodityId);
    if (!price) return null;
    const qty = new Prisma.Decimal(args.quantity);
    return {
      value: price.pricePerUnit.mul(qty),
      currency: price.currency,
    };
  }

  /**
   * GET /admin/reference-prices (MT-01). Without `commodityId`: every
   * commodity of the tenant with its current price (null when none) and the
   * next scheduled one, and how many have no current price, since
   * valuations skip those. With it: that commodity's current price, its
   * scheduled prices (soonest first) and its history (newest first).
   */
  async listReferencePrices(tenantId: string, commodityId?: string) {
    const now = new Date();
    if (commodityId) {
      const commodity = await this.prisma.commodity.findFirst({
        where: { id: commodityId, tenantId },
        select: { id: true, name: true, code: true, unitOfMeasure: true },
      });
      if (!commodity) throw new NotFoundException('Commodity not found');
      const rows = await this.prisma.commodityPrice.findMany({
        where: { tenantId, commodityId },
        orderBy: PRICE_ORDER,
        take: 100,
        select: priceView,
      });
      const current = rows.find((r) => r.effectiveAt <= now) ?? null;
      return {
        commodity: {
          id: commodity.id,
          name: commodity.name,
          code: commodity.code,
          unit: commodity.unitOfMeasure,
        },
        current: current ? projectPrice(current) : null,
        scheduled: rows
          .filter((r) => r.effectiveAt > now)
          .reverse()
          .map(projectPrice),
        history: rows.filter((r) => r.effectiveAt <= now).map(projectPrice),
      };
    }

    const commodities = await this.prisma.commodity.findMany({
      where: { tenantId },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, code: true, unitOfMeasure: true },
    });
    const items = await Promise.all(
      commodities.map(async (c) => {
        const [current, next] = await Promise.all([
          this.prisma.commodityPrice.findFirst({
            where: { tenantId, commodityId: c.id, effectiveAt: { lte: now } },
            orderBy: PRICE_ORDER,
            select: priceView,
          }),
          // The next price to take effect: the soonest start, and of two
          // with that start, the one set later (it's the one that applies).
          this.prisma.commodityPrice.findFirst({
            where: { tenantId, commodityId: c.id, effectiveAt: { gt: now } },
            orderBy: [{ effectiveAt: 'asc' }, { createdAt: 'desc' }],
            select: priceView,
          }),
        ]);
        return {
          commodityId: c.id,
          name: c.name,
          code: c.code,
          unit: c.unitOfMeasure,
          current: current ? projectPrice(current) : null,
          next: next ? projectPrice(next) : null,
        };
      }),
    );
    return {
      items,
      total: items.length,
      unpriced: items.filter((i) => !i.current).length,
    };
  }

  /**
   * PUT /admin/reference-prices (MT-01): a new price for one of the
   * tenant's commodities, in its own unit, from `effectiveFrom` (now by
   * default). Earlier prices stay, so pledge valuations already taken keep
   * their meaning. Audited with the write.
   */
  async setReferencePrice(
    tenantId: string,
    userId: string,
    dto: SetReferencePriceDto,
  ) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id: dto.commodityId, tenantId },
      select: { id: true, name: true, unitOfMeasure: true },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');
    if (dto.unit !== commodity.unitOfMeasure) {
      throw new BadRequestException({
        code: 'PRICE_UNIT_MISMATCH',
        message: `${commodity.name} is counted in ${commodity.unitOfMeasure}, so its price must be per ${commodity.unitOfMeasure}, not per ${dto.unit}.`,
        expectedUnit: commodity.unitOfMeasure,
      });
    }
    const now = Date.now();
    const effectiveAt = dto.effectiveFrom
      ? new Date(dto.effectiveFrom)
      : new Date(now);
    if (effectiveAt.getTime() < now - PAST_TOLERANCE_MS) {
      throw new BadRequestException({
        code: 'PRICE_DATE_IN_PAST',
        message:
          'effectiveFrom cannot be in the past: a price applies from now or a later date.',
      });
    }
    const price = await this.prisma.$transaction(async (tx) => {
      const created = await tx.commodityPrice.create({
        data: {
          tenantId,
          commodityId: commodity.id,
          unit: commodity.unitOfMeasure,
          pricePerUnit: new Prisma.Decimal(dto.pricePerUnit),
          currency: dto.currency ?? 'NGN',
          setById: userId,
          effectiveAt,
          source: 'MANUAL',
        },
        select: priceView,
      });
      await tx.activityLog.create({
        data: {
          tenantId,
          userId,
          action: 'reference_price.set',
          entityType: 'COMMODITY',
          entityId: commodity.id,
          description: `Reference price for ${commodity.name} set to ${created.currency} ${created.pricePerUnit.toFixed(2)} per ${commodity.unitOfMeasure}`,
          metadata: {
            priceId: created.id,
            pricePerUnit: created.pricePerUnit.toFixed(2),
            currency: created.currency,
            effectiveFrom: effectiveAt.toISOString(),
          },
        },
      });
      return created;
    });
    return projectPrice(price);
  }

  /**
   * DELETE /admin/reference-prices/:id: withdraw a scheduled price before
   * it takes effect. A price already in effect stays, as the history
   * valuations were taken against; set a new one instead
   * (PRICE_ALREADY_EFFECTIVE). Audited with the delete.
   */
  async cancelScheduledPrice(
    tenantId: string,
    userId: string,
    priceId: string,
  ) {
    const price = await this.prisma.commodityPrice.findFirst({
      where: { id: priceId, tenantId },
      select: {
        ...priceView,
        commodity: { select: { id: true, name: true } },
      },
    });
    if (!price) throw new NotFoundException('Price not found');
    const alreadyEffective = () =>
      new ConflictException({
        code: 'PRICE_ALREADY_EFFECTIVE',
        message:
          'This price has taken effect, so it stays in the history. Set a new price instead.',
      });
    if (price.effectiveAt <= new Date()) throw alreadyEffective();
    await this.prisma.$transaction(async (tx) => {
      // Conditional: a price that took effect meanwhile stays.
      const deleted = await tx.commodityPrice.deleteMany({
        where: { id: price.id, tenantId, effectiveAt: { gt: new Date() } },
      });
      if (deleted.count === 0) throw alreadyEffective();
      await tx.activityLog.create({
        data: {
          tenantId,
          userId,
          action: 'reference_price.cancelled',
          entityType: 'COMMODITY',
          entityId: price.commodity.id,
          description: `The ${price.currency} ${price.pricePerUnit.toFixed(2)} price for ${price.commodity.name} scheduled from ${price.effectiveAt.toISOString().slice(0, 10)} was cancelled`,
          metadata: {
            priceId: price.id,
            pricePerUnit: price.pricePerUnit.toFixed(2),
            effectiveFrom: price.effectiveAt.toISOString(),
          },
        },
      });
    });
    return { id: price.id, cancelled: true };
  }

  /**
   * Insert a fresh price row. Used by seed scripts and the (yet-to-be-
   * built) admin price-management screen. Rows are additive — old ones
   * remain in place so the pledge history's `valuationAtPledge` stays
   * meaningful even if the current price later changes.
   */
  async setPrice(args: {
    tenantId: string;
    commodityId: string;
    unit: string;
    pricePerUnit: Prisma.Decimal | string | number;
    currency?: string;
    setById: string;
    effectiveAt?: Date;
    source?: string;
  }) {
    if (typeof args.pricePerUnit === 'number' && args.pricePerUnit <= 0) {
      throw new BadRequestException('pricePerUnit must be positive');
    }
    return this.prisma.commodityPrice.create({
      data: {
        tenantId: args.tenantId,
        commodityId: args.commodityId,
        unit: args.unit,
        pricePerUnit: new Prisma.Decimal(args.pricePerUnit),
        currency: args.currency ?? 'NGN',
        setById: args.setById,
        effectiveAt: args.effectiveAt ?? new Date(),
        source: args.source ?? 'MANUAL',
      },
    });
  }
}
