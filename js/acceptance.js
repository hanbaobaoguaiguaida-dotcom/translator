// 验收测试：8 个句子 × 第 1、4、7 档。语境说明（讽刺、作为打招呼）放进语境框，不当作原文。

export const ACCEPTANCE_CASES = [
  { src: "It's raining cats and dogs.", target: 'zh' },
  { src: "I'm not gonna lie, that exam absolutely destroyed me.", target: 'zh' },
  { src: '行行行，你说得都对。', ctx: '讽刺', target: 'en' },
  { src: '这事儿我得琢磨琢磨。', target: 'en' },
  { src: '落霞与孤鹜齐飞，秋水共长天一色。', target: 'en' },
  { src: 'お疲れ様です。先日の件、ご確認いただけましたでしょうか。', target: 'zh' },
  { src: 'それな。', target: 'zh' },
  { src: '你吃了吗？', ctx: '作为打招呼', target: 'en' },
];
export const ACCEPTANCE_LEVELS = [1, 4, 7];

export function acceptanceJobs() {
  const jobs = [];
  ACCEPTANCE_CASES.forEach((c, i) => {
    for (const level of ACCEPTANCE_LEVELS) jobs.push({ no: i + 1, ...c, level });
  });
  return jobs;
}

const LANG_SHORT = { zh: '中', en: '英', ja: '日' };
const cell = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

export function resultsToMarkdown(results, meta) {
  const lines = [
    `# 验收结果`,
    '',
    `模型：${meta.model}　思考深度：${meta.effort}　讲解：简要　其他选项：默认值　时间：${meta.time}`,
    '',
    '| # | 原文 | 方向 | 档 | 译文 | 讲解 |',
    '|---|---|---|---|---|---|',
  ];
  for (const r of results) {
    const src = r.ctx ? `${r.src}（语境：${r.ctx}）` : r.src;
    const out = r.error ? `❌ ${r.error}` : r.translation;
    lines.push(`| ${r.no} | ${cell(src)} | →${LANG_SHORT[r.target]} | ${r.level} | ${cell(out)} | ${cell(r.explanation)} |`);
  }
  return lines.join('\n');
}
