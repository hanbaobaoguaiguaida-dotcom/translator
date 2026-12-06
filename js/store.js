// localStorage 读写：密钥、当前设置、预设、历史。传入 storage 对象，便于在 Node 里用假存储测试。

import { BUILTIN_PRESETS, DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, LANGS, MODELS, normalizeSettings } from './options.js';

const K = {
  key: 'tr.apiKey',
  state: 'tr.state',
  presets: 'tr.presets',
  history: 'tr.history',
};
export const HISTORY_LIMIT = 500;

function readJSON(storage, k, fallback) {
  try {
    const v = storage.getItem(k);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}

function writeJSON(storage, k, v) {
  try {
    storage.setItem(k, JSON.stringify(v));
  } catch (e) {
    const err = new Error('浏览器本地存储已满，请导出并清理一些历史记录。');
    err.cause = e;
    throw err;
  }
}

export function createStore(storage) {
  return {
    // —— 密钥 ——
    getKey() { return storage.getItem(K.key) || ''; },
    setKey(v) { storage.setItem(K.key, v.trim()); },
    clearKey() { storage.removeItem(K.key); },

    // —— 当前状态（设置、目标语言、模型、思考深度、当前预设名）——
    loadState() {
      const raw = readJSON(storage, K.state, {}) || {};
      return {
        settings: normalizeSettings(raw.settings),
        target: Object.hasOwn(LANGS, raw.target) ? raw.target : 'en',
        model: MODELS.some((m) => m.id === raw.model) ? raw.model : DEFAULT_MODEL,
        effort: EFFORTS.some((e) => e.v === raw.effort) ? raw.effort : DEFAULT_EFFORT,
        preset: typeof raw.preset === 'string' ? raw.preset : '',
      };
    },
    saveState(state) {
      writeJSON(storage, K.state, {
        settings: state.settings, target: state.target, model: state.model, effort: state.effort, preset: state.preset,
      });
    },

    // —— 预设：第一次使用时写入三套内置预设，之后可以随意改名、覆盖、删除 ——
    listPresets() {
      let list = readJSON(storage, K.presets, null);
      if (!Array.isArray(list)) {
        list = BUILTIN_PRESETS.map((p) => ({ name: p.name, settings: { ...p.settings } }));
        writeJSON(storage, K.presets, list);
      }
      return list
        .filter((p) => p && typeof p.name === 'string' && p.name.trim())
        .map((p) => ({ name: p.name.trim().slice(0, 40), settings: normalizeSettings(p.settings) }));
    },
    savePreset(name, settings) {
      const n = name.trim().slice(0, 40);
      if (!n) throw new Error('预设名不能为空');
      const list = this.listPresets().filter((p) => p.name !== n);
      list.push({ name: n, settings: normalizeSettings(settings) });
      writeJSON(storage, K.presets, list);
      return n;
    },
    renamePreset(oldName, newName) {
      const n = newName.trim().slice(0, 40);
      if (!n) throw new Error('预设名不能为空');
      const list = this.listPresets();
      if (n !== oldName && list.some((p) => p.name === n)) throw new Error('已有同名预设');
      const p = list.find((x) => x.name === oldName);
      if (!p) throw new Error('找不到这个预设');
      p.name = n;
      writeJSON(storage, K.presets, list);
      return n;
    },
    deletePreset(name) {
      writeJSON(storage, K.presets, this.listPresets().filter((p) => p.name !== name));
    },

    // —— 历史 ——
    listHistory() {
      const list = readJSON(storage, K.history, []);
      return Array.isArray(list) ? list.filter(validEntry) : [];
    },
    addHistory(entry) {
      const list = this.listHistory();
      list.unshift(entry);
      const trimmed = list.length > HISTORY_LIMIT;
      writeJSON(storage, K.history, list.slice(0, HISTORY_LIMIT));
      return trimmed;
    },
    removeHistory(id) {
      writeJSON(storage, K.history, this.listHistory().filter((h) => h.id !== id));
    },
    clearHistory() { writeJSON(storage, K.history, []); },
    exportHistory() {
      return JSON.stringify({ app: 'translator', version: 1, exportedAt: new Date().toISOString(), history: this.listHistory() }, null, 2);
    },
    // 导入：接受本应用导出的文件或纯数组；按 id 去重合并，新的在前。
    importHistory(text) {
      let data;
      try { data = JSON.parse(text); } catch { throw new Error('文件不是有效的 JSON'); }
      const incoming = Array.isArray(data) ? data : data && Array.isArray(data.history) ? data.history : null;
      if (!incoming) throw new Error('文件里没有找到历史记录');
      const list = this.listHistory();
      const ids = new Set(list.map((h) => h.id));
      let added = 0;
      let skipped = 0;
      for (const raw of incoming) {
        const h = cleanEntry(raw);
        if (!h || ids.has(h.id)) { skipped++; continue; }
        ids.add(h.id);
        list.push(h);
        added++;
      }
      list.sort((a, b) => b.ts - a.ts);
      writeJSON(storage, K.history, list.slice(0, HISTORY_LIMIT));
      return { added, skipped, dropped: Math.max(0, list.length - HISTORY_LIMIT) };
    },
  };
}

function validEntry(h) {
  return h && typeof h.id === 'string' && typeof h.src === 'string' && typeof h.translation === 'string';
}

const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function cleanEntry(raw) {
  if (!validEntry(raw)) return null;
  return {
    id: str(raw.id, 64),
    ts: Number.isFinite(raw.ts) ? raw.ts : Date.now(),
    src: str(raw.src, 50000),
    ctx: str(raw.ctx, 2000),
    srcLang: str(raw.srcLang, 8),
    target: Object.hasOwn(LANGS, raw.target) ? raw.target : '',
    translation: str(raw.translation, 100000),
    explanation: str(raw.explanation, 100000),
    model: str(raw.model, 64),
    level: Number.isInteger(raw.level) ? raw.level : 0,
    preset: str(raw.preset, 40),
  };
}

export function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
