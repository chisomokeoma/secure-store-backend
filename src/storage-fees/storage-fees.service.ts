import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  BillingFrequency,
  FeeType,
  MeasurementUnit,
  Prisma,
} from '@prisma/client';
import {
  CreateStorageFeePolicyDto,
  UpdateStorageFeePolicyDto,
} from './dto/storage-fee.dto';

const DAY_MS = 86_400_000;

/**
 * The terms a withdrawal's fee is worked out with (FEE-02/03). They're
 * stored on the withdrawal when the fee is quoted, so the late fee at
 * dispatch follows what the client was told, whatever the policy says by
 * then.
 */
export interface FeeTerms {
  policyId: string;
  feeType: FeeType;
  rate: number;
  billingFrequency: BillingFrequency;
  gracePeriodDays: number;
  latePenaltyPct: number;
  currency: string;
}

export function feeTermsOf(policy: {
  id: string;
  feeType: FeeType;
  rate: number;
  billingFrequency: BillingFrequency;
  gracePeriodDays: number;
  latePenaltyPct: number;
  currency: string;
}): FeeTerms {
  return {
    policyId: policy.id,
    feeType: policy.feeType,
    rate: policy.rate,
    billingFrequency: policy.billingFrequency,
    gracePeriodDays: policy.gracePeriodDays,
    latePenaltyPct: policy.latePenaltyPct,
    currency: policy.currency,
  };
}

/** Whole days from `from` to `to`; a started day counts. Never negative. */
export function storageDays(from: Date, to: Date): number {
  return Math.max(0, Math.ceil((to.getTime() - from.getTime()) / DAY_MS));
}

/**
 * The end of a planned collection day: the fee paid covers storage up to
 * here (FEE-03, decision D-5). Dates are the day's UTC date, as the FE
 * sends them (`YYYY-MM-DD`).
 */
export function endOfPlannedDay(plannedDate: Date): Date {
  return new Date(
    Date.UTC(
      plannedDate.getUTCFullYear(),
      plannedDate.getUTCMonth(),
      plannedDate.getUTCDate(),
    ) + DAY_MS,
  );
}

