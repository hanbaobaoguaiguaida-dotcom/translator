// 浏览器直接调用 Anthropic Messages API：流式解析 + 友好的错误分类。
// 不依赖任何第三方库。

export const API_URL = 'https://api.anthropic.com/v1/messages';
export const API_VERSION = '2026-10-21';

export class ApiError extends Error {
  constructor(info) {
    super(info.title);
    this.name = 'ApiError';
    this.info = info;
  }
}

export function buildHeaders(key, beta) {
  const h = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': API_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (beta) h['anthropic-beta'] = beta;
  return h;
}

// 按状态码、error.type 和 error.details.error_code 分类，不匹配错误文字（官方说明文字可能会变）。
export function classifyError({ status = 0, type = '', code = '', message = '', network = false, offline = false, aborted = false } = {}) {
  const detail = [status ? `HTTP ${status}` : '', type, code, message].filter(Boolean).join(' · ');
  const make = (kind, title, hint) => ({ kind, title, hint, detail, status, type, code });
  if (aborted) return make('aborted', '已停止', '');
  if (network) {
    if (offline) return make('offline', '设备当前离线', '请检查 Wi-Fi 或移动数据后重试。');
    return make('network', '网络错误：连不上 Anthropic API', '可能是网络不稳定、VPN 或代理拦截了 api.anthropic.com，或者连接中途断开。换个网络或稍后再试。');
  }
  if (code === 'enforced_spend_limit_reached') return make('spend_cap', '已达到账户的月度消费上限', '到 Anthropic Console 的 Limits 页面提高上限，或等下个周期恢复。');
  if (status === 401 || type === 'authentication_error') return make('auth', '密钥无效或已被撤销', '打开“设置”，重新粘贴一把有效的 API 密钥。');
  if (status === 402 || type === 'billing_error') return make('billing', '余额不足或账单有问题', '到 Anthropic Console 的 Billing 页面充值或检查付款方式。');
  if (status === 403 || type === 'permission_error') return make('permission', '这把密钥没有权限', '可能是工作区权限或地区限制，详见下方原始信息。');
  if (status === 404 || type === 'not_found_error') return make('model', '这个模型对你的账户不可用', '在“设置”里换一个模型试试。');
  if (status === 413 || type === 'request_too_large') return make('too_large', '原文太长', '请分段翻译。');
  if (status === 429 || type === 'rate_limit_error') return make('rate', '请求太频繁', '等几十秒再试。');
  if (status === 529 || type === 'overloaded_error') return make('overloaded', 'Anthropic 服务器繁忙', '稍等片刻再试，或换一个模型。');
  if (status >= 500 || type === 'api_error' || type === 'timeout_error') return make('server', 'Anthropic 服务出错', '稍后再试。');
  if (status === 400 || type === 'invalid_request_error') return make('bad_request', '请求被拒绝（参数问题）', '详见下方原始信息；如果提到余额（credit balance），说明余额不足，需要充值。');
  return make('unknown', '出现未知错误', '详见下方原始信息。');
}

function errorFromBody(status, data) {
  const err = (data && data.error) || {};
  return classifyError({
    status,
    type: err.type || '',
    code: (err.details && err.details.error_code) || '',
    message: err.message || '',
  });
}

function networkInfo(e, signal) {
  if ((signal && signal.aborted) || (e && e.name === 'AbortError')) return classifyError({ aborted: true });
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  return classifyError({ network: true, offline, message: e && e.message ? e.message : '' });
}

// 增量解析 Server-Sent Events。push() 返回本次凑齐的完整事件。
export class SSEParser {
  constructor() { this.buf = ''; }
  push(chunk) {
    this.buf += chunk.replace(/\r\n?/g, '\n');
    const events = [];
    let idx;
    while ((idx = this.buf.indexOf('\n\n')) !== -1) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      let event = 'message';
      const data = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      if (data.length) events.push({ event, data: data.join('\n') });
    }
    return events;
  }
}

// 处理单个流事件，更新 state；需要报错时抛出 ApiError。
export function applyEvent(state, ev, onText) {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  switch (msg.type) {
    case 'message_start': {
      const m = msg.message || {};
      if (m.model) state.model = m.model;
      Object.assign(state.usage, m.usage || {});
      break;
    }
    case 'content_block_start': {
      const b = msg.content_block || {};
      state.blockTypes[msg.index] = b.type;
      if (b.type === 'fallback') state.fellBack = true;
      break;
    }
    case 'content_block_delta': {
      const d = msg.delta || {};
      if (d.type === 'text_delta' && typeof d.text === 'string') {
        state.text += d.text;
        if (onText) onText(state.text);
      }
      break;
    }
    case 'message_delta': {
      if (msg.delta && msg.delta.stop_reason) state.stopReason = msg.delta.stop_reason;
      if (msg.delta && msg.delta.stop_details) state.stopDetails = msg.delta.stop_details;
      if (msg.usage) {
        for (const [k, v] of Object.entries(msg.usage)) {
          if (typeof v === 'number') state.usage[k] = v;
        }
      }
      break;
    }
    case 'error':
      throw new ApiError(errorFromBody(0, msg));
    default:
      break;
  }
}

export async function streamMessage({ key, body, beta, signal, onText, fetchImpl }) {
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  let res;
  try {
    res = await doFetch(API_URL, { method: 'POST', headers: buildHeaders(key, beta), body: JSON.stringify(body), signal });
  } catch (e) {
    throw new ApiError(networkInfo(e, signal));
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiError(errorFromBody(res.status, data));
  }
  const state = { model: body.model, text: '', usage: {}, stopReason: null, stopDetails: null, blockTypes: {}, fellBack: false };
  const parser = new SSEParser();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) applyEvent(state, ev, onText);
    }
    for (const ev of parser.push(decoder.decode() + '\n\n')) applyEvent(state, ev, onText);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(networkInfo(e, signal));
  }
  return state;
}

// “测试密钥”：用最便宜的模型发一个极小的请求，能同时检查密钥、余额和模型可用性。
export async function testKey(key, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch.bind(globalThis);
  const body = {
    model: 'claude-haiku-5-5',
    max_tokens: 64,
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
    output_config: { effort: 'low' },
  };
  let res;
  try {
    res = await doFetch(API_URL, { method: 'POST', headers: buildHeaders(key, null), body: JSON.stringify(body) });
  } catch (e) {
    throw new ApiError(networkInfo(e, null));
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(errorFromBody(res.status, data));
  return data;
}

// 估算费用（美元）。价格表见 options.js，属于估算，以 Console 账单为准。
export function estimateCost(usage, price) {
  if (!usage || !price) return 0;
  const inTok = usage.input_tokens || 0;
  const write = usage.cache_creation_input_tokens || 0;
  const read = usage.cache_read_input_tokens || 0;
  const out = usage.output_tokens || 0;
  return (inTok * price.in + write * price.in * 1.25 + read * price.cacheRead + out * price.out) / 1e6;
}
