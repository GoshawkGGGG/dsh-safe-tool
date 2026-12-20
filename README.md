# dsh-safe-tool

DeepSeek Harness 的 AI 命令审批插件。拦截模型工具调用，用 dsh 已配置的模型直接发起一次审核请求并决定是否执行；审批标准可自定义，审核轨迹可在会话内查看。

**简体中文** | [English](#english)

## 简介

模型要执行一条命令时，是否安全不该由模型自己说了算。dsh-safe-tool 挂载在工具调用的必经之路上，对指定的工具逐个发起独立审核，审核结论决定命令是执行还是被拒绝。

审核请求由插件自己发起，复用你在 dsh 里已经配置好的模型与凭据；审核过程不启动子代理、不创建 dsh 会话，也不会让审核模型拿到任何工具权限——它只能给出「允许 / 拒绝」和一个理由。

每一条审核都留下可选的记录：既可以在会话内回看「刚才那次为什么被拒」，也可以保留成审计材料。

## 特性

- **拦截与审批**：对匹配的工具调用逐个审批，审核标准可自定义
- **复用宿主模型**：审核用你已配置的 provider/model，无需另配一套
- **审核模型零工具权限**：审核请求不声明任何工具，模型无法执行任何动作
- **审核轨迹**：会话内与「对话 / 轨迹」同级的「审核」视图，可回看可清空
- **记录可留可清**：默认不留痕；可保留，并可设置条数/大小上限与保留策略
- **AI 回退人工**：模型给不出结论时转人工审批，超时即拒绝
- **审核标准热更**：编辑标准文件即时生效，无需重启
- **60 秒缓存**：同一 (会话, 工具, 参数) 60 秒内复用决策
- **自动放行白名单**：正则匹配参数，已知安全命令直接跳过审批
- **官方 git 安装与更新**：支持 dsh 插件管理器的 git 安装与官方更新

---

## 安装

### 从 Release 产物

GitHub Releases 提供 CI 自动构建的插件包，`latest` 链接永远指向最新一版（每次推送新版本都会重新发布）：

```sh
# 直接安装最新产物
dsh plugin --profile web add https://github.com/GoshawkGGGG/dsh-safe-tool/releases/latest/download/dsh-safe-tool.tgz

# 或下载后先校验再安装
sha256sum -c checksums.txt
dsh plugin --profile web add ./dsh-safe-tool.tgz
```

### 从本地源码

```sh
cd dsh-safe-tool
pnpm install            # 安装依赖并构建产物
dsh plugin --profile web add ./dsh-safe-tool       # 安装到 web profile
dsh web --profile web                              # 启动 Web UI
```

### 从 Git

```sh
dsh plugin --profile web add github:GoshawkGGGG/dsh-safe-tool
```

Web UI 里走 **Plugins → Add plugin**，填同样的地址即可。首次安装可能需要在插件页面点一次
**Allow these scripts and retry**（安装时要构建插件产物）。

### 更新

插件页的 **更新** 选项卡会列出仓库中更高的版本，点「更新到此版本」即可。若当前副本还不是官方可更新的 git 副本，
该选项卡会提供一次「转为可更新的 git 安装」，按提示点一次即可。

---

## 配置

配置就是本插件在组合（`cordis.patch.yml`）里的那一行 `dsh-safe-tool` 条目。插件页的插件行标题为
**“AI 工具执行审批”**；会话内的 **审核** 视图里也有同一套设置。改动实时生效（字段为 volatile，无需重启）。

```yaml
- insert:
    - id: dsh-safe-tool
      name: 'dsh-safe-tool'
      config:
        enabled: true                              # 总开关（默认 true）
        timeoutMs: 30000                           # 单次审核超时，毫秒（设置界面按秒填写）
        maxTokens: 2048                            # 单次审核 token 上限
        filterMode: 'deny-list'                    # 'deny-list' 或 'allow-list'
        tools:                                     # 需要审批的工具列表
          - 'bash'
          - 'write'
        autoAllowPatterns: []                      # 正则白名单，匹配则直接放行
        deleteReviewRecords: true                  # 审核后不留记录
```

### 配置项说明

| 配置项 | 类型 | 默认值 | 说明 |
|--------|------|--------|------|
| `enabled` | `boolean` | `true` | 总开关；关闭后不拦截任何调用，会话内的审核视图也随之隐藏 |
| `provider` | `string` | `undefined` | 审核使用的 provider ID，默认继承当前会话的模型路由 |
| `model` | `string` | `undefined` | 审核使用的 model ID，默认继承当前会话的模型路由 |
| `maxTokens` | `number` | `2048` | 单次审核请求的 token 上限（含 thinking tokens） |
| `timeoutMs` | `number` | `30000` | 单次 AI 审核超时；**存毫秒**，设置界面按秒填写（30 秒 = 30000） |
| `humanTimeoutMs` | `number` | `30000` | AI 回退人工审批的超时；**存毫秒**，设置界面按秒填写 |
| `filterMode` | `'deny-list' \| 'allow-list'` | `'deny-list'` | deny-list=拦截列表中的工具；allow-list=仅放行列表中的工具 |
| `tools` | `string[]` | `['bash', 'write']` | 工具名称列表 |
| `autoAllowPatterns` | `string[]` | `[]` | 匹配工具参数的正则，命中即跳过审核 |
| `deleteReviewRecords` | `boolean` | `true` | 审核后不留记录；关闭后每次审核都会写入审核轨迹 |
| `showReviewTrail` | `boolean` | `true` | 显示会话内的「审核」视图（审核轨迹 + 设置）；关闭后会话内不再出现该视图，已存记录不受影响 |
| `reviewTrailOnlyWhenEnabled` | `boolean` | `true` | 仅当 `showReviewTrail` 开启时有效：开启时插件停用即隐藏该视图；关闭则无论插件是否启用都始终显示 |
| `reviewRecordLimit` | `number` | `500` | 每会话保留的记录条数上限，超出时丢弃最旧的；`0` = 全部保留 |
| `reviewRecordMaxBytes` | `number` | `0` | 单会话记录文件的字节上限；`0` = 不限大小 |
| `reviewRecordRetention` | `'on-session-delete' \| 'keep'` | `'on-session-delete'` | 清除时机：`on-session-delete` 在会话被删除时把该会话的记录与计数一起清除；`keep` 两者都保留到手动清除 |
| `contextTurns` | `number` | `3` | 审核时携带主会话最近 N 轮历史作为背景，0 = 不携带 |
| `includeModelOutput` | `boolean` | `false` | 上下文是否附带模型输出与工具调用（工具输出永不进入上下文） |
| `includeSystemContext` | `boolean` | `false` | 上下文是否附带记忆、技能等插件/系统注入内容（标注来源） |

> 0.4 之前的 `deleteReviewerSessions` 字段仍可读取（尚未设置新字段时沿用旧值）；`reviewerPreset`
> （审核子代理预设）随子代理机制一并移除——审核请求本身不携带任何工具。

### 审批标准

审批标准是一个 markdown 文件，每次审核实时读取，**改完立即生效**：

```
$DSH_HOME 解析顺序：
1. 环境变量 DSH_HOME
2. ~/.dsh（即 $HOME/.dsh）

标准文件：$DSH_HOME/dsh-safe-tool/approval-criteria.md
默认模板：[docs/approval-criteria.md](docs/approval-criteria.md)
```

首次运行时插件会自动创建该文件（内容取默认模板）。

---

## 使用

- **会话内**：打开一个会话，页签行里与「对话 / 轨迹」同级会多出 **审核** 视图。
  - **审核轨迹** 选项卡列出本会话的审核记录（时间、工具、裁定、理由、来源），可一键清空本会话记录。
  - **设置** 选项卡就是上面的配置表，保存后立即生效。
- **顶部按钮**：会话标题栏右侧的按钮显示本会话的审批计数（通过 / 拒绝），点开可看分项并快速开关插件。
- **插件页**：插件行上的设置卡提供同一套配置，以及各会话的计数与清理入口。

插件启用后才会出现审核视图。

### 记录与计数一起清

- **审核记录**是插件自己写的文件（`$DSH_HOME/dsh-safe-tool/reviews/<sessionId>.jsonl`）；
  容量由 `reviewRecordLimit`（条数）与 `reviewRecordMaxBytes`（字节）控制，两者都可设为 `0` 表示不限制。
  超出上限时丢的是**最旧**的记录，审计用途请把上限设到足以覆盖审计周期，或设为 `0`。
- **顶部按钮上的数字**是这个会话的实时计数（总数/通过/拒绝/异常拒绝）。记录与计数描述的是同一批审核，
  因此**同一个开关、同一套清理**：默认 `reviewRecordRetention: on-session-delete`——会话被删除时两者一起清除；
  手动清理时两者也一起清除（会话内「清空记录与计数」、插件页「审批统计与审核记录」面板的清理入口）。

> dsh 没有“会话结束”这个概念：归档只是把会话移出日常工作区（仍可打开），删除会话日志是持久化层的动作。
> 插件观察到的是 `session/disposed`——**会话被删除前的收尾通知**；正常使用中（开聊、关标签页、重启 dsh）不会触发它。
> 想让记录在会话被删除后仍然留着，把 `reviewRecordRetention` 设成 `keep`。

---

## 贡献

- **提交代码**：仓库 <https://github.com/GoshawkGGGG/dsh-safe-tool>，分支与提交前请先本地跑通
  `pnpm run typecheck`、`pnpm run build`、`pnpm test`。
- **报告问题**：在仓库的 Issues 里描述复现步骤、期望行为与实际行为。
- **请求新功能**：同样在 Issues 里描述使用场景；配置项与交互的取舍也可以先在 Issue 里讨论。

---

## 许可证

MIT

---

<a id="english"></a>

# dsh-safe-tool

AI-powered command approval plugin for DeepSeek Harness. Intercepts model tool calls and asks the model dsh is already configured with whether each one is safe to run; the criteria are yours to edit, and the review trail is visible inside the session.

**[简体中文](#dsh-safe-tool) | English**

## What it does

Whether a command is safe should not be decided by the model that wants to run it. dsh-safe-tool sits on the way to every tool call and asks for a separate review of the tools you list; the verdict decides whether the command runs or is denied.

The plugin issues that review itself, on the provider/model you already configured in dsh — no subagent runs, no dsh session is created, and the reviewing model gets no tool permissions at all: it can only answer "allow / deny" with a reason.

Every review can leave a record behind: enough to look back at "why was that denied a minute ago?", or enough to keep as audit material.

## Features

- **Intercept & review**: every matching tool call is reviewed, against criteria you own
- **Reuses the host's model**: the review runs on your configured provider/model — nothing extra to set up
- **Zero tool access for the reviewer**: the review request declares no tools, so the model cannot act
- **Review trail**: a **Review** view beside Chat and Trajectory, readable and clearable
- **Keep or drop records**: nothing by default; switch it on and set the count/size limits and the retention
- **AI-to-human fallback**: when the model cannot decide, a human decides; a timeout denies
- **Live criteria**: edit the criteria file and the next review uses it — no restart
- **60s cache**: the same (session, tool, args) within 60s reuses the decision
- **Auto-allow patterns**: a regex whitelist that skips the review for known-safe commands
- **Official git install and update**: the plugin manager's git installation and its official update flow

---

## Installation

### From the Release artifact

GitHub Releases ships the CI-built plugin package. The `latest` link always resolves to the newest
release (every version-bumping push republishes):

```sh
# Install the newest artifact directly
dsh plugin --profile web add https://github.com/GoshawkGGGG/dsh-safe-tool/releases/latest/download/dsh-safe-tool.tgz

# Or download, verify, and install
sha256sum -c checksums.txt
dsh plugin --profile web add ./dsh-safe-tool.tgz
```

### From local source

```sh
cd dsh-safe-tool
pnpm install            # Install dependencies and build
dsh plugin --profile web add ./dsh-safe-tool       # Install to the web profile
dsh web --profile web                              # Start the Web UI
```

### From Git

```sh
dsh plugin --profile web add github:GoshawkGGGG/dsh-safe-tool
```

In the Web UI, use **Plugins → Add plugin** with the same address. The first install may need one
**Allow these scripts and retry** in the plugin page (the package builds its artifacts while installing).

### Updating

The plugin page's **Updates** tab lists the repository's higher versions; **Update to this version**
installs one. If the installed copy is not yet a git copy the host can replace, the same tab offers a
one-click **Convert to an updatable git install**.

---

## Configuration

The configuration is the `dsh-safe-tool` row of the composition (`cordis.patch.yml`). The plugin row is
titled **“AI Tool Approval”** in the plugin page, and the same settings live in the session's **Review**
view. Changes take effect live (the fields are volatile, so no restart is needed).

```yaml
- insert:
    - id: dsh-safe-tool
      name: 'dsh-safe-tool'
      config:
        enabled: true                              # Master switch
        timeoutMs: 30000                           # Single review timeout in ms
        maxTokens: 2048                            # Token budget of one review
        filterMode: 'deny-list'                    # 'deny-list' or 'allow-list'
        tools:                                     # Tools to review
          - 'bash'
          - 'write'
        autoAllowPatterns: []                      # Regex whitelist to bypass review
        deleteReviewRecords: true                  # Leave no review record behind
```

### Settings

| Setting | Type | Default | Meaning |
|---------|------|---------|---------|
| `enabled` | `boolean` | `true` | Master switch; when off nothing is intercepted and the in-session review view is hidden |
| `provider` | `string` | `undefined` | Provider id for the review; inherited from the session's model route by default |
| `model` | `string` | `undefined` | Model id for the review; inherited from the session's model route by default |
| `maxTokens` | `number` | `2048` | Token budget of one review request (thinking tokens included) |
| `timeoutMs` | `number` | `30000` | Timeout of one AI review; **stored in milliseconds**, edited in seconds in the settings UI (30 s = 30000) |
| `humanTimeoutMs` | `number` | `30000` | Timeout of the human fallback; **stored in milliseconds**, edited in seconds in the settings UI |
| `filterMode` | `'deny-list' \| 'allow-list'` | `'deny-list'` | deny-list intercepts the listed tools; allow-list runs only the listed tools |
| `tools` | `string[]` | `['bash', 'write']` | The tool names the filter mode works on |
| `autoAllowPatterns` | `string[]` | `[]` | Regexes matched against the arguments; a hit skips the review |
| `deleteReviewRecords` | `boolean` | `true` | Leave no record behind; switch it off to keep every review in the trail |
| `showReviewTrail` | `boolean` | `true` | Show the in-session **Review** view (trail + settings); when off the session gains no such view, saved records are unaffected |
| `reviewTrailOnlyWhenEnabled` | `boolean` | `true` | Only meaningful while `showReviewTrail` is on: when on, the view hides while the plugin is disabled; when off, the view always shows |
| `reviewRecordLimit` | `number` | `500` | Records kept per session; the oldest are dropped beyond the limit, `0` keeps every record |
| `reviewRecordMaxBytes` | `number` | `0` | Byte cap of one session's record file; `0` leaves the file unbounded |
| `reviewRecordRetention` | `'on-session-delete' \| 'keep'` | `'on-session-delete'` | When they are dropped: `on-session-delete` removes that session's records and counters together when the session is deleted; `keep` holds both until they are cleared by hand |
| `contextTurns` | `number` | `3` | How many recent turns of the session enter the review as background (0 = none) |
| `includeModelOutput` | `boolean` | `false` | Whether the context also carries the model's output and tool calls (tool output never enters it) |
| `includeSystemContext` | `boolean` | `false` | Whether the context also carries memory, skill and other plugin/system injections (labeled by source) |

> The pre-0.4 field `deleteReviewerSessions` is still read (an older profile that never set the new field
> keeps its old choice). `reviewerPreset` is gone with the subagent mechanism — the review request carries
> no tools at all.

### The criteria

The criteria are a markdown file, read on every review, so **edits take effect immediately**:

```
$DSH_HOME resolution order:
1. the DSH_HOME environment variable
2. ~/.dsh (that is, $HOME/.dsh)

criteria file: $DSH_HOME/dsh-safe-tool/approval-criteria.md
default template: [docs/approval-criteria.md](docs/approval-criteria.md)
```

The plugin creates that file on first run, from the default template.

---

## Usage

- **Inside a session**: open a session and the tab row gains a **Review** view beside Chat and Trajectory.
  - The **Review trail** tab lists this session's review records (time, tool, verdict, reason, source) and
    clears them with one button.
  - The **Settings** tab is the table above; saving applies immediately.
- **Header button**: the button at the right of the session title shows this session's approval counters
  (approved / denied); open it for the breakdown and the plugin's switch.
- **Plugin page**: the plugin row's card carries the same settings plus the per-session counters and a way to
  clear them.

The review view appears only while the plugin is enabled.

### Records and counters are cleared together

- The **review records** are files the plugin writes
  (`$DSH_HOME/dsh-safe-tool/reviews/<sessionId>.jsonl`). Capacity is controlled by `reviewRecordLimit`
  (records) and `reviewRecordMaxBytes` (bytes); both accept `0` for "no limit". Beyond a limit the **oldest**
  records are dropped, so an audit should set limits that cover the audit window, or set them to `0`.
- The numbers on the header button are that session's live counters (total / approved / denied / denied by
  error). Records and counters describe the same reviews, so **one switch clears both**: the default
  `reviewRecordRetention: on-session-delete` removes both when the session is deleted, and a manual clear
  removes both as well (the in-session "Clear records and counters" button, and the clearing entries of the
  plugin page's "Approval stats and review records" panel).

> dsh has no "session ended" concept: archiving only moves a session out of the daily workspace (it can still
> be opened), and deleting a session log is a persistence-layer action. What a plugin observes is
> `session/disposed` — **the closing notice before a session is deleted** — which normal use never triggers
> (chatting, closing a tab, restarting dsh). To keep the records after a session is deleted, set
> `reviewRecordRetention` to `keep`.

---

## Contributing

- **Code**: the repository is <https://github.com/GoshawkGGGG/dsh-safe-tool>; before you open a pull
  request, run `pnpm run typecheck`, `pnpm run build` and `pnpm test` locally.
- **Issues**: report a problem with the reproduction steps, the expected behaviour and what happened instead.
- **Feature requests**: open an issue describing the situation you need it for; configuration and interaction
  trade-offs are worth discussing there first.

---

## License

MIT