/** Money to 2 places, half up. */
function money(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

@Injectable()
export class StorageFeesService {
  constructor(private prisma: PrismaService) {}

  // ─── LIST ──────────────────────────────────────────────────────────────────

  async getPolicies(
    tenantId: string,
    query: { warehouseId?: string; commodityId?: string; isActive?: string },
  ) {
    const where: any = { tenantId };
    if (query.warehouseId) where.warehouseId = query.warehouseId;
    if (query.commodityId) where.commodityId = query.commodityId;
    if (query.isActive !== undefined)
      where.isActive = query.isActive === 'true';

    return this.prisma.storageFeePolicy.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        warehouse: { select: { id: true, name: true } },
        commodity: { select: { id: true, name: true } },
      },
    });
  }

  // ─── CREATE ────────────────────────────────────────────────────────────────

  async createPolicy(tenantId: string, dto: CreateStorageFeePolicyDto) {
    const warehouseId = dto.warehouseId ?? null;
    const commodityId = dto.commodityId ?? null;
    await this.assertPolicyTargets(tenantId, {
      feeType: dto.feeType,
      warehouseId,
      commodityId,
    });

    // Field by field: a request body is never spread into Prisma `data`.
    return this.prisma.storageFeePolicy.create({
      data: {
        tenantId,
        feeType: dto.feeType,
        warehouseId,
        commodityId,
        rate: dto.rate,
        billingFrequency: dto.billingFrequency,
        gracePeriodDays: dto.gracePeriodDays ?? 0,
        latePenaltyPct: dto.latePenaltyPct ?? 0,
        currency: dto.currency ?? 'NGN',
      },
    });
  }

  // ─── UPDATE ────────────────────────────────────────────────────────────────

  async updatePolicy(
    tenantId: string,
    id: string,
    dto: UpdateStorageFeePolicyDto,
  ) {
    const policy = await this.prisma.storageFeePolicy.findFirst({
      where: { id, tenantId },
    });
    if (!policy) throw new NotFoundException('Storage fee policy not found');

    // Validate the policy as it will be after the update.
    const next = {
      feeType: dto.feeType ?? policy.feeType,
      warehouseId:
        dto.warehouseId !== undefined ? dto.warehouseId : policy.warehouseId,
      commodityId:
        dto.commodityId !== undefined ? dto.commodityId : policy.commodityId,
    };
    await this.assertPolicyTargets(tenantId, next);

    const data: Prisma.StorageFeePolicyUncheckedUpdateInput = {};
    if (dto.feeType !== undefined) data.feeType = dto.feeType;
    if (dto.warehouseId !== undefined) data.warehouseId = dto.warehouseId;
    if (dto.commodityId !== undefined) data.commodityId = dto.commodityId;
    if (dto.rate !== undefined) data.rate = dto.rate;
    if (dto.billingFrequency !== undefined)
      data.billingFrequency = dto.billingFrequency;
    // null clears grace or penalty, which means none: 0.
    if (dto.gracePeriodDays !== undefined)
      data.gracePeriodDays = dto.gracePeriodDays ?? 0;
    if (dto.latePenaltyPct !== undefined)
      data.latePenaltyPct = dto.latePenaltyPct ?? 0;
    if (dto.currency !== undefined) data.currency = dto.currency;

    return this.prisma.storageFeePolicy.update({ where: { id }, data });
  }

  /**
   * The warehouse and commodity a policy targets must belong to the caller's
   * organisation, and a per-bag policy on a commodity needs that commodity's
   * bag weight.
   */
  private async assertPolicyTargets(
    tenantId: string,
    target: {
      feeType: FeeType;
      warehouseId: string | null;
      commodityId: string | null;
    },
  ) {
    if (target.warehouseId) {
      const warehouse = await this.prisma.warehouse.findFirst({
        where: { id: target.warehouseId, tenantId },
        select: { id: true },
      });
      if (!warehouse) throw new NotFoundException('Warehouse not found');
    }
    if (target.commodityId) {
      const commodity = await this.prisma.commodity.findFirst({
        where: { id: target.commodityId, tenantId },
        select: {
          unitOfMeasure: true,
          standardBagWeightKg: true,
          standardDensityKgPerLitre: true,
        },
      });
      if (!commodity) throw new NotFoundException('Commodity not found');
      // A policy for one commodity must be able to price it (FLOW-11).
      assertPriceable(target.feeType, {
        unit: commodity.unitOfMeasure,
        bagWeightKg: commodity.standardBagWeightKg ?? undefined,
        densityKgPerLitre: commodity.standardDensityKgPerLitre ?? undefined,
      });
    }
  }

  // ─── ACTIVATE / DEACTIVATE ─────────────────────────────────────────────────

  async activate(tenantId: string, id: string) {
    const policy = await this.prisma.storageFeePolicy.findFirst({
      where: { id, tenantId },
    });
    if (!policy) throw new NotFoundException('Policy not found');
    return this.prisma.storageFeePolicy.update({
      where: { id },
      data: { isActive: true },
    });
  }

  async deactivate(tenantId: string, id: string) {
    const policy = await this.prisma.storageFeePolicy.findFirst({
      where: { id, tenantId },
    });
    if (!policy) throw new NotFoundException('Policy not found');
    return this.prisma.storageFeePolicy.update({
      where: { id },
      data: { isActive: false },
    });
  }

  // ─── FEE RESOLVER (used by withdrawals) ───────────────────────────────────

  async resolvePolicy(
    tenantId: string,
    warehouseId: string,
    commodityId: string,
  ) {
    const candidates = [
      { warehouseId, commodityId },
      { warehouseId, commodityId: null },
      { warehouseId: null, commodityId },
      { warehouseId: null, commodityId: null },
    ];

    for (const cond of candidates) {
      const policy = await this.prisma.storageFeePolicy.findFirst({
        where: { tenantId, isActive: true, ...cond },
        orderBy: { createdAt: 'desc' },
      });
      if (policy) return policy;
    }

    // No policy, no fee: the request is blocked with a code the FE can
    // explain (FLOW-11, decision D-5).
    throw new BadRequestException({
      code: 'STORAGE_FEE_POLICY_MISSING',
      message:
        'No active storage fee policy covers this warehouse and commodity. A tenant admin must set one up under Settings → Storage Fees.',
    });
  }

  // ─── FEE CALCULATION ───────────────────────────────────────────────────────

  /**
   * The storage fee for `quantity` stored from `from` to `to`, in exact
   * decimals, to 2 places (DATA-01). Decision D-6: the first
   * `gracePeriodDays` are free, and the billing frequency is display-only
   * until periodic billing exists. A flat rate is charged whatever the time.
   */
  calculateFee(
    terms: { feeType: FeeType; rate: number; gracePeriodDays?: number },
    quantity: Prisma.Decimal | number,
    measure: CommodityMeasure,
    from: Date,
    to: Date,
  ): Prisma.Decimal {
    const rate = new Prisma.Decimal(terms.rate);
    if (terms.feeType === 'FLAT_RATE') return money(rate);
    const qty = new Prisma.Decimal(quantity);
    const days = Math.max(
      0,
      storageDays(from, to) - Math.max(0, terms.gracePeriodDays ?? 0),
    );
    const kg = weightKg(terms.feeType, qty, measure);
    switch (terms.feeType) {
      case 'PER_MT_PER_MONTH':
        return money(
          kg!
            .div(1000)
            .mul(rate)
            .mul(Math.ceil(days / 30)),
        );
      case 'PER_MT_PER_DAY':
        return money(kg!.div(1000).mul(rate).mul(days));
      case 'PER_BAG_PER_WEEK': {
        const bags =
          measure.unit === 'BAG' ? qty : kg!.div(measure.bagWeightKg!).ceil();
        return money(bags.mul(rate).mul(Math.ceil(days / 7)));
      }
    }
  }

  /**
   * What collecting after the paid-for period adds (FEE-02/03, decisions
   * D-5 and D-6): the storage from `lockedThrough` to `collectedAt`, plus
   * the late penalty on it. Nothing when the goods leave by then, or on a
   * flat rate, which doesn't grow with time.
   */
  lateFee(
    terms: {
      feeType: FeeType;
      rate: number;
      gracePeriodDays?: number;
      latePenaltyPct?: number;
    },
    quantity: Prisma.Decimal | number,
    measure: CommodityMeasure,
    depositDate: Date,
    lockedThrough: Date,
    collectedAt: Date,
  ): Prisma.Decimal {
    if (collectedAt <= lockedThrough) return new Prisma.Decimal(0);
    const owed = this.calculateFee(
      terms,
      quantity,
      measure,
      depositDate,
      collectedAt,
    );
    const paid = this.calculateFee(
      terms,
      quantity,
      measure,
      depositDate,
      lockedThrough,
    );
    const extra = Prisma.Decimal.max(0, owed.sub(paid));
    const penalty = new Prisma.Decimal(100)
      .add(Math.max(0, terms.latePenaltyPct ?? 0))
      .div(100);
    return money(extra.mul(penalty));
  }
}

