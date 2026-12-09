import { execSync } from 'node:child_process';

/** Applies migrations to the test database (created by `prisma migrate deploy` if missing). */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5433/paysplit_test';
  execSync('npx prisma migrate deploy', { stdio: 'inherit', env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url } });
}
