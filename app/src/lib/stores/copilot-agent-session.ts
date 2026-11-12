import { Emitter, Disposable } from 'event-kit'
import {
  CopilotClient,
  CopilotSession,
  PermissionRequest,
  PermissionRequestResult,
  SessionConfig,
  ToolSet,
} from '@github/copilot-sdk'
import {
  canOfferSessionApproval,
  decideAgentPermission,
  summarizeAgentPermission,
} from '../copilot-agent-permissions'

const AgentClientName = 'github/desktop:agent-chat'

const WriteTools = new Set([
  'edit',
  'create',
  'apply_patch',
  'str_replace_editor',
  'edit_file',
])

export type AgentMessageKind = 'user' | 'assistant' | 'tool' | 'error'

export interface IAgentChatMessage {
  readonly id: string
  readonly kind: AgentMessageKind
  readonly text: string
  readonly toolName?: string
  readonly toolStatus?: 'running' | 'done'
}

export interface IAgentPermissionPrompt {
  readonly request: PermissionRequest
  readonly summary: string
  readonly canOfferSessionApproval: boolean
}

export interface ICopilotAgentState {
  readonly messages: ReadonlyArray<IAgentChatMessage>
  readonly streaming: string
  readonly reasoning: string
  readonly busy: boolean
  readonly permission: IAgentPermissionPrompt | null
  readonly error: string | null
}

/** Model fields captured when the SDK session is created. */
export interface IAgentModelConfig {
  readonly modelId: string
  readonly reasoningEffort?: SessionConfig['reasoningEffort']
  readonly provider?: SessionConfig['provider']
}

interface IAgentSessionFactories {
  readonly createClient: () => Promise<CopilotClient>
  readonly createSession: (
    client: CopilotClient,
    config: SessionConfig
  ) => Promise<CopilotSession>
  readonly stopClient: (client: CopilotClient) => void
}

interface IPendingPermission {
  readonly request: PermissionRequest
  readonly resolve: (result: PermissionRequestResult) => void
}

let messageCounter = 0
const nextId = (prefix: string) => `${prefix}-${++messageCounter}`

/**
 * One long-lived Copilot agent conversation for a repository. The SDK
 * runtime reads and writes the working directory once the user approves.
 */
export class CopilotAgentSession {
  private readonly emitter = new Emitter()
  private client: CopilotClient | null = null
  private session: CopilotSession | null = null
  private unsubscribe: (() => void) | null = null
  private pendingPermission: IPendingPermission | null = null
  private connecting: Promise<void> | null = null
  private messages: IAgentChatMessage[] = []
  private streaming = ''
  private reasoning = ''
  private busy = false
  private error: string | null = null
  private changedPaths = new Set<string>()
  private modelConfig: IAgentModelConfig = { modelId: 'auto' }
  /** Model key of the SDK session that is connected or being connected. */
  private appliedModelKey: string | null = null
  private runtimeGeneration = 0
  public readonly createdAt = new Date()

  public constructor(
    public readonly repositoryPath: string,
    private readonly factories: IAgentSessionFactories,
    private readonly onWorkspaceChanged: (paths: ReadonlyArray<string>) => void
  ) {}

  public get state(): ICopilotAgentState {
    return {
      messages: this.messages,
      streaming: this.streaming,
      reasoning: this.reasoning,
      busy: this.busy,
      permission:
        this.pendingPermission === null
          ? null
          : {
              request: this.pendingPermission.request,
              summary: summarizeAgentPermission(this.pendingPermission.request),
              canOfferSessionApproval: canOfferSessionApproval(
                this.pendingPermission.request
              ),
            },
      error: this.error,
    }
  }

  public get isEmpty() {
    return this.messages.length === 0 && !this.busy
  }

  /** The first line of the first prompt, without the editor context hint. */
  public get title() {
    const first = this.messages.find(m => m.kind === 'user')
    if (first === undefined) {
      return 'New chat'
    }
    const line = first.text.split('\n')[0].trim()
    return line.length > 0 ? line : 'New chat'
  }

  public onDidChange(fn: () => void): Disposable {
    return this.emitter.on('change', fn)
  }

  private changed() {
    this.emitter.emit('change')
  }

  /**
   * Remembers the model for the next SDK session. A live session is
   * disconnected so the following message is created with the new model.
   * The local transcript is kept.
   */
  public async setModel(config: IAgentModelConfig) {
    const nextKey = agentModelKey(config)
    this.modelConfig = config
    if (this.appliedModelKey !== null && this.appliedModelKey !== nextKey) {
      await this.dropRuntime()
    }
  }

  public notifyError(message: string) {
    this.pushError(message)
  }

