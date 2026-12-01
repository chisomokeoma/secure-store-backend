import { Global, Module } from '@nestjs/common';
import { SessionsService } from './sessions.service';

// @Global: sign-in issues sessions, and anything that changes a password,
// disables an account or changes a desk ends them.
@Global()
@Module({
  providers: [SessionsService],
  exports: [SessionsService],
})
export class SessionsModule {}
