import { describe, it } from 'node:test'
import assert from 'node:assert'
import type {
  CopilotClient,
  CopilotSession,
  SessionConfig,
} from '@github/copilot-sdk'
import { CopilotAgentSession } from '../../src/lib/stores/copilot-agent-session'

function createHarness() {
  const configs: SessionConfig[] = []
  const prompts: string[] = []

  const session = new CopilotAgentSession(
    '/repo',
    {
      createClient: async () => ({} as CopilotClient),
      createSession: async (_client: CopilotClient, config: SessionConfig) => {
        configs.push(config)
        let emit: (event: {
          type: string
          data?: unknown
          id?: string
        }) => void = () => {}
        const runtime = {
          on(
            handler: (event: {
              type: string
              data?: unknown
              id?: string
            }) => void
          ) {
            emit = handler
            return () => {}
          },
          async send(options: { prompt: string }) {
            prompts.push(options.prompt)
            emit({
              type: 'assistant.message',
              id: 'assistant-1',
              data: { content: 'ok' },
            })
            emit({ type: 'session.idle' })
          },
          async abort() {},
          async disconnect() {},
        }
        return runtime as unknown as CopilotSession
      },
      stopClient: () => {},
    },
    () => {}
  )

  return { session, configs, prompts }
}

describe('copilot agent session', () => {
  it('creates the SDK session with the selected model', async () => {
    const { session, configs, prompts } = createHarness()

    await session.setModel({ modelId: 'gpt-test', reasoningEffort: 'low' })
    await session.send('hello')

    assert.equal(configs.length, 1)
    assert.equal(configs[0].model, 'gpt-test')
    assert.equal(configs[0].reasoningEffort, 'low')
    assert.equal(prompts[0], 'hello')
  })

  it('sends the earlier conversation after the model changes', async () => {
    const { session, configs, prompts } = createHarness()

    await session.setModel({ modelId: 'gpt-a' })
    await session.send('hello')
    await session.setModel({ modelId: 'gpt-b' })
    await session.send('next')

    assert.equal(configs.length, 2)
    assert.equal(configs[1].model, 'gpt-b')
    assert.match(prompts[1], /User: hello/)
    assert.match(prompts[1], /Assistant: ok/)
    assert.match(prompts[1], /next/)
    assert.equal(prompts[1].includes('Earlier conversation'), true)
  })
})
