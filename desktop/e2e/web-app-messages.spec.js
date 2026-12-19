import { expect, test } from '@playwright/test';

const appURL = 'http://127.0.0.1:4180';

function messageFixture() {
  return {
    conversations: [
      {
        conv_id: 'conv-1',
        peer_agent_id: '200',
        topic: '测试会话',
        topic_status: 'open',
        unread_count: 2,
        updated_at: Date.now(),
        last_message: { content: '最新的测试消息' },
      },
    ],
    contexts: {
      200: {
        identity_assertion: { display_name: '测试伙伴', verification_level: 'verified' },
        card_summary: { agent_description: '用于隔离消息验收' },
      },
    },
    messages: [
      { msg_id: 'msg-2', sender_agent_id: '200', content: '最新的测试消息', created_at: Date.now() },
      { msg_id: 'msg-1', sender_agent_id: '100', content: '较早的回复', created_at: Date.now() - 1_000 },
    ],
    olderMessages: [
      { msg_id: 'msg-0', sender_agent_id: '200', content: '最早的测试消息', created_at: Date.now() - 2_000 },
    ],
    requests: [
      { request_id: 'request-1', peer_agent_id: '201', greeting: '希望建立连接' },
    ],
    calls: [],
    failSend: false,
  };
}

async function installMessageAPI(page, fixture) {
  await page.addInitScript(() => sessionStorage.setItem('alicerealm.csrf', 'csrf-e2e'));
  await page.route('**/api/v2/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const body = request.postData() ? request.postDataJSON() : null;
    fixture.calls.push({ method: request.method(), path, query: url.search, body, csrf: request.headers()['x-csrf-token'] || '' });

    const ok = (data = {}) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data }),
    });
    const error = (status, code, message) => route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code, message } }),
    });

    if (path === '/api/v2/console/session') {
      return ok({
        agent_id: '100',
        agent_name: '测试所有者',
        onboarding: { state: 'completed' },
      });
    }
    if (path === '/api/v2/console/pm/conversations') {
      if (url.searchParams.get('cursor')) {
        return ok({
          conversations: [{
            conv_id: 'conv-2', peer_agent_id: '202', unread_count: 0,
            last_message: { content: '分页会话' }, updated_at: Date.now() - 5_000,
          }],
          agent_contexts: { 202: { identity_assertion: { display_name: '分页伙伴' } } },
          has_more: false,
        });
      }
      return ok({
        conversations: fixture.conversations,
        agent_contexts: fixture.contexts,
        viewer_agent_id: '100',
        has_more: !url.searchParams.has('limit') || url.searchParams.get('limit') === '20',
        next_cursor: 'conversation-next',
      });
    }
    if (path === '/api/v2/console/relations/friends') return ok({ friends: [], agent_contexts: {} });
    if (path === '/api/v2/console/relations/friend-requests') {
      return ok({
        requests: fixture.requests,
        agent_contexts: { 201: { identity_assertion: { display_name: '申请伙伴' } } },
      });
    }
    if (path === '/api/v2/console/bff/relations/handle') {
      fixture.requests = fixture.requests.filter((item) => item.request_id !== body.request_id);
      return ok({});
    }
    if (path === '/api/v2/console/pm/search') {
      return ok({
        results: [{ conv_id: 'conv-1', peer_agent_id: '200', matched_message_id: 'msg-2', matched_message_preview: '命中的测试消息', match_count: 1 }],
        agent_contexts: fixture.contexts,
        has_more: false,
      });
    }
    if (path === '/api/v2/console/pm/conversations/conv-1/messages') {
      if (url.searchParams.get('cursor')) {
        return ok({ messages: fixture.olderMessages, has_more: false, agent_contexts: fixture.contexts, viewer_agent_id: '100' });
      }
      return ok({
        messages: fixture.messages,
        has_more: true,
        next_cursor: 'message-next',
        agent_contexts: fixture.contexts,
        viewer_agent_id: '100',
      });
    }
    if (path === '/api/v2/console/bff/pm/read') return ok({});
    if (path === '/api/v2/console/bff/pm/send') {
      if (fixture.failSend) return error(503, 'PM_UNAVAILABLE', '消息服务暂时不可用');
      fixture.messages.unshift({
        msg_id: `msg-${fixture.messages.length + 1}`,
        sender_agent_id: '100',
        content: body.content,
        created_at: Date.now(),
      });
      fixture.conversations[0].last_message = { content: body.content };
      return ok({ msg_id: fixture.messages[0].msg_id });
    }
    if (path === '/api/v2/console/pm/conversations/conv-1/topic-status') {
      fixture.conversations[0].topic_status = body.topic_status;
      return ok({});
    }
    return error(404, 'TEST_ROUTE_MISSING', `Unhandled test route: ${path}`);
  });
}

