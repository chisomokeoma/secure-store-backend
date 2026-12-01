import { Injectable } from '@nestjs/common';

@Injectable()
export class AppService {
  /** The API root: what this is, and where its health checks are. */
  getHello() {
    return { service: 'secure-store-api', health: '/store/v1/health/ready' };
  }
}
