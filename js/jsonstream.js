// 从"还没写完的 JSON"里尽量取出字段值，让译文在流式输出时就能逐字显示。
// 只处理本应用用到的形状：一个顶层对象，值是字符串（或简单的非字符串值）。

const ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };

function skipWs(t, i) {
  while (i < t.length && (t[i] === ' ' || t[i] === '\n' || t[i] === '\r' || t[i] === '\t')) i++;
  return i;
}

// t[i] 必须是开头的双引号。返回已解码的内容、结束位置、是否读到了结尾的双引号。
function readString(t, i) {
  let out = '';
  let j = i + 1;
  while (j < t.length) {
    const c = t[j];
    if (c === '"') return { value: out, end: j + 1, done: true };
    if (c === '\\') {
      if (j + 1 >= t.length) break; // 转义符被截断：等下一段
      const e = t[j + 1];
      if (e === 'u') {
        if (j + 6 > t.length) break;
        const code = parseInt(t.slice(j + 2, j + 6), 16);
        if (!Number.isNaN(code)) out += String.fromCharCode(code);
        j += 6;
        continue;
      }
      out += ESCAPES[e] ?? e;
      j += 2;
      continue;
    }
    out += c;
    j++;
  }
  // 末尾若是半个代理对，先不显示，避免出现乱码方块
  if (out && /[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  return { value: out, end: j, done: false };
}

export function extractFields(text) {
  const t = text || '';
  const fields = {};
  let i = skipWs(t, 0);
  if (t[i] !== '{') return { fields, complete: false };
  i++;
  while (i < t.length) {
    i = skipWs(t, i);
    if (i >= t.length) break;
    if (t[i] === '}') return { fields, complete: true };
    if (t[i] === ',') { i++; continue; }
    if (t[i] !== '"') break;
    const k = readString(t, i);
    if (!k.done) break;
    i = skipWs(t, k.end);
    if (t[i] !== ':') break;
    i = skipWs(t, i + 1);
    if (i >= t.length) break;
    if (t[i] === '"') {
      const v = readString(t, i);
      fields[k.value] = v.value;
      if (!v.done) break;
      i = v.end;
    } else {
      let j = i;
      while (j < t.length && t[j] !== ',' && t[j] !== '}') j++;
      fields[k.value] = t.slice(i, j).trim();
      i = j;
    }
  }
  return { fields, complete: false };
}

// 完整时优先用标准解析；解析失败（例如被截断）就退回容错提取。
export function parseFinal(text) {
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === 'object') return { fields: obj, complete: true };
  } catch { /* 落到容错提取 */ }
  return extractFields(text);
}
