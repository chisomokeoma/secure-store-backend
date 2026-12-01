import { Global, Module } from '@nestjs/common';
import { PasswordLinksService } from './password-links.service';

// @Global: every place that creates an account sends its invite.
@Global()
@Module({
  providers: [PasswordLinksService],
  exports: [PasswordLinksService],
})
export class PasswordLinksModule {}
