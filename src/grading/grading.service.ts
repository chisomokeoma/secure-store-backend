import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { scoreSample } from './grading.scorer';
import {
  CreateCommodityDto,
  CreateGradingParameterDto,
  UpdateCommodityDto,
  UpdateGradingParameterDto,
} from './dto/grading.dto';

@Injectable()
export class GradingService {
  constructor(private prisma: PrismaService) {}

  // ─── COMMODITIES ───────────────────────────────────────────────────────────

  async getCommodities(tenantId: string) {
    return this.prisma.commodity.findMany({
      where: { tenantId },
      include: {
        gradingParameters: true,
        _count: { select: { receipts: true, warehouseCommodities: true } },
      },
      orderBy: { name: 'asc' },
    });
  }

  async createCommodity(tenantId: string, dto: CreateCommodityDto) {
    // Field by field: a request body is never spread into Prisma `data`.
    return this.prisma.commodity.create({
      data: {
        tenantId,
        name: dto.name.trim(),
        code: dto.code?.trim(),
        unitOfMeasure: dto.unitOfMeasure,
        gradingLogic: dto.gradingLogic,
        numberOfGrades: dto.numberOfGrades,
        standardBagWeightKg: dto.standardBagWeightKg,
        standardDensityKgPerLitre: dto.standardDensityKgPerLitre,
        description: dto.description,
      },
    });
  }

