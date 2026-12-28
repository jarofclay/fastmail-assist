// End-to-end smoke test: loads the built Chrome extension into Chromium and
// drives it against the stand-in server in server.mjs. No real account, key
// or mail is involved.
//
//   npm run e2e                       (builds with FA_E2E=1, then runs this)
//   FA_SHOTS=some/dir npm run e2e     also writes screenshots there
//
// Needs Playwright with Chromium available to require(); it is not a
// dependency of this project. A display is needed too (xvfb-run on Linux).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EMAIL_ID, THREAD_ID, startServer } from './server.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = resolve(import.meta.dirname, '..', '..');
const extension = resolve(root, 'dist', 'chrome');
const shots = process.env.FA_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const server = await startServer();
const hosts = ['app.fastmail.com', 'api.fastmail.com', 'api.anthropic.com'];
const context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'fa-profile-')), {
  channel: 'chromium',
  headless: false,
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: shots ? 2 : 1,
  args: [
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
    `--host-resolver-rules=${hosts.map((h) => `MAP ${h}:443 127.0.0.1:${server.port}`).join(', ')}`,
    '--ignore-certificate-errors',
    '--no-proxy-server',
  ],
});

const steps = [];
const step = async (name, run) => {
  await run();
  steps.push(name);
  console.log(`  ok  ${name}`);
};
const shot = async (page, name) => {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
};
/** Just one element, for the README. */
const shotOf = async (locator, name) => {
  if (shots) await locator.screenshot({ path: join(shots, `${name}.png`) });
};

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const id = new URL(worker.url()).host;
  const errors = [];
  context.on('weberror', (e) => errors.push(String(e.error())));

  // --- Settings page ---
  const options = await context.newPage();
  options.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await options.goto(`chrome-extension://${id}/options.html`);
  await step('settings: save keys and an identity, both connection tests pass', async () => {
    await options.fill('#token', 'test-token');
    await options.fill('#key', 'test-key');
    await options.getByRole('button', { name: 'Add identity' }).click();
    await options.fill('#name-0', 'Sam & Alex');
    await options.fill('#email-0', 'us@example.org');
    await options.fill('#voice-0', 'Warm and brief. First names.');
    await options.fill('#signature-0', '--\nSam & Alex\nExample Team');
    await options.getByRole('button', { name: 'Save settings' }).click();
    await options.getByText('Saved.', { exact: true }).waitFor();
    const tests = options.getByRole('button', { name: 'Test connection' });
    await tests.nth(0).click();
    await options.getByText(/The inbox is readable\. Contacts are readable/).waitFor();
    await tests.nth(1).click();
    await options.getByText('claude-sonnet-5-5 answered.').waitFor();
  });
  await shot(options, 'settings');

  // --- Inside the mail page ---
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('https://app.fastmail.com/mail/Inbox/?u=1a2b3c4d');
  const fa = page.locator('#fastmail-assist-root');

  await step('the side panel is enabled for the Fastmail tab only, so a new tab does not show it', async () => {
    const options = await worker.evaluate(async () => {
      const [fastmail] = await chrome.tabs.query({ url: 'https://app.fastmail.com/*' });
      const blank = await chrome.tabs.create({ url: 'about:blank', active: false });
      const result = {
        byDefault: await chrome.sidePanel.getOptions({}),
        fastmail: await chrome.sidePanel.getOptions({ tabId: fastmail.id }),
        newTab: await chrome.sidePanel.getOptions({ tabId: blank.id }),
      };
      await chrome.tabs.remove(blank.id);
      return result;
    });
    assert.equal(options.byDefault.enabled, false);
    assert.equal(options.fastmail.enabled, true);
    assert.equal(options.fastmail.path, 'sidepanel.html');
    assert.equal(options.newTab.enabled, false);
  });

  await step('launcher is shown and follows the open conversation, splitting into Reply | New', async () => {
    await fa.locator('.launcher').getByText('Draft with AI').waitFor();
    assert.equal(await fa.locator('.launcher .new').isVisible(), false);
    await page.click('#open');
    await fa.locator('.launcher').getByText('Reply with AI').waitFor();
    await fa.locator('.launcher .new').waitFor();
  });

  await step('"Reply with AI" appears next to the Reply button', async () => {
    const button = page.locator('[data-fastmail-assist]');
    await button.waitFor();
    assert.equal(await button.evaluate((el) => el.previousElementSibling.id), 'reply');
  });
  await shot(page, 'conversation');
  await shotOf(fa.locator('.launcher'), 'launcher-reply');

  await step('composer opens with the conversation looked up over JMAP, then the earlier mail with Dana', async () => {
    await page.locator('[data-fastmail-assist]').click();
    await fa.locator('.title').getByText('Reply to Dana Lee').waitFor();
    assert.match(await fa.locator('.sub').textContent(), /Dinner on the 12th\? · 2 messages/);
    // The reply's To is filled in from the conversation, not typed.
    assert.equal(await fa.getByRole('combobox', { name: 'To' }).inputValue(), 'Dana Lee <dana@example.com>');
    await fa.locator('.sub').getByText('1 earlier conversation with Dana Lee').waitFor();
  });

  await step('typing in the composer does not trigger the page\'s shortcuts', async () => {
    await fa.locator('.instruction').click();
    await page.keyboard.type('yes to the 12th, we bring dessert, ask about 7pm');
    assert.deepEqual(await page.evaluate(() => window.shortcutsFired), []);
    assert.equal(await fa.locator('.instruction').inputValue(), 'yes to the 12th, we bring dessert, ask about 7pm');
  });

  await step('draft streams in', async () => {
    await page.keyboard.press('Control+Enter');
    await fa.getByRole('button', { name: 'Stop' }).waitFor();
    await fa.getByRole('button', { name: /Draft again/ }).waitFor();
    assert.match(await fa.locator('.draft').inputValue(), /^Hi Dana,[\s\S]*Sam & Alex$/);
    const sent = server.state.claudeRequests.at(-1).body.messages[0].content;
    // The whole thread, who is in it, and the older conversation as background.
    assert.match(sent, /People in this conversation: Dana Lee <dana@example.com>, lee@example.com/);
    assert.match(sent, /Are you two free on the 12th\?[\s\S]*Any news\?/);
    assert.match(sent, /<history>[\s\S]*Subject: Picnic photos[\s\S]*<\/history>/);
    assert.ok(sent.indexOf('</thread>') < sent.indexOf('<history>'));
  });
  await shot(page, 'composer-draft');
  await shotOf(fa.locator('.card'), 'card-reply');

  await step('revise sends the draft on screen back with the change', async () => {
    await fa.getByLabel('Ask for a revision').fill('shorter');
    await page.keyboard.press('Enter');
    await fa.getByRole('button', { name: /Draft again/ }).waitFor();
    const last = server.state.claudeRequests.at(-1).body.messages;
    assert.equal(last.length, 3);
    assert.equal(last[2].content, 'Revise the draft: shorter');
    assert.match(await fa.locator('.draft').inputValue(), /Yes to the 12th/);
  });

  await step('Save to Drafts creates a threaded draft and never touches sending', async () => {
    await fa.getByRole('button', { name: 'Save to Drafts' }).click();
    await fa.getByText('Saved to Drafts').waitFor();
    const draft = server.state.drafts.at(-1);
    assert.deepEqual(draft.keywords, { $draft: true, $seen: true });
    assert.deepEqual(draft.mailboxIds, { 'mb-drafts': true });
    assert.deepEqual(draft.inReplyTo, ['c@example.com']);
    assert.deepEqual(draft.to, [{ name: 'Dana Lee', email: 'dana@example.com' }]);
    assert.ok(!draft.bodyValues.body.value.includes('Example Team'));
    assert.equal(await fa.locator('.status a').getAttribute('href'), 'https://app.fastmail.com/mail/Drafts/?u=1a2b3c4d');
  });

  await step('clicking Reply in the page offers Insert, which writes into the Squire editor', async () => {
    await page.click('#reply');
    await fa.getByRole('button', { name: 'Insert into draft' }).waitFor();
    await shot(page, 'composer-insert');
    await fa.getByRole('button', { name: 'Insert into draft' }).click();
    await fa.locator('.toast').waitFor();
    // Squire took the paste: one block per line, blank lines kept, quote untouched.
    const html = await page.locator('#editor').innerHTML();
    assert.ok(html.startsWith('<div>Hi Dana,</div><div><br></div><div>Yes to the 12th, and we will bring dessert.</div><div><br></div><div>Sam &amp; Alex</div>'), html);
    assert.ok(html.endsWith('<blockquote><div>Any news? Also, can you bring dessert?</div></blockquote>'), html);
    assert.equal(await fa.locator('.card').isVisible(), false);
  });
  await shot(page, 'inserted');

  await step('with a draft open, New on the launcher starts a new email; the main button keeps the reply', async () => {
    await page.locator('#editor').click();
    await fa.locator('.launcher').getByText('Reply with AI').waitFor();
    await fa.locator('.launcher .new').click();
    await fa.locator('.title').getByText('New email').waitFor();
    assert.equal(await fa.getByRole('combobox', { name: 'To' }).inputValue(), '');
    await page.keyboard.press('Escape');
    assert.equal(await fa.locator('.card').isVisible(), false);
    await fa.locator('.launcher .main').click();
    await fa.locator('.title').getByText('Reply to Dana Lee').waitFor();
    await page.keyboard.press('Escape');
  });

  await step('saving settings updates a composer that is already open', async () => {
    await fa.locator('.launcher .main').click();
    await fa.locator('.title').getByText('Reply to Dana Lee').waitFor();
    await options.bringToFront();
    await options.getByRole('button', { name: 'Add identity' }).click();
    await options.fill('#name-1', 'Sam');
    await options.fill('#email-1', 'sam@example.org');
    await options.getByRole('button', { name: 'Save settings' }).click();
    await options.getByText('Saved.', { exact: true }).waitFor();
    await page.bringToFront();
    await fa.locator('select option[value="sam@example.org"]').waitFor({ state: 'attached' });
    await page.keyboard.press('Escape');
  });

  await step('with no conversation, To suggests people from the address book and finds earlier mail with them', async () => {
    await page.click('#back');
    await fa.locator('.launcher .main').click();
    await fa.locator('.title').getByText('New email').waitFor();
    const to = fa.getByRole('combobox', { name: 'To' });
    await to.click();
    await page.keyboard.type('da');
    await fa.getByRole('option', { name: /Dana Lee/ }).waitFor();
    assert.deepEqual(await fa.locator('.suggest').getByRole('option').allTextContents(), ['Dana Leedana@example.com', 'Daniel Exampledaniel@example.net']);
    assert.deepEqual(await page.evaluate(() => window.shortcutsFired), []);
    await shotOf(fa.locator('.card'), 'card-to');
    await page.keyboard.press('Enter');
    assert.equal(await to.inputValue(), 'Dana Lee <dana@example.com>');
    assert.equal(await fa.locator('.suggest').isVisible(), false);
    await fa.locator('.sub').getByText('2 earlier conversations with Dana Lee').waitFor();
  });

  await step('it drafts the new email with a subject from that background, and saves it to Drafts', async () => {
    await fa.locator('.instruction').fill('invite Dana to dinner on Friday');
    await fa.getByRole('button', { name: /^Draft/ }).click();
    await fa.getByRole('button', { name: /Draft again/ }).waitFor();
    assert.equal(await fa.getByLabel('Subject').inputValue(), 'Dinner on Friday');
    assert.doesNotMatch(await fa.locator('.draft').inputValue(), /Subject:/);
    const sent = server.state.claudeRequests.at(-1).body.messages[0].content;
    assert.match(sent, /^<history>[\s\S]*Picnic photos[\s\S]*<\/history>/);
    assert.match(sent, /Draft a new email to: Dana Lee <dana@example.com>/);
    await shot(page, 'composer-new');
    await shotOf(fa.locator('.card'), 'card-new');
    await fa.getByRole('button', { name: 'Save to Drafts' }).click();
    await fa.getByText('Saved to Drafts.').waitFor();
    const draft = server.state.drafts.at(-1);
    assert.deepEqual(draft.to, [{ name: 'Dana Lee', email: 'dana@example.com' }]);
    assert.equal(draft.subject, 'Dinner on Friday');
    assert.equal(draft.inReplyTo, null);
    assert.match(draft.bodyValues.body.value, /^Hi Dana,/);
    assert.ok(draft.bodyValues.body.value.endsWith('\n\n--\nSam & Alex\nExample Team\n'), draft.bodyValues.body.value);
    await page.keyboard.press('Escape');
  });

  // --- Side panel (opened as a tab; Playwright cannot open the real panel) ---
  const panel = await context.newPage();
  panel.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await panel.setViewportSize({ width: 400, height: 800 });
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await step('side panel: pick a recent conversation, draft, save', async () => {
    await panel.getByText('Dana Lee').first().click();
    await panel.getByText('Replying to Dana Lee').waitFor();
    assert.equal(await panel.inputValue('#recipients'), 'Dana Lee <dana@example.com>');
    await panel.fill('#instruction', 'yes, and we bring dessert');
    await panel.getByRole('button', { name: /^Draft/ }).click();
    await panel.getByRole('button', { name: /Draft again/ }).waitFor();
    assert.match(await panel.locator('#draft').inputValue(), /^Hi Dana,/);
    await shot(panel, 'panel');
    const before = server.state.drafts.length;
    await panel.getByRole('button', { name: 'Save to Drafts' }).click();
    await panel.getByText('Saved to Drafts').waitFor();
    assert.equal(server.state.drafts.length, before + 1);
  });

  await step('side panel keeps work in progress across a reload', async () => {
    await panel.fill('#instruction', 'a note to keep');
    await panel.waitForTimeout(500);
    await panel.reload();
    await panel.getByText('Replying to Dana Lee').waitFor();
    assert.equal(await panel.inputValue('#instruction'), 'a note to keep');
    assert.match(await panel.locator('#draft').inputValue(), /^Hi Dana,/);
    await panel.getByText('1 earlier conversation with Dana Lee').waitFor();
  });

  await step('side panel: To suggests people, shows the earlier mail with them, and saves a complete new draft', async () => {
    await panel.getByRole('button', { name: 'New email' }).click();
    assert.equal(await panel.inputValue('#recipients'), '');
    await panel.fill('#recipients', 'dan');
    const option = panel.getByRole('option', { name: /Dana Lee/ });
    await option.waitFor();
    await option.dispatchEvent('mousedown');
    assert.equal(await panel.inputValue('#recipients'), 'Dana Lee <dana@example.com>');
    await panel.getByText('2 earlier conversations with Dana Lee').waitFor();
    await panel.fill('#instruction', 'invite her to dinner on Friday');
    await panel.getByRole('button', { name: /^Draft/ }).click();
    await panel.getByRole('button', { name: /Draft again/ }).waitFor();
    assert.equal(await panel.inputValue('#subject'), 'Dinner on Friday');
    await shot(panel, 'panel-new');
    const before = server.state.drafts.length;
    await panel.getByRole('button', { name: 'Save to Drafts' }).click();
    await panel.getByText('Saved to Drafts.').waitFor();
    assert.equal(server.state.drafts.length, before + 1);
    assert.deepEqual(server.state.drafts.at(-1).to, [{ name: 'Dana Lee', email: 'dana@example.com' }]);
    assert.ok(server.state.drafts.at(-1).bodyValues.body.value.endsWith('\n\n--\nSam & Alex\nExample Team\n'));
  });

  await step('requests carry only what they should', async () => {
    const jmap = JSON.stringify(server.state.jmapRequests);
    assert.ok(!jmap.includes('EmailSubmission') && !jmap.includes('submission') && !jmap.includes('Identity/'));
    const allowed = ['urn:ietf:params:jmap:core,urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:core,urn:ietf:params:jmap:contacts'];
    for (const request of server.state.jmapRequests) {
      assert.ok(allowed.includes(request.using.join(',')), request.using.join(','));
      // The contacts capability is used for contact lookups only.
      if (request.using.includes('urn:ietf:params:jmap:contacts')) {
        assert.ok(request.methodCalls.every(([name]) => name.startsWith('ContactCard/')), JSON.stringify(request.methodCalls.map((c) => c[0])));
      }
    }
    assert.ok(server.state.jmapRequests.some((r) => r.methodCalls[0]?.[0] === 'ContactCard/query'));
    const claude = server.state.claudeRequests.find((r) => r.body.stream);
    assert.equal(claude.headers['x-api-key'], 'test-key');
    assert.equal(claude.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.match(claude.body.messages[0].content, /<thread>[\s\S]*<\/thread>/);
    assert.match(claude.body.system, /Warm and brief/);
    assert.ok(!JSON.stringify(server.state.claudeRequests).includes('Example Team'));
    assert.ok(jmap.includes(THREAD_ID)); // the id came from the page URL
  });

  await step('no console errors on any page', async () => {
    assert.deepEqual(errors, []);
  });

  if (shots) {
    const dark = await context.newPage();
    await dark.goto(`https://app.fastmail.com/mail/Inbox/${THREAD_ID}.${EMAIL_ID}?u=1a2b3c4d&dark=1`);
    await dark.locator('[data-fastmail-assist]').click();
    const card = dark.locator('#fastmail-assist-root');
    await card.locator('.instruction').fill('yes to the 12th, we bring dessert');
    await card.getByRole('button', { name: /^Draft/ }).click();
    await card.getByRole('button', { name: /Draft again/ }).waitFor();
    await shot(dark, 'composer-dark');
    await shotOf(card.locator('.card'), 'card-reply-dark');
  }

  console.log(`\n${steps.length} steps passed.`);
} finally {
  await context.close();
  server.close();
}
