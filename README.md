# dsh-plan-guard

一个 DeepSeek Harness（DSH）的纯 Host 插件：在配置的工作区的 `standard` 会话中，为 `ask_user_question` 的“确认执行本方案 / 跳过”确认卡做宿主侧守卫。若一次确认调用既没有同一条助手消息里可见的正文，也没有随问题附带的 `detail` 内容，宿主会在卡片出现前拒绝这次调用。

它只检查“有没有正文”，不评价方案质量、内容结构或字数，也不改变卡片和正文的显示顺序。

## 行为

- 仅对同时满足以下条件的 Agent 生效：
  - `session.header.cwd` 与插件配置的 `targetCwd` 匹配（按规范化后的路径字符串比较；Windows 盘符和 UNC 路径不区分大小写，POSIX 路径区分大小写）；
  - `session.header.agentPreset` 为 `standard`；
  - 不是 `origin: subagent` 的子代理。
- `targetCwd` 必须是绝对路径；留空时守卫关闭，相对路径会在插件加载时被拒绝。
- 只检查选项恰为 `确认执行本方案` 和 `跳过` 的确认问题。
- 以下两项至少一项成立时放行：
  1. 发起调用的同一条助手消息里有非空、可见的 `text` 内容；
  2. 该确认问题带有非空的 `detail`，它会在通用问题卡中显示在按钮之前。
- 两项都不成立时，在调用 `userQuestions.ask` 之前抛出 `PlanBodyRequiredError`（`PLAN_BODY_REQUIRED`）。卡片不会出现，模型会收到工具错误，可以补上正文后重试。
- 普通问题、其它选项组合、非目标工作区、其它 Agent preset 和子代理保持内置工具的行为。目标 `standard` 会话即使经 PTC `run_code` 调用 `ask_user_question`，也会用外层调用的 `rootCallId` 找到同一条助手消息并接受同样检查。
- 不修改内置 `dsh-tool-ask-user`、任何预设、全局规则或目标工作区文件；替换只发生在符合条件的 Agent 作用域里。

## 配置

唯一配置项是插件行上的 `config.targetCwd`（字符串，默认 `""`，即关闭守卫）。把它设为要保护的 worktree 的绝对路径；不要设置为本仓库源码目录，除非你确实想保护该目录。示例（替换为实际路径）：

```yaml
config:
  targetCwd: 'C:\work\your-workspace'
```

插件目前不提供独立的设置页；以 DSH profile 中该插件行的 `config.targetCwd` 为准。修改配置后按其所在版本的配置重载规则生效。

## 范围与限制

- 在 DSH `0.4.0-rc.1` 上开发与测试，其它版本未验证。DSH 升级后若工具或事件契约发生变化，插件可能需要适配；遇到不兼容时请先停用。
- 路径比较不解析符号链接、挂载别名或其它等价路径。
- 只识别现行固定的选项对，不兼容旧选项变体；也不检查 `question`、`header`、推理内容或工具参数中的方案。
- 不检查“正文先出现还是卡片先出现”的界面顺序，不要求正文必须独立成气泡，不判断方案是否完整。`detail` 与同一条助手消息正文任意一项非空即可。
- 原生 `exit_plan_mode` 的计划复核路径不经过本插件；它由 DSH 自己把计划正文放在 `detail` 中。

## 文件

- `index.js`：Host 插件入口，读取配置并按目标 Agent 安装替换后的 `ask_user_question` 工具。
- `guard.js`：无 I/O 的规则函数。
- `package.json`：DSH bundle 清单，无第三方依赖、无需构建。
- `cordis.patch.yml`：向 profile 根插入 `plan-guard` 行。
- `test/guard.test.mjs`（发布包内）：Node.js 内置测试运行器的规则与生命周期测试。
- `LICENSE`：MIT 许可。
- `.gitignore`：本地忽略规则。

## 安装与停用

将本仓库作为 DSH bundle 安装到当前 profile，并启用条目 `include:plan-guard`（模块 `@local/dsh-plan-guard`）。安装和启用会修改 profile 的插件配置，请先确认影响范围。

安装后设置该插件行的 `config.targetCwd`。一个配置只覆盖一个工作区；要保护多个工作区，需要在各自 profile 中分别安装并配置。

停用或移除该 bundle 后，内置 `ask_user_question` 自动恢复；本插件没有覆盖或改写内置文件。

## 测试

在发布包根目录运行：

```sh
node --test test/guard.test.mjs
```

## 许可

MIT，见 [LICENSE](LICENSE)。
