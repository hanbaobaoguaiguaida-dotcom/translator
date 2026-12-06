// 所有可调选项的定义、默认值和内置预设。这里只放数据，不碰 DOM，方便在 Node 里测试。

export const LANGS = {
  zh: '中文',
  en: '英语',
  ja: '日语',
};

export const MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5（默认，质量与速度均衡）', price: { in: 2, out: 10, cacheRead: 0.1 }, fallback: true },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5（最快最便宜）', price: { in: 0.1, out: 0.5, cacheRead: 0.01 }, fallback: false },
  { id: 'claude-opus-5-5', label: 'Opus 5.5（最强，较慢较贵）', price: { in: 4, out: 20, cacheRead: 0.2 }, fallback: true },
];
export const DEFAULT_MODEL = 'claude-sonnet-5-5';

export const EFFORTS = [
  { v: 'low', label: '低（快）' },
  { v: 'medium', label: '中' },
  { v: 'high', label: '高（慢，适合难句）' },
];
export const DEFAULT_EFFORT = 'low';

export const LEVELS = [
  { v: 1, name: '逐词直译', desc: '尽量一词对一词，保留原语序，允许不通顺' },
  { v: 2, name: '结构直译', desc: '保留原句结构，但符合目标语语法' },
  { v: 3, name: '忠实', desc: '基本按原文顺序，用词通顺' },
  { v: 4, name: '自然', desc: '母语者的说法，句内可自由调整' },
  { v: 5, name: '地道意译', desc: '习语和文化梗换成对应说法，可跨句重组' },
  { v: 6, name: '润色', desc: '在 5 的基础上按语体提升文采' },
  { v: 7, name: '再创作', desc: '只保留核心意思和读者感受，形式完全重写' },
];

// 每个选项：key、标签、可选值（v 是存储值，label 是显示文字）。
// group 决定它属于哪个语言（只有目标语言对应的那组会写进提示词）。
export const OPTION_DEFS = [
  { key: 'register', label: '语体', values: [
    ['auto', '跟随原文'], ['colloquial', '口语'], ['everyday', '日常'], ['neutral', '中性'], ['written', '书面'], ['literary', '文学'] ] },
  { key: 'audience', label: '对象和场合', values: [
    ['auto', '跟随原文'], ['friend', '朋友'], ['elder', '长辈'], ['superior', '老师或上司'], ['stranger', '陌生人'] ] },
  { key: 'idiom', label: '习语处理', values: [
    ['replace', '换成对应说法'], ['keep', '保留原比喻'], ['annotate', '保留并加注'] ] },
  { key: 'emotion', label: '情绪强度', values: [
    ['soften', '弱化'], ['keep', '保持'], ['intensify', '强化'] ] },
  { key: 'length', label: '长度', values: [
    ['keep', '保持原长'], ['compress', '可压缩'], ['expand', '可展开'] ] },
  { key: 'explain', label: '讲解', values: [
    ['off', '关闭'], ['brief', '简要'], ['detailed', '详细'] ] },
  { key: 'enVariant', group: 'en', label: '英语：英式或美式', values: [
    ['uk', '英式'], ['us', '美式'] ] },
  { key: 'jaStyle', group: 'ja', label: '日语：文体', values: [
    ['plain', '普通体'], ['desumasu', 'です・ます'], ['keigo', '尊敬或谦让语'] ] },
  { key: 'jaPronoun', group: 'ja', label: '日语：第一人称', values: [
    ['watashi', '私'], ['boku', '僕'], ['ore', '俺'], ['atashi', 'あたし'] ] },
  { key: 'jaTone', group: 'ja', label: '日语：口吻', values: [
    ['neutral', '中性'], ['masculine', '偏男性'], ['feminine', '偏女性'] ] },
  { key: 'zhVariant', group: 'zh', label: '中文：用语', values: [
    ['cn', '大陆（简体）'], ['tw', '台湾（繁体）'] ] },
  { key: 'zhNet', group: 'zh', label: '中文：网络口语程度', values: [
    ['none', '不用'], ['some', '少量'], ['heavy', '较多'] ] },
];

export const DEFAULT_SETTINGS = Object.freeze({
  level: 4,
  register: 'auto',
  audience: 'auto',
  idiom: 'replace',
  emotion: 'keep',
  length: 'keep',
  explain: 'off',
  enVariant: 'uk',
  jaStyle: 'desumasu',
  jaPronoun: 'watashi',
  jaTone: 'neutral',
  zhVariant: 'cn',
  zhNet: 'some',
  extra: '',
});

export const BUILTIN_PRESETS = [
  { name: '微信聊天', settings: { ...DEFAULT_SETTINGS, level: 4, register: 'colloquial', audience: 'friend', explain: 'off', jaStyle: 'plain', zhNet: 'some' } },
  { name: '课文学习', settings: { ...DEFAULT_SETTINGS, level: 3, register: 'neutral', audience: 'auto', explain: 'detailed', zhNet: 'none' } },
  { name: '文学', settings: { ...DEFAULT_SETTINGS, level: 6, register: 'literary', audience: 'auto', explain: 'brief', zhNet: 'none' } },
];

export function optionLabel(key, v) {
  const def = OPTION_DEFS.find((d) => d.key === key);
  const hit = def && def.values.find(([val]) => val === v);
  return hit ? hit[1] : String(v);
}

export function levelOf(v) {
  return LEVELS.find((l) => l.v === Number(v)) || LEVELS[3];
}

// 把任意来源（旧版本、导入文件）的设置对象规整成合法设置：未知键丢弃，非法值换成默认值。
export function normalizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return s;
  const lv = Number(raw.level);
  if (Number.isInteger(lv) && lv >= 1 && lv <= 7) s.level = lv;
  for (const def of OPTION_DEFS) {
    if (def.values.some(([v]) => v === raw[def.key])) s[def.key] = raw[def.key];
  }
  if (typeof raw.extra === 'string') s.extra = raw.extra.slice(0, 2000);
  return s;
}

export function modelInfo(id) {
  return MODELS.find((m) => m.id === id) || MODELS[0];
}
