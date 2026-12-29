import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONFIRM_APPROVE,
  CONFIRM_SKIP,
  PlanBodyRequiredError,
  assertPlanBody,
  findToolCallMessage,
  hasVisibleText,
  inspectConfirmationQuestions,
  isConfirmationQuestion,
  isTargetAgent,
} from '../guard.js'

const TARGET_CWD = 'C:\\work\\team-workspace'

const targetHeader = { cwd: TARGET_CWD, agentPreset: 'standard' }
const targetAgent = (overrides = {}) => ({ session: { header: { ...targetHeader, ...overrides } } })
const confirmQuestion = (overrides = {}) => ({
  id: 'confirm',
  question: '确认执行本方案吗？',
  options: [{ label: CONFIRM_APPROVE }, { label: CONFIRM_SKIP }],
  ...overrides,
})
const toolCall = (callId = 'call-1') => ({
  type: 'tool-call',
  id: callId,
  name: 'ask_user_question',
  arguments: { questions: [{ options: [{ label: CONFIRM_APPROVE }, { label: CONFIRM_SKIP }] }] },
})
const assistantMessage = (callId, blocks = []) => ({ role: 'assistant', content: [...blocks, toolCall(callId)] })

const pluginModule = await import('../index.js')

function makeEffectContext() {
  const cleanups = []
  return {
    effect(fn) {
      const cleanup = fn()
      let done = false
      const dispose = () => {
        if (done) return
        done = true
        if (typeof cleanup === 'function') return cleanup()
      }
      cleanups.push(dispose)
      return dispose
    },
    disposeAll() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }
}

function makeAgentScope() {
  const base = makeEffectContext()
  const registrations = []
  return {
    ...base,
    tools: {
      register(definition) {
        const entry = { definition, active: true }
        registrations.push(entry)
        return () => { entry.active = false }
      },
    },
    installed() {
      return registrations.filter(entry => entry.active).map(entry => entry.definition)
    },
  }
}

function makeHarness(initialAgents = []) {
  const agents = [...initialAgents]
  const listeners = new Map()
  const effects = makeEffectContext()
  const askCalls = []
  const userQuestions = {
    calls: askCalls,
    async ask(request) {
      askCalls.push(request)
      return { answers: request.questions.map(question => ({ id: question.id, selected: [CONFIRM_APPROVE] })) }
    },
  }
  const ctx = {
    agents: { list: () => agents },
    userQuestions,
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    effect: effects.effect,
    emit(event, payload) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
    },
    dispose: () => effects.disposeAll(),
  }
  const addAgent = (header, messages = []) => {
    const scope = makeAgentScope()
    const agent = {
      session: {
        header,
        deriveMessages: () => messages,
      },
      ctx: scope,
    }
    agents.push(agent)
    return { agent, scope, messages }
  }
  return { ctx, userQuestions, askCalls, addAgent, listeners }
}

const targetMessages = () => ({
  messages: [assistantMessage('call-1')],
  exec: { callId: 'call-1', agent: { session: { header: targetHeader } }, signal: new AbortController().signal },
  questions: [confirmQuestion()],
})

test('target gate requires the exact workspace, standard preset, and a non-subagent', () => {
  assert.equal(isTargetAgent(targetAgent(), TARGET_CWD), true)
  assert.equal(isTargetAgent(targetAgent({ cwd: 'c:/work/TEAM-WORKSPACE/' }), TARGET_CWD), true)
  assert.equal(isTargetAgent(targetAgent({ agentPreset: 'ptc' }), TARGET_CWD), false)
  assert.equal(isTargetAgent(targetAgent({ cwd: 'C:\\work\\other-workspace' }), TARGET_CWD), false)
  assert.equal(isTargetAgent(targetAgent({ cwd: 'C:\\work\\team-workspace-2' }), TARGET_CWD), false)
  assert.equal(isTargetAgent(targetAgent({ origin: 'subagent' }), TARGET_CWD), false)
  assert.equal(isTargetAgent({ session: {} }, TARGET_CWD), false)
  assert.equal(isTargetAgent(undefined, TARGET_CWD), false)
  assert.equal(isTargetAgent(targetAgent(), ''), false)
  assert.equal(isTargetAgent(targetAgent(), undefined), false)
  assert.equal(isTargetAgent(targetAgent({ cwd: '/srv/work/Team' }), '/srv/work/Team'), true)
  assert.equal(isTargetAgent(targetAgent({ cwd: '/srv/work/Team' }), '/srv/work/team'), false)
})

