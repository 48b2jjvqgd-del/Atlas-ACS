import { describe, expect, it } from 'vitest';
import {
  createKeycloakAdmin,
  LOGIN_ERROR_MAX_PAGES,
  LOGIN_ERROR_PAGE,
} from './identity-provider.js';

/** Failed sign-ins are audit evidence: none may be dropped silently, even in a burst. */
interface Event {
  id: string;
  time: number;
  userId: string;
  error: string;
}

function provider(
  all: Event[],
  options: { order?: 'newest-first' | 'oldest-first'; status?: number } = {},
) {
  const sorted = [...all].sort((a, b) =>
    options.order === 'oldest-first' ? a.time - b.time : b.time - a.time,
  );
  const calls: string[] = [];
  const fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/token'))
      return Response.json({ access_token: 'token', expires_in: 300 });
    calls.push(url.search);
    if (options.status) return new Response('', { status: options.status });
    const first = Number(url.searchParams.get('first'));
    const max = Number(url.searchParams.get('max'));
    return Response.json(sorted.slice(first, first + max));
  }) as typeof globalThis.fetch;
  const admin = createKeycloakAdmin({
    issuerBase: 'http://idp.test/realms/atlas',
    clientId: 'c',
    clientSecret: 's',
    fetch,
  });
  return { admin, calls };
}

const since = Date.UTC(2026, 11, 21, 10, 0, 0);
const events = (count: number, start: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `e${start + i}`,
    time: start + i,
    userId: 'u',
    error: 'invalid_user_credentials',
  }));

describe('identity provider failed sign-ins', () => {
  it('reads every event after the cursor across pages, in order, during a burst', async () => {
    const older = events(150, since - 150);
    const burst = events(LOGIN_ERROR_PAGE * 2 + 50, since + 1);
    for (const order of ['newest-first', 'oldest-first'] as const) {
      const { admin } = provider([...older, ...burst], { order });
      const result = await admin.loginErrors(since);
      expect(result.complete, order).toBe(true);
      expect(
        result.events.map((e) => e.time),
        order,
      ).toEqual(burst.map((e) => e.time));
    }
  });

  it('stops paging once a newest-first page reaches the cursor', async () => {
    const { admin, calls } = provider([...events(1000, since - 1000), ...events(10, since + 1)]);
    const result = await admin.loginErrors(since);
    expect(result.events).toHaveLength(10);
    expect(calls).toHaveLength(1);
  });

  it('says when a cycle could not read everything, instead of claiming completeness', async () => {
    const { admin, calls } = provider(
      events(LOGIN_ERROR_PAGE * (LOGIN_ERROR_MAX_PAGES + 2), since + 1),
    );
    const result = await admin.loginErrors(since);
    expect(result.complete).toBe(false);
    expect(calls).toHaveLength(LOGIN_ERROR_MAX_PAGES);
  });

  it('fails loudly when the provider refuses, so the cursor does not move', async () => {
    const { admin } = provider([], { status: 403 });
    await expect(admin.loginErrors(since)).rejects.toThrow(/Identity provider/);
  });
});
