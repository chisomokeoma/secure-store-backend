import { Logger } from '@nestjs/common';
import {
  assertValidEnvironment,
  environmentProblems,
  environmentWarnings,
} from './validate-env';

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://db',
  JWT_SECRET: 'x'.repeat(48),
  FRONTEND_URL: 'https://app.securestore.ng',
  CORS_ORIGINS: 'https://app.securestore.ng',
  REDIS_URL: 'rediss://cache:6380',
  STORAGE_PUBLIC_BASE_URL: 'https://api.securestore.ng/store/v1',
  SMTP_HOST: 'smtp.example.com',
};

describe('startup configuration checks (OPS-03)', () => {
  it('passes a complete production environment without a word', () => {
    expect(environmentProblems(production)).toEqual([]);
    expect(environmentWarnings(production)).toEqual([]);
  });

  it('stops only on what the API cannot run with, or would be unsafe', () => {
    expect(
      environmentProblems({
        NODE_ENV: 'production',
        EMAIL_TRANSPORT: 'log',
        SMS_TRANSPORT: 'termii',
      }),
    ).toEqual([
      'DATABASE_URL must be set.',
      'JWT_SECRET must be set.',
      'TERMII_API_KEY must be set when SMS_TRANSPORT=termii.',
      'EMAIL_TRANSPORT=log is refused in production.',
    ]);
  });

  it('warns about production settings, and an unknown NODE_ENV, but starts: a test server keeps the settings it has', () => {
    const sparse = {
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://db',
      JWT_SECRET: 'supersecret',
      FRONTEND_URL: 'http://dev.example.com',
      CORS_ORIGINS: '*',
    };
    expect(environmentProblems(sparse)).toEqual([]);
    expect(environmentWarnings(sparse)).toEqual([
      'JWT_SECRET should be at least 32 random characters.',
      'REDIS_URL should be set in production.',
      'STORAGE_PUBLIC_BASE_URL should be set in production.',
      'FRONTEND_URL should be an https:// URL in production.',
      'CORS_ORIGINS should list origins, not "*", in production.',
      'SMTP_HOST should be set in production.',
    ]);
    expect(environmentWarnings({ ...production, NODE_ENV: 'staging' })).toEqual(
      [
        'NODE_ENV should be one of development, test, production (got "staging").',
      ],
    );
    expect(
      environmentWarnings({
        NODE_ENV: 'development',
        JWT_SECRET: 'x'.repeat(32),
      }),
    ).toEqual([]);
  });

  it('logs the warnings, and throws with every problem', () => {
    const warn = jest.fn();
    const log = { warn } as unknown as Logger;
    expect(() =>
      assertValidEnvironment({ NODE_ENV: 'staging', JWT_SECRET: 'short' }, log),
    ).toThrow(/DATABASE_URL must be set/);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(() =>
      assertValidEnvironment({ ...production, NODE_ENV: 'staging' }, log),
    ).not.toThrow();
  });
});
