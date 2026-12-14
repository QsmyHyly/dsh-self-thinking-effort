/**
 * 思考强度工具：让智能体把本次对话后续模型请求的思考强度改成指定等级。
 *
 * 强度是模型请求级别的参数。工具本身在旧强度下执行，写入新的选择后，
 * 从下一个模型步骤开始生效，并在会话里保持到再次调用或会话结束。
 */

import { randomUUID } from 'node:crypto'

/** 模型可见的工具名。 */
export const TOOL_NAME = 'set_thinking_effort'

/** 标准 DSH 思考档位，顺序即界面与提示里的展示顺序；实际支持的档位由当前模型决定。 */
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'default']

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    effort: {
      type: 'string',
      enum: EFFORTS,
      description: '新的思考强度：off 完全关闭思考；minimal、low、medium、high、xhigh、max 依次增强；default 清除显式设置，恢复当前模型路由的默认强度。实际支持的档位由当前模型决定。',
    },
  },
  required: ['effort'],
}

const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    思考强度: { type: 'string', description: '已写入的思考强度（default 表示恢复默认）。' },
    模型: { type: 'string', description: '当前路由的模型 id。' },
    生效: { type: 'string', description: '新强度开始生效的位置。' },
  },
  required: ['思考强度', '模型', '生效'],
}

const DESCRIPTION = [
  '调整你自己后续模型请求的思考强度，可以完全关闭思考（off）。',
  '设置从下一个模型步骤开始生效，并在这次对话里一直保持到再次调用本工具；用户的新消息不会自动恢复强度。',
  '需要分析、规划、权衡时用 high 或 max；计划已定、开始按计划调用工具时用 off 或 low；其他模型还可使用 minimal、medium、xhigh 等自身支持的档位；需要恢复默认时用 default。',
  '从关闭思考切回开启思考时，会自动插入一条上下文提示并继续下一步，避免 DeepSeek 因历史缺少思考块而报错。',
  '只接受当前模型支持的等级，不支持时会返回可用等级。',
].join('')

/**
 * Build a user-role notice message.
 * @param text - the model-visible notice text.
 * @param summary - a bounded one-line account for the conversation UI.
 * @returns a fresh user message.
 */
function noticeMessage(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'thinking-effort',
      form: 'notice',
      summary,
    },
  }
}

/**
 * Build the user-role notice that breaks the tool loop after off -> on.
 *
 * DeepSeek rejects a thinking-enabled request that ends with tool results when
 * an earlier assistant tool call has no thinking block. Appending a user-role
 * notice after the tool result makes the next request start a new segment, so
 * the thinking-enabled model can continue without a 400. The notice is logged
 * in the session and survives resume.
 * @param effort - the newly selected effort label.
 * @returns a fresh user message for `exec.deferContext()`.
 */
function wakeContext(effort) {
  return noticeMessage(
    '[思考强度：已切换到 ' + effort + ' 并生效。请继续当前任务；set_thinking_effort 这次调用已完成。]',
    '思考强度已切换到 ' + effort + '，继续当前任务',
  )
}

/**
 * Build the notice used when a provider rejects the request for missing thinking blocks.
 * @returns a fresh user message that ends the outbound history with a user turn.
 */
function recoveryContext() {
  return noticeMessage(
    '[自动恢复：上一次请求因历史缺少思考块被 API 拒绝。已补发本条上下文并自动重试；请继续当前任务，不要重复已成功的工具调用。]',
    '检测到缺少思考块，自动补发上下文并重试',
  )
}

/**
 * Whether a provider failure is the DeepSeek missing-thinking passback rejection.
 * @param failure - normalized provider failure.
 * @returns true for the 400 error this plugin can recover from.
 */
export function isMissingThinkingFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (message === '') return false
  if (failure.code !== 'INVALID_REQUEST' && failure.status !== 400) return false
  return /content\[\]\.thinking|reasoning_content/i.test(message)
    && /must be passed back|missing required parameter/i.test(message)
}

/**
 * Build the request-error listener that recovers once per step from a
 * missing-thinking rejection by appending a user-role notice and retrying.
 * @param options - optional warning logger.
 * @returns a waterfall listener for `agent/request-error`.
 */
export function createAutoRecovery(options = {}) {
  const handled = new WeakMap()
  const log = typeof options.log === 'function' ? options.log : () => {}
  return async function onRequestError(payload, next) {
    const { agent, failure, turn, step, signal } = payload
    if (signal?.aborted || !isMissingThinkingFailure(failure)) return next()
    if (agent === undefined || agent.session === undefined) return next()
    const key = turn + ':' + step
    if (handled.get(agent) === key) return next()
    try {
      agent.session.append('user/message', recoveryContext(), { surfaceOp: 'append' })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log('could not append recovery context: ' + reason)
      return next()
    }
    handled.set(agent, key)
    log('retrying a request rejected for missing thinking blocks')
    return { kind: 'retry' }
  }
}

