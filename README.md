# `dsh-cluster`

基于 [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/dsh) 的 **Host 层按会话叠加（Session Overlay）** 异步分层多代理集群插件。零外部 npm 依赖，默认对旧会话完全无感，可无缝叠加在 `standard`、`redteam`、`darkroom` 等任意已有 Preset 之上。

## 核心特性

- **前台 `Main` 绝不阻塞，后台 `Plan` 独立持续调度**
  - `Main` 与 `Plan` 通过异步 Inbox + 共享状态板解耦：前台随时聊需求、问进度、发中途变更，毫秒返回不卡顿；
  - 也提供 **合体直连模式（`unified-direct`）**，不需要分离时可一键切换。
- **可控递归子代理权限树**
  - 普通 `Worker` 为叶子节点，物理拦截派生工具；
  - 特殊角色（如 `Reviewer` 复核验证、`Archivist` 整理归档）允许在 `maxDepth` 与 `allowedChildren` 白名单内继续派生下级子代理；
  - 支持用户自由新增自定义角色。
- **按角色模型与思考强度策略（锁定 / 候选池 / 区间）**
  - 自动读取本机 DSH 已配置的 Provider、Model 与每个模型真实支持的 `reasoningEfforts`；
  - 每个角色支持 **继承 / 固定锁定 / 候选池范围**，思考强度支持 **继承 / 固定档位 / `min ~ max` 区间（自动夹逼或拒绝）**，支持全局默认与单会话覆盖。
- **架构模板与硬门禁**
  - 内置 4 套开箱模板：`async-standard`、`async-strict-review`（强制 `Reviewer` 独立盲审通过才允许结单）、`unified-direct`、`redteam-async`；
  - 支持并发子代理上限（`maxConcurrent`）与总派生上限（`maxTotalNodes`）。
- **Prompt Cache 友好 + 热子代理复用 + 作用域经验隔离**
  - System Prompt 保持 **100% 静态不变**，不把动态状态/经验拼入系统前缀，保住 KV Cache 命中率；
  - 提供 `cluster_reuse` 复用 `done/idle` 同领域热子代理（接近压缩阈值或多次压缩时自动提醒换新）；
  - 经验按作用域隔离（默认 `plan_only`，`Reviewer` 强制盲审不继承 `Worker` 过程经验），按需挂载或按需检索。
- **抗污染防火墙 + 外科手术式恢复**
  - 拦截子代理拒答/风控原文，绝不向上反毒 `Plan` 和 `Main`；
  - 支持撤回未消费 Inbox、单节点作废/重派、独立重置 `Plan`、退出二次确认与交接摘要回填；
  - 会话分叉（Fork）默认隔离不串台，支持 **全新开启 / 回滚分叉前干净检查点 / 过继接管原健康 `Plan`**；
  - 支持 `Main` 纠偏快车道（`directive`）与右侧栏应急直插纠偏（自动同步通知 `Plan` & `Main`）。
- **原生 DSH UI**
  - 会话顶栏 `集群: 关` 开关胶囊 + 可拖动/一键靠左靠右停靠的「Agent 集群控制台」（代理树、经验板、Inbox/检查点、角色与模型），与 `dsh-purge`、`dsh-prompt-scope`、`dsh-pocket`、`dsh-context` 等插件零冲突共存。
- **外部 MCP 桥接（推荐：从官方 Antigravity / Codex 反向指挥 DSH）**
  - `dsh-cluster` 在 DSH 进程内启动仅限 `127.0.0.1` 的私有随机 Token 桥接（`$DSH_HOME/cluster/bridge.json`），配套零依赖标准 stdio MCP Server（`bin/dsh-mcp.js`）和零轮询反应式唤醒脚本（`bin/dsh-watch.js`）；
  - 仅对明确绑定的 DSH 会话生效（支持在 DSH「集群」页一键绑定或复制口令），支持增量精简读取、派发普通会话/集群 Plan、长耗时后台自动唤醒验收，彻底避免外部调用无头 `agy` CLI。