test('empty targetCwd disables the guard and a relative targetCwd is rejected', () => {
  const disabled = makeHarness()
  const agent = disabled.addAgent({ ...targetHeader })
  pluginModule.apply(disabled.ctx, { targetCwd: '' })
  assert.equal(agent.scope.installed().length, 0)
  disabled.ctx.dispose()

  const rejected = makeHarness()
  rejected.addAgent({ ...targetHeader })
  assert.throws(
    () => pluginModule.apply(rejected.ctx, { targetCwd: 'relative/workspace' }),
    /config\.targetCwd must be an absolute path/,
  )
})

test('only the exact two-option confirmation is a confirmation card', () => {
  assert.equal(isConfirmationQuestion(confirmQuestion()), true)
  assert.equal(isConfirmationQuestion({
    ...confirmQuestion(),
    options: [{ label: CONFIRM_SKIP }, { label: CONFIRM_APPROVE }],
  }), true)
  assert.equal(isConfirmationQuestion(confirmQuestion({ options: [{ label: CONFIRM_APPROVE }] })), false)
  assert.equal(isConfirmationQuestion(confirmQuestion({
    options: [{ label: CONFIRM_APPROVE }, { label: CONFIRM_SKIP }, { label: '其他' }],
  })), false)
  assert.equal(isConfirmationQuestion({
    ...confirmQuestion(),
    options: [{ label: '是' }, { label: '否' }],
  }), false)
  assert.equal(isConfirmationQuestion(confirmQuestion({ options: undefined })), false)
})

test('visible same-message text allows a confirmation card without detail', () => {
  const messages = [assistantMessage('call-1', [{ type: 'text', text: '## 方案\n\n这是完整方案正文。' }])]
  assert.equal(hasVisibleText(messages[0]), true)
  assert.deepEqual(assertPlanBody([confirmQuestion()], { messages, callId: 'call-1' }), {
    required: true,
    allowed: true,
    hasVisibleText: true,
    missingQuestionIds: [],
  })
})

test('PTC nested call finds its visible text through the outer root call id', () => {
  const message = assistantMessage('call-root', [{ type: 'text', text: '## 方案\n\n写在 run_code 同一条助手消息里。' }])
  const messages = [message]
  assert.equal(findToolCallMessage(messages, 'call-root:ptc:1'), undefined)
  assert.equal(findToolCallMessage(messages, 'call-root:ptc:1', 'call-root'), message)
  assert.equal(findToolCallMessage(messages, 'call-root:ptc:2', 'call-root'), message)
  assert.deepEqual(assertPlanBody([confirmQuestion()], {
    messages,
    callId: 'call-root:ptc:1',
    rootCallId: 'call-root',
  }), {
    required: true,
    allowed: true,
    hasVisibleText: true,
    missingQuestionIds: [],
  })
})

test('PTC nested execute uses the root id to allow visible message text without detail', async () => {
  const harness = makeHarness()
  const target = harness.addAgent({ ...targetHeader })
  target.messages.push(assistantMessage('call-root', [
    { type: 'text', text: '## 假方案\n\n这段可见正文足以放行确认卡。' },
  ]))
  pluginModule.apply(harness.ctx, { targetCwd: TARGET_CWD })
  const [definition] = target.scope.installed()
  await definition.execute({ questions: [confirmQuestion({ id: 'manual-card-1' })] }, {
    callId: 'call-root:ptc:1',
    rootCallId: 'call-root',
    agent: target.agent,
    signal: new AbortController().signal,
  })
  assert.equal(harness.askCalls.length, 1)
  assert.equal(harness.askCalls[0].questions[0].detail, undefined)
})

