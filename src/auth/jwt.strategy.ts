import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import {
  ACCESS_TOKEN_TYP,
  AccessTokenPayload,
  accessTokenSecret,
} from './token-config';
import { SessionsService } from '../sessions/sessions.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly sessions: SessionsService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: accessTokenSecret(),
      algorithms: ['HS256'],
    });
  }

  async validate(payload: AccessTokenPayload) {
    // Only access tokens authenticate API calls. Anything else signed with
    // this secret — or a token missing the identity every scope check relies
    // on — is refused rather than treated as "no filter".
    if (
      payload?.typ !== ACCESS_TOKEN_TYP ||
      !payload.sub ||
      !payload.tenantId ||
      !Array.isArray(payload.roles)
    ) {
      throw new UnauthorizedException();
    }
    // The session must still be live: not signed out or revoked, within its
    // length, and not idle too long (AUTH-01, decision D-18). A token from
    // before sessions existed has no `sid` and is refused the same way.
    await this.sessions.assertActive(payload.sid, payload.sub);
    return {
      id: payload.sub,
      sessionId: payload.sid,
      email: payload.email,
      roles: payload.roles,
      tenantId: payload.tenantId,
      warehouseId: payload.warehouseId,
    };
  }
}