  public async send(prompt: string) {
    const text = prompt.trim()
    if (text.length === 0 || this.busy) {
      return
    }
    // Captured before connect. A model change leaves the SDK session null
    // while the local messages are still here.
    const earlier = this.session === null ? this.earlierConversation() : ''
    try {
      await this.ensureSession()
    } catch (e) {
      log.error('Copilot agent: unable to start session', e)
      this.pushError(e instanceof Error ? e.message : `${e}`)
      return
    }
    const session = this.session
    if (session === null) {
      return
    }
    this.messages = [
      ...this.messages,
      { id: nextId('user'), kind: 'user', text },
    ]
    this.streaming = ''
    this.reasoning = ''
    this.busy = true
    this.error = null
    this.changedPaths = new Set()
    this.changed()
    const promptForModel = earlier.length > 0 ? `${earlier}\n\n${text}` : text
    try {
      await session.send({ prompt: promptForModel })
    } catch (e) {
      this.busy = false
      this.pushError(e instanceof Error ? e.message : `${e}`)
    }
  }

  public async abort() {
    if (this.pendingPermission !== null) {
      this.respondToPermission({ kind: 'reject', feedback: 'Stopped.' })
    }
    try {
      await this.session?.abort()
    } catch (e) {
      log.warn('Copilot agent: failed to abort the turn', e)
    }
    this.busy = false
    this.flushStreaming()
    this.changed()
  }

  public respondToPermission(result: PermissionRequestResult) {
    const pending = this.pendingPermission
    if (pending === null) {
      return
    }
    if (
      result.kind === 'approve-once' ||
      result.kind === 'approve-for-session'
    ) {
      this.rememberWritePath(pending.request)
    }
    pending.resolve(result)
    this.pendingPermission = null
    this.changed()
  }

  public async reset() {
    await this.dispose()
    this.messages = []
    this.streaming = ''
    this.reasoning = ''
    this.busy = false
    this.error = null
    this.changed()
  }

  public async dispose() {
    this.runtimeGeneration++
    this.appliedModelKey = null
    if (this.pendingPermission !== null) {
      this.pendingPermission.resolve({ kind: 'user-not-available' })
      this.pendingPermission = null
    }
    this.unsubscribe?.()
    this.unsubscribe = null
    await this.session?.disconnect().catch(() => {})
    this.session = null
    if (this.client !== null) {
      this.factories.stopClient(this.client)
      this.client = null
    }
    this.connecting = null
  }

  private async ensureSession() {
    if (this.session !== null) {
      return
    }
    if (this.connecting !== null) {
      await this.connecting
      return
    }
    this.connecting = this.connect()
    try {
      await this.connecting
    } finally {
      this.connecting = null
    }
  }

  private async connect() {
    const generation = this.runtimeGeneration
    const model = this.modelConfig
    this.appliedModelKey = agentModelKey(model)
    const client = await this.factories.createClient()
    if (generation !== this.runtimeGeneration) {
      this.factories.stopClient(client)
      return
    }
    this.client = client
    let session: CopilotSession
    try {
      session = await this.createAgentSession(client, model)
    } catch (e) {
      if (this.client === client) {
        this.client = null
      }
      if (generation === this.runtimeGeneration) {
        this.appliedModelKey = null
      }
      this.factories.stopClient(client)
      throw e
    }
    if (generation !== this.runtimeGeneration) {
      await session.disconnect().catch(() => {})
      if (this.client === client) {
        this.client = null
        this.factories.stopClient(client)
      }
      return
    }
    this.session = session
    this.unsubscribe = session.on(event => this.onEvent(event))
  }

  private async dropRuntime() {
    this.runtimeGeneration++
    this.appliedModelKey = null
    if (this.pendingPermission !== null) {
      this.pendingPermission.resolve({
        kind: 'reject',
        feedback: 'Model changed.',
      })
      this.pendingPermission = null
    }
    const session = this.session
    const client = this.client
    this.unsubscribe?.()
    this.unsubscribe = null
    this.session = null
    this.client = null
    this.connecting = null
    this.busy = false
    this.flushStreaming()
    try {
      await session?.abort()
    } catch (e) {
      log.warn('Copilot agent: failed to abort the turn', e)
    }
    await session?.disconnect().catch(() => {})
    if (client !== null) {
      this.factories.stopClient(client)
    }
    this.changed()
  }

  /** User and assistant text from this chat, for a session on a new model. */
  private earlierConversation(): string {
    const lines = new Array<string>()
    for (const message of this.messages) {
      if (message.kind === 'user') {
        lines.push(`User: ${message.text}`)
      } else if (message.kind === 'assistant') {
        lines.push(`Assistant: ${message.text}`)
      }
    }
    if (lines.length === 0) {
      return ''
    }
    let body = lines.join('\n\n')
    const max = 24000
    if (body.length > max) {
      body = body.slice(body.length - max)
    }
    return `Earlier conversation in this chat:\n\n${body}\n\nThe user's next message is:`
  }

