import { z } from 'zod';
import { env } from './env';

export class Fault extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export const emailInput = z.string().trim().toLowerCase().email().max(254);
export const idInput = z.string().uuid();
export const passwordInput = z.string().min(12).refine(value => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 bytes.');
export const tokenInput = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export async function requestBytes(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const reader = request.body?.getReader();
  if (!reader) throw new Fault(400, 'Request body required.');
  const buffers: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw new Fault(413, 'Request is too large.');
      }
      buffers.push(next.value);
    }
    return Buffer.concat(buffers, size);
  } finally {
    reader.releaseLock();
  }
}
export function parseJson<T>(value: string, schema: z.ZodType<T>): T {
  try {
    const parsed = schema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data;
    throw new Fault(400, parsed.error.issues[0]?.message ?? 'Invalid input.');
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault(400, 'Invalid JSON.');
  }
}
export async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) throw new Fault(415, 'JSON required.');
  return parseJson(new TextDecoder().decode(await requestBytes(request, 64 * 1024)), schema);
}
export function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}
export function checkHost(request: Request) {
  if (!env.demo) return;
  const origin = new URL(env.origin);
  if (origin.hostname !== '127.0.0.1' || request.headers.get('host') !== origin.host) throw new Fault(403, 'The demo is available on loopback only.');
}
export function checkOrigin(request: Request) {
  if (request.headers.get('origin') !== env.origin) throw new Fault(403, 'Request origin is not allowed.');
}
export function publicUrl(path: string) { return new URL(path, env.origin).toString(); }
export function redactContacts(value: string) {
  return value
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email removed]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address removed]')
    .replace(/(?:\+?\d[\d ()-]{8,}\d)/g, '[number removed]');
}
