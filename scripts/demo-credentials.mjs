#!/usr/bin/env node
/**
 * Prints the local demo sign-in details: the shared password of the synthetic accounts and the
 * current one-time code for platform accounts (pre-enrolled TOTP, RFC 6238, SHA-1, 6 digits, 30 s).
 * Local development only — these values exist only in your generated .env.
 */
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const envFile = join(import.meta.dirname, '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const password = process.env.ATLAS_DEMO_PASSWORD;
const secret = process.env.ATLAS_DEMO_TOTP_SECRET;
if (!password || !secret) {
  console.error('ATLAS_DEMO_PASSWORD / ATLAS_DEMO_TOTP_SECRET missing: run pnpm setup:env');
  process.exit(1);
}

export function totp(key, time = Date.now()) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / 30_000)));
  const digest = createHmac('sha1', Buffer.from(key, 'utf8')).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// Keycloak also accepts the code during the next 30 s period (realm otpPolicyLookAheadWindow: 1),
// so a code stays usable until the end of that period. With under 20 s left, wait for a fresh code
// so there is always at least ~50 s to type it.
const secondsLeft = () => 30 - (Math.floor(Date.now() / 1000) % 30);
if (secondsLeft() < 20) {
  console.log(`Waiting ${secondsLeft()}s for a fresh one-time code...`);
  await new Promise((resolve) => setTimeout(resolve, secondsLeft() * 1000 + 200));
}
console.log(`Password (all synthetic accounts): ${password}`);
console.log(
  `One-time code (platform accounts):  ${totp(secret)}  (usable for ~${secondsLeft() + 30}s, once)`,
);
console.log('Accounts: super.admin@atlas.test, platform.admin@atlas.test, tech.admin@atlas.test,');
console.log(
  '          admin@northstar.test, support@northstar.test, admin@meridian.test, ... (docs/DEVELOPMENT.md)',
);
