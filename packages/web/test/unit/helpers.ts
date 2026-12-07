import type { Node, Thread } from '@opentruffle/shared';

let nextId = 1;

export function node(p: Partial<Node> = {}): Node {
  return {
    id: p.id ?? nextId++,
    thread_id: 0,
    run_id: null,
    role: 'user',
    kind: 'message',
    content: '',
    data: null,
    reply_to: null,
    status: 'ok',
    pending_user_response: false,
    covers_from: null,
    covers_to: null,
    tokens: null,
    source_app: null,
    source_uri: null,
    occurred_at: null,
    created_at: Date.UTC(2026, 11, 8, 9, 0),
    ...p,
  };
}

export function thread(p: Partial<Thread> & Pick<Thread, 'id'>): Thread {
  return {
    kind: 'side',
    title: null,
    parent_thread_id: null,
    parent_node_id: null,
    card_id: null,
    hidden: false,
    last_read_node_id: null,
    latest_node_id: null,
    unread_count: 0,
    slot_hint: null,
    running: false,
    created_at: 0,
    updated_at: 0,
    ...p,
  };
}
