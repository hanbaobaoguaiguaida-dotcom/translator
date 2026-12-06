// 单元测试：node tests/unit.mjs
import assert from 'node:assert/strict';
import { ACCEPTANCE_CASES, acceptanceJobs, resultsToMarkdown } from '../js/acceptance.js';
import { ApiError, SSEParser, applyEvent, buildHeaders, classifyError, estimateCost, streamMessage, testKey } from '../js/api.js';
import { extractFields, parseFinal } from '../js/jsonstream.js';
import { BUILTIN_PRESETS, DEFAULT_SETTINGS, normalizeSettings } from '../js/options.js';
import { SYSTEM_PROMPT, buildRequest, buildSchema, buildSettingsBlock, buildUserMessage, detectLocal, partnerOf } from '../js/prompt.js';
import { HISTORY_LIMIT, createStore } from '../js/store.js';

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

function fakeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _m: m,
  };
}

// —— 半截 JSON 提取 ——
test('extractFields: 流式过程中逐步取出译文', () => {
  const full = '{"detected_source":"en","translation":"下\\"大\\"雨了\\n第二行 \\u4e2d","explanation":"• 习语"}';
  for (let i = 0; i <= full.length; i++) {
    const { fields } = extractFields(full.slice(0, i));
    if (fields.translation !== undefined) assert.ok('下"大"雨了\n第二行 中'.startsWith(fields.translation), `prefix at ${i}: ${JSON.stringify(fields.translation)}`);
  }
  const done = extractFields(full);
  assert.equal(done.complete, true);
  assert.equal(done.fields.translation, '下"大"雨了\n第二行 中');
  assert.equal(done.fields.explanation, '• 习语');
});
test('extractFields: 截断的转义和代理对不产生乱码', () => {
  assert.equal(extractFields('{"translation":"abc\\').fields.translation, 'abc');
  assert.equal(extractFields('{"translation":"abc\\u4e').fields.translation, 'abc');
  assert.equal(extractFields('{"translation":"x\\ud83d').fields.translation, 'x');
  assert.equal(extractFields('{"translation":"x\\ud83d\\ude00"}').fields.translation, 'x😀');
  assert.deepEqual(extractFields('').fields, {});
  assert.deepEqual(extractFields('  {').fields, {});
});
test('parseFinal: 完整 JSON 和截断 JSON', () => {
  assert.equal(parseFinal('{"translation":"好"}').fields.translation, '好');
  assert.equal(parseFinal('{"translation":"好的，没').fields.translation, '好的，没');
});

// —— SSE ——
test('SSEParser: 分块、CRLF、注释行', () => {
  const p = new SSEParser();
  const raw = 'event: ping\r\ndata: {"type":"ping"}\r\n\r\n: comment\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n';
  const out = [];
  for (const ch of raw) out.push(...p.push(ch));
  assert.equal(out.length, 2);
  assert.equal(out[1].event, 'content_block_delta');
  assert.equal(JSON.parse(out[1].data).delta.text, 'hi');
});
test('applyEvent: 用量、停止原因、兜底块、流内错误', () => {
  const st = { text: '', usage: {}, blockTypes: {}, fellBack: false };
  applyEvent(st, { data: JSON.stringify({ type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 10, cache_read_input_tokens: 2000, output_tokens: 1 } } }) });
  applyEvent(st, { data: JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'fallback' } }) });
  applyEvent(st, { data: JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'x' } }) });
  applyEvent(st, { data: JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: '{"a"' } }) });
  applyEvent(st, { data: JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } }) });
  assert.equal(st.text, '{"a"');
  assert.equal(st.fellBack, true);
  assert.equal(st.stopReason, 'end_turn');
  assert.equal(st.usage.output_tokens, 42);
  assert.equal(st.usage.cache_read_input_tokens, 2000);
  assert.throws(() => applyEvent(st, { data: JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }) }),
    (e) => e instanceof ApiError && e.info.kind === 'overloaded');
});

