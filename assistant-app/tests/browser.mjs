import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import sharp from 'sharp';

const base = process.env.ACADEMIC_BROWSER_URL ?? 'http://127.0.0.1:4311';
const executable = process.env.ACADEMIC_BROWSER_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const accounts = JSON.parse(readFileSync(new URL('../.local/accounts.json', import.meta.url), 'utf8'));
const examples = JSON.parse(readFileSync(new URL('../data/preview.json', import.meta.url), 'utf8'));
const project = examples.people.find(person => !person.email);
const lecture = examples.people.find(person => person.category === 'course');

async function signInAsOwner(page) {
  await page.getByLabel('Email address').fill(examples.ownerEmail);
  await page.getByLabel('Password', { exact: true }).fill(accounts.ownerPassword);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
async function screenshot(page, name) {
  if (process.env.ACADEMIC_SCREENSHOT_DIR) await page.screenshot({ path: process.env.ACADEMIC_SCREENSHOT_DIR + '/' + name + '.png' });
}

test('local browser: registration, password-only access, editable user limits, HKD, reports and account recovery', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ executablePath: existsSync(executable) ? executable : undefined, headless: true });
  const failures = [];
  try {
    const publicPage = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    const target = await (await publicPage.request.get(base + '/api/assistant/session')).json();
    assert.ok(target.demo && target.disposable, 'Start a separate demo with --disposable to run browser tests.');
    publicPage.on('pageerror', error => failures.push(error.message));
    await publicPage.goto(base);
    await publicPage.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await publicPage.getByText(/Preview accounts|Academic workspace|invited students|confidential|Owner access/i).count(), 0);
    assert.equal((await publicPage.request.get(base + '/api/assistant/owner/conversations')).status(), 401);
    assert.equal((await publicPage.request.get(base + '/api/assistant/demo-mail')).status(), 404);
    assert.equal((await publicPage.request.get(base + '/api/assistant/owner/demo-mail')).status(), 401);
    await screenshot(publicPage, 'signin');
    await publicPage.getByRole('button', { name: 'Request access' }).click();
    await publicPage.getByLabel('Name', { exact: true }).fill('Sam Preview');
    await publicPage.getByLabel('University email').fill('sam@gmail.com');
    assert.equal(await publicPage.getByRole('checkbox').count(), 0);
    await publicPage.getByRole('button', { name: 'Send verification code' }).click();
    await publicPage.getByRole('alert').filter({ hasText: 'recognized university email' }).waitFor();
    const email = 'sam-' + Date.now() + '@ln.edu.hk';
    await publicPage.getByLabel('University email').fill(email);
    await publicPage.getByRole('button', { name: 'Send verification code' }).click();
    await publicPage.getByRole('heading', { name: 'Check your email' }).waitFor();
    const ownerContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const owner = await ownerContext.newPage();
    owner.on('pageerror', error => failures.push(error.message));
    await owner.goto(base);
    await owner.getByRole('link', { name: 'Administrator sign in', exact: true }).click();
    await owner.getByRole('heading', { name: 'Administrator sign in' }).waitFor();
    await signInAsOwner(owner);
    await owner.getByRole('heading', { name: 'Users', exact: true }).waitFor();
    await owner.getByRole('table', { name: 'User permissions' }).waitFor();
    assert.equal((await owner.request.get(base + '/api/assistant/owner/overview')).status(), 200);
    await owner.locator('header').getByText(examples.ownerEmail, { exact: true }).waitFor();
    await owner.goto(base + '/admin?view=signin');
    await owner.getByLabel('Email address').waitFor();
    await owner.getByLabel('Password', { exact: true }).waitFor();
    assert.equal(await owner.getByRole('navigation', { name: 'Administration' }).count(), 0);
    await signInAsOwner(owner);
    await owner.getByRole('heading', { name: 'Users', exact: true }).waitFor();
    await owner.goto(base + '/admin?view=models');
    await owner.getByRole('button', { name: 'Research', exact: true }).click();
    assert.equal(await owner.getByLabel('Model ID').inputValue(), 'gpt-6.2-sol');
    assert.equal(await owner.getByLabel('Reasoning effort').inputValue(), 'high');
    await owner.goto(base + '/admin');
    await owner.getByRole('heading', { name: 'Users', exact: true }).waitFor();
    await screenshot(owner, 'users');
    const editOwner = owner.getByRole('row').filter({ hasText: examples.ownerEmail }).getByRole('button');
    await owner.getByRole('columnheader', { name: 'Password status', exact: true }).waitFor();
    await owner.getByRole('row').filter({ hasText: examples.ownerEmail }).getByText('Set', { exact: true }).waitFor();
    for (const width of [810, 390]) {
      await owner.setViewportSize({ width, height: 850 });
      const rect = await editOwner.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width);
      assert.ok(await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    }
    await owner.setViewportSize({ width: 1280, height: 860 });
    assert.equal((await (await owner.request.get(base + '/api/assistant/session')).json()).status, 'guest');
    const mailbox = await (await owner.request.get(base + '/api/assistant/owner/demo-mail')).json();
    const otp = mailbox.find(row => row.recipient === email).paragraphs[0].match(/\d{6}/)[0];
    await publicPage.getByLabel('Verification code').fill(otp);
    await publicPage.getByRole('button', { name: 'Verify email' }).click();
    await publicPage.getByText('Your email is verified.').waitFor();
    await owner.getByRole('button', { name: 'Access requests', exact: true }).click();
    const row = owner.locator('.record-row').filter({ hasText: email });
    await row.getByRole('button', { name: 'Review' }).click();
    await owner.getByLabel('Assign a category').selectOption('course');
    await owner.getByRole('button', { name: 'Approve access' }).click();
    await owner.getByText('Decision saved.').waitFor();
    await owner.getByRole('button', { name: 'Users', exact: true }).click();
    await owner.getByRole('row').filter({ hasText: email }).locator('td[data-label="Password status"]').getByText('Awaiting setup').waitFor();
    const approval = await (await owner.request.get(base + '/api/assistant/owner/demo-mail')).json();
    const link = approval.find(row => row.recipient === email && row.subject.includes('access is ready')).paragraphs[1];
    await publicPage.goto(link);
    await publicPage.getByRole('heading', { name: 'Choose a password' }).waitFor();
    await publicPage.getByLabel('New password').fill('BrowserPreview2026!');
    await publicPage.getByRole('button', { name: 'Save password' }).click();
    await publicPage.getByText('Your password is set.').waitFor();
    await publicPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await publicPage.getByLabel('Email address').fill(email);
    await publicPage.getByLabel('Password', { exact: true }).fill('BrowserPreview2026!');
    await publicPage.getByRole('button', { name: 'Sign in', exact: true }).click();
    await publicPage.getByRole('heading', { name: 'What’s on your mind?' }).waitFor();
    await publicPage.locator('header').getByText(email, { exact: true }).waitFor();
    await publicPage.goto(base + '/?view=signin');
    await publicPage.getByLabel('Email address').waitFor();
    await publicPage.getByLabel('Password', { exact: true }).waitFor();
    assert.equal(await publicPage.getByLabel('Ask a question').count(), 0);
    await publicPage.goto(base);
    await publicPage.getByRole('heading', { name: 'What’s on your mind?' }).waitFor();
    assert.equal(await publicPage.getByRole('link', { name: 'Administrator sign in' }).count(), 0);
    assert.equal(await publicPage.getByLabel('Model', { exact: true }).locator('option').count(), 1);
    assert.equal((await publicPage.request.get(base + '/api/assistant/owner/users')).status(), 401);
    assert.equal((await publicPage.request.get(base + '/api/assistant/threads/' + project.thread)).status(), 404);
    await publicPage.getByText('HK$0.00 estimated today').waitFor();
    await publicPage.getByText('Today’s usage · simulated').waitFor();
    await publicPage.getByText(/Up to 3 files per question/).waitFor();
    await publicPage.getByText('HK$0.00 / HK$7.80 this grant period').waitFor();
    await publicPage.getByLabel('Ask a question').fill('Explain adaptive time scheduling for diffusion sampling.');
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    await publicPage.getByRole('heading', { name: 'Local preview response' }).waitFor();
    await publicPage.waitForURL(/thread=/);
    const thread = new URL(publicPage.url()).searchParams.get('thread');
    await publicPage.reload();
    await publicPage.getByRole('heading', { name: 'Local preview response' }).waitFor();
    const own = await (await owner.request.get(base + '/api/assistant/owner/conversations/' + thread)).json();
    assert.equal(own.messages[0].content, 'Explain adaptive time scheduling for diffusion sampling.');
    await owner.getByRole('button', { name: 'Users', exact: true }).click();
    await owner.getByRole('button', { name: 'Edit limits for Sam Preview' }).click();
    await owner.getByRole('combobox', { name: 'Category', exact: true }).selectOption('phd');
    await owner.getByLabel('Daily questions setting').selectOption('custom');
    await owner.getByLabel('Custom Daily questions').fill('9');
    await owner.getByLabel('Daily tokens setting').selectOption('custom');
    await owner.getByLabel('Custom Daily tokens').fill('36000');
    await owner.getByLabel('Grant-period limit (HK$) setting').selectOption('custom');
    await owner.getByLabel('Custom Grant-period limit (HK$)').fill('39.00');
    await owner.getByRole('button', { name: 'Save permissions' }).click();
    const updated = owner.getByRole('row').filter({ hasText: email });
    await updated.getByText('9 questions').waitFor();
    await updated.getByText('36,000 tokens').waitFor();
    await updated.getByText('My PhD student').waitFor();
    await updated.getByText('Research', { exact: true }).waitFor();
    await publicPage.reload();
    await publicPage.getByText('1 / 9 questions').waitFor();
    await publicPage.getByText(/Up to 5 files per question/).waitFor();
    assert.equal(await publicPage.getByLabel('Model', { exact: true }).locator('option').count(), 3);
    assert.equal((await (await publicPage.request.get(base + '/api/assistant/limits')).json()).allowance.cycleMicro, 5_000_000);
    const other = await ownerContext.newPage();
    other.on('pageerror', error => failures.push(error.message));
    await other.goto(base + '/?view=chat&thread=' + project.thread);
    await signInAsOwner(other);
    await other.getByText(project.turns[1][0], { exact: true }).waitFor();
    await other.getByRole('link', { name: 'Administrator sign in', exact: true }).waitFor();
    await other.getByText(/24 MB per file · 24 MB total · Up to 20 files per question/).waitFor();
    await other.getByText('0 / 20 Deep Research', { exact: true }).waitFor();
    const personal = await (await other.request.get(base + '/api/assistant/limits')).json();
    assert.deepEqual(personal.allowance, { questions: null, tokens: 1500000, deep: 20, cycleMicro: 60000000 });
    const historical = other.getByRole('link', { name: 'Download Word', exact: true }).first();
    const wordUrl = new URL(await historical.getAttribute('href'), base).href;
    assert.equal((await other.request.get(wordUrl)).status(), 200);
    assert.equal((await publicPage.request.get(wordUrl)).status(), 403);
    assert.equal((await other.request.get(base + '/api/assistant/threads/' + thread)).status(), 404);
    assert.equal((await other.request.get(base + '/api/assistant/threads/' + lecture.thread)).status(), 404);
    assert.equal(await other.getByLabel('Model', { exact: true }).locator('option').count(), 4);
    assert.equal(await other.getByRole('navigation', { name: 'Administration' }).count(), 0);
    await screenshot(other, 'my-conversation');
    await owner.getByRole('button', { name: 'Conversations', exact: true }).click();
    await owner.getByRole('button', { name: new RegExp(lecture.title) }).waitFor();
    await owner.getByRole('button', { name: new RegExp(project.title) }).click();
    await owner.getByRole('heading', { name: project.title }).waitFor();
    await owner.getByRole('heading', { name: 'Conversation usage' }).waitFor();
    await owner.getByText(project.turns[1][1], { exact: true }).waitFor();
    await screenshot(owner, 'admin-conversation');
    await other.setViewportSize({ width: 393, height: 852 });
    await other.reload();
    await other.getByText(project.turns[1][0], { exact: true }).waitFor();
    await screenshot(other, 'mobile-conversation');
    await other.getByLabel('Ask a question').fill('Can I send the team a short recap afterwards?');
    await other.getByRole('button', { name: 'Send question' }).click();
    await other.getByRole('heading', { name: 'Local preview response' }).waitFor();
    assert.equal(new URL(other.url()).searchParams.get('thread'), project.thread);

    const users = await (await owner.request.get(base + '/api/assistant/owner/users?summary=1')).json();
    const student = users.find(row => row.email === email);
    const changeRole = async category => {
      const result = await owner.request.post(base + '/api/assistant/owner/users/' + student.id, {
        headers: { Origin: base }, data: { category, state: 'active', policy: category === 'collaborator' ? {} : student.policy },
      });
      assert.equal(result.status(), 200);
      await publicPage.reload();
    };
    assert.equal(await publicPage.locator('.document-download').count(), 0);
    assert.equal((await publicPage.request.post(base + '/api/assistant/chat', {
      headers: { Origin: base }, data: { id: crypto.randomUUID(), tier: 'quick', prompt: 'Revise', revise: true },
    })).status(), 403);
    await changeRole('collaborator');
    await publicPage.getByText(/Up to 10 files per question/).waitFor();
    const collaborator = await (await publicPage.request.get(base + '/api/assistant/limits')).json();
    assert.deepEqual(collaborator.allowance, { questions: null, tokens: 750000, deep: 10, cycleMicro: 30000000 });
    await publicPage.getByText('0 / 10 Deep Research', { exact: true }).waitFor();
    const normal = publicPage.getByRole('link', { name: 'Download Word', exact: true }).first();
    const normalUrl = new URL(await normal.getAttribute('href'), base).href;
    const docx = await publicPage.request.get(normalUrl);
    assert.equal(docx.status(), 200);
    assert.match(docx.headers()['content-disposition'], /Ask-Me-.*\.docx/);
    assert.equal((await other.request.get(normalUrl)).status(), 404);
    const chooser = publicPage.waitForEvent('filechooser');
    await publicPage.getByRole('button', { name: 'Attach files' }).click();
    await (await chooser).setFiles({ name: 'meeting-notes.txt', mimeType: 'text/plain',
      buffer: Buffer.from('A synthetic planning note for the document test.') });
    await publicPage.getByRole('button', { name: 'Revise as Word' }).click();
    await publicPage.getByLabel('Ask a question').fill('Rewrite these notes in a professional tone.');
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    const download = publicPage.getByRole('link', { name: 'Download revised Word document' });
    await download.waitFor();
    const revision = new URL(await download.getAttribute('href'), base).href;
    const response = await publicPage.request.get(revision);
    assert.equal(response.status(), 200);
    assert.equal((await response.body()).subarray(0, 2).toString(), 'PK');
    const extract = new URL(await publicPage.getByRole('link', { name: 'meeting-notes.txt' }).getAttribute('href'), base).href;
    assert.equal(await (await publicPage.request.get(extract)).text(), 'A synthetic planning note for the document test.');
    assert.equal((await other.request.get(extract)).status(), 404);
    assert.equal((await other.request.get(revision)).status(), 404);
    assert.equal((await other.request.post(base + '/api/assistant/chat', {
      headers: { Origin: base }, data: { id: crypto.randomUUID(), thread: project.thread, tier: 'quick',
        prompt: 'Review this document.', documentIds: [new URL(extract).pathname.split('/').at(-1)] },
    })).status(), 404);
    await publicPage.reload();
    await download.waitFor();
    await publicPage.getByRole('button', { name: 'Remove meeting-notes.txt' }).waitFor();
    await download.scrollIntoViewIfNeeded();
    await screenshot(publicPage, 'document-revision');
    await publicPage.getByLabel('Ask a question').fill('Summarize the same notes in one sentence.');
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    await publicPage.getByText('Summarize the same notes in one sentence.', { exact: true }).waitFor();
    await publicPage.getByRole('button', { name: 'Send question' }).waitFor();
    const followup = await (await publicPage.request.get(base + '/api/assistant/threads/' + thread)).json();
    assert.equal(followup.messages.at(-2).documents[0].name, 'meeting-notes.txt');
    await changeRole('phd');
    await publicPage.getByText(/Up to 5 files per question/).waitFor();
    assert.equal((await publicPage.request.get(revision)).status(), 403);
    assert.equal((await publicPage.request.get(normalUrl)).status(), 403);
    assert.equal(await publicPage.getByRole('button', { name: 'Revise as Word' }).count(), 0);
    assert.equal(await publicPage.locator('.document-download').count(), 0);

    await publicPage.getByRole('button', { name: 'New conversation' }).click();
    await publicPage.getByLabel('Model', { exact: true }).selectOption('quick');
    await publicPage.getByText(/Quick attachments: 2 MB per file · 4 MB total/).waitFor();
    const oversized = await publicPage.request.post(base + '/api/assistant/chat', {
      headers: { Origin: base, 'X-Ask-Me-Tier': 'quick' },
      multipart: {
        request: JSON.stringify({ id: crypto.randomUUID(), tier: 'quick', prompt: 'Read the file.' }),
        files: { name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) },
      },
    });
    assert.equal(oversized.status(), 413);
    const imageChooser = publicPage.waitForEvent('filechooser');
    await publicPage.getByRole('button', { name: 'Attach files' }).click();
    const png = await sharp({ create: { width: 90, height: 60, channels: 3, background: '#2267b4' } }).png().toBuffer();
    await (await imageChooser).setFiles({ name: 'chart.png', mimeType: 'image/png', buffer: png });
    assert.equal(await publicPage.getByRole('button', { name: 'Revise as Word' }).count(), 0);
    await publicPage.getByLabel('Ask a question').fill('Describe this image.');
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    await publicPage.getByText(/Image analysis is simulated in the preview/).waitFor();
    await publicPage.waitForURL(/thread=/);
    const imageLink = publicPage.getByRole('link', { name: 'chart.png' });
    await imageLink.waitFor();
    const imageUrl = new URL(await imageLink.getAttribute('href'), base).href;
    const imageResponse = await publicPage.request.get(imageUrl);
    assert.equal(imageResponse.headers()['content-type'], 'image/jpeg');
    assert.equal((await other.request.get(imageUrl)).status(), 404);
    await publicPage.reload();
    await publicPage.getByRole('button', { name: 'Remove chart.png' }).waitFor();
    await publicPage.getByLabel('Ask a question').fill('Explain the same image in one line.');
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    await publicPage.getByText('Explain the same image in one line.', { exact: true }).waitFor();
    await publicPage.getByRole('button', { name: 'Send question' }).waitFor();
    const imageThread = new URL(publicPage.url()).searchParams.get('thread');
    const resumed = await (await publicPage.request.get(base + '/api/assistant/threads/' + imageThread)).json();
    assert.equal(resumed.messages.at(-2).documents[0].kind, 'image');
    assert.deepEqual(resumed.messages.at(-1).sources, []);
    await publicPage.getByRole('link', { name: 'chart.png' }).last().scrollIntoViewIfNeeded();
    await screenshot(publicPage, 'image-attachment');

    await publicPage.getByRole('button', { name: 'New conversation' }).click();
    await publicPage.getByRole('heading', { name: 'What’s on your mind?' }).waitFor();
    const pdf = readFileSync(new URL('../../files/CV_Yilie_Huang.pdf', import.meta.url)).toString('base64');
    await publicPage.getByLabel('Model', { exact: true }).selectOption('research');
    await publicPage.locator('form.composer').evaluate((composer, data) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'paper.pdf', { type: 'application/pdf' }));
      composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, pdf);
    await publicPage.getByRole('button', { name: 'Remove paper.pdf' }).waitFor();
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    const pdfLink = publicPage.getByRole('link', { name: 'paper.pdf' });
    const pdfText = await publicPage.request.get(new URL(await pdfLink.getAttribute('href'), base).href);
    assert.match(await pdfText.text(), /Page 1/);
    await publicPage.getByRole('button', { name: 'Send question' }).waitFor();
    await publicPage.getByRole('button', { name: 'New conversation' }).click();
    await publicPage.getByRole('heading', { name: 'What’s on your mind?' }).waitFor();
    const dropFiles = count => publicPage.locator('form.composer').evaluate((composer, count) => {
      const transfer = new DataTransfer();
      for (let i = 1; i <= count; i++) transfer.items.add(new File(['Synthetic note ' + i], 'dropped-' + i + '.txt', { type: 'text/plain' }));
      composer.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
      composer.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
    }, count);
    await dropFiles(6);
    await publicPage.getByRole('alert').filter({ hasText: /up to 5 files per question/ }).waitFor();
    const tooMany = new FormData();
    tooMany.set('request', JSON.stringify({ id: crypto.randomUUID(), tier: 'quick', prompt: 'Read these notes.' }));
    for (let i = 1; i <= 6; i++) tooMany.append('files', new File(['Synthetic note ' + i], `extra-${i}.txt`));
    const rejected = await publicPage.request.post(base + '/api/assistant/chat', {
      headers: { Origin: base, 'X-Ask-Me-Tier': 'quick' }, multipart: tooMany,
    });
    assert.equal(rejected.status(), 413);
    assert.match((await rejected.json()).error, /up to 5 files per question/);
    await dropFiles(5);
    await publicPage.getByRole('button', { name: 'Remove dropped-5.txt' }).waitFor();
    await publicPage.getByRole('button', { name: 'Send question' }).click();
    await publicPage.getByRole('heading', { name: 'Local preview response' }).waitFor();
    await publicPage.getByRole('link', { name: 'dropped-5.txt' }).waitFor();

    await owner.getByRole('button', { name: 'Daily reports', exact: true }).click();
    await owner.getByRole('button', { name: 'Open conversation' }).first().waitFor();
    await screenshot(owner, 'daily-report');

    await owner.getByRole('button', { name: 'Usage & budget', exact: true }).click();
    await owner.getByText(/^simulated grant balance$/i).waitFor();
    await owner.getByText(/simulated tokens this grant period/).waitFor();
    assert.equal((await publicPage.request.post(base + '/api/assistant/owner/budget/service', {
      headers: { Origin: base }, data: { paused: true },
    })).status(), 401);
    await owner.getByRole('button', { name: 'Pause Ask Me' }).click();
    await owner.getByRole('button', { name: 'Resume Ask Me' }).waitFor();
    assert.equal((await (await publicPage.request.get(base + '/api/assistant/limits')).json()).modelService, false);
    await publicPage.reload();
    const pausedBanner = publicPage.getByRole('status').filter({ hasText: 'The site admin has paused new replies.' });
    await pausedBanner.waitFor();
    await publicPage.getByLabel('Ask a question').fill('Retain my draft during recovery.');
    assert.equal(await publicPage.getByRole('button', { name: 'Send question' }).isDisabled(), true);
    assert.equal((await publicPage.request.get(base + '/api/assistant/threads/' + thread)).status(), 200);
    await owner.getByRole('button', { name: 'Resume Ask Me' }).click();
    await owner.getByRole('button', { name: 'Pause Ask Me' }).waitFor();
    await publicPage.evaluate(() => window.dispatchEvent(new Event('online')));
    await pausedBanner.waitFor({ state: 'hidden' });
    assert.equal(await publicPage.getByLabel('Ask a question').inputValue(), 'Retain my draft during recovery.');
    assert.equal(await publicPage.getByRole('button', { name: 'Send question' }).isEnabled(), true);
    assert.equal(await owner.getByLabel('Confirmed grant amount (HK$)').inputValue(), '1560');
    await owner.getByLabel('Confirmed remaining grant (HK$)').fill('78.00');
    await owner.getByRole('checkbox', { name: /verified this is an active/ }).check();
    await owner.getByRole('button', { name: 'Save verified balance' }).click();
    await owner.getByText('Model service paused', { exact: true }).waitFor();
    const stopped = await publicPage.request.post(base + '/api/assistant/chat', {
      headers: { Origin: base }, data: { id: crypto.randomUUID(), thread, tier: 'quick', prompt: 'This call should stop.' },
    });
    assert.equal(stopped.status(), 503);
    assert.equal((await publicPage.request.get(base + '/api/assistant/threads/' + thread)).status(), 200);
    const alerts = await (await owner.request.get(base + '/api/assistant/owner/demo-mail')).json();
    assert.ok(alerts.some(row => row.subject === 'Ask Me model service paused'));
    await owner.getByRole('button', { name: 'Sign out' }).click();
    await owner.getByRole('heading', { name: 'Administrator sign in' }).waitFor();
    await other.reload();
    await other.getByText(project.turns[1][0], { exact: true }).waitFor();
    await owner.getByRole('button', { name: 'Forgot password?' }).click();
    await owner.getByLabel('Email address').fill(examples.ownerEmail);
    await owner.getByRole('button', { name: 'Send reset link' }).click();
    await owner.getByText(/reset link is in the preview mailbox/).waitFor();
    // The disposable mailbox needs the current password. The personal preview also delivers
    // owner reset mail to a private local file so recovery works while signed out.
    await owner.getByRole('button', { name: 'Sign in', exact: true }).click();
    await signInAsOwner(owner);
    await owner.getByRole('heading', { name: 'Users' }).waitFor();
    const mail = await (await owner.request.get(base + '/api/assistant/owner/demo-mail')).json();
    const reset = mail.find(row => row.recipient === examples.ownerEmail && row.subject.includes('Reset your')).paragraphs[1];
    assert.equal(new URL(reset).pathname, '/admin');
    await owner.goto(reset);
    await owner.getByLabel('New password').fill('MyReplacementPreviewPassword!');
    await owner.getByRole('button', { name: 'Save password' }).click();
    await owner.getByText(/Your password is set/).waitFor();
    assert.equal((await other.request.get(base + '/api/assistant/threads')).status(), 401);
    assert.equal((await owner.request.get(base + '/api/assistant/owner/users')).status(), 401);
    const repeat = await owner.request.post(base + '/api/assistant/reset', { headers: { Origin: base },
      data: { token: new URLSearchParams(new URL(reset).hash.slice(1)).get('key'), password: 'AnotherPreviewPassword!' } });
    assert.equal(repeat.status(), 400);
    await owner.getByRole('button', { name: 'Sign in', exact: true }).click();
    await signInAsOwner(owner);
    await owner.getByRole('alert').filter({ hasText: /incorrect/ }).waitFor();
    await owner.getByLabel('Password', { exact: true }).fill('MyReplacementPreviewPassword!');
    await owner.getByRole('button', { name: 'Sign in', exact: true }).click();
    await owner.getByRole('heading', { name: 'Users' }).waitFor();
    assert.deepEqual(failures, []);
  } finally {
    await browser.close();
  }
});
