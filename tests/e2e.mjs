// 端到端测试：在本地起静态服务器，用 Playwright 拦截发往 api.anthropic.com 的请求并返回模拟响应。
// 不需要也不会使用真实 API 密钥。用法：node tests/e2e.mjs [截图输出目录]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHOTS = process.argv[2] || '';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (!path.startsWith('/translator/')) { res.writeHead(404); res.end(); return; }
  let rel = normalize(path.slice('/translator/'.length) || 'index.html');
  if (rel.endsWith('/') || rel === '.') rel = join(rel, 'index.html');
  if (rel.startsWith('..')) { res.writeHead(403); res.end(); return; }
  try {
    const data = await readFile(join(ROOT, rel));
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] || 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/translator/`;

const FAKE_KEY = 'sk-ant-test-0000000000';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };

function sse(obj, { stop = 'end_turn', fallbackBlock = false } = {}) {
  const json = JSON.stringify(obj);
  const ev = [
    { type: 'message_start', message: { id: 'msg_1', model: 'claude-sonnet-5-5', usage: { input_tokens: 120, cache_read_input_tokens: 2400, cache_creation_input_tokens: 0, output_tokens: 1 } } },
  ];
  if (fallbackBlock) ev.push({ type: 'content_block_start', index: 0, content_block: { type: 'fallback', from: { model: 'claude-sonnet-5-5' }, to: { model: 'claude-sonnet-5' } } }, { type: 'content_block_stop', index: 0 });
  ev.push({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
  for (const piece of json.match(/[\s\S]{1,6}/g)) ev.push({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: piece } });
  ev.push({ type: 'content_block_stop', index: 1 }, { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 80 } }, { type: 'message_stop' });
  return ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

// mock.mode 决定下一次 /v1/messages 的响应
const mock = { mode: 'ok', requests: [], payload: null };
async function handleApi(route) {
  const req = route.request();
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const body = JSON.parse(req.postData() || '{}');
  mock.requests.push({ headers: await req.allHeaders(), body });
  const err = (status, type, message, extra = {}) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'error', error: { type, message, ...extra } }) });
  if (!body.stream) {
    if (mock.mode === 'auth') return err(401, 'authentication_error', 'invalid x-api-key');
    return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' }) });
  }
  const src = body.messages[0].content.match(/<source>\n([\s\S]*)\n<\/source>/)[1];
  const explain = body.output_config.format.schema.properties.explanation ? { explanation: `• 关于“${src.slice(0, 6)}”的讲解` } : {};
  const ok = (obj, opts) => route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: sse(obj, opts) });
  switch (mock.mode) {
    case 'auth': return err(401, 'authentication_error', 'invalid x-api-key');
    case 'billing': return err(402, 'billing_error', 'Your credit balance is too low');
    case 'spend': return err(429, 'rate_limit_error', 'spend limit', { details: { error_code: 'enforced_spend_limit_reached' } });
    case 'server': return err(529, 'overloaded_error', 'Overloaded');
    case 'network': return route.abort('failed');
    case 'refusal': return ok({ detected_source: 'zh', translation: '' }, { stop: 'refusal' });
    case 'xss': return ok({ detected_source: 'en', translation: '<img src=x onerror="window.__pwned=1"><b>粗</b>', ...explain });
    case 'fallback400':
      if (body.fallbacks) return err(400, 'invalid_request_error', 'Unexpected value(s) for the anthropic-beta header');
      return ok({ detected_source: 'zh', translation: 'Retried without fallback', ...explain });
    case 'fellback': return ok({ detected_source: 'zh', translation: 'Served by fallback', ...explain }, { fallbackBlock: true });
    default: {
      const lang = /[぀-ヿ]/.test(src) ? 'ja' : /[一-鿿]/.test(src) ? 'zh' : 'en';
      return ok({ detected_source: lang, translation: `【译】${src}`, ...explain });
    }
  }
}

const browser = await chromium.launch();
let failures = 0;
async function step(name, fn) {
  try { await fn(); console.log(`✓ ${name}`); } catch (e) { failures++; console.error(`✗ ${name}\n`, e); }
}

async function newPage(opts) {
  const ctx = await browser.newContext({ ...opts, permissions: ['clipboard-read', 'clipboard-write'], acceptDownloads: true });
  const page = await ctx.newPage();
  const hosts = new Set();
  const errors = [];
  page.on('request', (r) => hosts.add(new URL(r.url()).host));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? '改名后的预设' : undefined));
  await page.route('https://api.anthropic.com/**', handleApi);
  await page.goto(BASE);
  return { ctx, page, hosts, errors };
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: false }); };
const lastBody = () => mock.requests.at(-1).body;

// ———————————— 手机（iPhone 15）————————————
const { ctx, page, hosts, errors } = await newPage({ ...devices['iPhone 15'] });

await step('首次打开：自动弹出设置，密钥框默认遮住', async () => {
  assert.equal(await page.isVisible('#sheet-settings'), true);
  assert.equal(await page.isVisible('#key-first'), true);
  assert.equal(await page.getAttribute('#api-key', 'type'), 'password');
  await shot(page, '1-first-open-settings');
});

await step('测试密钥：401 → 友好提示；200 → 可用；保存后存在 localStorage', async () => {
  await page.fill('#api-key', FAKE_KEY);
  mock.mode = 'auth';
  await page.click('#key-test');
  await page.waitForSelector('#key-status.bad');
  assert.match(await page.textContent('#key-status'), /密钥无效/);
  mock.mode = 'ok';
  await page.click('#key-test');
  await page.waitForSelector('#key-status.ok');
  const t = lastBody();
  assert.equal(t.model, 'claude-haiku-5-5');
  assert.equal(mock.requests.at(-1).headers['anthropic-dangerous-direct-browser-access'], 'true');
  await page.click('#key-save');
  assert.equal(await page.evaluate(() => localStorage.getItem('tr.apiKey')), FAKE_KEY);
  await page.click('#key-toggle');
  assert.equal(await page.getAttribute('#api-key', 'type'), 'text');
  await page.click('#key-toggle');
  await page.click('#sheet-settings [data-close]');
  assert.equal(await page.isVisible('#sheet-settings'), false);
});

await step('翻译：自动识别、目标与原文相同时自动换方向、请求格式正确、写入历史', async () => {
  assert.equal(await page.inputValue('#target'), 'en');
  await page.fill('#source', "It's raining cats and dogs.");
  assert.match(await page.textContent('#src-lang'), /英语/);
  await page.click('#translate');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('tokens'));
  assert.equal(await page.inputValue('#target'), 'zh');
  assert.match(await page.textContent('#notice'), /已把目标语言改为中文/);
  assert.equal(await page.textContent('#translation'), "【译】It's raining cats and dogs.");
  assert.equal(await page.isVisible('#explain-card'), false);
  const req = mock.requests.at(-1);
  assert.equal(req.headers['x-api-key'], FAKE_KEY);
  assert.equal(req.headers['anthropic-version'], '2026-10-21');
  assert.equal(req.headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
  assert.equal(req.body.model, 'claude-sonnet-5-5');
  assert.equal(req.body.output_config.effort, 'low');
  assert.equal(req.body.fallbacks, 'default');
  assert.match(req.body.messages[0].content, /目标语言：中文/);
  assert.match(req.body.messages[0].content, /第 4 档（自然/);
  assert.match(await page.textContent('#status'), /命中缓存/);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('tr.history')).length), 1);
  await shot(page, '2-translated');
});

await step('复制译文', async () => {
  await page.click('#copy');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "【译】It's raining cats and dogs.");
});

await step('互换方向：译文进入原文框，目标语言换成原文语言', async () => {
  await page.click('#swap');
  assert.equal(await page.inputValue('#target'), 'en');
  assert.equal(await page.inputValue('#source'), "【译】It's raining cats and dogs.");
});

await step('选项：开讲解、语境说明、档位滑块；讲解分栏显示', async () => {
  await page.click('[data-open="sheet-options"]');
  await page.selectOption('#opt-explain', 'brief');
  await page.selectOption('#opt-enVariant', 'us');
  await shot(page, '3-options');
  await page.click('#sheet-options [data-close]');
  await page.fill('#source', '行行行，你说得都对。');
  await page.fill('#context', '讽刺');
  await page.fill('#level', '7');
  assert.match(await page.textContent('#level-label'), /7 再创作/);
  await page.click('#translate');
  await page.waitForSelector('#explain-card:not([hidden])');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('tokens'));
  const content = lastBody().messages[0].content;
  assert.match(content, /<context>\n讽刺\n<\/context>/);
  assert.match(content, /美式拼写/);
  assert.match(content, /第 7 档/);
  assert.ok(lastBody().output_config.format.schema.required.includes('explanation'));
  assert.match(await page.textContent('#explanation'), /讲解/);
  await shot(page, '4-with-explanation');
});

await step('预设：套用、改动标记、保存、改名、删除', async () => {
  await page.selectOption('#preset-select', '课文学习');
  assert.equal(await page.inputValue('#level'), '3');
  assert.equal(await page.isVisible('#preset-dirty'), false);
  await page.fill('#level', '5');
  assert.equal(await page.isVisible('#preset-dirty'), true);
  await page.click('[data-open="sheet-options"]');
  await page.fill('#preset-name', '我的预设');
  await page.click('#preset-save');
  const names = await page.$$eval('#preset-list .grow', (els) => els.map((e) => e.textContent));
  assert.ok(names.some((n) => n.startsWith('我的预设')));
  const item = page.locator('#preset-list .list-item', { hasText: '我的预设' });
  await item.getByText('改名').click();
  await page.locator('#preset-list .list-item', { hasText: '改名后的预设' }).getByText('删除').click();
  const after = await page.$$eval('#preset-list .grow', (els) => els.map((e) => e.textContent));
  assert.ok(!after.some((n) => n.includes('改名后的预设')));
  await page.click('#sheet-options [data-close]');
});

await step('错误提示：余额不足、消费上限、服务器繁忙、网络错误、拒答', async () => {
  await page.fill('#source', '测试错误');
  const cases = [['billing', /余额不足/], ['spend', /月度消费上限/], ['server', /繁忙/], ['network', /网络错误/], ['refusal', /拒绝翻译/]];
  for (const [mode, re] of cases) {
    mock.mode = mode;
    await page.click('#translate');
    await page.waitForSelector('#error:not([hidden])');
    assert.match(await page.textContent('#error-title'), re, mode);
    await page.waitForSelector('#translate:not([disabled])');
    if (mode === 'billing') await shot(page, '5-error-billing');
  }
  mock.mode = 'auth';
  await page.click('#translate');
  await page.waitForFunction(() => document.querySelector('#error-title').textContent.includes('密钥无效'));
  mock.mode = 'ok';
});

await step('组织未开通兜底 beta（400）时自动去掉兜底重试', async () => {
  mock.mode = 'fallback400';
  const n = mock.requests.length;
  await page.click('#translate');
  await page.waitForFunction(() => document.querySelector('#translation').textContent === 'Retried without fallback');
  assert.equal(mock.requests.length, n + 2);
  assert.equal(mock.requests.at(-1).body.fallbacks, undefined);
  assert.equal(mock.requests.at(-1).headers['anthropic-beta'], undefined);
  mock.mode = 'ok';
  await page.evaluate(() => sessionStorage.clear());
});

await step('拒答后自动换模型：显示提示', async () => {
  mock.mode = 'fellback';
  await page.click('#translate');
  await page.waitForFunction(() => document.querySelector('#status').textContent.includes('自动换用'));
  mock.mode = 'ok';
});

await step('安全：模型输出按纯文本显示，不执行 HTML', async () => {
  mock.mode = 'xss';
  await page.click('#translate');
  await page.waitForFunction(() => document.querySelector('#translation').textContent.includes('<img'));
  assert.equal(await page.$('#translation img'), null);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  mock.mode = 'ok';
});

await step('历史：搜索、载入、删除单条、导出不含密钥、导入、全部删除', async () => {
  await page.click('[data-open="sheet-history"]');
  const count = await page.$$eval('#history-list .history-item', (els) => els.length);
  assert.ok(count >= 4, `history count ${count}`);
  await shot(page, '6-history');
  await page.fill('#history-search', 'cats');
  assert.equal(await page.$$eval('#history-list .history-item', (els) => els.length), 1);
  await page.click('#history-list .history-item >> text=载入');
  assert.equal(await page.isVisible('#sheet-history'), false);
  assert.equal(await page.inputValue('#source'), "It's raining cats and dogs.");
  await page.click('[data-open="sheet-history"]');
  await page.fill('#history-search', '');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#history-export')]);
  const exported = await readFile(await download.path(), 'utf8');
  assert.equal(exported.includes(FAKE_KEY), false);
  const total = JSON.parse(exported).history.length;
  await page.locator('#history-list .history-item').first().getByText('删除').click();
  assert.equal(await page.$$eval('#history-list .history-item', (els) => els.length), total - 1);
  await page.click('#history-clear');
  assert.equal(await page.$$eval('#history-list .history-item', (els) => els.length), 0);
  await page.setInputFiles('#history-import', { name: 'h.json', mimeType: 'application/json', buffer: Buffer.from(exported) });
  await page.waitForFunction((n) => document.querySelectorAll('#history-list .history-item').length === n, total);
  await page.click('#sheet-history [data-close]');
});

await step('验收测试：24 次请求、语境放进语境框、可复制 Markdown', async () => {
  await page.click('[data-open="sheet-settings"]');
  await page.click('#sheet-settings [data-open="sheet-accept"]');
  const n = mock.requests.length;
  await page.click('#acc-run');
  await page.waitForSelector('#acc-run:not([hidden])', { timeout: 30000 });
  assert.equal(mock.requests.length - n, 24);
  assert.equal(await page.$$eval('#acc-body tr', (els) => els.length), 24);
  const sarcasm = mock.requests.slice(n).find((r) => r.body.messages[0].content.includes('行行行'));
  assert.match(sarcasm.body.messages[0].content, /<context>\n讽刺\n<\/context>/);
  assert.match(sarcasm.body.messages[0].content, /<source>\n行行行，你说得都对。\n<\/source>/);
  await page.click('#acc-copy');
  const md = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(md, /\| 8 \| 你吃了吗？（语境：作为打招呼） \| →英 \| 7 \|/);
  await shot(page, '7-acceptance');
  await page.click('#sheet-accept [data-close]');
});

await step('刷新后设置仍在；清除密钥', async () => {
  await page.reload();
  assert.equal(await page.isVisible('#sheet-settings'), false);
  assert.equal(await page.inputValue('#level'), '5');
  await page.click('[data-open="sheet-settings"]');
  await page.click('#key-clear');
  assert.equal(await page.evaluate(() => localStorage.getItem('tr.apiKey')), null);
});

await step('只访问本站和 api.anthropic.com；无页面错误', async () => {
  const allowed = new Set([new URL(BASE).host, 'api.anthropic.com']);
  for (const h of hosts) assert.ok(allowed.has(h), `unexpected host ${h}`);
  const real = errors.filter((e) => !/Failed to load resource|net::ERR_FAILED/.test(e));
  assert.deepEqual(real, []);
});
await ctx.close();

// ———————————— 桌面宽屏：译文与讲解左右分栏 ————————————
await step('桌面宽屏：左右分栏', async () => {
  const d = await newPage({ viewport: { width: 1280, height: 860 } });
  await d.page.evaluate((k) => localStorage.setItem('tr.apiKey', k), FAKE_KEY);
  await d.page.reload();
  await d.page.selectOption('#preset-select', '文学');
  await d.page.fill('#source', '落霞与孤鹜齐飞，秋水共长天一色。');
  await d.page.click('#translate');
  await d.page.waitForSelector('#explain-card:not([hidden])');
  const a = await d.page.locator('#out-card').boundingBox();
  const b = await d.page.locator('#explain-card').boundingBox();
  assert.ok(b.x > a.x + a.width - 5, 'explanation should be to the right');
  await shot(d.page, '8-desktop');
  await d.ctx.close();
});

await browser.close();
server.close();
console.log(failures ? `${failures} step(s) failed` : 'all e2e steps passed');
process.exitCode = failures ? 1 : 0;
