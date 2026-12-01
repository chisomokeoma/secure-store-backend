import './load-env';
import type { Server } from 'http';
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { AppModule } from './app.module';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { configureApp } from './app.setup';
import { accessTokenSecret } from './auth/token-config';
import { assertValidEnvironment } from './config/validate-env';

async function bootstrap() {
  // Stop on configuration the API can't run with; warn about the rest.
  assertValidEnvironment();
  accessTokenSecret();

  // Fire-and-forget side effects (notifications, emails) must never take the
  // API down. Node terminates on an unhandled rejection by default; log it
  // loudly instead so it can be fixed.
  const processLog = new Logger('Process');
  process.on('unhandledRejection', (reason: any) => {
    processLog.error(
      `Unhandled promise rejection: ${reason?.message ?? reason}`,
      reason?.stack,
    );
  });

  const app = await NestFactory.create(AppModule);
  // On SIGTERM (a deploy, a scale-down) Nest runs the shutdown hooks: the
  // email worker and the database and Redis connections close cleanly
  // (OPS-07).
  app.enableShutdownHooks();
  configureApp(app);

  // Keep idle connections open longer than a load balancer does (60 s is
  // the common default). With Node's 5 s, the balancer can reuse a
  // connection the API has just closed: an intermittent 502 (OPS-09).
  const server = app.getHttpServer() as Server;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  // The API docs, at /api/docs. On unless SWAGGER_ENABLED=false; at go-live
  // production turns them off (INF-02, go-live plan §5.4).
  if (process.env.SWAGGER_ENABLED !== 'false') {
    const config = new DocumentBuilder()
      .setTitle('Secure Store API')
      .setDescription('API documentation for Secure Store backend')
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document, {
      swaggerOptions: {
        tagsSorter: 'alpha',
        operationsSorter: 'alpha',
      },
    });
  }

  await app.listen(process.env.PORT ?? 3001);
}

// A failed start must exit non-zero so the platform restarts or alerts. The
// unhandledRejection logger above would otherwise keep a process alive that
// never started listening (open Redis/DB handles hold the event loop).
bootstrap().catch((err: unknown) => {
  new Logger('Bootstrap').error(
    'Failed to start',
    err instanceof Error ? err.stack : String(err),
  );
  process.exit(1);
});
