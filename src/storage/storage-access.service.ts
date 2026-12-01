import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { STORAGE_KIND_CONFIG } from './storage.types';
import type { StorageKind } from './storage.types';

/** The caller, with roles already narrowed by X-Active-Role. */
export interface FileReader {
  id: string;
  tenantId: string;
  roles: string[];
}

type Verdict = 'allow' | 'deny' | 'none';

const STAFF = ['TENANT_ADMIN', 'WAREHOUSE_MANAGER'];
const KIND_BY_PREFIX = new Map(
  (Object.keys(STORAGE_KIND_CONFIG) as StorageKind[]).map((k) => [
    STORAGE_KIND_CONFIG[k].pathPrefix,
    k,
  ]),
);

/**
 * Who may read a stored file (SEC-07).
 *
 * A file is readable when the caller can see a record that uses it: a
 * client's photo, ID or documents (that client, or staff of their
 * organisation); a user's photo (themselves, staff of their organisation,
 * anyone in the organisation for a staff member's photo, a bank's own users
 * and tenant admins for bank staff, anyone for a global admin's); a bank's
 * licence (its users and tenant admins); an onboarding agreement (the bank
 * and the warehouse's tenant admins); a court order (the lien's client,
 * bank and tenant admins).
 * Logos are readable by anyone signed in. Global admins read everything.
 *
 * A file nothing refers to yet (just uploaded, form not saved) is readable
 * within the organisation that uploaded it, so upload previews work.
 *
 * Keys are `<prefix>/<tenantId>/[<subjectUserId>/]<yyyy-mm>/<uuid>.<ext>`;
 * the prefix says which records can refer to the file, and the tenant
 * segment says whose upload it was. Refusals are 404, like a missing file.
 */
@Injectable()
export class StorageAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async assertCanRead(reader: FileReader, key: string): Promise<void> {
    if (!(await this.canRead(reader, key))) {
      throw new NotFoundException('File not found');
    }
  }

  async canRead(reader: FileReader, key: string): Promise<boolean> {
    if (reader.roles.includes('GLOBAL_ADMIN')) return true;
    const segments = key.split('/');
    if (segments.length !== 4 && segments.length !== 5) return false;
    const [prefix, keyTenant] = segments;
    const subject = segments.length === 5 ? segments[2] : undefined;
    const kind = KIND_BY_PREFIX.get(prefix);
    if (!kind) return false;

    const ctx = new ReaderContext(this.prisma, reader);
    const suffix = `/files/${key}`;
    let referenced = false;
    for (const check of this.checksFor(kind)) {
      const verdict = await check(ctx, keyTenant, suffix);
      if (verdict === 'allow') return true;
      if (verdict === 'deny') referenced = true;
    }
    if (referenced) return false;
    // Not attached to anything yet: its own organisation, and for a file
    // uploaded about a specific user, that user or staff.
    return (
      keyTenant === reader.tenantId &&
      (!subject || subject === reader.id || ctx.isStaff)
    );
  }

  private checksFor(kind: StorageKind): ReferenceCheck[] {
    switch (kind) {
      case 'PROFILE_PHOTO':
        return [userPhoto, clientProfileFile, logo];
      case 'ID_DOCUMENT':
        return [clientProfileFile, clientDocument];
      case 'CLIENT_DOCUMENT':
        return [clientDocument];
      case 'WAREHOUSE_PHOTO':
        return [logo];
      case 'LICENSE_DOC':
        return [licenceDoc];
      case 'AGREEMENT_DOC':
        return [agreementDoc];
      case 'COURT_ORDER':
        return [courtOrder];
      default:
        return [logo, clientDocument];
    }
  }
}

/** Per-request facts about the caller, loaded only when a check needs them. */
class ReaderContext {
  private financierOrg?: Promise<string | null>;

  constructor(
    readonly prisma: PrismaService,
    readonly reader: FileReader,
  ) {}

  get isStaff() {
    return this.reader.roles.some((r) => STAFF.includes(r));
  }

  get isTenantAdmin() {
    return this.reader.roles.includes('TENANT_ADMIN');
  }

  /** The caller's bank, if they are a financier user. */
  financierOrgId(): Promise<string | null> {
    if (!this.reader.roles.includes('FINANCIER')) return Promise.resolve(null);
    this.financierOrg ??= this.prisma.user
      .findUnique({
        where: { id: this.reader.id },
        select: { financierOrgId: true },
      })
      .then((u) => u?.financierOrgId ?? null);
    return this.financierOrg;
  }

  /** Staff of the organisation, or the person themselves. */
  seesClient(client: { tenantId: string; userId: string }) {
    return (
      this.reader.id === client.userId ||
      (this.isStaff && this.reader.tenantId === client.tenantId)
    );
  }
}

