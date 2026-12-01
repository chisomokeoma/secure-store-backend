import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { SecurityService } from '../security/security.service';
import { ACCESS_TOKEN_TYP, warehouseStepTokenSecret } from './token-config';
import { SessionsService } from '../sessions/sessions.service';
import { passwordMatches } from './password-check';
import { assertStrongPassword } from '../common/password-policy';

// JWT typ claims for the intermediate (step) tokens. Each step token is only
// valid for the specific endpoint it gates — we enforce this by checking the
// `typ` claim before honoring the token. Step tokens are signed with their
// own secret (see token-config.ts), so they can never authenticate an API
// call as an access token.
const TYP_CHANGE_PWD = 'wh-change-password';
const TYP_SELECT_MGR = 'wh-select-manager';

const INTERMEDIATE_TTL = '10m';

const BCRYPT_ROUNDS = 10;

@Injectable()
export class WarehouseAuthService {
  private readonly log = new Logger(WarehouseAuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private security: SecurityService,
    private sessions: SessionsService,
  ) {}

  // ── Step 1: warehouse-login ─────────────────────────────────────────────
  /**
   * Verify the warehouse's shared email + password. Two possible outcomes:
   *
   *   mustChangePassword=true:
   *     Returns { mustChangePassword: true, changeToken } — a short-lived
   *     token only valid against POST /auth/warehouse-login/change-password.
   *     The FE prompts the user for a new password, then calls that endpoint
   *     to consume the change token and progress to the select step.
   *
   *   mustChangePassword=false:
   *     Returns { managers: [...], selectToken } — the assigned roster plus
   *     a short-lived token only valid against
   *     POST /auth/warehouse-login/select-manager. The FE shows
   *     "Who are you?" and the user picks themselves; the next call exchanges
   *     the select token + chosen managerId for the full JWT.
   *
   * Anti-enumeration: same generic 401 for bad-email and bad-password.
   */
  async warehouseLogin(rawEmail: string, password: string) {
    const email = rawEmail.trim().toLowerCase();
    const wh = await this.prisma.warehouse.findUnique({
      where: { email },
      select: {
        id: true,
        name: true,
        code: true,
        tenantId: true,
        passwordHash: true,
        passwordSetAt: true,
        mustChangePassword: true,
        status: true,
      },
    });

    const fail = () => {
      throw new UnauthorizedException('Invalid warehouse credentials.');
    };
    // The password first, at the same cost whether or not the desk exists
    // (B-33): only then may the answer say the warehouse is inactive.
    if (!(await passwordMatches(password, wh?.passwordHash)) || !wh) fail();
    if (wh!.status !== 'ACTIVE') {
      throw new UnauthorizedException(
        'This warehouse is not active. Contact a tenant administrator.',
      );
    }
    await this.assertTenantNotSuspended(wh!.tenantId);

    if (wh!.mustChangePassword) {
      // `pwdAt` makes the token single-use (AZ-05): the change moves
      // passwordSetAt on, so the same token can't change it again.
      const changeToken = this.jwt.sign(
        {
          typ: TYP_CHANGE_PWD,
          warehouseId: wh!.id,
          tenantId: wh!.tenantId,
          pwdAt: wh!.passwordSetAt?.getTime() ?? null,
        },
        { secret: warehouseStepTokenSecret(), expiresIn: INTERMEDIATE_TTL },
      );
      return {
        mustChangePassword: true,
        warehouse: {
          id: wh!.id,
          name: wh!.name,
          code: wh!.code,
        },
        changeToken,
      };
    }

    return this.selectStepResponse(wh!.id, wh!.tenantId, wh!.name, wh!.code);
  }

  // ── Step 1b: change-password (when forced) ──────────────────────────────
  async changeWarehousePassword(changeToken: string, newPassword: string) {
    const payload = this.verifyTyp(changeToken, TYP_CHANGE_PWD);
    assertStrongPassword(newPassword);
    await this.assertTenantNotSuspended(payload.tenantId);
    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    // Only the password the token was issued against can be changed with
    // it, and only while a change is due: a reused token finds nothing.
    const changed = await this.prisma.warehouse.updateMany({
      where: {
        id: payload.warehouseId,
        mustChangePassword: true,
        passwordSetAt:
          typeof payload.pwdAt === 'number' ? new Date(payload.pwdAt) : null,
      },
      data: {
        passwordHash: hash,
        passwordSetAt: new Date(),
        mustChangePassword: false,
      },
    });
    if (changed.count === 0) {
      throw new UnauthorizedException(
        'This password change was already made. Sign in again.',
      );
    }
    const updated = await this.prisma.warehouse.findUniqueOrThrow({
      where: { id: payload.warehouseId },
      select: { id: true, name: true, code: true, tenantId: true },
    });
    return this.selectStepResponse(
      updated.id,
      updated.tenantId,
      updated.name,
      updated.code,
    );
  }

