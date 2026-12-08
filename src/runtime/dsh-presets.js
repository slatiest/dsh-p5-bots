import { RuntimeFault } from './errors.js'

const labels = new Map([
  ['standard', '标准模式'], ['ptc', 'PTC 模式'], ['minimal', '极简模式'], ['cordis', '创造模式']
])
const programReason = '这个模式能在 run_code 里直接读写文件、联网，绕过逐项审批，只能在完全权限下用'
const unknownReason = '无法确认这个模式的工具权限，请重选模式'
const invalidReason = 'DSH 模式已失效，请重选模式'

export async function inspectScopedTools(ctx, scope, signal, modelSelection, toolSet) {
  const assembly = await ctx.get('systemPrompt').assemble({ scope, signal, modelSelection, toolSet })
  if (!Array.isArray(assembly.tools) || assembly.tools.some(tool => typeof tool.name !== 'string')) {
    throw new Error('DSH tool list unavailable')
  }
  return assembly.tools.map(tool => tool.name)
}

export async function inspectPreset(ctx, id, signal) {
  const presets = ctx.get?.('agentPresets')
  if (!presets) throw new RuntimeFault('configuration-invalid', unknownReason)
  let resolved
  try { resolved = await presets.resolve(id === 'default' ? undefined : id) }
  catch { throw new RuntimeFault('configuration-invalid', invalidReason) }
  if (!resolved?.id || resolved.broken) throw new RuntimeFault('configuration-invalid', invalidReason)
  try {
    const lease = await presets.acquireScope(resolved.id)
    try { return { id: resolved.id, tools: await inspectScopedTools(ctx, lease.key, signal) } }
    finally { await lease[Symbol.asyncDispose]() }
  } catch {
    signal?.throwIfAborted()
    throw new RuntimeFault('configuration-invalid', unknownReason)
  }
}

export async function presetCatalog(ctx, signal) {
  const presets = ctx.get?.('agentPresets')
  if (!presets) return []
  const current = presets.defaultId
  const rows = await Promise.all((await presets.list()).map(async row => {
    const label = labels.get(row.id) ?? row.name ?? row.id
    try {
      const { tools } = await inspectPreset(ctx, row.id, signal)
      return { id: row.id, label,
        ...(tools.includes('run_code') ? { fullAccessOnly: true, reason: programReason } : {}) }
    } catch (error) {
      signal?.throwIfAborted()
      return { id: row.id, label, unavailable: true, reason: error.message }
    }
  }))
  const selected = rows.find(row => row.id === current)
  return [
    { ...selected, id: 'default', label: '跟随 DSH 默认', resolvedId: current,
      ...(!selected ? { unavailable: true, reason: invalidReason } : {}) },
    { id: 'none', label: '无工具（不挂载预设）' },
    ...rows
  ]
}

export function enforcePresetPermission(tools, permission) {
  if (permission !== 'full-access' && tools.includes('run_code')) {
    throw new RuntimeFault('configuration-invalid', programReason + '，请选择其它模式或修改权限档')
  }
}

export async function inspectAgentTools(ctx, agent, modelSelection, signal) {
  const toolSet = await ctx.tools.resolve({ agent, modelSelection, signal })
  try { return await inspectScopedTools(ctx, agent, signal, modelSelection, toolSet) }
  finally { toolSet.dispose() }
}