test('non-empty detail allows a confirmation card without message text', () => {
  const messages = [assistantMessage('call-1')]
  const question = confirmQuestion({ detail: '## 方案\n\n正文放在 detail 中。' })
  assert.doesNotThrow(() => assertPlanBody([question], { messages, callId: 'call-1' }))
})

test('missing body is blocked before ask, and the error tells the model how to recover', () => {
  const messages = [assistantMessage('call-1')]
  let error
  try {
    assertPlanBody([confirmQuestion({ id: 'confirm-empty' })], { messages, callId: 'call-1' })
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof PlanBodyRequiredError)
  assert.equal(error.code, 'PLAN_BODY_REQUIRED')
  assert.deepEqual(error.missingQuestionIds, ['confirm-empty'])
  assert.match(error.message, /No card was shown/)
  assert.match(error.message, /same message/)
  assert.match(error.message, /detail/)
  assert.match(error.message, /call ask_user_question again/)
  const details = inspectConfirmationQuestions([confirmQuestion()], messages, 'call-1')
  assert.equal(details.required, true)
  assert.equal(details.allowed, false)
})

test('whitespace-only text and detail are both empty', () => {
  const messages = [assistantMessage('call-1', [{ type: 'text', text: ' \n\t ' }])]
  assert.throws(
    () => assertPlanBody([confirmQuestion({ detail: ' \n ' })], { messages, callId: 'call-1' }),
    PlanBodyRequiredError,
  )
})

test('text from an earlier assistant message does not allow the current bare card', () => {
  const previous = { role: 'assistant', content: [{ type: 'text', text: '上一轮已经给出过正文。' }] }
  const messages = [previous, assistantMessage('call-1')]
  assert.throws(() => assertPlanBody([confirmQuestion()], { messages, callId: 'call-1' }), PlanBodyRequiredError)
})

test('reasoning blocks and tool-call arguments do not count as visible text', () => {
  const message = assistantMessage('call-1', [
    { type: 'reasoning', text: '这里只有内部推理。' },
  ])
  assert.equal(hasVisibleText(message), false)
  assert.throws(
    () => assertPlanBody([confirmQuestion()], { messages: [message], callId: 'call-1' }),
    PlanBodyRequiredError,
  )
  const withArguments = [{
    role: 'assistant',
    content: [{
      ...toolCall('call-1'),
      arguments: { text: '方案只出现在工具参数里。', questions: [{ detail: 'detail 在参数里但模型没传给卡片。' }] },
    }],
  }]
  assert.throws(
    () => assertPlanBody([confirmQuestion()], { messages: withArguments, callId: 'call-1' }),
    PlanBodyRequiredError,
  )
})

test('user-role text is not an assistant plan body', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '用户消息里的文字不算方案正文。' }] },
    assistantMessage('call-1'),
  ]
  assert.throws(() => assertPlanBody([confirmQuestion()], { messages, callId: 'call-1' }), PlanBodyRequiredError)
})

test('a batch with any bare confirmation is blocked as a whole', () => {
  const messages = [assistantMessage('call-1')]
  const questions = [
    confirmQuestion({ id: 'with-detail', detail: '第一张有正文。' }),
    confirmQuestion({ id: 'bare-card' }),
  ]
  let error
  try {
    assertPlanBody(questions, { messages, callId: 'call-1' })
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof PlanBodyRequiredError)
  assert.deepEqual(error.missingQuestionIds, ['bare-card'])
  assert.doesNotThrow(() => assertPlanBody(questions, {
    messages: [assistantMessage('call-1', [{ type: 'text', text: '整批共享的方案正文。' }])],
    callId: 'call-1',
  }))
})