  // ── Step 2: select-manager → full JWT ───────────────────────────────────
  async selectManager(
    selectToken: string,
    managerUserId: string,
    pin?: string,
    client: { ipAddress?: string; userAgent?: string } = {},
  ) {
    const payload = this.verifyTyp(selectToken, TYP_SELECT_MGR);
    await this.assertTenantNotSuspended(payload.tenantId);
    // The chosen manager must be (a) a real, active user with the
    // WAREHOUSE_MANAGER role, (b) currently assigned to the warehouse they're
    // identifying themselves at, and (c) a member of that warehouse's tenant.
    // (c) matters because the token below carries the manager's own tenant:
    // without it, an assignment row pointing at another tenant's manager
    // would hand out a session inside that other tenant. Any check failing →
    // generic 401 (don't leak which).
    const assignment = await this.prisma.warehouseManagerAssignment.findFirst({
      where: {
        tenantId: payload.tenantId,
        warehouseId: payload.warehouseId,
        managerId: managerUserId,
        unassignedAt: null,
        manager: {
          tenantId: payload.tenantId,
          status: 'ACTIVE',
          roles: { some: { role: { name: 'WAREHOUSE_MANAGER' } } },
        },
      },
      include: {
        manager: {
          include: { roles: { include: { role: true } } },
        },
      },
    });
    if (!assignment) {
      throw new UnauthorizedException(
        'You are not currently assigned to this warehouse.',
      );
    }
    // Picking a name isn't proof of who you are: the manager's own PIN is
    // (AZ-05, decision D-12). Wrong PINs lock it after five tries.
    await this.security.verifyPersonalPin(managerUserId, pin);
    const manager = assignment.manager;
    const roles = manager.roles.map((ur) => ur.role.name);

    // Full session JWT. `warehouseId` is carried as a claim so downstream
    // code can tell this session was warehouse-mediated (vs a personal-account
    // login). `sub` is the manager so every CurrentUser('id') in the codebase
    // continues to resolve to the specific human — audit chain intact.
    // A desk session lasts one shift, and ends early if the desk's
    // password or roster changes (AUTH-01, decision D-18).
    const session = await this.sessions.start({
      userId: manager.id,
      roles,
      kind: 'DESK',
      warehouseId: payload.warehouseId,
      ...client,
    });
    const accessToken = this.jwt.sign(
      {
        typ: ACCESS_TOKEN_TYP,
        sub: manager.id,
        sid: session.id,
        email: manager.email,
        roles,
        tenantId: manager.tenantId,
        warehouseId: payload.warehouseId,
      },
      { expiresIn: session.expiresInSeconds },
    );
    await this.prisma.user.update({
      where: { id: manager.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      access_token: accessToken,
      session: {
        expiresAt: session.expiresAt,
        idleTimeoutSeconds: session.idleTimeoutSeconds,
      },
      user: {
        id: manager.id,
        email: manager.email,
        firstName: manager.firstName,
        lastName: manager.lastName,
        roles,
        tenantId: manager.tenantId,
        warehouseId: payload.warehouseId,
      },
    };
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /**
   * Build the payload that follows a successful credential verification
   * (either fresh password or just-rotated). Shared so both paths return
   * the exact same shape.
   */
  private async selectStepResponse(
    warehouseId: string,
    tenantId: string,
    name: string,
    code: string | null,
  ) {
    const assignments = await this.prisma.warehouseManagerAssignment.findMany({
      where: {
        warehouseId,
        tenantId,
        unassignedAt: null,
        manager: {
          tenantId,
          status: 'ACTIVE',
          roles: { some: { role: { name: 'WAREHOUSE_MANAGER' } } },
        },
      },
      include: {
        manager: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            managerCode: true,
            profilePhotoUrl: true,
          },
        },
      },
      orderBy: { assignedAt: 'asc' },
    });

    const selectToken = this.jwt.sign(
      { typ: TYP_SELECT_MGR, warehouseId, tenantId },
      { secret: warehouseStepTokenSecret(), expiresIn: INTERMEDIATE_TTL },
    );

    return {
      mustChangePassword: false,
      warehouse: { id: warehouseId, name, code },
      managers: assignments.map((a) => ({
        id: a.manager.id,
        name: `${a.manager.firstName} ${a.manager.lastName}`,
        managerCode: a.manager.managerCode,
        profilePhotoUrl: a.manager.profilePhotoUrl,
      })),
      selectToken,
    };
  }

  /**
   * Verify an intermediate token and assert its `typ` claim matches the
   * endpoint that consumed it. A change-token submitted to /select-manager
   * (or vice-versa) is rejected. Expiry is enforced automatically by JwtService.
   */
  /**
   * AZ-06: a suspended external tenant's staff can't sign in at the desk
   * either, the same rule (and 403, AUTH-02) as /auth/login.
   */
  private async assertTenantNotSuspended(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { type: true, status: true },
    });
    if (tenant?.type === 'EXTERNAL' && tenant.status === 'SUSPENDED') {
      throw new ForbiddenException({
        code: 'TENANT_SUSPENDED',
        message:
          'Your organisation is currently suspended. Please contact your platform administrator.',
      });
    }
  }

  private verifyTyp(
    token: string,
    expected: string,
  ): { warehouseId: string; tenantId: string; pwdAt?: number | null } {
    let payload: any;
    try {
      payload = this.jwt.verify(token, {
        secret: warehouseStepTokenSecret(),
      });
    } catch (err: any) {
      this.log.warn(`warehouse-auth token verify failed: ${err?.message ?? err}`);
      throw new UnauthorizedException('Token is invalid or has expired.');
    }
    if (payload?.typ !== expected) {
      throw new UnauthorizedException('Token is not valid for this step.');
    }
    if (!payload.warehouseId || !payload.tenantId) {
      throw new UnauthorizedException('Token is missing required claims.');
    }
    return {
      warehouseId: payload.warehouseId,
      tenantId: payload.tenantId,
      pwdAt: payload.pwdAt,
    };
  }
}
