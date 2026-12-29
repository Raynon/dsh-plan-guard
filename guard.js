/**
 * Pure rules for the plan-body guard.
 *
 * The guard only answers one question for a confirmation card: can a visible
 * plan body be found either in the same assistant message or in the card's
 * `detail` field? It does not judge plan quality, completeness, or order.
 */

export const TARGET_AGENT_PRESET = 'standard'
export const CONFIRM_APPROVE = '确认执行本方案'
export const CONFIRM_SKIP = '跳过'

/**
 * Normalize a configured or session cwd for comparison. Slash style and
 * trailing slashes are ignored; Windows-style paths are also compared
 * case-insensitively, while POSIX paths retain case.
 */
export function normalizePath(value) {
  if (typeof value !== 'string') return ''
  let normalized = value.trim().replace(/\\/g, '/')
  if (normalized === '') return ''
  const windowsStyle = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')
  if (normalized !== '/' && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '')
  }
  if (normalized === '') return ''
  return windowsStyle ? normalized.toLowerCase() : normalized
}

/**
 * The guard applies only to ordinary top-level standard-preset Agents working
 * in the configured workspace. PTC, other presets, subagents, and other
 * workspaces keep their original behavior.
 */
export function isTargetAgent(agent, targetCwd) {
  const normalizedTargetCwd = normalizePath(targetCwd)
  if (normalizedTargetCwd === '') return false
  const header = agent?.session?.header
  if (!header || header.agentPreset !== TARGET_AGENT_PRESET || header.origin === 'subagent') return false
  return typeof header.cwd === 'string' && normalizePath(header.cwd) === normalizedTargetCwd
}

/** A plan confirmation is exactly the two fixed choices, in either order. */
export function isConfirmationQuestion(question) {
  const options = question?.options
  if (!Array.isArray(options) || options.length !== 2) return false
  const labels = options.map(option => option?.label)
  return labels.includes(CONFIRM_APPROVE) && labels.includes(CONFIRM_SKIP)
}

/** Only ordinary visible text blocks count; reasoning and tool-call arguments do not. */
export function hasVisibleText(message) {
  if (!Array.isArray(message?.content)) return false
  return message.content.some(block =>
    block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
}

/**
 * Find the committed assistant message that owns this tool call.
 *
 * PTC nested calls use `<root>:ptc:<n>` as their call id while the assistant
 * message records only the outer `run_code` call id, so accept the root id too.
 */
export function findToolCallMessage(messages, callId, rootCallId) {
  const ids = new Set([callId, rootCallId].filter(id => typeof id === 'string' && id.length > 0))
  if (!Array.isArray(messages) || ids.size === 0) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    if (message.content.some(block => block?.type === 'tool-call' && ids.has(block.id))) return message
  }
  return undefined
}

/**
 * Inspect a batch of questions. A batch containing any confirmation card is
 * blocked as a whole when any such card lacks both allowed forms of plan body.
 * Generic questions are never inspected or blocked by this rule.
 */
export function inspectConfirmationQuestions(questions, messages, callId, rootCallId) {
  const confirmations = Array.isArray(questions) ? questions.filter(isConfirmationQuestion) : []
  if (confirmations.length === 0) {
    return { required: false, allowed: true, hasVisibleText: false, missingQuestionIds: [] }
  }
  const message = findToolCallMessage(messages, callId, rootCallId)
  const visibleBody = hasVisibleText(message)
  const missingQuestionIds = confirmations
    .filter(question => !(visibleBody || hasNonEmptyText(question.detail)))
    .map(question => question.id ?? '(missing id)')
  return {
    required: true,
    allowed: missingQuestionIds.length === 0,
    hasVisibleText: visibleBody,
    missingQuestionIds,
  }
}

function hasNonEmptyText(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export class PlanBodyRequiredError extends Error {
  constructor(missingQuestionIds) {
    super('Plan confirmation blocked: a confirmation card (options "确认执行本方案" and "跳过") cannot be shown without a visible plan body. No card was shown. Write the full plan as ordinary assistant text in the same message, or put it in the question\'s "detail" field; then include the two options and call ask_user_question again.')
    this.name = 'PlanBodyRequiredError'
    this.code = 'PLAN_BODY_REQUIRED'
    this.missingQuestionIds = missingQuestionIds
  }
}

/** Throw before userQuestions.ask() when a confirmation card has no plan body. */
export function assertPlanBody(questions, { messages, callId, rootCallId } = {}) {
  const result = inspectConfirmationQuestions(questions, messages, callId, rootCallId)
  if (!result.allowed) throw new PlanBodyRequiredError(result.missingQuestionIds)
  return result
}
