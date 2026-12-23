import test from 'node:test'
import assert from 'node:assert/strict'
import { mountUiSurface, resolveUiSurface, buildMcpStatusSpec, buildMcpPanelBlocks } from '../lib/ui-surface.js'

const sampleSnap = (folded = 12) => ({
  prefix: 'mcp__',
  foldCarrier: 'presentation',
  metaToolsLive: true,
  totalTools: folded + 2,
  foldedTools: folded,
  keptTools: 2,
  servers: [
    { id: 'context7', tools: 8, folded: 8, kept: 0, disabled: false },
    { id: 'github', tools: folded - 6, folded: folded - 8, kept: 2, disabled: false },
  ],
  usageCalls: 15,
  usageErrors: 1,
  usageTools: 4,
  serverAllowlist: [],
  keepList: ['mcp__github__get_me'],
  disabledServers: [],
})

test('resolveUiSurface guards Cordis 4 throwing getter and scopes via forPlugin', () => {
  let scoped
  const base = {
    forPlugin(name) {
      scoped = name
      return { scoped: true, setStatus() {}, registerPanel() {} }
    },
  }
  const ctx = {
    get(key) { return key === 'uiSurface' ? base : undefined },
    get uiSurface() { throw new Error('cannot get property "uiSurface" without inject') },
  }
  assert.equal(resolveUiSurface(ctx, '@aiwayds/dsh-mcp-adapter')?.scoped, true)
  assert.equal(scoped, '@aiwayds/dsh-mcp-adapter')

  const bare = {
    get uiSurface() { throw new Error('cannot get property "uiSurface" without inject') },
  }
  assert.equal(resolveUiSurface(bare), undefined)
})

test('without ctx.uiSurface returns inactive no-op handle', () => {
  const ui = mountUiSurface({ ctx: {}, getSnapshot: () => sampleSnap() })
  assert.equal(ui.active, false)
  ui.refresh()
  ui.openPanel()
  ui.dispose()
})

test('with ctx.uiSurface registers status + 2-tab panel, refreshes, opens, and disposes', () => {
  const statuses = []
  const updates = []
  let opened = 0
  let disposed = 0
  let panel
  let current = sampleSnap(12)
  const surface = {
    forPlugin() { return surface },
    setStatus(spec) {
      statuses.push(spec)
      return { dispose() { disposed++ } }
    },
    registerPanel(spec) {
      panel = spec
      return {
        update(next) { updates.push(next) },
        open() { opened++ },
        dispose() { disposed++ },
      }
    },
  }

  const ui = mountUiSurface({
    ctx: { get: k => (k === 'uiSurface' ? surface : undefined) },
    getSnapshot: () => current,
  })
  assert.equal(ui.active, true)
  assert.equal(statuses[0].text, 'MCP 2s/12t')
  assert.equal(panel.tabs.length, 2)

  panel.onTab('policy')
  assert.equal(updates.at(-1).activeTab, 'policy')

  current = sampleSnap(18)
  panel.onAction('refresh')
  assert.equal(statuses.at(-1).text, 'MCP 2s/18t')

  ui.openPanel()
  assert.equal(opened, 1)

  assert.equal(buildMcpStatusSpec(current).tone, 'accent')
  assert.equal(buildMcpPanelBlocks(current, 'servers').some(b => b.kind === 'table'), true)

  ui.dispose()
  assert.equal(disposed, 2)
})