/**
 * Build the registry-ready tool definition.
 * @param options - `resolveModelInfo(provider, model, signal)` for effort validation.
 * @returns a tool definition the tools registry accepts.
 */
export function createThinkingEffortTool(options) {
  const resolveModelInfo = options.resolveModelInfo
  const proactiveWake = options.proactiveWake !== false

  return {
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT,
      render(_args, value) {
        return [{
          type: 'text',
          text: value['思考强度'] === 'default'
            ? '已恢复模型默认思考强度（' + value['模型'] + '），从下一步开始生效。'
            : '后续模型请求的思考强度已设为 ' + value['思考强度'] + '（' + value['模型'] + '），从下一步开始生效。',
        }]
      },
    },
    async execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(TOOL_NAME + '：需要参数对象 { effort }')
      }
      for (const key of Object.keys(args)) {
        if (key !== 'effort') {
          throw new Error(TOOL_NAME + '：不支持的参数 "' + key + '"（只支持 effort）')
        }
      }
      const effort = args.effort
      if (typeof effort !== 'string' || !EFFORTS.includes(effort)) {
        throw new Error(TOOL_NAME + '：effort 必须是 ' + EFFORTS.join(' / ') + ' 之一')
      }

      const agent = exec.agent
      if (agent === undefined) {
        throw new Error(TOOL_NAME + '：当前调用不属于任何智能体会话')
      }
      const current = agent.model.current()
      if (current === undefined) {
        throw new Error(TOOL_NAME + '：当前会话还没有选定模型')
      }

      let info
      let infoError
      try {
        info = await resolveModelInfo(current.provider, current.model, exec.signal)
      } catch (error) {
        if (effort !== 'default') {
          const reason = error instanceof Error ? error.message : String(error)
          throw new Error(TOOL_NAME + '：无法读取当前模型的思考强度能力：' + reason)
        }
        infoError = error
      }
      const levels = info === undefined || info.reasoning === undefined ? [] : info.reasoning.efforts
      if (effort !== 'default') {
        if (levels.length === 0) {
          throw new Error(TOOL_NAME + '：当前模型 ' + current.model + ' 没有提供可调的思考强度')
        }
        if (!levels.some(level => level.id === effort)) {
          throw new Error(
            TOOL_NAME + '：当前模型 ' + current.model + ' 不支持 ' + effort
            + '，可用：' + levels.map(level => level.id).join(' / '),
          )
        }
      }

      // The assistant message that called this tool used the step's fixed
      // request effort. Use its resolved header to decide whether thinking was
      // off when this tool call was generated.
      const header = typeof agent.session?.requestHeader === 'function'
        ? agent.session.requestHeader()
        : undefined
      const stepEffort = header?.config?.reasoningEffort ?? current.reasoningEffort
      const currentEffective = stepEffort ?? (info?.reasoning?.defaultEffort)
      const targetEffort = effort === 'default'
        ? (info?.reasoning?.defaultEffort)
        : effort
      const wasOff = currentEffective === 'off'
      const nowThinks = targetEffort === undefined || targetEffort !== 'off'

      agent.model.select(effort === 'default'
        ? { provider: current.provider, model: current.model }
        : { provider: current.provider, model: current.model, reasoningEffort: effort })

      if (proactiveWake && wasOff && nowThinks && typeof exec.deferContext === 'function') {
        const label = effort === 'default'
          ? (targetEffort ?? (infoError === undefined ? '默认强度' : '模型默认强度'))
          : effort
        exec.deferContext(wakeContext(label))
      }

      return { 思考强度: effort, 模型: current.model, 生效: '下一步' }
    },
  }
}

/**
 * Mount the tool when the tools and llm services exist.
 * @param ctx - Cordis context.
 */
export function apply(ctx, rawConfig) {
  const config = Config(rawConfig)
  ctx.inject(['tools', 'llm'], (subCtx) => {
    if (subCtx.tools === undefined || typeof subCtx.tools.register !== 'function') return
    if (subCtx.llm === undefined || typeof subCtx.llm.resolveModelInfo !== 'function') return
    const tool = createThinkingEffortTool({
      resolveModelInfo: (provider, model, signal) => subCtx.llm.resolveModelInfo(provider, model, signal),
      proactiveWake: config.proactiveWake,
    })
    subCtx.effect(
      () => subCtx.tools.register(tool),
      'thinking-effort: ' + TOOL_NAME + ' tool',
    )
  })
  if (config.autoRecover) {
    ctx.on('agent/request-error', createAutoRecovery({
      log: (message) => {
        if (ctx.logger !== undefined) ctx.logger.warn('thinking-effort: ' + message)
      },
    }))
  }
}

/** Standard-schema validation for the plugin config. */
export function Config(raw) {
  const value = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const bool = (key) => typeof value[key] === 'boolean' ? value[key] : true
  return {
    proactiveWake: bool('proactiveWake'),
    autoRecover: bool('autoRecover'),
  }
}

Config['~standard'] = {
  version: 1,
  vendor: 'thinking-effort',
  validate(value) {
    return { value: Config(value) }
  },
}
