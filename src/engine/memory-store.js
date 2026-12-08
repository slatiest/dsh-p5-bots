const clone = (value) => value === undefined ? undefined : structuredClone(value)

export class MemoryStore {
  #tables = {
    groups: new Map(), messages: new Map(), turns: new Map(), chains: new Map(), reservations: new Map()
  }
  #closed = false
  #inTransaction = false
  #lastSequence = 0
  #lastTimelineSequence = 0

  #checkOpen() {
    if (this.#closed) throw new Error('Engine store is closed')
  }

  transaction(write) {
    this.#checkOpen()
    if (this.#inTransaction) throw new Error('Nested engine store transaction')
    // Stored records are detached from callers and replaced on writes, so table copies suffice.
    const previous = this.#tables
    const previousSequence = this.#lastSequence
    const previousTimelineSequence = this.#lastTimelineSequence
    this.#tables = Object.fromEntries(Object.entries(previous).map(([name, table]) => [name, new Map(table)]))
    this.#inTransaction = true
    try {
      const result = write()
      if (typeof result?.then === 'function') throw new Error('Engine store transactions are synchronous')
      return result
    } catch (error) {
      this.#tables = previous
      this.#lastSequence = previousSequence
      this.#lastTimelineSequence = previousTimelineSequence
      throw error
    } finally {
      this.#inTransaction = false
    }
  }

  getGroup(id) {
    this.#checkOpen()
    return clone(this.#tables.groups.get(id))
  }

  listGroups() {
    this.#checkOpen()
    return [...this.#tables.groups.values()].map(clone)
  }

  putGroup(group) {
    this.#checkOpen()
    this.#tables.groups.set(group.id, clone(group))
  }

  deleteGroup(groupId) {
    this.#checkOpen()
    const { groups, messages, turns, chains, reservations } = this.#tables
    for (const [id, turn] of turns) {
      if (turn.groupId !== groupId) continue
      reservations.delete(id)
      turns.delete(id)
    }
    for (const [id, chain] of chains) {
      if (chain.groupId === groupId) chains.delete(id)
    }
    for (const [sequence, message] of messages) {
      if (message.groupId === groupId) messages.delete(sequence)
    }
    return groups.delete(groupId)
  }

  addMessage(message) {
    this.#checkOpen()
    if (!this.#tables.groups.has(message.groupId)) throw new Error('Message group does not exist')
    const messages = this.#tables.messages
    const sequence = ++this.#lastSequence
    const record = { ...message, sequence, timelineSequence: ++this.#lastTimelineSequence }
    messages.set(sequence, clone(record))
    return record
  }

  getMessage(sequence) {
    this.#checkOpen()
    return clone(this.#tables.messages.get(sequence))
  }

  readMessages(groupId, { after = 0, before = Infinity, limit = 40, excludeBotId, excludeSequence, excludeCommands = false } = {}) {
    this.#checkOpen()
    const stored = this.#tables.messages
    const messages = []
    for (let sequence = Math.min(this.#lastSequence, before - 1);
      sequence > after && messages.length < limit; sequence--) {
      const message = stored.get(sequence)
      if (!message || message.groupId !== groupId || sequence === excludeSequence || (excludeCommands && message.commandMessage) ||
          (message.author.kind === 'bot' && message.author.id === excludeBotId)) continue
      messages.push(clone(message))
    }
    return messages.reverse()
  }

  latestSequence(groupId) {
    return this.readMessages(groupId, { limit: 1 })[0]?.sequence ?? 0
  }

  lastSpoken(groupId, sessionId) {
    this.#checkOpen()
    const messages = this.#tables.messages
    for (let sequence = this.#lastSequence; sequence > 0; sequence--) {
      const message = messages.get(sequence)
      if (message && !message.commandMessage && message.groupId === groupId && message.author.sessionId === sessionId) return sequence
    }
    return 0
  }

  addTurn(turn) {
    this.#checkOpen()
    const { groups, messages, turns } = this.#tables
    if (!groups.has(turn.groupId) || !messages.has(turn.rootSequence)) throw new Error('Turn root does not exist')
    if (turns.has(turn.operationId)) throw new Error('Duplicate operationId')
    const record = { ...turn, timelineSequence: ++this.#lastTimelineSequence }
    turns.set(turn.operationId, clone(record))
  }

  putTurn(turn) {
    this.#checkOpen()
    const turns = this.#tables.turns
    const previous = turns.get(turn.operationId)
    if (previous) turns.set(turn.operationId, clone({ ...turn, timelineSequence: previous.timelineSequence }))
  }

  getTurn(operationId) {
    this.#checkOpen()
    return clone(this.#tables.turns.get(operationId))
  }

  listTurns(groupId) {
    this.#checkOpen()
    return [...this.#tables.turns.values()].filter((turn) => turn.groupId === groupId).map(clone)
  }

  listOwedTurns(groupId) {
    this.#checkOpen()
    const { turns, reservations } = this.#tables
    return [...turns.values()].filter((turn) =>
      (groupId == null || turn.groupId === groupId) && reservations.has(turn.operationId)
    ).map(clone)
  }

  getChain(rootSequence) {
    this.#checkOpen()
    return clone(this.#tables.chains.get(rootSequence))
  }

  putChain(chain) {
    this.#checkOpen()
    const { groups, messages, chains } = this.#tables
    if (!groups.has(chain.groupId) || !messages.has(chain.rootSequence)) throw new Error('Chain root does not exist')
    chains.set(chain.rootSequence, clone(chain))
  }

  listPaused(groupId) {
    this.#checkOpen()
    return [...this.#tables.chains.values()].filter((chain) => chain.groupId === groupId && chain.paused).map(clone)
  }

  getReservation(operationId) {
    this.#checkOpen()
    return clone(this.#tables.reservations.get(operationId))
  }

  putReservation(operationId, reservation) {
    this.#checkOpen()
    const { turns, reservations } = this.#tables
    if (!turns.has(operationId)) throw new Error('Reservation turn does not exist')
    reservations.set(operationId, clone(reservation))
  }

  deleteReservation(operationId) {
    this.#checkOpen()
    this.#tables.reservations.delete(operationId)
  }

  close() {
    if (this.#inTransaction) throw new Error('Cannot close a store during a transaction')
    this.#closed = true
    for (const table of Object.values(this.#tables)) table.clear()
  }
}
