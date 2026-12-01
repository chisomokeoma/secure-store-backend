import { Logger } from '@nestjs/common';
import { MIN_JWT_SECRET_LENGTH } from '../auth/token-config';

/**
 * Startup checks on the configuration (OPS-03). Every finding is reported
 * at once.
 *
 * - Problems stop the start: settings the API can't run with, or that would
 *   be unsafe.
 * - Warnings are logged: settings production should have. They stay
 *   warnings until go-live, so an existing test server keeps starting with
 *   the settings it has; at go-live they become problems (go-live plan
 *   §5.4).
 */
const NODE_ENVS = ['development', 'test', 'production'];
const EMAIL_TRANSPORTS = ['smtp', 'log'];

const has = (env: NodeJS.ProcessEnv, name: string) => !!env[name]?.trim();

export function environmentProblems(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const problems: string[] = [];
  if (!has(env, 'DATABASE_URL')) problems.push('DATABASE_URL must be set.');
  if (!has(env, 'JWT_SECRET')) problems.push('JWT_SECRET must be set.');

  const transport = env.EMAIL_TRANSPORT?.trim();
  if (transport && !EMAIL_TRANSPORTS.includes(transport)) {
    problems.push(
      `EMAIL_TRANSPORT must be one of ${EMAIL_TRANSPORTS.join(', ')} (got "${transport}").`,
    );
  }
  const sms = env.SMS_TRANSPORT?.trim();
  if (sms && !['log', 'termii'].includes(sms)) {
    problems.push(`SMS_TRANSPORT must be log or termii (got "${sms}").`);
  }
  if (sms === 'termii' && !has(env, 'TERMII_API_KEY')) {
    problems.push('TERMII_API_KEY must be set when SMS_TRANSPORT=termii.');
  }

  // Codes and links would end up in the logs.
  if (env.NODE_ENV?.trim() === 'production') {
    if (transport === 'log') {
      problems.push('EMAIL_TRANSPORT=log is refused in production.');
    }
    if (sms === 'log') {
      problems.push('SMS_TRANSPORT=log is refused in production.');
    }
  }
  return problems;
}

export function environmentWarnings(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const warnings: string[] = [];
  const nodeEnv = env.NODE_ENV?.trim();
  if (nodeEnv && !NODE_ENVS.includes(nodeEnv)) {
    warnings.push(
      `NODE_ENV should be one of ${NODE_ENVS.join(', ')} (got "${nodeEnv}").`,
    );
  }
  const secret = env.JWT_SECRET?.trim() ?? '';
  if (secret && secret.length < MIN_JWT_SECRET_LENGTH) {
    warnings.push(
      `JWT_SECRET should be at least ${MIN_JWT_SECRET_LENGTH} random characters.`,
    );
  }
  if (nodeEnv !== 'production') return warnings;

  for (const name of [
    'FRONTEND_URL',
    'CORS_ORIGINS',
    'REDIS_URL',
    'STORAGE_PUBLIC_BASE_URL',
  ]) {
    if (!has(env, name)) warnings.push(`${name} should be set in production.`);
  }
  for (const name of ['FRONTEND_URL', 'STORAGE_PUBLIC_BASE_URL']) {
    if (has(env, name) && !env[name]!.trim().startsWith('https://')) {
      warnings.push(`${name} should be an https:// URL in production.`);
    }
  }
  if (env.CORS_ORIGINS?.includes('*')) {
    warnings.push('CORS_ORIGINS should list origins, not "*", in production.');
  }
  const transport = env.EMAIL_TRANSPORT?.trim();
  if ((!transport || transport === 'smtp') && !has(env, 'SMTP_HOST')) {
    warnings.push('SMTP_HOST should be set in production.');
  }
  return warnings;
}

/** Logs the warnings, then throws with every problem, if there are any. */
export function assertValidEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  log = new Logger('Config'),
) {
  for (const warning of environmentWarnings(env)) log.warn(warning);
  const problems = environmentProblems(env);
  if (problems.length) {
    throw new Error(`Configuration is not valid:\n- ${problems.join('\n- ')}`);
  }
}
