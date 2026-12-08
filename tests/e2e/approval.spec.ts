import { SCRIPT } from '../../packages/devworld/src/persona.ts';
import { composer, expect, lastAnswer, send, test } from './fixtures.ts';

/**
 * The permission gate end to end (§4.3): uninstalling an app always needs approval, so the run
 * pauses on a real approval row, the PWA shows it inline in Convo, and the decision resumes the
 * run on the server.
 */

test.describe('approvals', () => {
  test.beforeEach(async ({ page, stack }) => {
    await stack.signIn();
    await page.goto('/convo');
    await expect(composer(page)).toBeVisible();
    await send(page, SCRIPT.approvalAsk);
  });

  test('approving resumes the run @mobile', async ({ page, stack }) => {
    const card = page.getByTestId('approval');
    await expect(card).toHaveAttribute('data-state', 'pending');
    await expect(card).toContainText(SCRIPT.approvalAppId);
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card).toHaveAttribute('data-state', 'approved');
    await expect(card).toContainText('Approved');
    await expect(lastAnswer(page)).toContainText(SCRIPT.approvalFollowUp);
    await expect(lastAnswer(page)).toHaveAttribute('data-status', 'ok');

    // The approved uninstall really ran: the devworld installed the app, so it succeeded.
    const nodes = (await (await page.request.get('/api/threads/0/nodes?limit=12')).json()) as {
      nodes: { role: string; kind: string; content: string; data: { is_error?: boolean } | null }[];
    };
    const result = nodes.nodes.filter((n) => n.role === 'tool' && n.kind === 'tool_result').at(-1);
    expect(result?.data?.is_error ?? false).toBe(false);
    expect(result?.content).toBe('Uninstalled Old Weather.');
    const apps = (await (await page.request.get('/api/apps')).json()) as { apps: { id: string }[] };
    expect(apps.apps.map((a) => a.id)).not.toContain(SCRIPT.approvalAppId);
    await expect(page.getByTestId('action-chip').last()).not.toHaveAttribute('data-status', 'error');

    const scenarios = await stack.scenarios();
    expect(scenarios).toContain('devworld-approval-ask');
    expect(scenarios).toContain('devworld-approval-after');
  });

  test('rejecting with a note tells the assistant why @mobile', async ({ page, stack }) => {
    const card = page.getByTestId('approval');
    await expect(card).toHaveAttribute('data-state', 'pending');
    await card.getByRole('button', { name: 'Reject' }).click();
    await card.getByPlaceholder('Tell it why (optional)').fill('I still use it on weekends');
    await card.getByRole('button', { name: 'Reject' }).click();
    await expect(card).toHaveAttribute('data-state', 'rejected');
    await expect(card).toContainText('Rejected: I still use it on weekends');
    await expect(lastAnswer(page)).toContainText(SCRIPT.approvalFollowUp);

    // The server fed the decision back to the run as the tool's result...
    const nodes = (await (await page.request.get('/api/threads/0/nodes?limit=12')).json()) as {
      nodes: { role: string; kind: string; content: string }[];
    };
    const result = nodes.nodes.filter((n) => n.role === 'tool' && n.kind === 'tool_result').at(-1);
    expect(result?.content ?? '').toMatch(/reject/i);
    expect(await stack.scenarios()).toContain('devworld-approval-after');
    // ...and kept it: after a reload the card is no longer actionable. (The contract has no
    // `GET /approvals/:id`, so a cold page knows only that it was decided, not which way.)
    await page.reload();
    const reloaded = page.getByTestId('approval').last();
    await expect(reloaded).toHaveAttribute('data-state', /^(decided|rejected)$/);
    await expect(reloaded.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await expect(reloaded.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  });
});
