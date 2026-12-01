import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { WarehouseAuthService } from './warehouse-auth.service';
import { JwtModule } from '@nestjs/jwt';
import { PrismaModule } from '../prisma/prisma.module';
import { JwtStrategy } from './jwt.strategy';
import { ACCESS_TOKEN_TTL, accessTokenSecret } from './token-config';

@Module({
  imports: [
    PrismaModule,
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: accessTokenSecret(),
        // One algorithm, named on both sides (OWASP's JWT advice).
        signOptions: { expiresIn: ACCESS_TOKEN_TTL, algorithm: 'HS256' },
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, WarehouseAuthService, JwtStrategy],
  exports: [AuthService, WarehouseAuthService],
})
export class AuthModule {}
