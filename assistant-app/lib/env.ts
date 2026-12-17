import { randomBytes } from 'node:crypto';
import preview from '../data/preview.json';

const production = process.env.ACADEMIC_MODE !== 'demo';
const demoSecret = randomBytes(32).toString('hex');
export const env = {
  demo: !production,
  demoPersistent: !production && process.env.ACADEMIC_DEMO_STORAGE === 'local',
  origin: process.env.ACADEMIC_ORIGIN ?? 'http://127.0.0.1:4310',
  db: process.env.ACADEMIC_DATABASE_URL ?? '',
  ownerEmail: production ? (process.env.ACADEMIC_OWNER_EMAIL ?? '').toLowerCase() : preview.ownerEmail,
  ownerAuth: production ? process.env.ACADEMIC_OWNER_AUTH_ID ?? '' : preview.ownerAuthId,
  demoOwnerPassword: production ? '' : process.env.ACADEMIC_DEMO_OWNER_PASSWORD || randomBytes(24).toString('base64url'),
  demoVisitorPassword: production ? '' : process.env.ACADEMIC_DEMO_VISITOR_PASSWORD || randomBytes(24).toString('base64url'),
  secret: production ? process.env.ACADEMIC_SESSION_SECRET ?? '' : process.env.ACADEMIC_DEMO_SESSION_SECRET || demoSecret,
  jobSecret: process.env.ACADEMIC_JOB_SECRET ?? '',
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  supabasePublic: process.env.SUPABASE_PUBLISHABLE_KEY ?? '',
  supabaseSecret: process.env.SUPABASE_SECRET_KEY ?? '',
  giftOnly: process.env.ACADEMIC_CREDIT_ONLY === 'confirmed',
  openai: process.env.OPENAI_API_KEY ?? '',
  costs: process.env.OPENAI_COSTS_ADMIN_KEY ?? '',
  mailEnabled: process.env.ACADEMIC_MAIL_ENABLED === 'confirmed',
  mailKey: process.env.BREVO_API_KEY ?? '',
  mailFrom: process.env.ACADEMIC_MAIL_FROM ?? '',
};

export function liveIsConfigured() {
  return Boolean(env.db && env.supabaseUrl && env.supabasePublic && env.supabaseSecret &&
    env.ownerEmail && env.ownerAuth && env.secret.length >= 32 && env.origin.startsWith('https://'));
}

export function canCallModel() {
  return env.demo || Boolean(liveIsConfigured() && env.giftOnly && env.openai);
}

export function emailAvailable() {
  return env.demo || Boolean(env.mailEnabled && env.mailKey && env.mailFrom);
}