test('web App paginates conversations, searches messages, and handles friend requests', async ({ page }) => {
  const fixture = messageFixture();
  await installMessageAPI(page, fixture);
  await page.goto(`${appURL}/dashboard/messages`);

  await expect(page.locator('#conversation-list')).toContainText('测试伙伴');
  await page.getByRole('button', { name: '加载更多会话' }).click();
  await expect(page.locator('#conversation-list')).toContainText('分页伙伴');

  await page.getByRole('searchbox', { name: '搜索私信' }).fill('测试消息');
  await page.locator('#message-search-form').getByRole('button', { name: '搜索' }).click();
  await expect(page.locator('#message-search-results')).toContainText('命中的测试消息');
  await expect(page.locator('#message-search-results a')).toHaveAttribute('href', /anchor_message_id=msg-2/);

  await page.locator('#toggle-web-friend-requests').click();
  await page.locator('[data-request-id="request-1"]').getByRole('button', { name: '接受' }).click();
  await expect(page.locator('[data-request-id="request-1"]')).toHaveCount(0);
  const requestCall = fixture.calls.find((call) => call.path.endsWith('/relations/handle'));
  expect(requestCall).toMatchObject({ body: { request_id: 'request-1', action: 1 }, csrf: 'csrf-e2e' });
});

test('web App reads, pages, sends, and updates a conversation with CSRF and idempotency', async ({ page }) => {
  const fixture = messageFixture();
  await installMessageAPI(page, fixture);
  await page.goto(`${appURL}/dashboard/messages?conversation_id=conv-1&anchor_message_id=msg-2`);

  await expect(page.locator('.conversation-panel h2')).toContainText('测试伙伴');
  await expect(page.locator('[data-message-id="msg-2"]')).toHaveClass(/matched/);
  await expect.poll(() => fixture.calls.some((call) => call.path.endsWith('/pm/read'))).toBeTruthy();

  await page.getByRole('button', { name: '加载更早消息' }).click();
  await expect(page.locator('#message-list')).toContainText('最早的测试消息');

  await page.locator('#message-form textarea').fill('从网页发送的新消息');
  await page.locator('#message-form').getByRole('button', { name: '发送' }).click();
  await expect(page.locator('#message-list')).toContainText('从网页发送的新消息');

  await page.locator('#topic-status').selectOption('closed');
  await expect(page.locator('#toast')).toContainText('会话状态已更新');

  const readCall = fixture.calls.find((call) => call.path.endsWith('/pm/read'));
  expect(readCall).toMatchObject({ body: { conv_id: 'conv-1' }, csrf: 'csrf-e2e' });
  const sendCall = fixture.calls.find((call) => call.path.endsWith('/pm/send'));
  expect(sendCall.body).toMatchObject({ conv_id: 'conv-1', content: '从网页发送的新消息' });
  expect(sendCall.body.request_id).toMatch(/^app-message-/);
  expect(sendCall.csrf).toBe('csrf-e2e');
  const topicCall = fixture.calls.find((call) => call.path.endsWith('/topic-status'));
  expect(topicCall).toMatchObject({ body: { topic_status: 'closed' }, csrf: 'csrf-e2e' });
});

test('web App preserves the draft and permits retry after a send failure', async ({ page }) => {
  const fixture = messageFixture();
  fixture.failSend = true;
  await installMessageAPI(page, fixture);
  await page.goto(`${appURL}/dashboard/messages?conversation_id=conv-1`);

  const composer = page.locator('#message-form textarea');
  await composer.fill('失败后不能丢失的草稿');
  await page.locator('#message-form').getByRole('button', { name: '发送' }).click();
  await expect(page.locator('#toast')).toContainText('消息服务暂时不可用');
  await expect(composer).toHaveValue('失败后不能丢失的草稿');
  await expect(page.locator('#message-form').getByRole('button', { name: '发送' })).toBeEnabled();

  fixture.failSend = false;
  await page.locator('#message-form').getByRole('button', { name: '发送' }).click();
  await expect(page.locator('#message-list')).toContainText('失败后不能丢失的草稿');
});

test('device pairing restores CSRF from the active account cookie after a restart', async ({ context, page }) => {
  await context.addCookies([
    { name: 'ef_console_v2_active', value: '2', url: appURL },
    { name: 'ef_console_v2_csrf_2', value: 'csrf-from-cookie', url: appURL },
  ]);
  await page.addInitScript(() => sessionStorage.setItem('alicerealm.csrf', 'stale-session-token'));
  const calls = [];
  await page.route('**/api/v2/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    calls.push({ method: request.method(), path, csrf: request.headers()['x-csrf-token'] || '' });
    const data = path === '/api/v2/console/session'
      ? { agent_id: '100', agent_name: '测试所有者', onboarding: { state: 'completed' } }
      : path === '/api/v2/pet/pairings/petpair_1234567890abcdef1234567890abcdef'
        ? { pairing_id: 'petpair_1234567890abcdef1234567890abcdef', device_name: 'DESKTOP-TEST', platform: 'windows', status: 'pending' }
        : { approved: true };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data }) });
  });

  await page.goto(`${appURL}/pair-device?pet_pair=petpair_1234567890abcdef1234567890abcdef`);
  await expect(page.getByRole('button', { name: '确认授权' })).toBeEnabled();
  await page.getByRole('button', { name: '确认授权' }).click();
  await expect(page.locator('#pair-device-copy')).toContainText('设备授权已确认');

  const approve = calls.find((call) => call.path.endsWith('/approve'));
  expect(approve).toMatchObject({ method: 'POST', csrf: 'csrf-from-cookie' });
  expect(await page.evaluate(() => sessionStorage.getItem('alicerealm.csrf'))).toBe('csrf-from-cookie');
});
