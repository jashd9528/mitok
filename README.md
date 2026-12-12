# mitok

magpie 工具插件：查验一个 API 端点背后真正的大语言模型。检测器、参考库和算法直接使用上游 [Dubias](https://github.com/Ikaleio/dubias)（npm 包 `lmfpd`），并由 GitHub Actions 自动跟进上游新版本。

## 工具

| 工具 | 作用 |
|---|---|
| `mitok_check` | 对 `baseUrl` + `apiKey` + `model` 跑一次检测（`protocol`：chat / anthropic / responses，默认 chat；`rounds` 1–3，默认 1），返回排名、判定和置信度，并写入历史 |
| `mitok_history` | 读取最近的检测记录（只含主机名和结论，不含密钥） |

每份报告都会写明本次使用的 `lmfpd` 版本和参考库模型数。`apiKey` 只经环境变量传给检测进程，不进命令行参数、报告和历史。

一轮检测发 3 个生成请求，每个让模型写约 300 个 1–355 的整数（合计约 1–3k 输出 token），单次调用有 50 秒预算。结果是参考库内的封闭集合排序，不是身份证明。

## 安装

```
magpie plugin add mitok                  # npm 包
magpie plugin add D:/path/to/mitok       # 本地文件夹，需先在目录里 npm install
```

## 自动同步上游

`.github/workflows/sync-upstream.yml` 每 6 小时运行一次，也可以在 Actions 页面手动触发：

1. 比较 `package.json` 里锁定的 `lmfpd` 版本和 npm 上的 `latest`。
2. 有新版就升级依赖并更新 `package-lock.json`，然后跑 `npm test`。测试会用真实的新版 `lmfpd` 做离线评分，并对本地 mock 端点跑完整检测，确认 CLI 参数、JSON 结构和参考库都对得上。
3. 测试通过后升 patch 版本，提交并推送到默认分支。
4. 配置了 `NPM_TOKEN` 时发布到 npm。

测试不通过时不会提交，Actions 会显示失败，这时需要人工适配上游的改动。

仓库需要的设置：

- Settings → Actions → General → Workflow permissions 选 **Read and write permissions**。
- 需要自动发布时，在 Settings → Secrets and variables → Actions 添加 `NPM_TOKEN`（npm Automation token）。

## 运行时更新参考库

插件不发新版时，用户也能识别上游新收录的模型：

- 插件加载时和每次检测时（同一进程最多每 6 小时一次），后台从上游数据源检查参考库。默认先用 `https://lm.ikale.io/data/`，失败再用 `https://cdn.jsdmirror.com/npm/lmfpd-data@latest/`，与上游 SDK 一致。
- 数据没变只读约 10 KB 的 `bundle.json`；有新数据才下载约 5 MB 的检测器数据，校验 SHA-256 后用插件锁定的 `lmfpd` 离线评分自检，通过才启用。
- 数据缓存在宿主提供的插件数据目录 `<directory>/mitok/bank/`。检测时缓存比随包数据新就用缓存，否则用随包数据，报告会写明用的是哪份。
- 更新不占检测的 50 秒预算；失败不影响检测，报告里会提示原因。
- 环境变量 `MITOK_DATA_SOURCES` 可替换数据源（逗号分隔），设为空字符串则关闭在线更新。

检测器代码（CLI、算法）只通过插件发版更新，不会在用户机器上运行未经测试的上游代码。

## 开发

```
npm install
npm test
```

## 致谢

检测算法、参考库和 CLI 来自 [Ikaleio/dubias](https://github.com/Ikaleio/dubias)（MIT）。本项目只做 magpie 集成。
