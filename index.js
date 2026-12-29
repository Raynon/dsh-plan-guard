/**
 * Host-only plugin: in the configured workspace's standard Agents, replace the
 * built-in `ask_user_question` tool with the same tool plus a host-side check
 * that a confirmation card cannot be shown without a visible plan body.
 *
 * The definition is written in the plain host-tool shape (no package imports)
 * so a workspace-linked local bundle resolves from its own directory.
 */
import { isAbsolute } from 'node:path'
import {
  assertPlanBody,
  isTargetAgent,
  CONFIRM_APPROVE,
  CONFIRM_SKIP,
} from './guard.js'

export const name = 'plan-guard'
export const inject = ['tools', 'agents', 'userQuestions']

const skippedAnswerGuidance = 'An answer item with empty selected and no custom means the user skipped that question: '
  + 'continue without it, do not ask it again, and do not treat the skip as permission.'

const description = 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. '
  + `For a confirmation question with the two options "${CONFIRM_APPROVE}" and "${CONFIRM_SKIP}", the host requires a visible plan body: write the full plan as ordinary assistant text in the same message, or put it in that question's non-empty "detail" field. A confirmation card with neither is rejected and no card is shown; add the plan and call ask_user_question again. `
  + skippedAnswerGuidance

const parameters = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      description: 'Questions to ask the user before continuing.',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string', description: 'Stable id for this question; echoed in the answer.' },
          question: { type: 'string', description: 'The specific question to ask the user.' },
          detail: {
            type: 'string',
            description: 'Supporting detail rendered above the options, such as the complete plan in Markdown. For a confirmation question, include the full plan here unless the same assistant message already has visible plan text. A card with neither is rejected.',
          },
          header: {
            type: 'string',
            description: 'Optional short heading for the question, such as "Confirm" or "Choose Mode".',
          },
          options: {
            type: 'array',
            description: 'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                label: { type: 'string', description: 'Short user-facing option label.' },
                description: { type: 'string', description: 'One sentence explaining the tradeoff or impact.' },
              },
              required: ['label'],
            },
          },
          multi_select: {
            type: 'boolean',
            description: 'Whether the user may select more than one option. Defaults to false.',
          },
        },
        required: ['id', 'question'],
      },
    },
  },
  required: ['questions'],
}

const output = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      answers: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            selected: { type: 'array', items: { type: 'string' } },
            custom: { type: 'string' },
          },
          required: ['id', 'selected'],
        },
      },
    },
    required: ['answers'],
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function invalid(message) {
  throw new Error(`Invalid ask_user_question arguments: ${message}`)
}

/** The host-tool shape is not wrapped by defineTool, so validate its public fields here. */
function validateInput(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) invalid('arguments must be an object')
  if (!Array.isArray(args.questions)) invalid('questions must be an array')
  for (const [index, question] of args.questions.entries()) {
    const where = `questions[${index}]`
    if (question === null || typeof question !== 'object' || Array.isArray(question)) invalid(`${where} must be an object`)
    if (typeof question.id !== 'string') invalid(`${where}.id must be a string`)
    if (typeof question.question !== 'string') invalid(`${where}.question must be a string`)
    if (question.detail !== undefined && typeof question.detail !== 'string') invalid(`${where}.detail must be a string`)
    if (question.header !== undefined && typeof question.header !== 'string') invalid(`${where}.header must be a string`)
    if (question.multi_select !== undefined && typeof question.multi_select !== 'boolean') invalid(`${where}.multi_select must be a boolean`)
    if (question.options !== undefined) {
      if (!Array.isArray(question.options)) invalid(`${where}.options must be an array`)
      for (const [optionIndex, option] of question.options.entries()) {
        const optionWhere = `${where}.options[${optionIndex}]`
        if (option === null || typeof option !== 'object' || Array.isArray(option)) invalid(`${optionWhere} must be an object`)
        if (typeof option.label !== 'string') invalid(`${optionWhere}.label must be a string`)
        if (option.description !== undefined && typeof option.description !== 'string') invalid(`${optionWhere}.description must be a string`)
      }
    }
  }
}

function askUserQuestionDefinition(ctx, targetCwd) {
  return {
    name: 'ask_user_question',
    host: 'independent',
    description,
    parameters,
    output,
    async execute(args, exec) {
      validateInput(args)
      if (exec.agent === undefined || isTargetAgent(exec.agent, targetCwd)) {
        assertPlanBody(args.questions, {
          messages: exec.agent?.session?.deriveMessages() ?? [],
          callId: exec.callId,
          rootCallId: exec.rootCallId,
        })
      }
      const result = await ctx.userQuestions.ask({
        questions: args.questions.map(question => ({
          id: question.id,
          question: question.question,
          ...question.detail !== undefined ? { detail: question.detail } : {},
          ...question.header !== undefined ? { header: question.header } : {},
          ...question.options !== undefined ? { options: question.options } : {},
          ...question.multi_select !== undefined ? { multiSelect: question.multi_select } : {},
        })),
        ...exec.agent !== undefined ? { agent: exec.agent } : {},
        signal: exec.signal,
      })
      return {
        answers: result.answers.map(answer => ({
          id: answer.id,
          selected: [...answer.selected],
          ...answer.custom !== undefined ? { custom: answer.custom } : {},
        })),
      }
    },
  }
}

function resolveTargetCwd(config) {
  const raw = config?.targetCwd
  if (raw === undefined) return ''
  if (typeof raw !== 'string') throw new Error('plan-guard: config.targetCwd must be a string')
  const targetCwd = raw.trim()
  if (targetCwd === '') return ''
  if (!isAbsolute(targetCwd)) throw new Error('plan-guard: config.targetCwd must be an absolute path')
  return targetCwd
}

export function apply(ctx, config) {
  const targetCwd = resolveTargetCwd(config)
  const installations = new Map()

  const install = (agent) => {
    if (!isTargetAgent(agent, targetCwd) || installations.has(agent)) return
    const dispose = agent.ctx.effect(() => {
      const definition = askUserQuestionDefinition(ctx, targetCwd)
      return agent.ctx.tools.register(definition)
    }, 'plan-guard: ask_user_question')
    installations.set(agent, dispose)
  }

  const remove = (agent) => {
    const dispose = installations.get(agent)
    if (dispose === undefined) return
    installations.delete(agent)
    dispose()
  }

  const offCreated = ctx.on('agent/created', ({ agent }) => { install(agent) })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { remove(agent) })

  for (const agent of ctx.agents.list()) install(agent)

  ctx.effect(() => () => {
    offCreated()
    offDisposed()
    for (const agent of [...installations.keys()]) remove(agent)
  }, 'plan-guard: lifecycle')
}
