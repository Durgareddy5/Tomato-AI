import { existsSync } from 'node:fs';

// Values already in the environment (e.g. CI) win over .env.
if (existsSync('.env')) process.loadEnvFile('.env');
