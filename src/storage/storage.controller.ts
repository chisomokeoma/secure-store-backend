import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { StorageService } from './storage.service';
import { StorageAccessService } from './storage-access.service';
import { effectiveRoles } from '../common/scope.util';
import {
  isStoredFileKey,
  StorageKind,
  StorageNotFoundError,
  STORAGE_KIND_CONFIG,
} from './storage.types';

// Derived from the single source of truth (STORAGE_KIND_CONFIG) so
// adding a new kind is one edit in storage.types.ts, not two. Previously
// this was hardcoded and drifted — LICENSE_DOC/AGREEMENT_DOC/COURT_ORDER
// were in the config but rejected by this controller.
const VALID_KINDS: readonly StorageKind[] = Object.keys(
  STORAGE_KIND_CONFIG,
) as StorageKind[];

/**
 * Two endpoints:
 *
 *   POST /storage/upload  — accepts multipart/form-data with one field
 *                           named `file`, plus a `kind` query/body param.
 *                           Returns the persistent URL the FE then attaches
 *                           to whatever entity (ClientDocument, User profile
 *                           photo, etc.) it was uploading for.
 *
 *   GET  /files/*key      — streams a previously-uploaded file back. Same
 *                           JwtAuthGuard the rest of the API uses, so
 *                           uploaded KYC documents aren't world-readable.
 *
 * Notes:
 *  - Multer is configured in StorageModule for memory storage with a
 *    generous 25 MB ceiling. Per-kind size limits are enforced by
 *    StorageService — multer's just there to receive the body.
 *  - Cookie-based auth isn't wired here. If you need <img src="..."> for
 *    a public-ish thumbnail later, we can add a separate "public files"
 *    bucket or a presigned-URL handshake. For KYC documents the right
 *    answer is FE fetch + Blob URL, which the JWT-guarded GET supports
 *    naturally.
 */
@ApiTags('Storage')
@Controller()
export class StorageController {
  private readonly log = new Logger(StorageController.name);

  constructor(
    private readonly storage: StorageService,
    private readonly access: StorageAccessService,
  ) {}

  @Post('storage/upload')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary:
      "Upload a file. multipart/form-data, single field `file`. Pass `?kind=` to pick per-kind size/mime limits (PROFILE_PHOTO, ID_DOCUMENT, CLIENT_DOCUMENT, WAREHOUSE_PHOTO, LICENSE_DOC, AGREEMENT_DOC, COURT_ORDER, OTHER). Pass `?subjectUserId=` if the file is attached to a different user's record (e.g. WM uploading a client's KYC doc). Returns { key, url, size, contentType, originalName, storedAt } — persist the `url` on the relevant entity.",
  })
  @ApiQuery({ name: 'kind', enum: VALID_KINDS as unknown as string[] })
  @ApiQuery({ name: 'subjectUserId', required: false })
  async upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query('kind') kind: string,
    @Query('subjectUserId') subjectUserId: string | undefined,
    @CurrentUser('tenantId') tenantId: string,
    @CurrentUser('id') uploaderUserId: string,
  ) {
    if (!file) {
      throw new BadRequestException(
        'No file received. Send a multipart/form-data request with a "file" field.',
      );
    }
    if (!VALID_KINDS.includes(kind as StorageKind)) {
      throw new BadRequestException(
        `Invalid kind "${kind}". Allowed: ${VALID_KINDS.join(', ')}.`,
      );
    }
    if (subjectUserId) {
      await this.storage.assertSubjectUser(subjectUserId, tenantId);
    }
    return this.storage.upload({
      file: {
        buffer: file.buffer,
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
      },
      kind: kind as StorageKind,
      ownerScope: { tenantId, uploaderUserId, subjectUserId },
    });
  }

  /**
   * Serve a previously-uploaded file. The wildcard captures the full key
   * — `tenants/abc/clients/xyz/documents/2026-06/<uuid>.pdf` — and we hand
   * it straight to the provider. The provider's path-traversal guard is
   * the last line of defence; we also reject `..` segments at the
   * controller level for clarity.
   */
  @Get('files/*key')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({
    summary:
      'Serve a stored file by key. JWT-required so KYC documents are not world-readable. The FE should fetch with the Authorization header, convert to a Blob URL, and render the image / PDF locally.',
  })
  async serve(
    @Param('key') key: string | string[],
    @Res({ passthrough: true }) res: Response,
    @CurrentUser() user: { id: string; tenantId: string; roles?: string[] },
    @Headers('x-active-role') activeRole?: string,
  ): Promise<StreamableFile> {
    // Nest's wildcard param hands you an array (one per path segment) on
    // newer versions and a single string on older ones — accept either.
    const flatKey = Array.isArray(key) ? key.join('/') : key;
    if (!flatKey || flatKey.includes('..')) {
      throw new BadRequestException('Invalid file key.');
    }
    // Only the keys uploads are given; a folder or guessed name is a 404
    // like any other file the caller can't see (R-01).
    if (!isStoredFileKey(flatKey)) {
      throw new NotFoundException('File not found');
    }
    // Only files the caller can see a use of (SEC-07); 404 otherwise.
    await this.access.assertCanRead(
      {
        id: user.id,
        tenantId: user.tenantId,
        roles: effectiveRoles(user.roles, activeRole),
      },
      flatKey,
    );
    let obj: Awaited<ReturnType<StorageService['get']>>;
    try {
      obj = await this.storage.get(flatKey);
    } catch (err) {
      if (err instanceof StorageNotFoundError) {
        throw new NotFoundException('File not found');
      }
      throw err;
    }
    // KYC files must not linger in a shared desk PC's cache, and nothing
    // served here may run as a page if opened directly.
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    // StreamableFile owns the piping: a read error mid-stream is logged
    // and ends the response instead of crashing the process (R-01).
    const file = new StreamableFile(obj.stream, {
      type: obj.contentType,
      length: obj.size,
    });
    file.setErrorHandler((err, response) => {
      this.log.error(`Reading stored file failed: ${err.message}`);
      if (response.destroyed) return;
      if (response.headersSent) {
        response.end();
        return;
      }
      response.statusCode = HttpStatus.NOT_FOUND;
      response.end();
    });
    return file;
  }
}
