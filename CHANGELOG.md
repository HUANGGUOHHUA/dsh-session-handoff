# Changelog

本项目的所有重要变更都记录在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 已知问题

- 重复解压到同一目录会再建一个还原会话（尚未去重）
- 大包（走 7-Zip）解压只有阶段进度

## [1.7.0] - 2026-12-11

### Added

- 整理为可发布的仓库结构：`LICENSE`（MIT）、`README.md`、`CHANGELOG.md`、`docs/ARCHITECTURE.md`
- `npm test`（`node --test`）一键跑全部 13 个套件

### Changed

- 包名从 `@local/dsh-session-handoff` 改为 `dsh-session-handoff`
- 会话日志格式版本改为从当前会话 header 复制，不再写死 `4`

### Fixed

- 512 MB – 1.5 GB 的压缩包在没有 7-Zip 的机器上也能解压（原来一律要求 7-Zip）
- 超过 1.5 GB 时给出明确错误，而不是试图读进内存

## [1.6.0] - 2026-12-06

### Added

- 解压对话框里的「对话名称」字段，可自定义还原出来的会话名（命令 `--title`、工具 `title`）
- 打包时把对话标题写进进度文件，解压时作为建议名

### Changed

- 默认目标目录名改为「压缩包同级 `handoff-<对话名>`」（不再截断时间戳）

## [1.5.0] - 2026-12-06

### Added

- **解压按钮与解压对话框**：最近打包列表、压缩包路径、目标目录、覆盖选项、阶段进度
- `/handoff-unpack-plan` 命令提供解压清单

## [1.4.0] - 2026-12-06

### Changed

- 解压默认**不覆盖**已有文件，`--force` 才覆盖（原来默认覆盖，会静默替换用户文件）
- 关联文件收集增加 64 MB 总量上限（原来 200 × 8 MB ≈ 1.6 GB 常驻内存）
- 超过 512 MB 的压缩包直接走 7-Zip，不再先整包读进内存
- 打包复用对话框的计划统计（`measuredFrom: "plan"`），不再扫两遍工作区
- 预览阶段不再创建输出目录
- 输出目录探测改为 4 个已知盘符，不再遍历 A–Z（冷启动曾耗时约 10 秒）
- 临时状态文件增加 7 天自动清理
- `HANDOFF.md` 生成收敛为一处

### Fixed

- 加入目录联接逃逸防护：写入前对最近已存在祖先做 `realpath` 校验
- `writeJsonAtomic` 临时文件名加随机后缀，避免并发写入互相踩踏
- 连接中断时对话框不再误报"打包失败"，会继续观察后台完成情况

## [1.3.0] - 2026-12-06

### Added

- 解压后把对话重建成新会话并挂到目标目录的工作区（`sessionPersistence.create/append`）
- `/handoff-unpack` 命令与 `handoff_unpack` 工具

### Fixed

- 解压时目标目录落在盘符根（如 `F:\`）导致的 `EPERM mkdir 'F:\'`
- 读取工作区文件时未处理 `RemoteResult` 信封导致的 `"undefined" is not valid JSON`

## [1.2.0] - 2026-12-06

### Changed

- 按钮从 `conversation.header.leading`（该座位不渲染）移到 `conversation.session.header.actions`
- 对话框改为固定高对比配色，字号与按钮加大
- 保存位置可编辑，带校验与「用默认位置」

## [1.1.0] - 2026-12-06

### Added

- 打包交给 7-Zip（目录联接 + 全量扫描），不再受内存与文件数限制
- 按磁盘剩余空间自动选择输出位置
- 恢复支持 ZIP64（超过 4 GB）

## [1.0.0] - 2026-12-06

### Added

- 首个可用版本：对话左上角打包按钮、`/handoff-pack`、压缩包内包含对话转录与原始会话日志
