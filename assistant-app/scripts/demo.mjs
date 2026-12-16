import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const disposable = process.argv.includes('--disposable');
const port = process.env.ACADEMIC_DEMO_PORT ?? (disposable ? '4311' : '4310');
const origin = 'http://127.0.0.1:' + port;
const preview = JSON.parse(await readFile(new URL('../data/preview.json', import.meta.url), 'utf8'));
const privateDir = new URL('../.local/', import.meta.url);
const accountsFile = new URL('accounts.json', privateDir);
const keyFile = new URL('session.key', privateDir);
await mkdir(privateDir, { recursive: true, mode: 0o700 });
async function createPrivateFile(path, contents) {
  try { await writeFile(path, contents, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}
await createPrivateFile(accountsFile, JSON.stringify({
  ownerPassword: randomBytes(18).toString('base64url'),
  visitorPassword: randomBytes(18).toString('base64url'),
}));
await createPrivateFile(keyFile, randomBytes(32).toString('hex'));
const accounts = JSON.parse(await readFile(accountsFile, 'utf8'));
if (!disposable) {
  const fields = { ...accounts, origin, ownerEmail: preview.ownerEmail };
  const template = await readFile(new URL('preview-guide.md', import.meta.url), 'utf8');
  const guide = template.replace(/{{(\w+)}}/g, (_, key) => fields[key]);
  await writeFile(new URL('preview.md', privateDir), guide, { mode: 0o600 });
}
const child = spawn(process.execPath, ['node_modules/next/dist/bin/next',
  process.argv.includes('--built') ? 'start' : 'dev', '--hostname', '127.0.0.1', '--port', port], {
  stdio: 'inherit',
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', ACADEMIC_MODE: 'demo', ACADEMIC_ORIGIN: origin,
    ACADEMIC_DEMO_OWNER_PASSWORD: accounts.ownerPassword, ACADEMIC_DEMO_VISITOR_PASSWORD: accounts.visitorPassword,
    ACADEMIC_DEMO_STORAGE: disposable ? 'memory' : 'local', ACADEMIC_DEMO_SESSION_SECRET: await readFile(keyFile, 'utf8') },
});
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
child.on('exit', (code) => process.exit(code ?? 0));
