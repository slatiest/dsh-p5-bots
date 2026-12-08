/**
 * Shared client store coordinating SidebarBridge, ChatView, RosterView, and GroupConfigModal.
 * Pure normalization/selector helpers are exported for Node unit tests.
 */

import { applySidebarOrder } from './sidebar-order.js'

export const BOTS_CHAT_API = '/api/p5-bots/chat'
export const BOTS_ROSTER_API = '/api/p5-bots/roster'

function cleanOrderIds(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const ids = []
  for (const id of value) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

export function isDmGroup(groupOrId) {
  if (!groupOrId) return false
  if (typeof groupOrId === 'string') return groupOrId.startsWith('dm:')
  return groupOrId.kind === 'dm' || String(groupOrId.id ?? '').startsWith('dm:')
}

export function dmIdForBot(botId) {
  return `dm:${botId}`
}

export function dmBotIdFromGroup(groupOrId) {
  if (!groupOrId) return ''
  if (typeof groupOrId === 'string') {
    return groupOrId.startsWith('dm:') ? groupOrId.slice(3) : ''
  }
  if (groupOrId.dmBotId) return groupOrId.dmBotId
  const id = String(groupOrId.id ?? '')
  return id.startsWith('dm:') ? id.slice(3) : ''
}

function normalizeBotLoad(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const normalized = {}
  for (const [botId, entries] of Object.entries(raw)) {
    if (!botId || !Array.isArray(entries)) continue
    const clean = entries
      .filter(entry => entry && typeof entry.groupId === 'string' && entry.groupId)
      .map(entry => ({
        groupId: entry.groupId,
        groupName: typeof entry.groupName === 'string' && entry.groupName ? entry.groupName : entry.groupId,
        state: entry.state === 'approval' ? 'approval' : 'running'
      }))
    if (clean.length > 0) normalized[botId] = clean
  }
  return normalized
}

export function normalizeChatSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null
  const allGroups = Array.isArray(raw.groups) ? raw.groups : []
  const explicitDms = Array.isArray(raw.dms) ? raw.dms : []
  const groups = allGroups.filter((g) => !isDmGroup(g))
  const dmsById = new Map()
  for (const g of allGroups) {
    if (isDmGroup(g)) dmsById.set(g.id, g)
  }
  for (const d of explicitDms) {
    if (d?.id) dmsById.set(d.id, d)
  }
  return {
    ...raw,
    bots: Array.isArray(raw.bots) ? raw.bots : [],
    groups,
    dms: [...dmsById.values()],
    botLoad: normalizeBotLoad(raw.botLoad),
    sidebarOrder: {
      groups: cleanOrderIds(raw.sidebarOrder?.groups),
      bots: cleanOrderIds(raw.sidebarOrder?.bots)
    }
  }
}

export function buildSidebarGroups(chatState) {
  const groups = Array.isArray(chatState?.groups) ? chatState.groups.filter((g) => !isDmGroup(g)) : []
  return applySidebarOrder(groups, chatState?.sidebarOrder?.groups)
}

export function buildSidebarDmEntries(bots = [], chatState = null) {
  const dms = Array.isArray(chatState?.dms) ? chatState.dms : []
  const dmByBotId = new Map()
  for (const entry of dms) {
    const botId = dmBotIdFromGroup(entry)
    if (botId) dmByBotId.set(botId, entry)
  }
  const entries = bots.map((bot) => {
    const summary = dmByBotId.get(bot.id)
    return {
      id: summary?.id ?? dmIdForBot(bot.id),
      botId: bot.id,
      bot,
      workingCount: summary?.workingCount ?? 0,
      queuedCount: summary?.queuedCount ?? 0,
      approvalCount: summary?.approvalCount ?? 0
    }
  })
  return applySidebarOrder(entries, chatState?.sidebarOrder?.bots, (entry) => entry.botId)
}

let startupCheck

