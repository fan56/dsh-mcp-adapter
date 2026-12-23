/**
 * Optional Tier-A `ctx.uiSurface` integration for `dsh-opentui`.
 *
 * Zero new dependencies: structural shapes only, Cordis 4-safe lookup via
 * `ctx.get('uiSurface')` with `try/catch` around direct property fallback,
 * and namespace isolation via `forPlugin('@aiwayds/dsh-mcp-adapter')`.
 *
 * @module ui-surface
 */

export type UiTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'error' | 'muted'

export interface UiStatusSpec {
  id: string
  text: string
  tone?: UiTone
}

export interface UiActionSpec {
  id: string
  label: string
}

export type UiBlockSpec =
  | { kind: 'text'; text: string; tone?: UiTone }
  | { kind: 'kv'; rows: Array<{ key: string; value: string }> }
  | { kind: 'table'; columns: string[]; rows: string[][] }

export interface UiPanelRegistration {
  id: string
  title: string
  tabs?: Array<{ id: string; label: string }>
  activeTab?: string
  blocks: UiBlockSpec[]
  actions?: UiActionSpec[]
  onTab?: (tabId: string) => void
  onAction?: (actionId: string) => void
}

export interface UiDisposable {
  dispose(): void
}

export interface UiPanelHandle extends UiDisposable {
  update?(next: Partial<UiPanelRegistration>): void
  open?(): void
}

export interface UiSurfaceLike {
  forPlugin?(name: string): UiSurfaceLike
  setStatus?(spec: UiStatusSpec): UiDisposable | undefined
  clearStatus?(id: string): void
  registerPanel?(spec: UiPanelRegistration): UiPanelHandle | undefined
  removePanel?(id: string): void
  openPanel?(id: string): void
}

export interface MountedUiSurface {
  readonly active: boolean
  refresh(): void
  openPanel(): void
  dispose(): void
}

export interface McpServerSnapshot {
  id: string
  tools: number
  folded: number
  kept: number
  disabled: boolean
}

export interface McpUiSnapshot {
  prefix: string
  foldCarrier: string
  metaToolsLive: boolean
  totalTools: number
  foldedTools: number
  keptTools: number
  servers: McpServerSnapshot[]
  usageCalls: number
  usageErrors: number
  usageTools: number
  serverAllowlist: string[]
  keepList: string[]
  disabledServers: string[]
}

const PLUGIN_NAME = '@aiwayds/dsh-mcp-adapter'
const STATUS_ID = 'status'
const PANEL_ID = 'overview'
const TAB_SERVERS = 'servers'
const TAB_POLICY = 'policy'

/** Safely resolve and scope the optional `uiSurface` service (Cordis 4-safe). */
export function resolveUiSurface(ctx: unknown, pluginName: string = PLUGIN_NAME): UiSurfaceLike | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined
  const host = ctx as { get?: (key: string) => unknown; uiSurface?: unknown }
  let candidate: unknown
  if (typeof host.get === 'function') {
    try {
      candidate = host.get('uiSurface')
    } catch {
      candidate = undefined
    }
  }
  if (!candidate) {
    try {
      candidate = host.uiSurface
    } catch {
      candidate = undefined
    }
  }
  if (!candidate || typeof candidate !== 'object') return undefined
  const surface = candidate as UiSurfaceLike
  if (typeof surface.forPlugin === 'function') {
    try {
      return surface.forPlugin(pluginName)
    } catch {
      return surface
    }
  }
  return surface
}

/** Build the footer status pill spec from the current MCP adapter snapshot. */
export function buildMcpStatusSpec(snap: McpUiSnapshot): UiStatusSpec {
  const serverCount = snap.servers.length
  const text = serverCount > 0 || snap.foldedTools > 0
    ? `MCP ${serverCount}s/${snap.foldedTools}t`
    : 'MCP 0t'
  return {
    id: STATUS_ID,
    text,
    tone: snap.metaToolsLive ? 'accent' : 'muted',
  }
}

