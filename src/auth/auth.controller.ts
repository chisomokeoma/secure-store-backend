import {
  Controller,
  Post,
  Body,
  Get,
  Headers,
  Ip,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  DESK_STEP,
  RESET,
  RESET_REQUEST,
  SIGN_IN,
} from '../common/throttling/limits';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';

import {
  LoginDto,
  ForgotPasswordDto,
  ResetPasswordDto,
  AuthResponseDto,
  BaseResponseDto,
  UserProfileDto,
  WarehouseLoginDto,
  WarehouseChangePasswordDto,
  WarehouseSelectManagerDto,
} from './dto/auth.dto';
import { AuthService } from './auth.service';
import { WarehouseAuthService } from './warehouse-auth.service';
import { JwtAuthGuard } from './jwt.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { usableRoles } from '../users/users.service';

@ApiTags('Authentication')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly warehouseAuth: WarehouseAuthService,
    private readonly prisma: PrismaService,
    private readonly sessions: SessionsService,
  ) {}

  @Throttle(SIGN_IN)
  @Post('login')
  @ApiOperation({ summary: 'Log in to the system' })
  @ApiResponse({ status: 200, type: AuthResponseDto })
  login(
    @Body() body: LoginDto,
    @Ip() ipAddress: string,
    @Headers('user-agent') userAgent?: string,
  ): Promise<AuthResponseDto> | any {
    return this.authService.login(body.email, body.password, {
      ipAddress,
      userAgent,
    });
  }

  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Sign out: ends this session on the server, so its token stops working at once (AUTH-01). Other sessions of the same user are untouched.',
  })
  @ApiResponse({ status: 200, type: BaseResponseDto })
  async logout(
    @CurrentUser('sessionId') sessionId: string,
  ): Promise<BaseResponseDto> {
    await this.sessions.end(sessionId);
    return { success: true, message: 'Signed out.' };
  }

  @Throttle(RESET_REQUEST)
  @Post('forgot-password')
  @ApiOperation({
    summary:
      "Send a password-reset email. Always returns 200 with a generic message — we never confirm or deny whether an account exists for the given address, to prevent account enumeration. The email contains a one-time link valid for 30 minutes.",
  })
  @ApiResponse({ status: 200, type: BaseResponseDto })
  forgotPassword(@Body() body: ForgotPasswordDto): Promise<BaseResponseDto> {
    return this.authService.forgotPassword(body.email);
  }

  @Throttle(RESET)
  @Post('reset-password')
  @ApiOperation({
    summary:
      "Consume a reset token from the email link. On success the user's password is updated, the token is marked used, all other outstanding reset tokens are invalidated, and every active refresh token for the user is revoked (forces a re-login on other devices).",
  })
  @ApiResponse({ status: 200, type: BaseResponseDto })
  resetPassword(@Body() body: ResetPasswordDto): Promise<BaseResponseDto> {
    return this.authService.resetPassword(body.token, body.newPassword);
  }

  // ── Warehouse shared-credential login ───────────────────────────────────

  @Throttle(SIGN_IN)
  @Post('warehouse-login')
  @ApiOperation({
    summary:
      "Step 1 of the warehouse shared-credential flow. Verifies the warehouse email + password. If mustChangePassword=true (just-assigned, or initial setup): returns { mustChangePassword: true, changeToken } — call /warehouse-login/change-password next. Otherwise: returns { managers, selectToken } — show the 'Who are you?' picker and call /warehouse-login/select-manager next.",
  })
  warehouseLogin(@Body() body: WarehouseLoginDto) {
    return this.warehouseAuth.warehouseLogin(body.email, body.password);
  }

  @Throttle(DESK_STEP)
  @Post('warehouse-login/change-password')
  @ApiOperation({
    summary:
      "Step 1b: consume a `changeToken` from /warehouse-login, set a new warehouse password (min 8 chars, mixed case + digit), and progress to the select step. Returns { managers, selectToken } on success.",
  })
  warehouseChangePassword(@Body() body: WarehouseChangePasswordDto) {
    return this.warehouseAuth.changeWarehousePassword(
      body.changeToken,
      body.newPassword,
    );
  }

  @Throttle(DESK_STEP)
  @Post('warehouse-login/select-manager')
  @ApiOperation({
    summary:
      "Step 2: consume a `selectToken` + the chosen manager's id + that manager's own PIN (the one set in Settings). The chosen manager must be currently assigned to the warehouse. Five wrong PINs lock the PIN for 15 minutes (429 PIN_LOCKED). Returns a full session JWT with sub=managerUserId — every CurrentUser('id') downstream resolves to the specific human, preserving the audit chain.",
  })
  warehouseSelectManager(
    @Body() body: WarehouseSelectManagerDto,
    @Ip() ipAddress: string,
    @Headers('user-agent') userAgent?: string,
  ) {
    return this.warehouseAuth.selectManager(
      body.selectToken,
      body.managerId,
      body.pin,
      { ipAddress, userAgent },
    );
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      "Get the current JWT bearer's user profile. Re-reads from the DB on every call so role / status changes are picked up without forcing a re-login.",
  })
  @ApiResponse({ status: 200, type: UserProfileDto })
  async getMe(
    @CurrentUser('id') userId: string,
    @CurrentUser('roles') tokenRoles: string[],
    @CurrentUser('warehouseId') deskWarehouseId?: string,
  ): Promise<UserProfileDto | any> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { roles: { include: { role: true } } },
    });
    if (!user) {
      // JWT references a deleted user — force a re-login.
      throw new UnauthorizedException('User no longer exists');
    }
    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      tenantId: user.tenantId,
      // AUTH-03: the desk session's warehouse; null for a personal sign-in.
      warehouseId: deskWarehouseId ?? null,
      status: user.status,
      roles: usableRoles(user.roles, tokenRoles),
    };
  }
}