  private createAgentSession(client: CopilotClient, model: IAgentModelConfig) {
    return this.factories.createSession(client, {
      clientName: AgentClientName,
      model: model.modelId,
      ...(model.reasoningEffort !== undefined
        ? { reasoningEffort: model.reasoningEffort }
        : {}),
      ...(model.provider !== undefined ? { provider: model.provider } : {}),
      workingDirectory: this.repositoryPath,
      streaming: true,
      enableHostGitOperations: true,
      enableFileChangeTracking: true,
      enableSessionStore: false,
      availableTools: new ToolSet().addBuiltIn([
        'view',
        'grep',
        'glob',
        'bash',
        'powershell',
        'edit',
        'create',
        'ask_user',
      ]),
      systemMessage: {
        mode: 'append',
        content:
          'You are the GitHub Copilot agent inside GitHub Desktop. The working directory is this repository. Edit files on disk; the user will review them in the editor and the Changes list.',
      },
      onPermissionRequest: request => this.onPermissionRequest(request),
    })
  }

  private onPermissionRequest(request: PermissionRequest) {
    const decided = decideAgentPermission(this.repositoryPath, request)
    if (decided !== null) {
      if (decided.kind === 'approve-once') {
        this.rememberWritePath(request)
      }
      return decided
    }
    return new Promise<PermissionRequestResult>(resolve => {
      this.pendingPermission = { request, resolve }
      this.changed()
    })
  }

  private onEvent(event: { type: string; data?: any; id?: string }) {
    switch (event.type) {
      case 'assistant.message_delta':
        this.streaming += event.data?.deltaContent ?? ''
        this.changed()
        return
      case 'assistant.reasoning_delta':
        this.reasoning += event.data?.deltaContent ?? ''
        this.changed()
        return
      case 'assistant.message':
        this.streaming = ''
        this.reasoning = ''
        if (typeof event.data?.content === 'string' && event.data.content) {
          this.messages = [
            ...this.messages,
            {
              id: event.id ?? nextId('assistant'),
              kind: 'assistant',
              text: event.data.content,
            },
          ]
        }
        this.changed()
        return
      case 'tool.execution_start': {
        const toolName = `${event.data?.toolName ?? 'tool'}`
        this.rememberToolPath(toolName, event.data?.arguments)
        this.messages = [
          ...this.messages,
          {
            id: event.data?.toolCallId ?? nextId('tool'),
            kind: 'tool',
            text: toolTitle(toolName, event.data),
            toolName,
            toolStatus: 'running',
          },
        ]
        this.changed()
        return
      }
      case 'tool.execution_complete': {
        const id = event.data?.toolCallId
        this.messages = this.messages.map(message =>
          message.kind === 'tool' && message.id === id
            ? { ...message, toolStatus: 'done' }
            : message
        )
        this.changed()
        return
      }
      case 'session.idle':
        this.busy = false
        this.flushStreaming()
        this.emitWorkspaceChanged()
        this.changed()
        return
      case 'session.error':
        this.busy = false
        this.pushError(event.data?.message ?? 'Copilot agent error')
        return
      default:
        return
    }
  }

  private flushStreaming() {
    if (this.streaming.trim().length === 0) {
      this.streaming = ''
      this.reasoning = ''
      return
    }
    this.messages = [
      ...this.messages,
      {
        id: nextId('assistant'),
        kind: 'assistant',
        text: this.streaming,
      },
    ]
    this.streaming = ''
    this.reasoning = ''
  }

  private pushError(text: string) {
    this.error = text
    this.messages = [
      ...this.messages,
      { id: nextId('error'), kind: 'error', text },
    ]
    this.changed()
  }

  private rememberWritePath(request: PermissionRequest) {
    if (request.kind === 'write') {
      this.changedPaths.add(request.fileName)
    }
  }

  private rememberToolPath(toolName: string, args: unknown) {
    if (
      !WriteTools.has(toolName) ||
      args === null ||
      typeof args !== 'object'
    ) {
      return
    }
    const record = args as Record<string, unknown>
    for (const key of ['path', 'fileName', 'file_path']) {
      const value = record[key]
      if (typeof value === 'string' && value.length > 0) {
        this.changedPaths.add(value)
      }
    }
  }

  private emitWorkspaceChanged() {
    if (this.changedPaths.size === 0) {
      this.onWorkspaceChanged([])
      return
    }
    const paths = [...this.changedPaths]
    this.changedPaths = new Set()
    this.onWorkspaceChanged(paths)
  }
}

function agentModelKey(config: IAgentModelConfig): string {
  const provider = config.provider
  return [
    config.modelId,
    config.reasoningEffort ?? '',
    provider === undefined ? '' : JSON.stringify(provider),
  ].join('\u0000')
}

function toolTitle(toolName: string, data: any): string {
  const args = data?.arguments
  if (args !== null && typeof args === 'object') {
    const path = args.path ?? args.fileName ?? args.file_path ?? args.pattern
    if (typeof path === 'string' && path.length > 0) {
      return `${toolName} ${path}`
    }
    const command = args.command ?? args.cmd
    if (typeof command === 'string' && command.length > 0) {
      return `${toolName} ${command}`
    }
  }
  return data?.toolTitle ?? toolName
}
