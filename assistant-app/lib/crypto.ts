import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { env } from './env';

export function sha(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
export function hmac(value: string) {
  return createHmac('sha256', env.secret).update(value).digest('hex');
}
export function equal(a: string, b: string) {
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function opaque() {
  return randomBytes(32).toString('base64url');
}
export function demoPassword(value: string) {
  return scryptSync(value, 'academic-assistant-demo-fixtures', 32).toString('hex');
}
