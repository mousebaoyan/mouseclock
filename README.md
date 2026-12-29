<div align="center">

<a href="https://ddl.mousebaoyan.cn"><img src="web/public/favicon.svg" alt="鼠钟的标志：趴在钟上的小白鼠" width="104" height="104"></a>

# 鼠钟

**保研通知和截止时间汇总，临近截止时提醒**

自动收集各高校学院官网的夏令营、预推免、九推和冬令营通知，整理出报名时间和要点，每一项都附通知原文。

[![CI](https://github.com/mousebaoyan/mouseclock/actions/workflows/ci.yml/badge.svg)](https://github.com/mousebaoyan/mouseclock/actions/workflows/ci.yml)
[![版本](https://img.shields.io/github/v/tag/mousebaoyan/mouseclock?label=%E7%89%88%E6%9C%AC&color=b5562f)](https://github.com/mousebaoyan/mouseclock/tags)
[![许可证](https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-e0a184)](LICENSE)
[![网站](https://img.shields.io/website?url=https%3A%2F%2Fddl.mousebaoyan.cn%2Fhealthz&label=ddl.mousebaoyan.cn&up_message=%E5%9C%A8%E7%BA%BF&down_message=%E7%A6%BB%E7%BA%BF)](https://ddl.mousebaoyan.cn)

[访问鼠钟](https://ddl.mousebaoyan.cn) · [鼠洞论坛](https://bbs.mousebaoyan.cn) · [鼠群官网](https://mousebaoyan.cn/) · [设计文档](docs/design.md)

</div>

## 简介

保研通知分散在各个学院官网的栏目里，发布时间不固定，发现时已经截止的情况并不少见。鼠钟每天抓取这些栏目，将通知整理成项目，并在到期前提醒。

- **自动收集**：每天 18 点起抓取各学院和研究生院的通知栏目，先由判别模型初筛，再由大模型读出报名时间、活动安排、申请条件和材料；附件、扫描件和图片中的文字同样读取。
- **信息可核对**：每个字段都附通知原文中的依据，并保存抓取时的快照；通知更新后记为新版本，原文删除后仍可查看。
- **到期前提醒**：订阅的项目截止前 3 天提醒，截止时间有变更或关注的学院发布新通知时也会提醒，通过站内消息、邮件和安卓 App [鼠兜](https://github.com/mousebaoyan/mousepocket)送达。
- **共同纠错**：成员可以反馈错误、提交修改申请，L3 及以上可以直接修改；每次修改均有记录，可以撤销。

项目总表、院校清单、学院页和项目页无需登录即可浏览。订阅、关注和记录报名进度仅限鼠群成员，使用[鼠洞](https://bbs.mousebaoyan.cn)账号登录。

## 界面预览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.webp">
  <img src="docs/images/home-light.webp" alt="项目总表：筛选条件和按截止时间排列的项目">
</picture>

<table>
  <tr>
    <td width="60%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/program-dark.webp">
        <img src="docs/images/program-light.webp" alt="项目页：报名时间、活动安排、申请材料和版本记录">
      </picture>
    </td>
    <td width="20%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-home-dark.webp">
        <img src="docs/images/phone-home-light.webp" alt="手机端项目总表">
      </picture>
    </td>
    <td width="20%">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-program-dark.webp">
        <img src="docs/images/phone-program-light.webp" alt="手机端项目页">
      </picture>
    </td>
  </tr>
  <tr>
    <td align="center">项目页：各字段均可对照原文</td>
    <td align="center" colspan="2">手机端</td>
  </tr>
</table>

<p align="center"><sub>截图使用 <code>pnpm seed</code> 生成的示例数据，学校和通知均为虚构，并随 GitHub 的浅色、深色主题切换。</sub></p>

## 功能

| 类别 | 内容 |
| --- | --- |
| **项目总表** | 按届、地区、方向、类型、层次、状态和学院标签筛选，按截止时间、发布时间或订阅人数排序，搜索学校、学院和项目；往届项目一并保留，淡季列出接下来可能发布通知的学院 |
| **院校清单** | 学院页列出历年项目和预计的通知时间；「四非友好」「有机试」等学院标签由成员投票得出 |
| **订阅和报名** | 订阅项目的截止提醒，关注学院的新通知，记录自己的报名进度和备注 |
| **求收录** | 提交尚未收录的学院，按同求人数安排接入 |
| **纠错和审核** | 反馈、修改申请、修改记录和撤销；程序和模型拿不准的由管理员审核 |
| **接入 Agent** | 提供 MCP 服务和开放接口，使用个人令牌以本人身份查询、订阅和反馈，说明见 [llms.txt](https://ddl.mousebaoyan.cn/llms.txt) |

各项功能的详细设计见[总体设计](docs/design.md)。

## 工作原理

抓取节点发现通知，初筛后读出截止时间；网站核对、归并成项目，此后持续跟踪变化，按时提醒。

![鼠钟的工作流程：从发现通知到按时提醒](docs/overview.png)

网站和抓取节点分别部署，只通过接口交接：网站在 `web/`，使用 TypeScript（React Router、Hono、Kysely、PostgreSQL 18），和鼠洞同一套技术栈；抓取节点在 `crawler/`，使用 Python（httpx、Playwright）。选型依据见[总体设计 §5](docs/design.md#5-技术选型)。

## 本地开发

网站需要 Node.js 26、pnpm 和 Docker。

```sh
cd web
cp .env.example .env
docker compose up -d   # 启动本地 PostgreSQL，端口 5433
pnpm install
pnpm dev               # 启动开发服务器，并自动执行迁移

pnpm seed              # 在另一个终端中填入示例数据
```

本地使用模拟的鼠洞登录，无需另外运行鼠洞。抓取节点需要 [uv](https://docs.astral.sh/uv/) 0.13 及以上，Python 由 uv 自动安装：

```sh
cd crawler
uv sync
./check.sh             # 格式、lint、类型检查和测试
```

提交前请运行 `web/` 中的 `pnpm check` 和 `crawler/` 中的 `./check.sh`。其他命令见 [AGENTS.md](AGENTS.md#命令)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [总体设计](docs/design.md) | 目标、已定决策、架构、技术选型、账号与权限、抓取、判别与抽取、内容、页面、提醒、纠错与审核、Agent 接入、性能、安全、部署、路线图 |
| [数据表](docs/data-model.md) | 表和关键字段、热点查询 |
| [接口](docs/api.md) | 接口约定和清单、鼠洞登录、MCP、抓取节点 |
| [开发约定](docs/development.md) | 模块划分、抓取和判别的写法、时间、日志、测试、术语 |
| [数据](data/README.md) | 来源清单、初筛和抽取的标注集 |
| [AGENTS.md](AGENTS.md) | 开发规范：文档索引、命令、代码和测试要求，适用于开发者和编码 agent |

## 参与开发

欢迎参与。认领任务、提交 PR 的方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。建议和问题也可以发布到鼠洞的[反馈建议](https://bbs.mousebaoyan.cn/b/feedback)版块。

## 相关项目

- [鼠洞](https://github.com/mousebaoyan/mousehole)：鼠群的论坛，鼠钟使用它的账号
- [鼠兜](https://github.com/mousebaoyan/mousepocket)：鼠群的安卓 App，在手机上查看鼠钟的项目并按时响铃提醒
- [鼠群官网](https://mousebaoyan.cn/)（[源码](https://github.com/mousebaoyan/mousebaoyan.github.io)）

## 许可证

[MIT](LICENSE)
