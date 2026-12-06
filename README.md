# 译 · 中英日翻译

只给自己用的翻译网页：中文、英语、日语互译，浏览器直接调用 Anthropic Messages API（流式输出），纯静态，部署在 GitHub Pages。

网址：https://hanbaobaoguaiguaida-dotcom.github.io/translator/

## 使用

1. 打开网址，在“设置”里粘贴 Anthropic API 密钥，点“保存”，再点“测试密钥”。
2. iPhone：Safari 打开 → 分享 → 添加到主屏幕。

密钥只存在本机浏览器的 localStorage 里，只随请求发往 `api.anthropic.com`。建议为这个网页单独建一把密钥，并在 Console 里给它所在工作区设消费上限。

## 结构

| 文件 | 作用 |
|---|---|
| `index.html` | 页面；CSP 只允许本站脚本、只允许连接 `api.anthropic.com` |
| `js/prompt.js` | 系统提示词（翻译规则）、每次请求的设置单、输出 JSON 结构 |
| `js/api.js` | 请求头、SSE 流解析、错误分类、测试密钥 |
| `js/jsonstream.js` | 从未写完的 JSON 中取出译文，用于流式显示 |
| `js/store.js` | localStorage：密钥、设置、预设、历史 |
| `js/options.js` | 选项定义、默认值、内置预设、模型与价格 |
| `js/acceptance.js` | 验收测试用例（8 句 × 第 1、4、7 档） |
| `js/app.js` | 界面逻辑（模型输出一律用 textContent 显示） |

不用任何第三方库、CDN 或构建步骤。

## 测试（不需要真实密钥）

```bash
node tests/unit.mjs          # 单元测试
node tests/e2e.mjs [截图目录] # Playwright 端到端测试，模拟 API 响应
scripts/check-secrets.sh     # 确认仓库里没有密钥
```

改了 JS 或 CSS 后，把 `index.html` 里的 `?v=` 版本号加一，避免手机读到旧缓存。
