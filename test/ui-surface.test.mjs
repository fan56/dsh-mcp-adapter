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

function makeMockSurface() {
  const statuses = []
  const updates = []
  const opened = []
  let disposed = 0
  let panel
  const surface = {
    forPlugin() { return surface },
    registerStatus(spec) {
      statuses.push(spec)
      return { dispose() { disposed++ } }
    },
    registerPanel(spec) {
      panel = spec
      return { dispose() { disposed++ } }
    },
    updatePanel(id, patch) {
      updates.push({ id, patch })
    },
    openPanel(id) {
      opened.push(id)
    },
  }
  return { surface, statuses, updates, opened, get disposed() { return disposed }, get panel() { return panel } }
}

test('resolveUiSurface guards Cordis 4 throwing getter and scopes via forPlugin', () => {
  let scoped
  const base = {
    registerStatus() { return { dispose() {} } },
    registerPanel() { return { dispose() {} } },
    openPanel() {},
    updatePanel() {},
    forPlugin(name) {
      scoped = name
      return { ...base, scoped: true }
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
  assert.equal(resolveUiSurface({ get: () => ({ setStatus() {} }) }), undefined)
})

test('without ctx.uiSurface returns inactive no-op handle', () => {
  const ui = mountUiSurface({ ctx: {}, getSnapshot: () => sampleSnap() })
  assert.equal(ui.active, false)
  ui.refresh()
  ui.openPanel()
  ui.dispose()
})

test('with ctx.uiSurface registers status + 2-tab panel per ui-protocol v1, refreshes, opens, and disposes', () => {
  const mock = makeMockSurface()
  let current = sampleSnap(12)

  const ui = mountUiSurface({
    ctx: { get: k => (k === 'uiSurface' ? mock.surface : undefined) },
    getSnapshot: () => current,
  })
  assert.equal(ui.active, true)
  assert.equal(mock.statuses[0].text, 'MCP 2s/12t')
  assert.equal(mock.panel.blocks[0].type, 'tabs')
  assert.equal(mock.panel.blocks[0].tabs.length, 2)

  current = sampleSnap(18)
  mock.panel.onAction('refresh')
  assert.equal(mock.statuses.at(-1).text, 'MCP 2s/18t')
  assert.equal(mock.updates.at(-1).id, 'overview')
  assert.equal(mock.updates.at(-1).patch.blocks[0].type, 'tabs')

  ui.openPanel()
  assert.deepEqual(mock.opened, ['overview'])

  assert.equal(buildMcpStatusSpec(current).tone, 'accent')
  assert.equal(buildMcpPanelBlocks(current, 'servers').some(b => b.type === 'table'), true)

  ui.dispose()
  assert.equal(mock.disposed, 2)
})
