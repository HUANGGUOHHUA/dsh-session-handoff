# DSH Session & Workspace Handoff

![打包当前对话与工作区，在另一台电脑上恢复](docs/preview.svg)

把一次 DeepSeek Harness（DSH）对话、它的工作区、以及对话里引用过的外部文件，打包成一个可以直接带走的 ZIP；
在另一台电脑上解压回去，**对话本身也跟着回来**。

一个插件，两个按钮，一条可验证的链路。

- **打包**：对话 + 工作区 + 关联文件 → 一个 ZIP（大工作区交给 7-Zip，不读进内存）
- **解压**：ZIP → 指定目录，并把对话重建成会话挂到那个目录的工作区
- **不覆盖**你已有的文件；要覆盖得显式 `--force`
- **有进度**：打包是真实百分比，解压是「已处理 / 总数」
- 零运行时依赖，MIT 协议

> English summary at the bottom.

---

## 目录

- [它是怎么工作的](#它是怎么工作的)
- [安装](#安装)
- [使用](#使用)
- [压缩包里有什么](#压缩包里有什么)
- [解压语义](#解压语义)
- [依赖与降级](#依赖与降级)
- [安全边界](#安全边界)
- [开发](#开发)
- [已知限制](#已知限制)
- [English](#english)
- [License](#license)

## 它是怎么工作的

```
┌──────────── 这台电脑 ────────────┐              ┌──────────── 另一台电脑 ────────────┐
│ 对话（会话日志）                  │              │  1. 解压 workspace/ → 目标目录       │
│ 工作区（全量文件树）    ──7-Zip──▶│  one.zip  ──▶│  2. 写 HANDOFF.md + .dsh-handoff/   │
│ 关联文件（对话引用过的）           │              │  3. 对话 → 新会话（cwd=目标目录）   │
└──────────────────────────────────┘              └────────────────────────────────────┘
```

插件分两半：

| Half | 文件 | 职责 |
| --- | --- | --- |
| Host | `index.js`, `lib/` | 命令、Agent 工具、会话读取、7-Zip 调用、解压、会话重放 |
| Client | `client.js` | 标题栏两个按钮、打包/解压对话框、进度显示 |

进度不是猜的：宿主把计划与进度写成 JSON 状态文件，客户端通过 `workspaceFiles.read` 轮询读取——
**不用命令轮询**，所以对话记录里不会刷屏。详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 安装

要求：DSH ≥ 0.2.2（在 `0.2.2-rc.5` 上开发和验证）、Node ≥ 22。

**方式一：直接指到本目录**（开发/本地使用）

```
plugin_manager  →  action: install_bundle, target: <本仓库的绝对路径>
```

**方式二：从 GitHub 克隆后安装**

```bash
git clone https://github.com/HUANGGUOHHUA/dsh-session-handoff.git
```

然后把克隆下来的目录交给同一个安装入口。安装后在 DSH 的插件页确认它是启用状态；
看不到按钮就先刷新一次页面。

## 使用

### 两个按钮

对话标题旁边：**打包**（箱子 + 上箭头）、**解压**（箱子 + 下箭头）。

- 蓝色 = 对应对话框正在使用；转圈 = 正在统计或打包
- 悬停提示当前状态，失败时提示原因
- 结果同时写一行到对话里，包含路径、文件数、大小、引擎与警告

### 命令

| 命令 | 作用 |
| --- | --- |
| `/handoff-pack` | 打包当前会话与工作区 |
| `/handoff-pack --out <目录>` | 指定输出目录 |
| `/handoff-pack --file <完整路径>` | 指定压缩包文件名与位置（父目录不存在会自动创建） |
| `/handoff-pack --workspace <目录>` | 只打包某个子目录 |
| `/handoff-pack --all` | 不排除任何目录（连 `node_modules`、构建产物一起打） |
| `/handoff-pack --include-git` | 一并打包 `.git`（默认跳过） |
| `/handoff-pack --level store\|fast\|normal\|max` | 压缩强度，默认 `fast`；> 8 GB 自动 `store` |
| `/handoff-plan [同上参数]` | 只预览：保存位置、顶层文件夹与体积、引擎、磁盘剩余 |
| `/handoff-unpack <ZIP> [目标目录]` | 解压并还原对话 |
| `/handoff-unpack ... --force` | 覆盖目标目录里已存在的同名文件 |
| `/handoff-unpack ... --title <名称>` | 还原出来的会话在侧栏显示的名字 |
| `/handoff-unpack-plan` | 解压对话框的数据来源：最近可用的压缩包 |

### Agent 工具

Agent 可以自己调用同一套逻辑：

| 工具 | 参数 |
| --- | --- |
| `handoff_pack` | `out`, `file`, `workspace`, `includeGit`, `all`, `level` |
| `handoff_plan` | 同上（不写任何文件） |
| `handoff_unpack` | `archive`（必填）, `target`, `force`, `title` |

### 对话框

- **打包**：先出详情（保存到 / 将打包的文件夹 / 合计 / 引擎 / 目标磁盘剩余），保存位置可改成
  任意目录或任意 `...zip` 路径，确认后开始，显示真实百分比
- **解压**：压缩包（可从「最近打包」里点选）、恢复到、对话名称、是否覆盖，确认后显示
  「解压中 N / 总数」→「还原会话」→ 完成

## 压缩包里有什么

```
manifest.json                  机器可读清单：会话、工作区、统计、引擎、跳过项
README.md                      给人看的恢复说明
conversation/transcript.md     完整对话转录（Markdown，可直接读）
conversation/session.json      结构化对话事件
session/<会话ID>/…             原始会话日志（逐字，未改写）
workspace/…                    工作区全部文件
referenced/…                   工作区之外、对话里引用过的文件
```

默认排除 `node_modules`、`.git`、`dist`、`build`、`target`、`.venv`、`__pycache__`、各类缓存目录与符号链接。
大包由 7-Zip 直接扫描真实文件树，不复制、不读进内存。

## 解压语义

| 目标目录 | 做什么 | 结果 |
| --- | --- | --- |
| 与原工作目录**完全相同** | 原始会话日志写回会话库 | 重启 DSH 后**原会话**（同 id）回到历史列表，逐字一致 |
| **任何其他**目录 | 把存档里的对话重建成**新会话**，`cwd` = 目标目录，并挂到该目录的工作区 | 侧栏打开该目录就能看到还原的会话 |

**保留**：标题、每一轮用户提问、每一轮助手回答。
**不重建**：工具调用 / 工具结果（它们带着旧机器的绝对路径，写进新会话只会变成过时的"事实"）、
推理过程、系统提醒、图片附件。完整逐字记录仍在 `.dsh-handoff/` 里。

默认**只写缺失的文件**，已存在的同名文件跳过并在结果里报数；确认要覆盖时加 `--force`。

## 依赖与降级

打包侧：装了 7-Zip 就全量交给它；没装则退回内置 ZIP 写入器（上限 5000 个文件 / 256 MB）。

解压侧按包体大小自动选引擎：

| 包大小 | 有 7-Zip | 没有 7-Zip |
| --- | --- | --- |
| ≤ 512 MB | 内置读取器 | 内置读取器 |
| 512 MB – 1.5 GB | 7-Zip | 内置读取器（占用约等于包体的内存） |
| > 1.5 GB | 7-Zip | 报错提示安装 7-Zip |

7-Zip 位置：`DSH_HANDOFF_7Z` 环境变量 → `C:\Program Files\7-Zip\7z.exe` → `PATH` 上的 `7z`。

## 安全边界

- 只读打包时属于当前工作区与会话的文件；除输出压缩包与临时状态文件外不写别处
- 解压拒绝绝对路径与 `..` 越界条目；目标目录里若有点向别处的目录联接，写入会被拒绝而不是顺着写出去
- 解压默不覆盖已有文件
- 不联网，不上传任何内容

## 开发

```bash
npm test          # 13 个测试套件，node --test 自动发现
```

```
index.js             宿主半：命令、工具、打包、解压、会话重放
client.js            客户端半：按钮与对话框
lib/handoff.js       ZIP 读写、工作区遍历、恢复（含路径与覆盖保护）
lib/external.js      7-Zip 调用（打包/解压/列举）
lib/plan.js          一次遍历给出顶层文件夹的体积统计
lib/replay.js        把存档事件重建成合法的会话种子事件
lib/paths.js         路径解析与安全建目录
test/                13 个 *.test.mjs
docs/DETAIL.md       插件详情页文案
docs/ARCHITECTURE.md 设计说明：座位、状态文件、恢复路径
```

新增能力时的检查顺序：先加失败的测试，再改 `lib/`，最后接 `index.js`；对话框改动同步更新
`test/client*.test.mjs` 里的元素树断言。

## 已知限制

- **重复解压到同一目录会再建一个还原会话**（尚未去重），侧栏可能累积同名对话
- 大包解压（走 7-Zip）只有阶段进度，没有字节级百分比
- 新会话在侧栏可能需要重启 DSH 才出现（插件没有投影缓存接口）
- 跨 DSH 大版本时，会话日志格式可能不兼容；此时"原会话原样写回"会失效，自动退回重放成新会话
- 仅在 Windows 上做过真机验证；POSIX 分支有代码但未在 macOS/Linux 上跑过

## English

A DSH plugin that packs a conversation, its workspace and every file the conversation referenced into a
single ZIP, and restores it on another machine — workspace files to a directory you choose, the dialogue
replayed as a new Session attached to that directory's workspace.

- Two header buttons (pack / unpack), each with a confirmation dialog, real progress and no transcript spam
- Restore never overwrites existing files unless you pass `--force`; a directory link cannot redirect writes
- Zero runtime dependencies; 7-Zip is used when present and is only required for archives over 1.5 GB
- MIT licensed

## License

[MIT](LICENSE) © 2026 Huang Guohua