type ReferenceCheck = (
  ctx: ReaderContext,
  keyTenant: string,
  suffix: string,
) => Promise<Verdict>;

const verdict = (found: boolean, allowed: boolean): Verdict =>
  !found ? 'none' : allowed ? 'allow' : 'deny';

const userPhoto: ReferenceCheck = async (ctx, keyTenant, suffix) => {
  const users = await ctx.prisma.user.findMany({
    where: { tenantId: keyTenant, profilePhotoUrl: { endsWith: suffix } },
    select: {
      id: true,
      tenantId: true,
      financierOrgId: true,
      roles: { select: { role: { select: { name: true } } } },
    },
    take: 5,
  });
  if (!users.length) return 'none';
  const orgId = await ctx.financierOrgId();
  const allowed = users.some((u) => {
    const roles = u.roles.map((r) => r.role.name);
    const sameTenant = ctx.reader.tenantId === u.tenantId;
    return (
      ctx.reader.id === u.id ||
      // Global admins act in every organisation, so their photo shows on
      // whatever they touched.
      roles.includes('GLOBAL_ADMIN') ||
      (sameTenant && (ctx.isStaff || roles.some((r) => STAFF.includes(r)))) ||
      (!!u.financierOrgId && (u.financierOrgId === orgId || ctx.isTenantAdmin))
    );
  });
  return verdict(true, allowed);
};

const clientProfileFile: ReferenceCheck = async (ctx, keyTenant, suffix) => {
  const profiles = await ctx.prisma.clientProfile.findMany({
    where: {
      tenantId: keyTenant,
      OR: [
        { profilePhotoUrl: { endsWith: suffix } },
        { idDocumentUrl: { endsWith: suffix } },
      ],
    },
    select: { tenantId: true, userId: true },
    take: 5,
  });
  return verdict(
    profiles.length > 0,
    profiles.some((p) => ctx.seesClient(p)),
  );
};

const clientDocument: ReferenceCheck = async (ctx, keyTenant, suffix) => {
  const docs = await ctx.prisma.clientDocument.findMany({
    where: { tenantId: keyTenant, url: { endsWith: suffix } },
    select: { clientProfile: { select: { tenantId: true, userId: true } } },
    take: 5,
  });
  return verdict(
    docs.length > 0,
    docs.some((d) => ctx.seesClient(d.clientProfile)),
  );
};

/** Organisation and bank logos are not sensitive. */
const logo: ReferenceCheck = async (ctx, _keyTenant, suffix) => {
  const [org, tenant] = await Promise.all([
    ctx.prisma.financierOrg.findFirst({
      where: { logoUrl: { endsWith: suffix } },
      select: { id: true },
    }),
    ctx.prisma.tenant.findFirst({
      where: { logoUrl: { endsWith: suffix } },
      select: { id: true },
    }),
  ]);
  return org || tenant ? 'allow' : 'none';
};

const licenceDoc: ReferenceCheck = async (ctx, _keyTenant, suffix) => {
  const org = await ctx.prisma.financierOrg.findFirst({
    where: { licenseDocUrl: { endsWith: suffix } },
    select: { id: true },
  });
  if (!org) return 'none';
  return verdict(
    true,
    ctx.isTenantAdmin || (await ctx.financierOrgId()) === org.id,
  );
};

const agreementDoc: ReferenceCheck = async (ctx, _keyTenant, suffix) => {
  const links = await ctx.prisma.warehouseLink.findMany({
    where: { agreementDocUrl: { endsWith: suffix } },
    select: {
      tenantId: true,
      financierOrgId: true,
      warehouse: { select: { tenantId: true } },
    },
    take: 5,
  });
  if (!links.length) return 'none';
  const orgId = await ctx.financierOrgId();
  return verdict(
    true,
    links.some(
      (l) =>
        l.financierOrgId === orgId ||
        (ctx.isTenantAdmin &&
          (ctx.reader.tenantId === l.tenantId ||
            ctx.reader.tenantId === l.warehouse.tenantId)),
    ),
  );
};

const courtOrder: ReferenceCheck = async (ctx, _keyTenant, suffix) => {
  const releases = await ctx.prisma.forceRelease.findMany({
    where: { courtOrderDocUrl: { endsWith: suffix } },
    select: {
      lien: {
        select: { tenantId: true, financierOrgId: true, clientId: true },
      },
    },
    take: 5,
  });
  if (!releases.length) return 'none';
  const orgId = await ctx.financierOrgId();
  return verdict(
    true,
    releases.some(
      ({ lien }) =>
        ctx.reader.id === lien.clientId ||
        lien.financierOrgId === orgId ||
        (ctx.isTenantAdmin && ctx.reader.tenantId === lien.tenantId),
    ),
  );
};
