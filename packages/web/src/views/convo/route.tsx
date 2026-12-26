import { createRoute, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect } from 'react';
import { z } from 'zod';
import { Spinner } from '../../components/ui/Spinner';
import { useNode } from '../../lib/convo';
import { defineView } from '../../lib/routing';
import { ConvoView } from './ConvoView';

/** `?node=<id>` scrolls to and flashes a message (search hits, citations, push links). */
const convoSearch = z.object({ node: z.coerce.number().int().positive().optional().catch(undefined) });
type ConvoSearch = z.infer<typeof convoSearch>;

/**
 * `/convo?node=123` (push notifications) does not name the thread: look the node up and
 * continue in its thread. Otherwise `/convo` is Main.
 */
function ConvoIndex() {
  const { node } = useSearch({ strict: false }) as ConvoSearch;
  const navigate = useNavigate();
  const { data, isError } = useNode(node);
  useEffect(() => {
    if (node === undefined) return;
    if (data) {
      void navigate({
        to: '/convo/$threadId',
        params: { threadId: String(data.thread_id) },
        search: { node: data.id },
        replace: true,
      });
    } else if (isError) {
      void navigate({ to: '/convo', search: {}, replace: true });
    }
  }, [node, data, isError, navigate]);
  if (node !== undefined) {
    return (
      <div className="flex min-h-[var(--viewport-h)] items-center justify-center text-ink-3">
        <Spinner size={20} />
      </div>
    );
  }
  return <ConvoView threadId={0} />;
}

function ConvoThread() {
  const { threadId } = useParams({ strict: false }) as { threadId?: string };
  const { node } = useSearch({ strict: false }) as ConvoSearch;
  const id = Number(threadId);
  return <ConvoView key={id} threadId={Number.isInteger(id) ? id : 0} jumpNode={node} />;
}

export default defineView(({ shell }) => [
  createRoute({
    getParentRoute: () => shell,
    path: '/convo',
    validateSearch: convoSearch,
    staticData: { ownBottomBar: true },
    component: ConvoIndex,
  }),
  createRoute({
    getParentRoute: () => shell,
    path: '/convo/$threadId',
    validateSearch: convoSearch,
    staticData: { ownBottomBar: true },
    component: ConvoThread,
  }),
]);