/** Build declarative blocks for one tab of the MCP Adapter panel. */
export function buildMcpPanelBlocks(snap: McpUiSnapshot, tabId: string = TAB_SERVERS): UiBlockSpec[] {
  if (tabId === TAB_POLICY) {
    return [
      {
        kind: 'kv',
        rows: [
          { key: 'Prefix', value: snap.prefix },
          { key: 'Fold carrier', value: snap.foldCarrier },
          { key: 'Meta-tools live', value: snap.metaToolsLive ? 'yes' : 'no' },
          { key: 'Usage calls', value: String(snap.usageCalls) },
          { key: 'Usage errors', value: String(snap.usageErrors) },
          { key: 'Used tools', value: String(snap.usageTools) },
          { key: 'Server allowlist', value: snap.serverAllowlist.length > 0 ? snap.serverAllowlist.join(', ') : '(all)' },
          { key: 'Keep list', value: snap.keepList.length > 0 ? snap.keepList.join(', ') : '(none)' },
          { key: 'Disabled servers', value: snap.disabledServers.length > 0 ? snap.disabledServers.join(', ') : '(none)' },
        ],
      },
      {
        kind: 'text',
        text: 'Use /mcp disable <id> or /mcp enable <id> to toggle servers.',
        tone: 'muted',
      },
    ]
  }

  const blocks: UiBlockSpec[] = [
    {
      kind: 'kv',
      rows: [
        { key: 'Servers', value: String(snap.servers.length) },
        { key: 'Total tools', value: String(snap.totalTools) },
        { key: 'Folded tools', value: String(snap.foldedTools) },
        { key: 'Kept direct', value: String(snap.keptTools) },
      ],
    },
  ]
  if (snap.servers.length > 0) {
    blocks.push({
      kind: 'table',
      columns: ['Server', 'Tools', 'Folded', 'Kept', 'State'],
      rows: snap.servers.slice(0, 20).map(s => [
        s.id,
        String(s.tools),
        String(s.folded),
        String(s.kept),
        s.disabled ? 'disabled' : 'active',
      ]),
    })
  } else {
    blocks.push({
      kind: 'text',
      text: 'No MCP tools discovered yet.',
      tone: 'muted',
    })
  }
  return blocks
}

/**
 * Mount the optional status pill and 2-tab panel onto `ctx.uiSurface`.
 * Returns a no-op handle when no UI surface is present.
 */
export function mountUiSurface(options: { ctx: unknown; getSnapshot: () => McpUiSnapshot }): MountedUiSurface {
  const surface = resolveUiSurface(options.ctx, PLUGIN_NAME)
  if (!surface || (typeof surface.setStatus !== 'function' && typeof surface.registerPanel !== 'function')) {
    return {
      active: false,
      refresh() {},
      openPanel() {},
      dispose() {},
    }
  }

  let activeTab = TAB_SERVERS
  let statusHandle: UiDisposable | undefined
  let panelHandle: UiPanelHandle | undefined

  const pushStatus = (): void => {
    try {
      if (typeof surface.setStatus === 'function') {
        statusHandle = surface.setStatus(buildMcpStatusSpec(options.getSnapshot()))
      }
    } catch {
      // Never break prompt assembly over UI rendering.
    }
  }

  const pushPanel = (open: boolean = false): void => {
    try {
      const snap = options.getSnapshot()
      const payload: Partial<UiPanelRegistration> = {
        id: PANEL_ID,
        title: 'MCP Adapter',
        tabs: [
          { id: TAB_SERVERS, label: 'Servers & Tools' },
          { id: TAB_POLICY, label: 'Policy & Usage' },
        ],
        activeTab,
        blocks: buildMcpPanelBlocks(snap, activeTab),
        actions: [{ id: 'refresh', label: 'Refresh' }],
      }
      if (panelHandle?.update) panelHandle.update(payload)
      if (open) {
        if (panelHandle?.open) panelHandle.open()
        else surface.openPanel?.(PANEL_ID)
      }
    } catch {
      // Never break prompt assembly over UI rendering.
    }
  }

  pushStatus()
  if (typeof surface.registerPanel === 'function') {
    try {
      panelHandle = surface.registerPanel({
        id: PANEL_ID,
        title: 'MCP Adapter',
        tabs: [
          { id: TAB_SERVERS, label: 'Servers & Tools' },
          { id: TAB_POLICY, label: 'Policy & Usage' },
        ],
        activeTab,
        blocks: buildMcpPanelBlocks(options.getSnapshot(), activeTab),
        actions: [{ id: 'refresh', label: 'Refresh' }],
        onTab: tabId => {
          activeTab = tabId === TAB_POLICY ? TAB_POLICY : TAB_SERVERS
          pushPanel(false)
        },
        onAction: actionId => {
          if (actionId === 'refresh') {
            pushStatus()
            pushPanel(false)
          }
        },
      })
    } catch {
      panelHandle = undefined
    }
  }

  return {
    active: true,
    refresh() {
      pushStatus()
      pushPanel(false)
    },
    openPanel() {
      pushStatus()
      pushPanel(true)
    },
    dispose() {
      try {
        panelHandle?.dispose()
      } catch {}
      try {
        statusHandle?.dispose()
      } catch {}
      try {
        if (!panelHandle) surface.removePanel?.(PANEL_ID)
      } catch {}
      try {
        if (!statusHandle) surface.clearStatus?.(STATUS_ID)
      } catch {}
    },
  }
}
