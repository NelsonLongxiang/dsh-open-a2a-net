/** The prompt-templates card queue as the service answers (its v0.25.0 on): it has four states and refuses any other. */
export const templatesQueue = (waiting: readonly string[] = []) => ({
  castQueue: ({ sessionId, state }: { sessionId?: string; state?: string }) =>
    state !== undefined && !['waiting', 'delivered', 'withdrawn', 'expired'].includes(state)
      ? { ok: false, code: 'state', error: 'state must be waiting, delivered, withdrawn or expired' }
      : { ok: true, items: (state ?? 'waiting') === 'waiting' ? waiting.filter(id => id === sessionId).map(id => ({ id: 'cq_1', session_id: id, state: 'waiting', sent_at: null })) : [] },
})
