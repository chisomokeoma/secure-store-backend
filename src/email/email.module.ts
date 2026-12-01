import { Global, Module } from '@nestjs/common';
import { BullModule } from '@nestjs/bullmq';
import { EmailService } from './email.service';
import { EmailProcessor } from './email.processor';
import { EmailController } from './email.controller';
import { EMAIL_QUEUE_NAME } from './email.types';
import { redisOptions } from '../common/redis';

// @Global — every module that needs to send transactional email injects
// EmailService without listing this in its imports[]. Same pattern as
// NotificationsModule.
@Global()
@Module({
  imports: [
    // Producer side: fail fast while Redis is unreachable instead of
    // queueing commands in memory (R-05). The worker keeps the default
    // connection, which waits for Redis to come back (email.processor.ts).
    BullModule.registerQueue({
      name: EMAIL_QUEUE_NAME,
      connection: { ...redisOptions(), enableOfflineQueue: false },
    }),
  ],
  controllers: [EmailController],
  providers: [EmailService, EmailProcessor],
  exports: [EmailService],
})
export class EmailModule {}
