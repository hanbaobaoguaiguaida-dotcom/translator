// 界面逻辑。所有模型输出都用 textContent 显示，绝不当 HTML 解析。

import { ACCEPTANCE_LEVELS, acceptanceJobs, resultsToMarkdown } from './acceptance.js';
import { ApiError, estimateCost, streamMessage, testKey } from './api.js';
import { extractFields, parseFinal } from './jsonstream.js';
import { DEFAULT_SETTINGS, EFFORTS, LANGS, MODELS, OPTION_DEFS, levelOf, modelInfo, normalizeSettings } from './options.js';
import { buildRequest, detectLocal, partnerOf } from './prompt.js';
import { createStore, newId } from './store.js';

const $ = (id) => document.getElementById(id);
const store = createStore(window.localStorage);
const MAX_CHARS = 20000;
const NO_FALLBACK_FLAG = 'tr.noFallback';
const LANG_ATTR = { zh: 'zh-CN', en: 'en', ja: 'ja' };

let state = store.loadState();
let running = null; // 当前翻译的 AbortController
let last = null; // 最近一次结果 { srcLang, target, translation }

// ———————————————————— 小工具 ————————————————————

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

function save() {
  try { store.saveState(state); } catch (e) { toast(e.message); }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = el('textarea', { class: 'offscreen' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

function sameSettings(a, b) {
  return JSON.stringify(normalizeSettings(a)) === JSON.stringify(normalizeSettings(b));
}

// ———————————————————— 弹出面板 ————————————————————

function openSheet(id) {
  document.querySelectorAll('.sheet').forEach((s) => { if (s.id !== id) s.hidden = true; });
  const s = $(id);
  s.hidden = false;
  document.body.classList.add('sheet-open');
  if (id === 'sheet-history') renderHistory();
  if (id === 'sheet-options') renderPresetList();
  if (id === 'sheet-settings') {
    $('api-key').value = store.getKey();
    $('key-first').hidden = !!store.getKey();
  }
}
function closeSheets() {
  document.querySelectorAll('.sheet').forEach((s) => { s.hidden = true; });
  document.body.classList.remove('sheet-open');
}
document.addEventListener('click', (e) => {
  const opener = e.target.closest('[data-open]');
  if (opener) { openSheet(opener.dataset.open); return; }
  if (e.target.closest('[data-close]') || e.target.classList.contains('sheet')) closeSheets();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeSheets();
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && document.activeElement === $('source')) translate();
});

// ———————————————————— 选项、预设 ————————————————————

function renderOptionsForm() {
  const form = $('options-form');
  form.textContent = '';
  const groupTitle = { en: '英语译文（目标语言为英语时生效）', ja: '日语译文（目标语言为日语时生效）', zh: '中文译文（目标语言为中文时生效）' };
  let lastGroup;
  for (const def of OPTION_DEFS) {
    if (def.group && def.group !== lastGroup) form.append(el('h3', { text: groupTitle[def.group] }));
    lastGroup = def.group;
    const id = `opt-${def.key}`;
    const select = el('select', { id });
    for (const [v, label] of def.values) select.append(el('option', { value: v, text: label }));
    select.value = state.settings[def.key];
    select.addEventListener('change', () => {
      state.settings[def.key] = select.value;
      settingsChanged();
    });
    form.append(el('div', { class: 'opt' }, el('label', { for: id, text: def.label.replace(/^.+：/, '') }), select));
  }
}

function syncControls() {
  $('level').value = state.settings.level;
  const lv = levelOf(state.settings.level);
  $('level-label').textContent = `${lv.v} ${lv.name}`;
  $('level-desc').textContent = lv.desc;
  $('target').value = state.target;
  $('extra').value = state.settings.extra;
  for (const def of OPTION_DEFS) {
    const s = $(`opt-${def.key}`);
    if (s) s.value = state.settings[def.key];
  }
  renderPresetSelect();
}

function settingsChanged() {
  save();
  syncControls();
}

function renderPresetSelect() {
  const sel = $('preset-select');
  const presets = store.listPresets();
  sel.textContent = '';
  sel.append(el('option', { value: '', text: '（无）' }));
  for (const p of presets) sel.append(el('option', { value: p.name, text: p.name }));
  const current = presets.find((p) => p.name === state.preset);
  if (!current) state.preset = '';
  sel.value = state.preset;
  $('preset-dirty').hidden = !current || sameSettings(current.settings, state.settings);
}

function renderPresetList() {
  const ul = $('preset-list');
  ul.textContent = '';
  for (const p of store.listPresets()) {
    const li = el('li', { class: 'list-item' },
      el('span', { class: 'grow', text: p.name + (p.name === state.preset ? '（当前）' : '') }),
      el('button', { type: 'button', class: 'ghost', text: '套用', onclick: () => applyPreset(p.name) }),
      el('button', { type: 'button', class: 'ghost', text: '覆盖', onclick: () => {
        if (!confirm(`用当前选项覆盖预设“${p.name}”？`)) return;
        store.savePreset(p.name, state.settings);
        state.preset = p.name;
        settingsChanged(); renderPresetList(); toast('已覆盖');
      } }),
      el('button', { type: 'button', class: 'ghost', text: '改名', onclick: () => {
        const n = prompt('新的预设名', p.name);
        if (n == null) return;
        try {
          const nn = store.renamePreset(p.name, n);
          if (state.preset === p.name) state.preset = nn;
          settingsChanged(); renderPresetList();
        } catch (e) { toast(e.message); }
      } }),
      el('button', { type: 'button', class: 'ghost danger-text', text: '删除', onclick: () => {
        if (!confirm(`删除预设“${p.name}”？`)) return;
        store.deletePreset(p.name);
        if (state.preset === p.name) state.preset = '';
        settingsChanged(); renderPresetList();
      } }),
    );
    ul.append(li);
  }
}

function applyPreset(name) {
  const p = store.listPresets().find((x) => x.name === name);
  if (!p) return;
  state.settings = { ...p.settings };
  state.preset = name;
  settingsChanged();
  renderPresetList();
  toast(`已套用“${name}”`);
}

$('preset-select').addEventListener('change', (e) => {
  if (e.target.value) applyPreset(e.target.value);
  else { state.preset = ''; settingsChanged(); }
});
$('level').addEventListener('input', (e) => { state.settings.level = Number(e.target.value); settingsChanged(); });
$('extra').addEventListener('input', (e) => { state.settings.extra = e.target.value.slice(0, 2000); save(); renderPresetSelect(); });
$('preset-save').addEventListener('click', () => {
  try {
    const n = store.savePreset($('preset-name').value, state.settings);
    state.preset = n;
    $('preset-name').value = '';
    settingsChanged(); renderPresetList(); toast(`已保存预设“${n}”`);
  } catch (e) { toast(e.message); }
});
$('options-reset').addEventListener('click', () => {
  state.settings = { ...DEFAULT_SETTINGS };
  state.preset = '';
  settingsChanged();
  toast('已恢复默认选项');
});

// ———————————————————— 语言识别与互换 ————————————————————

function updateSrcLabel(detected, fromModel) {
  const lang = detected || detectLocal($('source').value);
  $('src-lang').textContent = lang && LANGS[lang] ? `原文：${LANGS[lang]}${fromModel ? ' ✓' : ''}` : '原文：自动识别';
  $('src-lang').title = fromModel ? '由模型确认' : '本地粗判，翻译后由模型确认';
}
$('source').addEventListener('input', () => { last = null; updateSrcLabel(); });
$('target').addEventListener('change', (e) => { state.target = e.target.value; save(); });

$('swap').addEventListener('click', () => {
  const srcLang = (last && last.srcLang) || detectLocal($('source').value);
  if (!srcLang || !LANGS[srcLang]) { toast('先输入原文，才能判断互换方向'); return; }
  const oldTarget = state.target;
  if (srcLang === oldTarget) { toast('原文和目标语言相同'); return; }
  state.target = srcLang;
  $('target').value = srcLang;
  save();
  if (last && last.translation && last.target === oldTarget) {
    $('source').value = last.translation;
    $('context').value = '';
    last = { srcLang: oldTarget, target: srcLang, translation: '' };
    hideResults();
  }
  updateSrcLabel(last && last.translation === '' ? oldTarget : null);
});

// ———————————————————— 翻译 ————————————————————

function showError(info) {
  $('error').hidden = false;
  $('error-title').textContent = info.title;
  $('error-hint').textContent = info.hint || '';
  $('error-detail').textContent = info.detail || '（无）';
}
function hideError() { $('error').hidden = true; }
function hideResults() {
  $('out-card').hidden = true;
  $('explain-card').hidden = true;
  $('translation').textContent = '';
  $('explanation').textContent = '';
  $('status').textContent = '';
}
function notice(msg) {
  $('notice').textContent = msg || '';
  $('notice').hidden = !msg;
}

// 核心翻译调用：组织未开通拒答兜底 beta 时（400），自动去掉兜底重试一次。
async function translateCore({ settings, target, source, context, signal, onText }) {
  const noFallback = sessionStorage.getItem(NO_FALLBACK_FLAG) === '1';
  const attempt = (useFallback) => {
    const { body, beta } = buildRequest({ model: state.model, effort: state.effort, settings, target, source, context, useFallback });
    return streamMessage({ key: store.getKey(), body, beta, signal, onText }).then((r) => ({ ...r, beta }));
  };
  try {
    return await attempt(!noFallback);
  } catch (e) {
    const usedFallback = !noFallback && modelInfo(state.model).fallback;
    if (usedFallback && e instanceof ApiError && e.info.status === 400) {
      sessionStorage.setItem(NO_FALLBACK_FLAG, '1');
      onText && onText('');
      return attempt(false);
    }
    throw e;
  }
}

function describeResult(r, price) {
  const u = r.usage || {};
  const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  const cost = estimateCost(u, price);
  const parts = [r.model || state.model, `输入 ${inTok} / 输出 ${u.output_tokens || 0} tokens`, `约 $${cost.toFixed(4)}`];
  if (u.cache_read_input_tokens) parts.push('命中缓存');
  if (r.fellBack) parts.push('（原模型拒答，已自动换用上面这个模型）');
  return parts.join(' · ');
}

async function translate() {
  if (running) return;
  const source = $('source').value;
  if (!source.trim()) { toast('请输入要翻译的文字'); return; }
  if (source.length > MAX_CHARS) { showError({ title: '原文太长', hint: `一次最多 ${MAX_CHARS} 个字符，请分段翻译。`, detail: `当前 ${source.length} 个字符` }); return; }
  if (!store.getKey()) { openSheet('sheet-settings'); return; }

  hideError();
  notice('');
  const local = detectLocal(source);
  if (local && local === state.target) {
    state.target = partnerOf(local);
    $('target').value = state.target;
    save();
    notice(`原文看起来是${LANGS[local]}，已把目标语言改为${LANGS[state.target]}。`);
  }

  const settings = normalizeSettings(state.settings);
  const target = state.target;
  const context = $('context').value;
  const ctrl = new AbortController();
  running = ctrl;
  $('translate').disabled = true;
  $('translate').textContent = '翻译中…';
  $('stop').hidden = false;
  hideResults();
  $('out-card').hidden = false;
  $('translation').setAttribute('lang', target === 'zh' && settings.zhVariant === 'tw' ? 'zh-TW' : LANG_ATTR[target]);
  $('status').textContent = '思考中…';
  const wantExplain = settings.explain !== 'off';

  const render = (text) => {
    const { fields } = extractFields(text);
    $('translation').textContent = fields.translation || '';
    if (wantExplain && fields.explanation) {
      $('explain-card').hidden = false;
      $('explanation').textContent = fields.explanation;
    }
    if (text) $('status').textContent = '输出中…';
  };

  try {
    const r = await translateCore({ settings, target, source, context, signal: ctrl.signal, onText: render });
    const { fields } = parseFinal(r.text);
    const translation = typeof fields.translation === 'string' ? fields.translation : '';
    const explanation = typeof fields.explanation === 'string' ? fields.explanation : '';
    $('translation').textContent = translation;
    $('explain-card').hidden = !(wantExplain && explanation);
    $('explanation').textContent = explanation;
    $('status').textContent = describeResult(r, modelInfo(state.model).price);

    if (r.stopReason === 'refusal') {
      showError({ title: '模型拒绝翻译这段内容', hint: '这是安全分类器的判断，可能是误判。可以换个模型或改写原文后重试。', detail: JSON.stringify(r.stopDetails || {}) });
      return;
    }
    if (r.stopReason === 'max_tokens') notice('输出达到长度上限，被截断了。请把原文分段翻译。');
    else if (!r.stopReason) notice('连接中途断开，译文可能不完整，建议重试。');
    if (!translation) { showError({ title: '没有拿到译文', hint: '模型返回的内容无法解析，请重试。', detail: r.text.slice(0, 2000) }); return; }

    const srcLang = LANGS[fields.detected_source] ? fields.detected_source : local;
    updateSrcLabel(srcLang, true);
    last = { srcLang, target, translation };
    try {
      const trimmed = store.addHistory({
        id: newId(), ts: Date.now(), src: source, ctx: context, srcLang: srcLang || '', target,
        translation, explanation, model: r.model || state.model, level: settings.level, preset: state.preset,
      });
      if (trimmed) toast('历史已满 500 条，最旧的一条已删除');
    } catch (e) { toast(e.message); }
  } catch (e) {
    const info = e instanceof ApiError ? e.info : { kind: 'unknown', title: '出现未知错误', hint: '', detail: String(e && e.stack || e) };
    if (info.kind === 'aborted') {
      $('status').textContent = '已停止';
    } else {
      showError(info);
      if (!$('translation').textContent) hideResults();
    }
  } finally {
    running = null;
    $('translate').disabled = false;
    $('translate').textContent = '翻译';
    $('stop').hidden = true;
  }
}

$('translate').addEventListener('click', translate);
$('stop').addEventListener('click', () => running && running.abort());
$('clear').addEventListener('click', () => {
  $('source').value = '';
  $('context').value = '';
  last = null;
  hideResults(); hideError(); notice(''); updateSrcLabel();
  $('source').focus();
});
$('copy').addEventListener('click', async () => {
  const t = $('translation').textContent;
  if (!t) return;
  await copyText(t);
  toast('已复制译文');
});

// ———————————————————— 设置：密钥、模型、思考深度 ————————————————————

function keyStatus(msg, ok) {
  const s = $('key-status');
  s.textContent = msg;
  s.className = `small ${ok === true ? 'ok' : ok === false ? 'bad' : ''}`;
}

$('key-toggle').addEventListener('click', () => {
  const input = $('api-key');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  $('key-toggle').textContent = show ? '隐藏' : '显示';
  $('key-toggle').setAttribute('aria-pressed', String(show));
});
$('key-save').addEventListener('click', () => {
  const v = $('api-key').value.trim();
  if (!v) { keyStatus('请先粘贴密钥', false); return; }
  if (!v.startsWith('sk-ant-')) keyStatus('已保存。提醒：这看起来不像 Anthropic 密钥（通常以 sk-ant- 开头）。', null);
  else keyStatus('已保存到本机浏览器', true);
  store.setKey(v);
  $('key-first').hidden = true;
});
$('key-clear').addEventListener('click', () => {
  if (!confirm('从这台设备上清除密钥？')) return;
  store.clearKey();
  $('api-key').value = '';
  keyStatus('已清除', true);
  $('key-first').hidden = false;
});
$('key-test').addEventListener('click', async () => {
  const v = $('api-key').value.trim() || store.getKey();
  if (!v) { keyStatus('请先粘贴密钥', false); return; }
  keyStatus('测试中…');
  $('key-test').disabled = true;
  try {
    await testKey(v);
    keyStatus('密钥可用：认证、余额和模型访问都正常。' + (v !== store.getKey() ? '（还没保存，记得点“保存”）' : ''), true);
  } catch (e) {
    const info = e instanceof ApiError ? e.info : { title: String(e), hint: '', detail: '' };
    keyStatus(`${info.title}。${info.hint}${info.detail ? `（${info.detail}）` : ''}`, false);
  } finally {
    $('key-test').disabled = false;
  }
});

function renderModelControls() {
  const m = $('model');
  m.textContent = '';
  for (const x of MODELS) m.append(el('option', { value: x.id, text: x.label }));
  m.value = state.model;
  const ef = $('effort');
  ef.textContent = '';
  for (const x of EFFORTS) ef.append(el('option', { value: x.v, text: x.label }));
  ef.value = state.effort;
}
$('model').addEventListener('change', (e) => { state.model = e.target.value; save(); });
$('effort').addEventListener('change', (e) => { state.effort = e.target.value; save(); });

// ———————————————————— 历史 ————————————————————

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderHistory() {
  const q = $('history-search').value.trim().toLowerCase();
  const all = store.listHistory();
  const list = q ? all.filter((h) => (h.src + '\n' + h.translation + '\n' + (h.ctx || '')).toLowerCase().includes(q)) : all;
  $('history-count').textContent = q ? `找到 ${list.length} 条（共 ${all.length} 条）` : `共 ${all.length} 条（最多保留 500 条）`;
  const ul = $('history-list');
  ul.textContent = '';
  for (const h of list.slice(0, 200)) {
    const dir = `${LANGS[h.srcLang] || '?'} → ${LANGS[h.target] || '?'}${h.level ? ` · 第 ${h.level} 档` : ''}`;
    ul.append(el('li', { class: 'history-item' },
      el('div', { class: 'muted small', text: `${fmtTime(h.ts)} · ${dir}${h.preset ? ` · ${h.preset}` : ''}` }),
      el('div', { class: 'h-src', text: h.src }),
      el('div', { class: 'h-out', text: h.translation }),
      el('div', { class: 'row' },
        el('button', { type: 'button', class: 'ghost', text: '载入', onclick: () => loadHistory(h) }),
        el('button', { type: 'button', class: 'ghost', text: '复制译文', onclick: async () => { await copyText(h.translation); toast('已复制'); } }),
        el('button', { type: 'button', class: 'ghost danger-text', text: '删除', onclick: () => { store.removeHistory(h.id); renderHistory(); } }),
      ),
    ));
  }
  if (list.length > 200) ul.append(el('li', { class: 'muted small', text: '只显示前 200 条，用搜索查找更早的记录。' }));
}

function loadHistory(h) {
  $('source').value = h.src;
  $('context').value = h.ctx || '';
  if (LANGS[h.target]) { state.target = h.target; $('target').value = h.target; save(); }
  hideError(); notice('');
  $('out-card').hidden = false;
  $('translation').textContent = h.translation;
  $('translation').setAttribute('lang', LANG_ATTR[h.target] || '');
  $('explain-card').hidden = !h.explanation;
  $('explanation').textContent = h.explanation || '';
  $('status').textContent = `历史记录 · ${fmtTime(h.ts)} · ${h.model}`;
  last = { srcLang: h.srcLang, target: h.target, translation: h.translation };
  updateSrcLabel(h.srcLang, true);
  closeSheets();
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = el('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('history-search').addEventListener('input', renderHistory);
$('history-export').addEventListener('click', () => {
  const d = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  download(`translator-history-${d}.json`, store.exportHistory(), 'application/json');
});
$('history-import-btn').addEventListener('click', () => $('history-import').click());
$('history-import').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const r = store.importHistory(await file.text());
    toast(`导入 ${r.added} 条，跳过 ${r.skipped} 条${r.dropped ? `，超出上限删除 ${r.dropped} 条` : ''}`);
    renderHistory();
  } catch (err) { toast(err.message); }
});
$('history-clear').addEventListener('click', () => {
  if (!confirm('删除全部历史记录？此操作无法撤销（可以先导出备份）。')) return;
  store.clearHistory();
  renderHistory();
});

// ———————————————————— 验收测试 ————————————————————

let accCtrl = null;
let accResults = [];
let accMeta = null;

function accRow(job, r) {
  const src = job.ctx ? `${job.src}\n（语境：${job.ctx}）→${LANGS[job.target]}` : `${job.src}\n→${LANGS[job.target]}`;
  return el('tr', {},
    el('td', { text: String(job.no) }),
    el('td', { class: 'pre', text: src }),
    el('td', { text: String(job.level) }),
    el('td', { class: r && r.error ? 'pre bad' : 'pre', text: r ? (r.error ? `❌ ${r.error}` : r.translation) : '…' }),
    el('td', { class: 'pre small', text: r && r.explanation ? r.explanation : '' }),
  );
}

$('acc-run').addEventListener('click', async () => {
  if (!store.getKey()) { toast('请先在设置里保存密钥'); return; }
  if (accCtrl) return;
  const jobs = acceptanceJobs();
  accCtrl = new AbortController();
  accResults = [];
  accMeta = { model: state.model, effort: state.effort, time: fmtTime(Date.now()) };
  $('acc-run').hidden = true;
  $('acc-stop').hidden = false;
  $('acc-copy').disabled = true;
  $('acc-download').disabled = true;
  const tbody = $('acc-body');
  tbody.textContent = '';
  let cost = 0;
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    if (accCtrl.signal.aborted) break;
    $('acc-status').textContent = `进行中：${i + 1} / ${jobs.length}（档位 ${ACCEPTANCE_LEVELS.join('、')}）`;
    const row = accRow(job, null);
    tbody.append(row);
    const settings = { ...DEFAULT_SETTINGS, level: job.level, explain: 'brief' };
    let result;
    try {
      const r = await translateCore({ settings, target: job.target, source: job.src, context: job.ctx || '', signal: accCtrl.signal });
      const { fields } = parseFinal(r.text);
      cost += estimateCost(r.usage, modelInfo(state.model).price);
      result = r.stopReason === 'refusal'
        ? { error: '模型拒绝' }
        : { translation: fields.translation || '', explanation: fields.explanation || '' };
    } catch (e) {
      const info = e instanceof ApiError ? e.info : { title: String(e), kind: 'unknown' };
      if (info.kind === 'aborted') { row.remove(); break; }
      result = { error: info.title };
      if (['auth', 'billing', 'spend_cap', 'offline'].includes(info.kind)) {
        row.replaceWith(accRow(job, result));
        accResults.push({ ...job, ...result });
        break;
      }
    }
    row.replaceWith(accRow(job, result));
    accResults.push({ ...job, ...result });
  }
  $('acc-status').textContent = `完成 ${accResults.length} / ${jobs.length}，估算花费约 $${cost.toFixed(3)}`;
  accCtrl = null;
  $('acc-run').hidden = false;
  $('acc-stop').hidden = true;
  $('acc-copy').disabled = accResults.length === 0;
  $('acc-download').disabled = accResults.length === 0;
});
$('acc-stop').addEventListener('click', () => accCtrl && accCtrl.abort());
$('acc-copy').addEventListener('click', async () => {
  await copyText(resultsToMarkdown(accResults, accMeta));
  toast('已复制，可以直接粘贴给 Claude');
});
$('acc-download').addEventListener('click', () => {
  download('acceptance-results.md', resultsToMarkdown(accResults, accMeta), 'text/markdown');
});

// ———————————————————— 启动 ————————————————————

renderOptionsForm();
renderModelControls();
syncControls();
updateSrcLabel();
if (!store.getKey()) openSheet('sheet-settings');
