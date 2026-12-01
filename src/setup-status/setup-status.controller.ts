import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/roles.decorator';
import { CurrentUser } from '../common/decorators/user.decorator';
import { SetupStatusService } from './setup-status.service';

@ApiTags('Admin Setup')
@ApiBearerAuth()
@Controller('admin/setup-status')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('TENANT_ADMIN')
export class SetupStatusController {
  constructor(private readonly service: SetupStatusService) {}

  @Get()
  @ApiOperation({
    summary:
      "What the organisation still has to set up before operations work: warehouses, commodities and grading, fee policies, the payment account, reference prices, managers with a PIN, desk sign-ins. Each item says whether it's done and what's missing.",
  })
  status(@CurrentUser('tenantId') tenantId: string) {
    return this.service.status(tenantId);
  }
}
