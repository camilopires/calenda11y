import { expect, expectNoAxeViolations, test } from '../a11y/fixtures.ts';
import { clearOutbox, ensureAdmin, ownIp, sentEmails, service, signIn, uniq } from './support.ts';

const CRON_SECRET = 'local-development-only-not-for-production';

test.describe('scheduled jobs and imports', () => {
  test.beforeEach(async ({ page }) => ownIp(page));

  test('the tick refuses calls without the cron secret', async ({ request }) => {
    expect((await request.post('/api/cron/tick')).status()).toBe(401);
    expect((await request.get('/api/cron/tick', { headers: { authorization: 'Bearer wrong' } })).status()).toBe(401);
  });

  test('the tick runs due jobs and records them', async ({ request }) => {
    await service()
      .from('jobs')
      .update({ run_after: new Date(0).toISOString(), lease_until: null })
      .in('key', ['outbox', 'cleanup']);
    const res = await request.post('/api/cron/tick', { headers: { authorization: `Bearer ${CRON_SECRET}` } });
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { problemAlerts: string; ran: Array<{ key: string; ok: boolean }> };
    expect(body.ran.map((r) => r.key)).toEqual(expect.arrayContaining(['outbox', 'cleanup']));
    // Admins are emailed about the banner's problems on every tick, before the jobs run.
    expect(['done', 'skipped']).toContain(body.problemAlerts);
    const { data } = await service()
      .from('job_runs')
      .select('job_key,ok')
      .in('job_key', ['outbox', 'cleanup'])
      .order('started_at', { ascending: false })
      .limit(2);
    expect(data!.every((r) => r.ok)).toBe(true);
  });

  test('adding a source checks the address, and a failing source shows on every admin page', async ({ page }) => {
    await signIn(page, await ensureAdmin(), '/admin/sources/new');
    await expectNoAxeViolations(page, 'new source');
    const name = `Broken feed ${uniq()}`;
    await page.getByLabel('Name').fill(name);
    await page.getByLabel('Feed address').fill('https://10.0.0.5/feed.ics');
    await page.getByRole('button', { name: 'Add source' }).click();
    await expect(page.locator('.error-summary')).toContainText('private network');
    await expectNoAxeViolations(page, 'new source with errors');

    // A name that can never resolve, so the test never touches the internet.
    await page.getByLabel('Feed address').fill('https://feed.calenda11y-test.invalid/cal.ics');
    await page.getByRole('button', { name: 'Add source' }).click();
    await expect(page.getByText('Source saved.')).toBeVisible();

    await page.getByRole('button', { name: new RegExp(`^Run now\\s?: ${name}$`) }).click();
    await expect(page.locator('.notice--error[role="status"]')).toContainText(`"${name}" failed`);
    await expect(page.getByRole('region', { name: 'Things that need attention' })).toContainText(
      'failed the last time',
    );
    await expectNoAxeViolations(page, 'sources with a failure');

    await page.goto('/admin/jobs');
    await expect(
      page.getByRole('cell', { name: `Import: ${name}` }).or(page.getByRole('rowheader', { name: `Import: ${name}` })),
    ).toBeVisible();
    await expectNoAxeViolations(page, 'jobs');
    await service().from('import_sources').update({ enabled: false }).eq('name', name);
  });

  test('admins are emailed when a source is added, changed or turned off, but not when nothing changed', async ({
    page,
  }) => {
    clearOutbox();
    const name = `Emailed ${uniq()}`;
    await signIn(page, await ensureAdmin(), '/admin/sources/new');
    await page.getByLabel('Name').fill(name);
    await page.getByLabel('Feed address').fill('https://feed.calenda11y-test.invalid/secret-token.ics');
    await page.getByRole('button', { name: 'Add source' }).click();
    const edit = async (change: () => Promise<unknown>) => {
      await page.goto('/admin/sources');
      await page.getByRole('link', { name: new RegExp(`^${name}`) }).click();
      await change();
      await page.getByRole('button', { name: /^Save/ }).click();
      await expect(page.getByText('Source saved.')).toBeVisible();
    };
    await expect(page.getByText('Source saved.')).toBeVisible();
    await edit(async () => {});
    await edit(() => page.getByLabel('Name').fill(`${name} B`));
    await edit(() => page.getByLabel('Import from this source every 6 hours').uncheck());
    const notices = sentEmails().filter((m) => m.to === 'admin@calenda11y.test' && m.subject.includes(name));
    expect(notices.map((m) => m.subject).sort()).toEqual([
      `Import source added: ${name}`,
      `Import source changed: ${name} B`,
      `Import source turned off: ${name} B`,
    ]);
    expect(JSON.stringify(notices)).not.toContain('secret-token');
  });

  test('an admin can accept changes from a source', async ({ page }) => {
    const db = service();
    const { data: src } = await db
      .from('import_sources')
      .insert({ type: 'ics', name: `Changes ${uniq()}`, enabled: false, config: {} })
      .select('id')
      .single();
    const { data: ev } = await db
      .from('events')
      .insert({
        slug: `changes-${uniq()}`,
        title: 'Old title',
        summary: 'Summary.',
        timezone: 'UTC',
        format: 'online',
        starts_at: '2030-03-01T10:00:00Z',
        ends_at: '2030-03-01T11:00:00Z',
        status: 'approved',
        source: 'ics',
        source_id: src!.id,
        source_uid: 'uid-1',
        flags: ['changed'],
        pending_changes: { title: 'New title from the source' },
      })
      .select('id,slug')
      .single();
    await signIn(page, await ensureAdmin(), `/admin/events/${ev!.id}`);
    await expect(page.getByRole('heading', { name: 'The source changed this event' })).toBeVisible();
    await expectNoAxeViolations(page, 'pending changes');
    await page.getByRole('button', { name: 'Accept the changes' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    await page.goto(`/events/${ev!.slug}`);
    await expect(page.getByRole('heading', { level: 1, name: 'New title from the source' })).toBeVisible();
  });

  test('a source that has not worked for 13 hours shows a warning on admin pages', async ({ page }) => {
    const name = `Stale ${uniq()}`;
    await service()
      .from('import_sources')
      .insert({
        type: 'ics',
        name,
        enabled: true,
        config: { url: 'https://example.org/x.ics' },
        created_at: new Date(Date.now() - 14 * 3600_000).toISOString(),
      });
    await signIn(page, await ensureAdmin());
    await expect(page.getByRole('region', { name: 'Things that need attention' })).toContainText(
      'not worked for over 13 hours',
    );
    await service().from('import_sources').update({ enabled: false }).eq('name', name);
  });
  test('a new source typed before the session expired comes back after signing in', async ({ page }) => {
    const admin = await ensureAdmin();
    await signIn(page, admin, '/admin/sources/new');
    const name = `Draft source ${uniq()}`;
    await page.getByLabel('Name').fill(name);
    await page.getByLabel('Feed address').fill('https://feed.calenda11y-test.invalid/draft.ics');
    const cookies = await page.context().cookies();
    await page.context().clearCookies();
    await page.context().addCookies(cookies.filter((c) => !c.name.startsWith('sb-')));
    await page.getByRole('button', { name: 'Add source' }).click();
    await expect(page).toHaveURL(/\/admin\/login\?next=.*&expired=1$/);
    await signIn(page, admin, '/admin/sources/new');
    await expect(page.getByText('so we kept what you typed')).toBeVisible();
    await expect(page.getByLabel('Name')).toHaveValue(name);
    await expect(page.getByLabel('Feed address')).toHaveValue('https://feed.calenda11y-test.invalid/draft.ics');
    // Nothing was saved yet.
    const { data } = await service().from('import_sources').select('id').eq('name', name);
    expect(data).toEqual([]);
  });
});