/** How a commodity is measured, for pricing it by weight. */
export interface CommodityMeasure {
  unit: MeasurementUnit;
  bagWeightKg?: number;
  densityKgPerLitre?: number;
}

/** The measure of a commodity row, as the fee needs it. */
export function measureOf(commodity: {
  unitOfMeasure: MeasurementUnit;
  standardBagWeightKg: number | null;
  standardDensityKgPerLitre: number | null;
}): CommodityMeasure {
  return {
    unit: commodity.unitOfMeasure,
    bagWeightKg: commodity.standardBagWeightKg ?? undefined,
    densityKgPerLitre: commodity.standardDensityKgPerLitre ?? undefined,
  };
}

/**
 * Whether a fee type can price a commodity (FLOW-11): per-tonne and per-bag
 * fees need a weight, so LITRE needs the commodity's density, bags need
 * their weight, and UNIT or METER can't be priced by weight at all (use a
 * flat rate). Throws FEE_POLICY_UNIT_MISMATCH saying what's missing.
 */
export function assertPriceable(feeType: FeeType, c: CommodityMeasure): void {
  weightKg(feeType, new Prisma.Decimal(1), c);
}

/** The weight in kg a per-tonne or per-bag fee is worked out on. */
function weightKg(
  feeType: FeeType,
  quantity: Prisma.Decimal,
  c: CommodityMeasure,
): Prisma.Decimal | null {
  if (feeType === 'FLAT_RATE') return null;
  const perBag = feeType === 'PER_BAG_PER_WEEK';
  const mismatch = (why: string) =>
    new BadRequestException({
      code: 'FEE_POLICY_UNIT_MISMATCH',
      message: `A ${feeType} fee can't price a commodity measured in ${c.unit}: ${why}`,
    });
  if (perBag && c.unit !== 'BAG' && !c.bagWeightKg) {
    throw mismatch("set the commodity's standard bag weight first.");
  }
  switch (c.unit) {
    case 'METRIC_TON':
      return quantity.mul(1000);
    case 'KILOGRAM':
      return quantity;
    case 'BAG':
      // A per-bag fee counts bags; only a per-tonne one needs their weight.
      if (!c.bagWeightKg) {
        if (perBag) return null;
        throw mismatch("set the commodity's standard bag weight first.");
      }
      return quantity.mul(c.bagWeightKg);
    case 'LITRE':
      if (!c.densityKgPerLitre) {
        throw mismatch("set the commodity's standard density first.");
      }
      return quantity.mul(c.densityKgPerLitre);
    default:
      throw mismatch('use a FLAT_RATE policy for it.');
  }
}
