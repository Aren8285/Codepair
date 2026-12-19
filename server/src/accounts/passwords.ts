import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { AppError } from '../errors.js';

// OWASP's 32 MiB scrypt configuration. Limit concurrent work as well as HTTP
// attempts so password hashing cannot exhaust the daemon's memory/thread pool.
const OPTIONS = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
let active = 0;

async function derive(password: string, salt: Buffer): Promise<Buffer> {
  if (active >= 2) throw new AppError(503, 'AUTH_BUSY', 'Sign-in is busy. Please try again shortly.');
  active++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 64, OPTIONS, (error, key) => error ? reject(error) : resolve(key));
    });
  } finally { active--; }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  return `scrypt-v1$${salt.toString('hex')}$${key.toString('hex')}`;
}

// A nonexistent account still incurs the same scrypt work as a real account.
export const DUMMY_PASSWORD_HASH = `scrypt-v1$${randomBytes(16).toString('hex')}$${randomBytes(64).toString('hex')}`;

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const match = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(stored);
  if (!match) return false;
  const actual = await derive(password, Buffer.from(match[1]!, 'hex'));
  return timingSafeEqual(actual, Buffer.from(match[2]!, 'hex'));
}