export function waitForBotsRuntime() {
  // API-only tests and earlier backends don't have the startup endpoint.
  if (typeof window === 'undefined') return Promise.resolve()
  startupCheck ??= (async () => {
    const end = Date.now() + 22_000
    while (Date.now() < end) {
      const response = await fetch('/api/p5-bots/startup', {
        credentials: 'same-origin', signal: AbortSignal.timeout(2500)
      })
      if (response.status === 404) return
      if (!response.ok) throw new Error('怪盗团后台状态读取失败。')
      const status = await response.json()
      if (status.phase === 'ready') return
      if (status.phase === 'unavailable') throw new Error(status.error?.message ?? '怪盗团后台未能启动。')
      await new Promise(resolve => setTimeout(resolve, 180))
    }
    throw new Error('怪盗团后台初始化超时，请稍后再试。')
  })().catch(error => {
    startupCheck = undefined
    throw error
  })
  return startupCheck
}

export async function botsJsonFetch(fullUrl, payload, methodOverride) {
  await waitForBotsRuntime()
  const method = methodOverride ?? (payload !== undefined ? 'POST' : 'GET')
  const res = await fetch(fullUrl, {
    method,
    credentials: 'same-origin',
    ...(payload !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
      : {})
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error?.message ?? data.error ?? `请求失败 (${res.status})`)
    err.status = res.status
    throw err
  }
  return data
}

