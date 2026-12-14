# 思考强度（dsh-self-thinking-effort）

> DSH 插件：给智能体一个 `set_thinking_effort` 工具，让它**自己调整后续请求的思考强度**。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

A DSH plugin that gives the agent a `set_thinking_effort` tool, so it can change its own thinking effort for later model requests — including turning thinking completely off, and automatically recovering when a provider rejects a request because of missing thinking blocks.

## 功能

给智能体一个 `set_thinking_effort` 工具：在对话中调整它**自己后续模型请求**的思考强度。设置从工具执行后的下一步开始生效，并在这次对话里保持到再次调用本工具；用户的新消息不会自动恢复强度。

## 安装

```sh
dsh plugin --profile web add github:QsmyHyly/dsh-self-thinking-effort
```

安装后在对话里让模型调用 `set_thinking_effort` 即可，例如把 `effort` 设为 `high`、`low` 或 `off`。

## 用法

模型在需要分析、规划、取舍前调用 `set_thinking_effort`，把 `effort` 设为 `high` 或 `max`；计划已定、开始按计划调用常规工具时设为 `off`（完全关闭思考）或 `low`；需要恢复当前模型路由的默认强度时设为 `default`。

工具覆盖 DSH 的标准档位 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`，但只接受当前模型实际提供的等级。DeepSeek 路由通常提供 `off`、`low`、`high`、`max`；其他模型如果声明了 `medium`、`minimal`、`xhigh` 等档位也可以直接使用。不支持时工具会返回可用等级，不会改动设置。

## 边界

- 调整思考强度的是**模型请求**，不是工具执行本身。调用本工具的那一步仍按旧强度生成，新强度从下一步开始；同一步里的其他工具调用不受影响。
- 工具只改当前会话的选择：它会写入会话的 `model/selection` 事件，页面上的模型胶囊读取同一份选择，所以会跟着更新；它不改「新对话默认」或其他会话、子智能体。
- 模型没有可调等级时，`effort` 取 `off` / `low` / `high` / `max` 会报错并列出可用等级；`default` 总是允许，用来清除显式设置。
- 从 `off` 切回开启思考时，工具会自动在工具结果后插入一条用户角色的上下文提示，相当于自动补发一条唤醒消息。这是为了避开 DeepSeek 的 `content[].thinking ... must be passed back` 400：关闭思考时生成的助手消息没有思考块，若下一步仍以工具结果结尾，请求会被拒绝。插入提示后，请求不再以工具结果结尾，开启思考的模型可以继续；之后普通工具循环实测恢复正常。
- 如果仍遇到「历史缺少思考块」的 400（例如其他模型/网关不返回 reasoning，或跨提供方历史），插件会监听 `agent/request-error`：识别到这类错误时，追加一条用户角色的自动恢复提示并重试一次当前步骤。每个 `turn/step` 只自动重试一次；重试仍失败就把原始错误交回上层。插件不修改已有历史消息。
- 每个会话各自保存选择；新会话使用模型路由/预设的默认强度。
- 子智能体有自己的会话与选择，互不影响。

## 配置

插件行的 `config` 支持两个开关，默认都开启：

```yaml
config:
  proactiveWake: true   # off → 开启思考时主动补一条上下文提示，避免 400
  autoRecover: true     # 识别到缺少思考块的 400 时，自动补上下文并重试一次
```

关闭 `proactiveWake` 后，off → 开启思考仍可能先遇到一次 400，但 `autoRecover` 会兜底。两者都关闭则退回原始行为：需要用户手动补发一条消息恢复。

## 图标

插件实际导出 `icon.png`（256×256、透明底）。`icon.svg` 是同一张图的矢量源文件，修改后需要重新导出 PNG。dsh-go 原生插件页目前只解码 PNG/JPEG/WebP 的图标数据，不显示 SVG；Web 插件管理页没有这个限制。

## 作者

- GitHub：[QsmyHyly](https://github.com/QsmyHyly)
- 哔哩哔哩：奇思妙语胡言乱语（[UID 1525999910](https://space.bilibili.com/1525999910)）

## License

[MIT](./LICENSE)