- **Antigravity 外援（可选，DSH 内置）**
  - 在独立面板里流式对话，按需同步 DSH 上下文，支持分叉继承、无痕回退、原生 `/compact` 压缩，也可以把 Antigravity 配为集群角色的执行引擎。
  - 若使用推荐的外部 MCP 方向，可在 `cordis.patch.yml` 中设置 `skipAgyProbe: true` 与 `disableAgyTools: true` 关闭 DSH 主动调用 `agy`。

## 安装

### 方式 1：本地开发链接（推荐）

在目标 DSH profile（如 `~/.dsh/profiles/desktop/package.json`）的 `dependencies` 中加入：

```json
"dsh-cluster": "link:/path/to/dsh-cluster"
```

并在同文件的 `dsh.profile.bundles` 末尾加入 `"dsh-cluster"`，执行一次 `pnpm install` 后重启 DSH。

### 方式 2：从 GitHub 安装

```bash
dsh plugin --profile desktop add https://github.com/yeye45/dsh-cluster/archive/refs/heads/main.tar.gz
```

## 使用

- 在新会话首页打开 **「集群」** 菜单，直接选择模板或关闭集群。选中的模板会显示在菜单入口，发送第一条消息时启用，仅本次生效。
- 在已有会话中打开 **「集群」** 标签页，选择模板后点击 **`开启集群模式`**。
- 或在聊天框使用零 token 斜杠命令：
  - `/cluster on [async-standard|async-strict-review|unified-direct|redteam-async]`
  - `/cluster off` / `/cluster drain` / `/cluster status` / `/cluster reset-plan`

### 从官方 Antigravity 通过 MCP 指挥 DSH（推荐）

在 `~/.gemini/config/mcp_config.json` 中注册本地 stdio MCP Server：

```json
{
  "mcpServers": {
    "dsh-mcp": {
      "command": "node",
      "args": ["C:/Users/eryis/multi_agent/bin/dsh-mcp.js"]
    }
  }
}
```

可选将 [skills/dsh-supervisor/SKILL.md](skills/dsh-supervisor/SKILL.md) 放入 `~/.gemini/config/skills/dsh-supervisor/SKILL.md`：
1. 在 DSH 目标会话的 **「集群」** 页点击 **「设为本工作区 MCP 绑定目标」**（或点 **「复制绑定口令」** 贴到 Antigravity 对话）；
2. 在官方 Antigravity 中正常讨论、定案，由 Antigravity 通过 `dsh_send` / `dsh_read_session` / `dsh_wait` 操控 DSH；
3. 需要长耗时监工或自动感知 DSH 新回复时，Antigravity 会仅针对已绑定会话后台拉起 `bin/dsh-watch.js`，DSH 跑完瞬间自动唤醒同一对话。

### Antigravity 登录

在 DSH 的 **Antigravity** 面板点击 **登录**，打开 Google 授权页。完成授权后，把网页上的授权码粘贴到 DSH 的登录对话框，点击 **验证**。需要支持 `acp --login` 的官方 Antigravity CLI。

### Antigravity CLI 后台设置

如果 DSH 后台启动的 `agy` 无法直连 Google，可在该 profile 的 `cordis.patch.yml` 指定已经可用的本地代理。把地址和端口替换为实际使用的值。

```yaml
- id: dsh-cluster
  config:
    agyProxy: 'http://127.0.0.1:7897'
```

这个设置仅传给插件启动的 `agy` 进程。省略时，`agy` 继承 DSH 的环境变量。

如果 Windows 在 `agy` 后台检查更新时闪出控制台，可在同一 `config` 下加 `agyDisableAutoUpdate: true`。这只关闭 DSH 启动的 `agy` 的自动更新检查，仍可在终端运行 `agy update`。

## 测试

```bash
npm test
npm run check
```

## License

MIT © yeye45
