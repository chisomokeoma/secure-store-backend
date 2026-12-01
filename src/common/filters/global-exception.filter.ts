import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { mapPrismaError } from './prisma-error';

type RequestWithId = Request & { requestId?: string };

const GENERIC_ERROR_MESSAGE = 'Something went wrong. Please try again.';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('HTTP');

  catch(exception: any, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithId>();
    const requestId = request?.requestId;
    const where = `[${requestId ?? '-'}] ${request?.method} ${request?.originalUrl}`;

    if (response.headersSent) {
      // A streamed response failed part-way; all we can do is record it.
      this.logger.error(
        `${where} failed after headers were sent`,
        exception?.stack,
      );
      return;
    }

    if (exception instanceof HttpException) {
      return this.sendHttpException(exception, response, requestId);
    }

    // The body parser's own errors (too large, unsupported encoding,
    // malformed) carry a 4xx status meant for the client (R-66).
    const parse = bodyParserError(exception);
    if (parse) {
      this.logger.warn(`${where} → ${parse.status} ${parse.code}`);
      return response.status(parse.status).json({
        technicalMessage: parse.message,
        message: parse.message,
        code: parse.code,
        requestId,
        status: parse.status,
        state: 'error',
      });
    }

    const mapped = mapPrismaError(exception);
    if (mapped) {
      if (mapped.retryAfterSeconds) {
        response.setHeader('Retry-After', String(mapped.retryAfterSeconds));
      }
      this.logger.warn(
        `${where} → ${mapped.status} ${mapped.code}: ${exception?.message ?? exception}`,
      );
      return response.status(mapped.status).json({
        technicalMessage: mapped.message,
        message: mapped.message,
        code: mapped.code,
        ...(mapped.field ? { field: mapped.field } : {}),
        ...(mapped.retryAfterSeconds
          ? { retryAfterSeconds: mapped.retryAfterSeconds }
          : {}),
        requestId,
        status: mapped.status,
        state: 'error',
      });
    }

    // Anything else is a bug or an infrastructure failure: log everything
    // server-side, reveal nothing to the client beyond the request id.
    this.logger.error(
      `${where} → 500: ${exception?.message ?? exception}`,
      exception?.stack,
    );
    const status = HttpStatus.INTERNAL_SERVER_ERROR;
    return response.status(status).json({
      // Details only when explicitly developing: an unset or mistyped
      // NODE_ENV must not expose internals (R-12).
      technicalMessage:
        process.env.NODE_ENV === 'development'
          ? String(exception?.message ?? exception)
          : GENERIC_ERROR_MESSAGE,
      message: GENERIC_ERROR_MESSAGE,
      requestId,
      status,
      state: 'error',
    });
  }

  private sendHttpException(
    exception: HttpException,
    response: Response,
    requestId: string | undefined,
  ) {
    const status = exception.getStatus();
    let message = 'Internal server error';
    let technicalMessage = exception.message || 'Unknown error';
    // Any extra structured fields the throwing code supplied on the response
    // object — `code`, `attemptsRemaining`, etc. Forwarded as top-level keys
    // so the FE can branch on them without parsing the message text.
    const extras: Record<string, unknown> = {};
    const exceptionResponse = exception.getResponse();

    if (typeof exceptionResponse === 'object' && exceptionResponse !== null) {
      const resObj = exceptionResponse as any;

      // Handle class-validator generic errors seamlessly
      if (Array.isArray(resObj.message)) {
        message = `Validation failed: ${resObj.message.join('. ')}`;
        technicalMessage = message;
      } else {
        message = resObj.message || message;
      }

      // Pass through everything except the keys Nest / this filter own.
      // This lets a service throw new BadRequestException({
      //   code: 'OTP_INVALID', attemptsRemaining: 3, message: '...' })
      // and have `code` + `attemptsRemaining` reach the client verbatim.
      const reserved = new Set([
        'message',
        'statusCode',
        'error',
        'status',
        'state',
        'technicalMessage',
        'requestId',
      ]);
      for (const k of Object.keys(resObj)) {
        if (!reserved.has(k)) extras[k] = resObj[k];
      }
    } else if (typeof exceptionResponse === 'string') {
      message = exceptionResponse;
    }

    // A code that says when to try again (RATE_LIMITED, EMAIL_UNAVAILABLE)
    // gets the standard header too.
    if (typeof extras.retryAfterSeconds === 'number') {
      response.setHeader('Retry-After', String(extras.retryAfterSeconds));
    }

    // `state: 'error'` and `status` always last so they can't be clobbered
    // by extras.
    return response.status(status).json({
      technicalMessage,
      message,
      ...extras,
      requestId,
      status,
      state: 'error',
    });
  }
}

/**
 * An error from the body parser (http-errors): it says the client's status
 * and that it may be shown (`expose`). Null for anything else.
 */
function bodyParserError(
  exception: unknown,
): { status: number; code: string; message: string } | null {
  const e = exception as { status?: unknown; expose?: unknown } | null;
  const status = typeof e?.status === 'number' ? e.status : 0;
  if (!e?.expose || status < 400 || status > 499) return null;
  if (status === 413) {
    return {
      status,
      code: 'PAYLOAD_TOO_LARGE',
      message: 'The request is too large.',
    };
  }
  if (status === 415) {
    return {
      status,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'The request body is in an unsupported format or encoding.',
    };
  }
  return {
    status,
    code: 'INVALID_REQUEST_BODY',
    message: 'The request body could not be read.',
  };
}
