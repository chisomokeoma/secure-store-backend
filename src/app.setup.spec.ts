import express from 'express';
import request from 'supertest';
import { DEFAULT_TRUSTED_PROXIES, trustProxySetting } from './app.setup';

// proxy-addr is what Express uses to resolve req.ip under `trust proxy`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const proxyaddr = require('proxy-addr') as (
  req: object,
  trust: unknown,
) => string;

/** The client address Express would see for a request from `socket`. */
function clientIp(socket: string, forwardedFor?: string) {
  const app = express();
  app.set('trust proxy', trustProxySetting(undefined));
  const trust = app.get('trust proxy fn') as unknown;
  return proxyaddr(
    {
      connection: { remoteAddress: socket },
      socket: { remoteAddress: socket },
      headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
    },
    trust,
  );
}

describe('trustProxySetting', () => {
  it('reads TRUST_PROXY, and defaults to private networks', () => {
    expect(trustProxySetting(undefined)).toBe(DEFAULT_TRUSTED_PROXIES);
    expect(trustProxySetting('  ')).toBe(DEFAULT_TRUSTED_PROXIES);
    expect(trustProxySetting('false')).toBe(false);
    expect(trustProxySetting('true')).toBe(true);
    expect(trustProxySetting('2')).toBe(2);
    expect(trustProxySetting('10.0.0.0/8, 203.0.113.7')).toEqual([
      '10.0.0.0/8',
      '203.0.113.7',
    ]);
  });

  it("by default, counts each caller behind a host's load balancer on its own", () => {
    expect(clientIp('10.12.0.5', '41.58.1.2')).toBe('41.58.1.2');
    expect(clientIp('::ffff:10.12.0.5', '41.58.1.2')).toBe('41.58.1.2');
    expect(clientIp('fdaa:0:1::3', '41.58.1.2')).toBe('41.58.1.2');
    expect(clientIp('127.0.0.1', '41.58.1.2')).toBe('41.58.1.2');
  });

  it('by default, ignores a forged X-Forwarded-For', () => {
    // Straight from the internet: the header is the caller's own claim.
    expect(clientIp('41.58.1.2', '1.2.3.4')).toBe('41.58.1.2');
    // Through the load balancer, a forged first entry is passed over.
    expect(clientIp('10.12.0.5', '1.2.3.4, 41.58.1.2')).toBe('41.58.1.2');
  });

  it('is what the app actually uses', async () => {
    const app = express();
    app.set('trust proxy', trustProxySetting(undefined));
    app.get('/', (req, res) => {
      res.send(req.ip);
    });
    const res = await request(app).get('/').set('X-Forwarded-For', '41.58.1.2');
    expect(res.text).toBe('41.58.1.2');
  });
});
