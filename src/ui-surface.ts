/**
 * Optional Tier-A `ctx.uiSurface` integration for `dsh-opentui` (`@aiwayds/dsh-ui-protocol` v1).
 *
 * Zero new dependencies: structural shapes only, Cordis 4-safe lookup via
 * `ctx.get('uiSurface')` with `try/catch` around direct property fallback,
 * and namespace isolation via `forPlugin('@aiwayds/dsh-mcp-adapter')`.
 *
 * @module ui-surface
 */

export type UiTone = 'base' | 'muted' | 'accent' | 'success' | 'warning' | 'danger' | 'code'

export interface UiDisposable {
  dispose(): void
}

export interface UiActionSpec {
  readonly id: string
  readonly label: string
  readonly tone?: 'primary' | 'ghost' | 'danger'
}

export interface UiStatusSpec {
  readonly id: string
  readonly text: string
  readonly tone?: UiTone
  readonly priority?: number
  readonly align?: 'left' | 'right'
}

export type UiBlockSpec =
  | { readonly type: 'text'; readonly text: string; readonly tone?: UiTone; readonly bold?: boolean }
  | { readonly type: 'kv'; readonly rows: readonly { readonly key: string; readonly value: string; readonly tone?: UiTone }[] }
  | { readonly type: 'table'; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: 'tabs'; readonly activeId?: string; readonly tabs: readonly { readonly id: string; readonly title: string; readonly body: readonly UiBlockSpec[] }[] }

export interface UiPanelRegistration {
  readonly id: string
  readonly title: string
  readonly size?: 'medium' | 'large' | 'xlarge' | 'full'
  readonly blocks?: readonly UiBlockSpec[]
  readonly actions?: readonly UiActionSpec[]
  onAction?(actionId: string, payload?: unknown, sessionId?: string): unknown | Promise<unknown>
}

export interface UiSurfaceLike {
  forPlugin?(pluginId: string): UiSurfaceLike
  registerStatus(def: UiStatusSpec): UiDisposable
  registerPanel(def: UiPanelRegistration): UiDisposable
  openPanel(panelId: string, params?: Record<string, unknown>): void
  updatePanel(panelId: string, patch: { title?: string; blocks?: readonly UiBlockSpec[]; actions?: readonly UiActionSpec[] }): void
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
  const svc = candidate as Partial<UiSurfaceLike>
  if (
    typeof svc.registerStatus !== 'function' ||
    typeof svc.registerPanel !== 'function' ||
    typeof svc.openPanel !== 'function' ||
    typeof svc.updatePanel !== 'function'
  ) {
    return undefined
  }
  if (typeof svc.forPlugin === 'function') {
    try {
      const scoped = svc.forPlugin(pluginName)
      if (scoped && typeof scoped === 'object') return scoped
    } catch {
      return svc as UiSurfaceLike
    }
  }
  return svc as UiSurfaceLike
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

/** Build declarative `UiBlock[]` for one tab or the tabbed panel body. */
export function buildMcpPanelBlocks(snap: McpUiSnapshot, tabId?: string): UiBlockSpec[] {
  const serversBody: UiBlockSpec[] = [
    {
      type: 'kv',
      rows: [
        { key: 'Servers', value: String(snap.servers.length) },
        { key: 'Total tools', value: String(snap.totalTools) },
        { key: 'Folded tools', value: String(snap.foldedTools) },
        { key: 'Kept direct', value: String(snap.keptTools) },
      ],
    },
  ]
  if (snap.servers.length > 0) {
    serversBody.push({
      type: 'table',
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
    serversBody.push({
      type: 'text',
      text: 'No MCP tools discovered yet.',
      tone: 'muted',
    })
  }

  const policyBody: UiBlockSpec[] = [
    {
      type: 'kv',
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
      type: 'text',
      text: 'Use /mcp disable <id> or /mcp enable <id> to toggle servers.',
      tone: 'muted',
    },
  ]

  if (tabId === 'servers') return serversBody
  if (tabId === 'policy') return policyBody
  return [
    {
      type: 'tabs',
      activeId: 'servers',
      tabs: [
        { id: 'servers', title: 'Servers & Tools', body: serversBody },
        { id: 'policy', title: 'Policy & Usage', body: policyBody },
      ],
    },
  ]
}

/**
 * Mount the optional status pill and 2-tab panel onto `ctx.uiSurface`.
 * Returns a no-op handle when no UI surface is present.
 */
export function mountUiSurface(options: { ctx: unknown; getSnapshot: () => McpUiSnapshot }): MountedUiSurface {
  const surface = resolveUiSurface(options.ctx, PLUGIN_NAME)
  if (!surface) {
    return {
      active: false,
      refresh() {},
      openPanel() {},
      dispose() {},
    }
  }

  let statusHandle: UiDisposable | undefined
  let panelHandle: UiDisposable | undefined
  let disposed = false

  const pushStatus = (): void => {
    if (disposed) return
    try {
      statusHandle = surface.registerStatus(buildMcpStatusSpec(options.getSnapshot()))
    } catch {
      // Never break prompt assembly over UI rendering.
    }
  }

  const pushPanel = (): void => {
    if (disposed) return
    try {
      surface.updatePanel(PANEL_ID, {
        title: 'MCP Adapter',
        blocks: buildMcpPanelBlocks(options.getSnapshot()),
      })
    } catch {
      // Never break prompt assembly over UI rendering.
    }
  }

  pushStatus()
  try {
    panelHandle = surface.registerPanel({
      id: PANEL_ID,
      title: 'MCP Adapter',
      size: 'large',
      blocks: buildMcpPanelBlocks(options.getSnapshot()),
      actions: [{ id: 'refresh', label: 'Refresh', tone: 'ghost' }],
      onAction: actionId => {
        if (actionId === 'refresh') {
          pushStatus()
          pushPanel()
        }
        return { ok: true }
      },
    })
  } catch {
    panelHandle = undefined
  }

  return {
    active: true,
    refresh() {
      pushStatus()
      pushPanel()
    },
    openPanel() {
      pushStatus()
      pushPanel()
      try {
        surface.openPanel(PANEL_ID)
      } catch {}
    },
    dispose() {
      disposed = true
      try {
        panelHandle?.dispose()
      } catch {}
      try {
        statusHandle?.dispose()
      } catch {}
    },
  }
}