// —— 错误分类 ——
test('classifyError: 各类错误', () => {
  assert.equal(classifyError({ status: 401, type: 'authentication_error' }).kind, 'auth');
  assert.equal(classifyError({ status: 402, type: 'billing_error' }).kind, 'billing');
  assert.equal(classifyError({ status: 429, type: 'rate_limit_error', code: 'enforced_spend_limit_reached' }).kind, 'spend_cap');
  assert.equal(classifyError({ status: 429, type: 'rate_limit_error' }).kind, 'rate');
  assert.equal(classifyError({ status: 403 }).kind, 'permission');
  assert.equal(classifyError({ status: 404 }).kind, 'model');
  assert.equal(classifyError({ status: 529 }).kind, 'overloaded');
  assert.equal(classifyError({ status: 500 }).kind, 'server');
  assert.equal(classifyError({ status: 400, type: 'invalid_request_error' }).kind, 'bad_request');
  assert.equal(classifyError({ network: true }).kind, 'network');
  assert.equal(classifyError({ network: true, offline: true }).kind, 'offline');
  assert.equal(classifyError({ aborted: true }).kind, 'aborted');
});

// —— 请求头与请求体 ——
test('buildHeaders: 必需头', () => {
  const h = buildHeaders('k', 'b');
  assert.equal(h['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(h['anthropic-version'], '2026-10-21');
  assert.equal(h['x-api-key'], 'k');
  assert.equal(h['anthropic-beta'], 'b');
  assert.equal(buildHeaders('k', null)['anthropic-beta'], undefined);
});
test('buildRequest: 结构、缓存、兜底、无采样参数', () => {
  const s = { ...DEFAULT_SETTINGS, explain: 'brief' };
  const { body, beta } = buildRequest({ model: 'claude-sonnet-5-5', effort: 'low', settings: s, target: 'en', source: '你好', context: '' });
  assert.equal(body.stream, true);
  assert.equal(body.output_config.effort, 'low');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual(body.output_config.format.schema.required, ['detected_source', 'translation', 'explanation']);
  assert.equal(body.system[0].cache_control.type, 'ephemeral');
  assert.equal(body.system[0].text, SYSTEM_PROMPT);
  assert.equal(body.fallbacks, 'default');
  assert.equal(beta, 'server-side-fallback-2026-07-01');
  for (const k of ['temperature', 'top_p', 'top_k', 'thinking']) assert.equal(k in body, false, k);
  const h = buildRequest({ model: 'claude-haiku-5-5', effort: 'low', settings: DEFAULT_SETTINGS, target: 'en', source: 'x' });
  assert.equal(h.body.fallbacks, undefined);
  assert.equal(h.beta, null);
  const nf = buildRequest({ model: 'claude-opus-5-5', effort: 'low', settings: DEFAULT_SETTINGS, target: 'en', source: 'x', useFallback: false });
  assert.equal(nf.body.fallbacks, undefined);
  assert.deepEqual(buildSchema('off').required, ['detected_source', 'translation']);
});
test('设置单：只写目标语言相关的选项', () => {
  const s = { ...DEFAULT_SETTINGS, zhVariant: 'tw', extra: '人名不译' };
  const zh = buildSettingsBlock(s, 'zh');
  assert.match(zh, /台湾用语，繁体字/);
  assert.match(zh, /附加要求：人名不译/);
  assert.doesNotMatch(zh, /日语|英式/);
  const en = buildSettingsBlock(s, 'en');
  assert.match(en, /英式拼写/);
  assert.doesNotMatch(en, /台湾|日语文体/);
  const ja = buildSettingsBlock({ ...s, jaPronoun: 'boku' }, 'ja');
  assert.match(ja, /僕/);
  const msg = buildUserMessage(s, 'en', '行行行', '讽刺');
  assert.match(msg, /<context>\n讽刺\n<\/context>/);
  assert.match(msg, /<source>\n行行行\n<\/source>/);
  assert.doesNotMatch(buildUserMessage(s, 'en', 'x', '  '), /<context>/);
});
test('系统提示词：包含 7 档定义且不含验收原句（避免“背答案”）', () => {
  assert.match(SYSTEM_PROMPT, /7 再创作：只保留核心意思和读者感受，形式完全重写/);
  assert.match(SYSTEM_PROMPT, /任何一档都不得增加或删减事实信息/);
  for (const c of ACCEPTANCE_CASES) assert.equal(SYSTEM_PROMPT.includes(c.src), false, c.src);
  assert.equal(SYSTEM_PROMPT.includes('cats and dogs'), false);
});

// —— 语言识别 ——
test('detectLocal / partnerOf', () => {
  assert.equal(detectLocal("It's raining cats and dogs."), 'en');
  assert.equal(detectLocal('这事儿我得琢磨琢磨。'), 'zh');
  assert.equal(detectLocal('落霞与孤鹜齐飞，秋水共长天一色。'), 'zh');
  assert.equal(detectLocal('お疲れ様です。'), 'ja');
  assert.equal(detectLocal('それな。'), 'ja');
  assert.equal(detectLocal('我用 iPhone 15 Pro'), 'zh');
  assert.equal(detectLocal('123'), null);
  assert.equal(partnerOf('zh'), 'en');
  assert.equal(partnerOf('en'), 'zh');
  assert.equal(partnerOf('ja'), 'zh');
});

// —— 设置规整 ——
test('normalizeSettings: 丢弃非法值', () => {
  const s = normalizeSettings({ level: 9, register: 'hacker', enVariant: 'us', bogus: 1, extra: 5 });
  assert.equal(s.level, DEFAULT_SETTINGS.level);
  assert.equal(s.register, DEFAULT_SETTINGS.register);
  assert.equal(s.enVariant, 'us');
  assert.equal('bogus' in s, false);
  assert.equal(s.extra, '');
  for (const p of BUILTIN_PRESETS) assert.deepEqual(normalizeSettings(p.settings), p.settings);
});

// —— 存储 ——
test('store: 密钥、状态、预设', () => {
  const st = createStore(fakeStorage());
  assert.equal(st.getKey(), '');
  st.setKey('  sk-ant-x  ');
  assert.equal(st.getKey(), 'sk-ant-x');
  st.clearKey();
  assert.equal(st.getKey(), '');
  const s0 = st.loadState();
  assert.equal(s0.model, 'claude-sonnet-5-5');
  assert.equal(s0.effort, 'low');
  assert.deepEqual(st.listPresets().map((p) => p.name), ['微信聊天', '课文学习', '文学']);
  st.savePreset('邮件', { ...DEFAULT_SETTINGS, level: 3 });
  st.renamePreset('邮件', '给教授');
  assert.throws(() => st.renamePreset('给教授', '文学'));
  st.deletePreset('微信聊天');
  assert.deepEqual(st.listPresets().map((p) => p.name), ['课文学习', '文学', '给教授']);
  st.saveState({ ...s0, model: 'claude-opus-5-5', effort: 'high', target: 'ja' });
  const s1 = st.loadState();
  assert.equal(s1.model, 'claude-opus-5-5');
  assert.equal(s1.target, 'ja');
});
test('store: 历史上限、删除、导出导入（不含密钥）', () => {
  const mem = fakeStorage();
  const st = createStore(mem);
  st.setKey('sk-ant-secret');
  for (let i = 0; i < HISTORY_LIMIT + 3; i++) st.addHistory({ id: `id${i}`, ts: i, src: `s${i}`, translation: `t${i}` });
  assert.equal(st.listHistory().length, HISTORY_LIMIT);
  st.removeHistory(`id${HISTORY_LIMIT + 2}`);
  assert.equal(st.listHistory().length, HISTORY_LIMIT - 1);
  const dump = st.exportHistory();
  assert.equal(dump.includes('sk-ant-secret'), false);
  const other = createStore(fakeStorage());
  other.addHistory({ id: 'id5', ts: 5, src: 's5', translation: 't5' });
  const r = other.importHistory(dump);
  assert.equal(r.skipped, 1);
  assert.equal(other.listHistory()[0].id, `id${HISTORY_LIMIT + 1}`);
  assert.throws(() => other.importHistory('not json'));
  assert.throws(() => other.importHistory('{"x":1}'));
  const r2 = other.importHistory(JSON.stringify([{ id: 'z', ts: 1e15, src: 'a', translation: 'b', evil: '<script>' }, { bad: true }]));
  assert.equal(r2.added, 1);
  assert.equal('evil' in other.listHistory()[0], false);
  st.clearHistory();
  assert.equal(st.listHistory().length, 0);
});

// —— 流式请求（模拟 fetch）——
function sseResponse(events, { split = 7 } = {}) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return {
    ok: true,
    status: 200,
    body: { getReader: () => ({ read: async () => (i >= bytes.length ? { done: true } : { done: false, value: bytes.slice(i, (i += split)) }) }) },
  };
}
test('streamMessage: 拼接文本、多字节字符跨块', async () => {
  const json = '{"detected_source":"ja","translation":"辛苦了。","explanation":"• 寒暄"}';
  const events = [
    { type: 'message_start', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 5 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    ...json.match(/.{1,5}/g).map((t) => ({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } })),
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
    { type: 'message_stop' },
  ];
  let seen = 0;
  let sent;
  const r = await streamMessage({
    key: 'k', body: { model: 'claude-sonnet-5-5' }, beta: null, onText: () => seen++,
    fetchImpl: async (url, init) => { sent = init; return sseResponse(events); },
  });
  assert.equal(r.text, json);
  assert.equal(r.stopReason, 'end_turn');
  assert.ok(seen > 3);
  assert.equal(sent.headers['anthropic-dangerous-direct-browser-access'], 'true');
});
test('streamMessage / testKey: HTTP 错误和网络错误', async () => {
  const errRes = (status, error) => ({ ok: false, status, json: async () => ({ type: 'error', error }) });
  await assert.rejects(streamMessage({ key: 'k', body: {}, fetchImpl: async () => errRes(401, { type: 'authentication_error', message: 'invalid x-api-key' }) }),
    (e) => e.info.kind === 'auth' && e.info.detail.includes('invalid x-api-key'));
  await assert.rejects(testKey('k', async () => errRes(402, { type: 'billing_error', message: 'low' })), (e) => e.info.kind === 'billing');
  await assert.rejects(testKey('k', async () => { throw new TypeError('Failed to fetch'); }), (e) => e.info.kind === 'network');
  const ok = await testKey('k', async () => ({ ok: true, status: 200, json: async () => ({ content: [] }) }));
  assert.deepEqual(ok, { content: [] });
});

// —— 费用与验收 ——
test('estimateCost', () => {
  const c = estimateCost({ input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6, cache_creation_input_tokens: 0 }, { in: 2, out: 10, cacheRead: 0.1 });
  assert.ok(Math.abs(c - 12.1) < 1e-9);
});
test('验收：24 个任务，Markdown 转义竖线和换行', () => {
  const jobs = acceptanceJobs();
  assert.equal(jobs.length, 24);
  assert.deepEqual([...new Set(jobs.map((j) => j.level))], [1, 4, 7]);
  assert.equal(jobs.find((j) => j.src.startsWith('行行行')).ctx, '讽刺');
  const md = resultsToMarkdown([{ no: 1, src: 'a|b', target: 'zh', level: 1, translation: 'x\ny', explanation: '' }], { model: 'm', effort: 'low', time: 't' });
  assert.match(md, /a\\\|b/);
  assert.match(md, /x<br>y/);
});

for (const [name, fn] of tests) {
  try {
    await fn();
    passed++;
  } catch (e) {
    console.error(`✗ ${name}\n`, e);
    process.exitCode = 1;
  }
}
console.log(`${passed}/${tests.length} passed`);
