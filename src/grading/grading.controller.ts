import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  UseGuards,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiBearerAuth,
  ApiParam,
} from '@nestjs/swagger';
import { GradingService } from './grading.service';
import {
  ApplyToWarehousesDto,
  CreateCommodityDto,
  CreateGradingParameterDto,
  ScorePreviewDto,
  UpdateCommodityDto,
  UpdateGradingParameterDto,
} from './dto/grading.dto';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';

@ApiTags('Admin Grading (Settings)')
@ApiBearerAuth()
@Roles('TENANT_ADMIN')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('admin/grading')
export class GradingController {
  constructor(private readonly gradingService: GradingService) {}

  // ─── COMMODITIES ───────────────────────────────────────────────────────────

  @Get('commodities')
  @ApiOperation({ summary: 'List commodities with grading configuration' })
  getCommodities(@CurrentUser('tenantId') tenantId: string) {
    return this.gradingService.getCommodities(tenantId);
  }

  @Post('commodities')
  @ApiOperation({ summary: 'Create a commodity' })
  createCommodity(
    @CurrentUser('tenantId') tenantId: string,
    @Body() body: CreateCommodityDto,
  ) {
    return this.gradingService.createCommodity(tenantId, body);
  }

  @Patch('commodities/:id')
  @ApiOperation({
    summary:
      'Update a commodity. The unit is locked once receipts exist; the number of grades is locked while parameters exist.',
  })
  @ApiParam({ name: 'id' })
  updateCommodity(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateCommodityDto,
  ) {
    return this.gradingService.updateCommodity(tenantId, id, body);
  }

  // ─── PARAMETERS ────────────────────────────────────────────────────────────

  @Get('commodities/:id/parameters')
  @ApiOperation({ summary: 'Get grading parameters for a commodity' })
  @ApiParam({ name: 'id' })
  getParameters(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.gradingService.getParameters(tenantId, id);
  }

  @Post('commodities/:id/parameters')
  @ApiOperation({ summary: 'Add a grading parameter to a commodity' })
  @ApiParam({ name: 'id' })
  addParameter(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: CreateGradingParameterDto,
  ) {
    return this.gradingService.addParameter(tenantId, id, body);
  }

  @Patch('parameters/:id')
  @ApiOperation({ summary: 'Update a grading parameter' })
  @ApiParam({ name: 'id' })
  updateParameter(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
    @Body() body: UpdateGradingParameterDto,
  ) {
    return this.gradingService.updateParameter(tenantId, id, body);
  }

  @Delete('parameters/:id')
  @ApiOperation({ summary: 'Delete a grading parameter' })
  @ApiParam({ name: 'id' })
  deleteParameter(
    @CurrentUser('tenantId') tenantId: string,
    @Param('id') id: string,
  ) {
    return this.gradingService.deleteParameter(tenantId, id);
  }

  // ─── BULK APPLY & SCORER ───────────────────────────────────────────────────

  @Post('apply-to-warehouses')
  @ApiOperation({ summary: 'Bulk-link a commodity to warehouses' })
  applyToWarehouses(
    @CurrentUser('tenantId') tenantId: string,
    @Body() body: ApplyToWarehousesDto,
  ) {
    return this.gradingService.applyToWarehouses(
      tenantId,
      body.commodityId,
      body.warehouseIds,
    );
  }

  @Post('score')
  @ApiOperation({
    summary: 'Preview computed grade for a sample (no data saved)',
    description:
      'Runs the grading scorer algorithm and returns the computed grade.',
  })
  scorePreview(
    @CurrentUser('tenantId') tenantId: string,
    @Body() body: ScorePreviewDto,
  ) {
    return this.gradingService.scorePreview(
      tenantId,
      body.commodityId,
      body.measurements,
    );
  }
}