export function createBotsStore() {
  let state = {
    chatState: null,
    rosterBots: null,
    activeTargetId: null,
    chatOpenRevision: 0,
    selectedRosterBotId: '',
    connected: false,
    chatAvailable: true,
    modal: null // null | { mode: 'create' } | { mode: 'edit', groupId: string, confirmDelete?: boolean }
  }

  let streamTexts = {}
  let textRevisions = {}
  let streamInstance
  const listeners = new Set()
  const streamListeners = new Set()
  const composerListeners = new Set()
  const composers = new Map()
  const emptyComposer = { draft: '', attachments: [], attachmentError: '', sending: false, skills: [] }
  const getComposer = groupId => composers.get(groupId) ?? emptyComposer

  function updateComposer(groupId, update) {
    composers.set(groupId, { ...getComposer(groupId), ...update(getComposer(groupId)) })
    for (const listener of composerListeners) listener()
  }

  let eventSource = null
  let eventSourceTargetId = undefined
  let streamRetainers = 0
  let pendingStreams = {}
  let rafId = 0
  let initialized = false
  let requestSeq = 0
  const orderSubmitted = { groups: 0, bots: 0 }
  const orderConfirmed = { groups: 0, bots: 0 }

  function emit() {
    for (const fn of listeners) fn()
  }

  function emitStreams() {
    for (const fn of streamListeners) fn()
  }

  function setState(patch) {
    state = { ...state, ...patch }
    emit()
  }

  function mergeStreamTextsFromSnapshot(snap) {
    if (streamInstance !== undefined && snap?.streamInstance !== streamInstance) {
      pendingStreams = {}
      textRevisions = {}
      streamTexts = {}
    }
    streamInstance = snap?.streamInstance
    const next = { ...streamTexts }
    for (const turn of snap?.active?.turns ?? []) {
      const id = turn.operationId
      if (turn.status !== 'running') {
        delete next[id]
        delete textRevisions[id]
        delete pendingStreams[id]
        continue
      }
      const revision = turn.streamRevision ?? 0
      if (revision >= (textRevisions[id] ?? 0)) {
        next[id] = turn.streamText ?? ''
        textRevisions[id] = revision
      }
    }
    streamTexts = next
    emitStreams()
  }

  let paintedRevision = -1

  function keepLoadedMessages(next) {
    const previous = state.chatState?.active
    const active = next?.active
    const sameOpening = paintedRevision === state.chatOpenRevision && previous?.group?.id === active?.group?.id
    paintedRevision = state.chatOpenRevision
    const firstRecent = active?.messages?.[0]?.sequence
    const before = previous?.messages
    if (!sameOpening || !active?.hasMore || !firstRecent || !before?.length ||
        before.at(-1).sequence < firstRecent) return next
    // A fresh SSE/HTTP tail slides forward. Retain the already-read portion of this opening.
    const earlier = before.filter(message => message.sequence < firstRecent)
    if (!earlier.length) return next
    return { ...next, active: { ...active, messages: [...earlier, ...active.messages], hasMore: previous.hasMore } }
  }

  function orderSeen() {
    return { groups: orderConfirmed.groups, bots: orderConfirmed.bots }
  }

  function fresherSidebarOrder(incoming, seen) {
    const local = state.chatState?.sidebarOrder
    const pick = (key) => orderConfirmed[key] === seen[key]
      ? cleanOrderIds(incoming?.[key])
      : cleanOrderIds(local?.[key])
    return { groups: pick('groups'), bots: pick('bots') }
  }

  async function refreshChatState(targetId) {
    const reqId = ++requestSeq
    const seenOrder = orderSeen()
    const gid = targetId !== undefined ? targetId : state.activeTargetId
    const query = gid ? `?groupId=${encodeURIComponent(gid)}` : ''
    try {
      const raw = await botsJsonFetch(BOTS_CHAT_API + '/state' + query)
      if (reqId !== requestSeq) return null
      const next = keepLoadedMessages(normalizeChatSnapshot(raw))
      if (next) next.sidebarOrder = fresherSidebarOrder(next.sidebarOrder, seenOrder)
      const nextActiveId = gid && next.active?.group?.id === gid
        ? gid
        : (next.activeGroupId ?? next.active?.group?.id ?? null)
      setState({
        chatState: next,
        activeTargetId: nextActiveId,
        connected: true,
        chatAvailable: true
      })
      mergeStreamTextsFromSnapshot(next)
      return next
    } catch (error) {
      if (reqId !== requestSeq) return null
      if (error.status === 404) {
        setState({ chatAvailable: false, connected: false })
        return null
      }
      throw error
    }
  }

  async function refreshRosterBots() {
    try {
      const bots = await botsJsonFetch(BOTS_ROSTER_API + '/bots')
      if (Array.isArray(bots)) {
        setState({ rosterBots: bots })
      }
      return bots
    } catch (error) {
      if (error.status === 404) return null
      throw error
    }
  }

  function closeStream() {
    if (eventSource) {
      eventSource.close()
      eventSource = null
    }
    eventSourceTargetId = undefined
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    pendingStreams = {}
    streamInstance = undefined
    textRevisions = {}
    streamTexts = {}
    emitStreams()
  }

  function ensureStream(forceReconnect = false) {
    if (typeof EventSource !== 'function' || streamRetainers <= 0 || !state.chatAvailable) return
    const target = state.activeTargetId ?? ''
    if (!forceReconnect && eventSource && eventSourceTargetId === target) return
    closeStream()
    eventSourceTargetId = target
    const url = target
      ? `${BOTS_CHAT_API}/stream?groupId=${encodeURIComponent(target)}`
      : `${BOTS_CHAT_API}/stream`
    const es = new EventSource(url)
    eventSource = es
    const seenOrder = orderSeen()

    const flushRaf = () => {
      rafId = 0
      const patch = pendingStreams
      pendingStreams = {}
      const next = { ...streamTexts }
      for (const { operationId, text, revision } of Object.values(patch)) {
        if (revision < (textRevisions[operationId] ?? 0)) continue
        next[operationId] = text
        textRevisions[operationId] = revision
      }
      streamTexts = next
      emitStreams()
    }

    es.onmessage = (ev) => {
      if (eventSource !== es) return
      let msg
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      if (msg.type === 'snapshot') {
        const snap = keepLoadedMessages(normalizeChatSnapshot(msg.payload))
        if (snap) snap.sidebarOrder = fresherSidebarOrder(snap.sidebarOrder, seenOrder)
        setState({
          chatState: snap,
          activeTargetId: state.activeTargetId ?? snap?.activeGroupId ?? snap?.active?.group?.id ?? null,
          connected: true,
          chatAvailable: true
        })
        mergeStreamTextsFromSnapshot(snap)
        return
      }
      if (msg.type === 'text-batch') {
        for (const item of msg.payload?.items ?? []) {
          pendingStreams[item.operationId] = { ...item, revision: item.revision ?? 0 }
        }
        if (!rafId) rafId = requestAnimationFrame(flushRaf)
        return
      }
      void refreshChatState(state.activeTargetId).catch(() => {})
    }

    es.onerror = () => {
      if (eventSource === es) setState({ connected: false })
    }
  }

  function retainStream() {
    streamRetainers += 1
    if (!initialized) {
      initialized = true
      void refreshChatState().then(() => {
        if (state.chatAvailable) ensureStream(false)
      }).catch(() => {})
      void refreshRosterBots().catch(() => {})
    } else if (state.chatAvailable) {
      ensureStream(false)
    }
    return () => {
      streamRetainers = Math.max(0, streamRetainers - 1)
      if (streamRetainers === 0) closeStream()
    }
  }

  function setRosterBots(bots) {
    setState({ rosterBots: Array.isArray(bots) ? bots : [] })
    if (state.chatAvailable) {
      void refreshChatState(state.activeTargetId).catch(() => {})
    }
  }

  function applyRosterSelection(bot) {
    requestSeq += 1
    const chat = state.chatState
    setState({
      rosterBots: state.rosterBots?.map(entry => entry.id === bot.id ? bot : entry) ?? null,
      chatState: chat && { ...chat, bots: chat.bots.map(entry =>
        entry.id === bot.id ? { ...entry, selection: bot.selection } : entry) }
    })
    void refreshChatState().catch(() => {})
  }

  function setActiveTarget(targetId) {
    setState({ activeTargetId: targetId, chatOpenRevision: state.chatOpenRevision + 1 })
    ensureStream(true)
    return refreshChatState(targetId)
  }

  async function openGroup(groupId, layout) {
    requestSeq += 1
    setState({ activeTargetId: groupId, chatOpenRevision: state.chatOpenRevision + 1 })
    ensureStream(true)
    layout?.selectPanel?.('dsh-p5-bots-chat')
    return refreshChatState(groupId)
  }

  async function openDm(botId, layout) {
    const dmId = dmIdForBot(botId)
    requestSeq += 1
    setState({ activeTargetId: dmId, chatOpenRevision: state.chatOpenRevision + 1 })
    layout?.selectPanel?.('dsh-p5-bots-chat')
    const res = await botsJsonFetch(BOTS_CHAT_API + '/open-dm', { botId })
    if (state.activeTargetId !== dmId && state.activeTargetId !== res?.group?.id) return res
    const nextGroupId = res?.group?.id ?? dmId
    requestSeq += 1
    if (res?.state) {
      const normalized = normalizeChatSnapshot(res.state)
      setState({
        chatState: normalized,
        activeTargetId: nextGroupId,
        connected: true,
        chatAvailable: true
      })
      mergeStreamTextsFromSnapshot(normalized)
    } else {
      await refreshChatState(nextGroupId)
    }
    ensureStream(true)
    return res
  }

  function openRosterBot(botId, layout) {
    setState({ selectedRosterBotId: botId || '' })
    layout?.selectPanel?.('dsh-p5-bots')
  }

  function setSelectedRosterBotId(botId) {
    if (state.selectedRosterBotId !== botId) {
      setState({ selectedRosterBotId: botId || '' })
    }
  }

  async function saveGroup(payload, layout, { navigateOnCreate = true } = {}) {
    const isCreate = !payload.id
    const res = await botsJsonFetch(BOTS_CHAT_API + '/groups', payload)
    const savedId = res?.group?.id ?? payload.id ?? state.activeTargetId
    requestSeq += 1
    if (res?.state) {
      const normalized = normalizeChatSnapshot(res.state)
      setState({
        chatState: normalized,
        activeTargetId: savedId ?? normalized.activeGroupId ?? null,
        connected: true
      })
      mergeStreamTextsFromSnapshot(normalized)
    } else if (savedId) {
      await refreshChatState(savedId)
    }
    ensureStream(true)
    if (isCreate && navigateOnCreate && savedId) {
      layout?.selectPanel?.('dsh-p5-bots-chat')
    }
    return res
  }

  async function saveSidebarOrder(listKey, ids) {
    const tracked = listKey === 'groups' || listKey === 'bots'
    const mine = tracked ? ++orderSubmitted[listKey] : 0
    const res = await botsJsonFetch(BOTS_CHAT_API + '/sidebar-order', { listKey, ids })
    if (tracked && res?.sidebarOrder && state.chatState && mine === orderSubmitted[listKey]) {
      orderConfirmed[listKey] += 1
      setState({
        chatState: {
          ...state.chatState,
          sidebarOrder: {
            groups: cleanOrderIds(state.chatState.sidebarOrder?.groups),
            bots: cleanOrderIds(state.chatState.sidebarOrder?.bots),
            [listKey]: cleanOrderIds(res.sidebarOrder[listKey])
          }
        }
      })
    }
    return res
  }

  async function deleteGroup(groupId) {
    const res = await botsJsonFetch(BOTS_CHAT_API + '/groups/delete', { groupId })
    composers.delete(groupId)
    for (const listener of composerListeners) listener()
    requestSeq += 1
    if (res?.state) {
      const normalized = normalizeChatSnapshot(res.state)
      const fallbackId = state.activeTargetId === groupId
        ? (normalized.activeGroupId ?? normalized.groups[0]?.id ?? null)
        : state.activeTargetId
      setState({
        chatState: normalized,
        activeTargetId: fallbackId,
        connected: true
      })
      mergeStreamTextsFromSnapshot(normalized)
    } else {
      const nextId = state.activeTargetId === groupId ? null : state.activeTargetId
      setState({ activeTargetId: nextId })
      await refreshChatState(nextId)
    }
    ensureStream(true)
    return res
  }

  function mergeOlderMessages(groupId, olderMessages, hasMore) {
    const cur = state.chatState
    if (!cur?.active || cur.active.group?.id !== groupId) return
    const seen = new Set(cur.active.messages.map((m) => m.sequence))
    const older = olderMessages.filter(message => !seen.has(message.sequence))
    if (!older.length && hasMore) return
    const merged = [...older, ...cur.active.messages]
    setState({
      chatState: {
        ...cur,
        active: { ...cur.active, messages: merged, hasMore: cur.active.hasMore && hasMore }
      }
    })
  }

  function openCreateGroupModal() {
    setState({ modal: { mode: 'create' } })
  }

  function openEditGroupModal(groupId, { confirmDelete = false } = {}) {
    if (!groupId) return
    setState({ modal: { mode: 'edit', groupId, confirmDelete } })
  }

  function closeModal() {
    setState({ modal: null })
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getStreamTexts: () => streamTexts,
    subscribeStreams: (listener) => {
      streamListeners.add(listener)
      return () => streamListeners.delete(listener)
    },
    getComposer,
    updateComposer,
    subscribeComposers(listener) {
      composerListeners.add(listener)
      return () => composerListeners.delete(listener)
    },
    retainStream,
    refreshChatState,
    refreshRosterBots,
    setRosterBots,
    applyRosterSelection,
    setActiveTarget,
    openGroup,
    openDm,
    openRosterBot,
    setSelectedRosterBotId,
    saveGroup,
    saveSidebarOrder,
    deleteGroup,
    mergeOlderMessages,
    openCreateGroupModal,
    openEditGroupModal,
    closeModal
  }
}
