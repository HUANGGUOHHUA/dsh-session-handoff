# 设计说明

这份文档解释"为什么这样拆"，而不是"代码写了什么"。读代码前先读这里，能少走弯路。

## 1. 两个座位，一个对话框

| 座位 | 位置 | 为什么 |
| --- | --- | --- |
| `conversation.session.header.actions` | 会话标题右侧 | 会话作用域，天然拿到 `sessionId`，标题行永远存在 |
| `shell.overlay` | 全应用浮层 | 对话框必须跳出标题行的裁切范围，且不遮挡其它 UI |

两个按钮分别是这个座位里的 `handoff`（order 0）和 `handoff-unpack`（order 1）；对话框是浮层里的
`handoff.dialog`。三者共用一个模块级 store，所以"按钮 → 对话框 → 进度"不需要任何全局事件总线。

> 座位说明里写着「overflow is clipped and faded」——标题行的空间有限，所以按钮刻意做成
> 图标 + 两三个字的紧凑样式。

## 2. 进度为什么不走命令

客户端能调宿主的通道只有：

1. 命令（`ctx.remote.commands.execute`）——**每次调用都会在会话里落一行记录**；
2. 文件读取（`ctx.remote.workspaceFiles.read`）——不产生对话记录，且允许读工作区之外的路径。

用命令轮询进度会把对话刷满「打包中 30%」「打包中 31%」……所以进度走文件：

```
宿主：writeJsonAtomic(%TEMP%/dsh-handoff-state/progress-<会话>.json, { phase, done, total, percent, archive, title })
客户端：每 800ms read 一次 → publish 到 store → 对话框重绘
```

原子写入（先写 `*.tmp` 再 rename）保证读端永远看不到半截 JSON。文件按 7 天自动清理。

计划、解压清单同理：`plan-<会话>.json`、`unpack-plan-<会话>.json`。
命令只返回一行摘要 + `@@…-file: <路径>` 标记，客户端据此去读结构化内容。

## 3. 打包：为什么交给 7-Zip

工作区可能是 24 GB / 24 万文件。内置 ZIP 写入器要把文件读进内存、还有 4 GB 上限，
所以有 7-Zip 时：

1. 在临时目录建**目录联接**指向工作区（Windows junction，无需管理员）；
2. `7z a -tzip` 从临时目录打包，于是树被写进压缩包的 `workspace/` 前缀下；
3. 结束时只删联接本身——删之前 `lstat` 确认联接已消失，宁可留下临时目录也绝不递归删除工作区。

内置写入器保留给没有 7-Zip 的机器，带上限（5000 文件 / 256 MB），并在结果里说明。

## 4. 解压：两条路，按"目标目录是否等于原目录"分叉

**同路径** → 原始会话日志（`.jsonl.zstd`）直接写回会话库对应目录：零损失，重启后原会话回来。
代价是依赖会话库的目录命名规则（见 `mangleWorkspaceDir`）。

**任意其他路径** → 用 `sessionPersistence.create/append` 把存档事件重放成一个**新会话**：

- 种子事件按 DSH 会话日志的要求构造：`seq` 连续、`time` 非递减、每轮 `turn/start … step/end/turn/end` 闭合、
  第一轮加一个空 `system/message` 头（这样后续恢复 Agent 时会替换它而不是追加）；
- 格式版本**从当前会话的 header 复制**，不写死数字，跨 DSH 升级不用改插件；
- 工具调用/结果、推理过程、注入上下文一律丢弃——它们携带旧机器的绝对路径；
- 完成后 `workspace.attachSession(id)`，目标目录没注册就 `registry.create()`。

## 5. 覆盖与越界

- `createWriter` 默认**跳过已存在文件**；`--force` 才覆盖
- 越界检查分两层：字符串层（拒绝 `..` 与绝对路径）+ 真实路径层（把最近的已存在祖先 `realpath`，
  确认仍在目标目录内）——后者才会挡住目标目录里的目录联接
- 7-Zip 路径用 `mergeInto` 合并：目录递归合并、文件已存在则跳过

## 6. 引擎选择是一张表

`unpackRoute(size, hasSevenZip)` 纯函数决定用哪个引擎，测试直接钉住整张表。
改阈值时只有这一处和对应测试需要动。

## 7. 测试的边界

13 个套件覆盖：ZIP 往返与 CRC、路径解析（含盘符根）、覆盖/联接保护、7-Zip 打包与解压、
会话重放事件结构、导入新会话（含版本复制、标题覆盖、失败要报错）、解压清单、引擎路由、客户端元素树。

**没有自动化覆盖**：GUI 真实渲染、跨机器恢复、DSH 重启后的侧栏刷新。这三项靠人工验证，
改到相关代码时要手动过一遍。