test('generic questions remain unaffected even without message text or detail', () => {
  const generic = [{ id: 'choose', question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }]
  const messages = [assistantMessage('call-1')]
  assert.deepEqual(inspectConfirmationQuestions(generic, messages, 'call-1'), {
    required: false,
    allowed: true,
    hasVisibleText: false,
    missingQuestionIds: [],
  })
  assert.doesNotThrow(() => assertPlanBody(generic, { messages, callId: 'call-1' }))
})

test('the owning assistant message is selected by the exact tool call id', () => {
  const older = assistantMessage('call-old', [{ type: 'text', text: '旧正文。' }])
  const current = assistantMessage('call-new')
  const messages = [older, current]
  assert.equal(findToolCallMessage(messages, 'call-new'), current)
  assert.equal(findToolCallMessage(messages, 'missing'), undefined)
  assert.equal(findToolCallMessage(messages, ''), undefined)
  assert.throws(
    () => assertPlanBody([confirmQuestion()], { messages, callId: 'call-new' }),
    PlanBodyRequiredError,
  )
})

test('host plugin installs only on target agents and cleans registrations on dispose', () => {
  const harness = makeHarness()
  const original = harness.addAgent({ ...targetHeader })
  const ptc = harness.addAgent({ ...targetHeader, agentPreset: 'ptc' })
  const other = harness.addAgent({ ...targetHeader, cwd: 'C:\\work\\elsewhere' })
  const subagent = harness.addAgent({ ...targetHeader, origin: 'subagent' })

  pluginModule.apply(harness.ctx, { targetCwd: TARGET_CWD })
  assert.equal(original.scope.installed().length, 1)
  assert.equal(original.scope.installed()[0].name, 'ask_user_question')
  assert.equal(ptc.scope.installed().length, 0)
  assert.equal(other.scope.installed().length, 0)
  assert.equal(subagent.scope.installed().length, 0)

  const later = harness.addAgent({ ...targetHeader })
  harness.ctx.emit('agent/created', { agent: later.agent })
  assert.equal(later.scope.installed().length, 1)
  harness.ctx.emit('agent/created', { agent: later.agent })
  assert.equal(later.scope.installed().length, 1)

  harness.ctx.emit('agent/disposed', { agent: later.agent })
  assert.equal(later.scope.installed().length, 0)

  harness.ctx.dispose()
  assert.equal(original.scope.installed().length, 0)
  assert.equal((harness.listeners.get('agent/created') ?? new Set()).size, 0)
})

test('blocked confirmation never calls userQuestions.ask; allowed calls do and pass detail through', async () => {
  const harness = makeHarness()
  const original = harness.addAgent({ ...targetHeader })
  original.messages.push(assistantMessage('call-blocked'), assistantMessage('call-allowed', [
    { type: 'text', text: '## 方案\n\n这里是方案正文。' },
  ]))
  pluginModule.apply(harness.ctx, { targetCwd: TARGET_CWD })
  const [definition] = original.scope.installed()
  assert.ok(definition)

  const blockedArgs = { questions: [confirmQuestion({ id: 'blocked' })] }
  await assert.rejects(
    definition.execute(blockedArgs, {
      callId: 'call-blocked',
      agent: original.agent,
      signal: new AbortController().signal,
    }),
    PlanBodyRequiredError,
  )
  assert.equal(harness.askCalls.length, 0)

  const allowedArgs = {
    questions: [confirmQuestion({ id: 'allowed', detail: '可选补充说明。' })],
  }
  const result = await definition.execute(allowedArgs, {
    callId: 'call-allowed',
    agent: original.agent,
    signal: new AbortController().signal,
  })
  assert.equal(harness.askCalls.length, 1)
  assert.equal(harness.askCalls[0].questions[0].detail, '可选补充说明。')
  assert.equal(harness.askCalls[0].questions[0].multiSelect, undefined)
  assert.deepEqual(result, { answers: [{ id: 'allowed', selected: [CONFIRM_APPROVE] }] })
})
