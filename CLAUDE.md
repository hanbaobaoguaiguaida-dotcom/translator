# 仓库规则

- 纯静态网页，部署：`main` 分支根目录 → GitHub Pages（https://hanbaobaoguaiguaida-dotcom.github.io/translator/）。
- 不引入任何第三方脚本、CDN 或 npm 依赖；不要在代码里出现 API 密钥；不要设置 ANTHROPIC_API_KEY。
- 不要添加任何能改变 API 地址的调试开关（会被用来骗取密钥）。测试用 Playwright 拦截请求。
- 模型输出只能用 textContent 显示，不能用 innerHTML。
- 推送前运行：`node tests/unit.mjs`、`node tests/e2e.mjs`、`scripts/check-secrets.sh`。
- 改了 JS 或 CSS，就把 `index.html` 里所有 `?v=` 版本号加一。
- 系统提示词里不要写入验收测试原句（避免“背答案”），单元测试会检查。
- 回复项目主人时用中文、结论先行。