  async updateCommodity(tenantId: string, id: string, dto: UpdateCommodityDto) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id, tenantId },
      include: {
        _count: { select: { receipts: true, gradingParameters: true } },
      },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');

    // Quantities on existing receipts are denominated in the current unit;
    // changing it would silently re-denominate stock.
    if (
      dto.unitOfMeasure !== undefined &&
      dto.unitOfMeasure !== commodity.unitOfMeasure &&
      commodity._count.receipts > 0
    ) {
      throw new ConflictException({
        code: 'COMMODITY_UNIT_LOCKED',
        message:
          'This commodity already has receipts, so its unit of measure cannot change.',
      });
    }
    // Parameter thresholds are keyed "Grade 1".."Grade N"; a different N
    // would leave them inconsistent.
    if (
      dto.numberOfGrades !== undefined &&
      dto.numberOfGrades !== commodity.numberOfGrades &&
      commodity._count.gradingParameters > 0
    ) {
      throw new ConflictException({
        code: 'COMMODITY_GRADES_LOCKED',
        message:
          "Delete this commodity's grading parameters before changing its number of grades.",
      });
    }

    const data: Prisma.CommodityUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.code !== undefined) data.code = dto.code.trim();
    if (dto.unitOfMeasure !== undefined) data.unitOfMeasure = dto.unitOfMeasure;
    if (dto.gradingLogic !== undefined) data.gradingLogic = dto.gradingLogic;
    if (dto.numberOfGrades !== undefined)
      data.numberOfGrades = dto.numberOfGrades;
    if (dto.standardBagWeightKg !== undefined)
      data.standardBagWeightKg = dto.standardBagWeightKg;
    if (dto.standardDensityKgPerLitre !== undefined)
      data.standardDensityKgPerLitre = dto.standardDensityKgPerLitre;
    if (dto.description !== undefined) data.description = dto.description;

    return this.prisma.commodity.update({ where: { id }, data });
  }

  // ─── GRADING PARAMETERS ────────────────────────────────────────────────────

  async getParameters(tenantId: string, commodityId: string) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id: commodityId, tenantId },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');

    return this.prisma.gradingParameter.findMany({
      where: { commodityId, tenantId },
      orderBy: { name: 'asc' },
    });
  }

  /** Thresholds must be keyed exactly "Grade 1" .. "Grade N". */
  private assertThresholdKeys(
    numberOfGrades: number,
    thresholds: Record<string, number>,
  ) {
    const expectedGrades = Array.from(
      { length: numberOfGrades },
      (_, i) => `Grade ${i + 1}`,
    );
    const providedKeys = Object.keys(thresholds);
    const missing = expectedGrades.filter((g) => !providedKeys.includes(g));
    const extra = providedKeys.filter((k) => !expectedGrades.includes(k));
    if (missing.length > 0)
      throw new BadRequestException(
        `Missing threshold keys: ${missing.join(', ')}`,
      );
    if (extra.length > 0)
      throw new BadRequestException(
        `Extra threshold keys: ${extra.join(', ')}`,
      );
  }

  async addParameter(
    tenantId: string,
    commodityId: string,
    dto: CreateGradingParameterDto,
  ) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id: commodityId, tenantId },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');
    this.assertThresholdKeys(commodity.numberOfGrades, dto.thresholds);

    return this.prisma.gradingParameter.create({
      data: {
        tenantId,
        commodityId,
        name: dto.name.trim(),
        unit: dto.unit.trim(),
        isDefective: dto.isDefective,
        thresholds: dto.thresholds,
      },
    });
  }

  async updateParameter(
    tenantId: string,
    parameterId: string,
    dto: UpdateGradingParameterDto,
  ) {
    const param = await this.prisma.gradingParameter.findFirst({
      where: { id: parameterId, tenantId },
      include: { commodity: { select: { numberOfGrades: true } } },
    });
    if (!param) throw new NotFoundException('Grading parameter not found');
    if (dto.thresholds !== undefined) {
      this.assertThresholdKeys(param.commodity.numberOfGrades, dto.thresholds);
    }

    const data: Prisma.GradingParameterUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.unit !== undefined) data.unit = dto.unit.trim();
    if (dto.isDefective !== undefined) data.isDefective = dto.isDefective;
    if (dto.thresholds !== undefined) data.thresholds = dto.thresholds;

    return this.prisma.gradingParameter.update({
      where: { id: parameterId },
      data,
    });
  }

  async deleteParameter(tenantId: string, parameterId: string) {
    const param = await this.prisma.gradingParameter.findFirst({
      where: { id: parameterId, tenantId },
    });
    if (!param) throw new NotFoundException('Grading parameter not found');
    return this.prisma.gradingParameter.delete({ where: { id: parameterId } });
  }

  // ─── APPLY TO WAREHOUSES ───────────────────────────────────────────────────

  async applyToWarehouses(
    tenantId: string,
    commodityId: string,
    warehouseIds?: string[],
  ) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id: commodityId, tenantId },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');

    if (warehouseIds?.length) {
      const count = await this.prisma.warehouse.count({
        where: { id: { in: warehouseIds }, tenantId },
      });
      if (count !== warehouseIds.length) {
        throw new BadRequestException(
          'One or more warehouse IDs are invalid or do not belong to this organisation.',
        );
      }
    }
    const targetIds = warehouseIds?.length
      ? warehouseIds
      : (
          await this.prisma.warehouse.findMany({
            where: { tenantId },
            select: { id: true },
          })
        ).map((w) => w.id);

    const results = await Promise.all(
      targetIds.map((warehouseId) =>
        this.prisma.warehouseCommodity.upsert({
          where: { warehouseId_commodityId: { warehouseId, commodityId } },
          create: { warehouseId, commodityId, tenantId, storageFeePerUnit: 0 },
          update: {},
        }),
      ),
    );

    return { applied: results.length };
  }

  // ─── SCORER PREVIEW ────────────────────────────────────────────────────────

  async scorePreview(
    tenantId: string,
    commodityId: string,
    measurements: Record<string, number>,
  ) {
    const commodity = await this.prisma.commodity.findFirst({
      where: { id: commodityId, tenantId },
      include: { gradingParameters: true },
    });
    if (!commodity) throw new NotFoundException('Commodity not found');
    if (!commodity.gradingParameters.length) {
      throw new BadRequestException(
        'This commodity has no grading parameters configured',
      );
    }

    const params = commodity.gradingParameters.map((p) => ({
      name: p.name,
      unit: p.unit,
      isDefective: p.isDefective,
      thresholds: p.thresholds as Record<string, number>,
    }));

    try {
      const result = scoreSample({
        parameters: params,
        measurements,
        numberOfGrades: commodity.numberOfGrades,
      });
      return { commodity: commodity.name, ...result };
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
  }
}
