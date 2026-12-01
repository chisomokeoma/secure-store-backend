import { config } from 'dotenv';

/**
 * Reads .env when there is one, as before. dotenv never overrides a setting
 * already in the environment, so a deployment's own settings always win,
 * and the Docker image can't contain a .env (.dockerignore). Imported first,
 * before any module that reads settings at load time.
 */
config({ quiet: true });
