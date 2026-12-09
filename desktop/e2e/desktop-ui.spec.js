import { expect, test } from '@playwright/test';

const fixture = {
  conversations: [{
    conv_id: 'conv-1',
    peer_display_name: '测试伙伴',
    peer_name: '测试伙伴',
    last_message_preview: '验收消息',
    unread_count: 1,
    updated_at: Date.now(),
    category: 'friend',
  }],
  messages: [{ id: 'msg-1', content: '这是一条隔离测试消息', created_at: Date.now(), sender_name: '测试伙伴' }],
  approvals: [{
    id: 'approval-1',
    title: '安装测试组件',
    agent_label: 'Alice',
    summary: '只用于端到端测试',
    operations: ['写入隔离测试目录'],
    status: 'pending',
  }],
};

async function installTauriMock(page) {
  await page.addInitScript(({ fixture }) => {
    const callbacks = new Map();
    let callbackId = 0;
    const calls = [];
    const responses = {
      desktop_discover: { items: [] },
      desktop_pet_status: { paired: true, visible: true, passthrough: false, connection_state: 'connected' },
      codex_runtime_status: { status: 'ready', approvals: [], inputRequests: [], elicitations: [] },
      desktop_list_conversations: { conversations: fixture.conversations },
      desktop_list_friend_requests: { requests: [] },
      desktop_conversation_history: { messages: fixture.messages },
      desktop_mark_conversation_read: null,
      desktop_control_context: { network_goal: '', execution_guidelines: [] },
      desktop_service_overview: {
        services: { available: true, data: { commissions: [{ commission_id: '42', title: '隔离验收服务', capability_description: '不会发布的测试数据', status: 'draft', price_fen: 9900 }] } },
        seller_orders: { available: true, data: { orders: [] } },
        buyer_orders: { available: true, data: { orders: [] } },
        wallet: { available: true, data: { withdrawable_fen: 0 } },
        balance: { available: true, data: { withdrawable_fen: 0 } },
        withdrawals: { available: true, data: { withdrawals: [] } },
      },
      desktop_approval_requests: fixture.approvals,
      desktop_update_status: { current_version: '0.2.5', latest_version: '0.2.5', available: false },
      desktop_agent_link_status: { connected: true, status: 'ready', agent_label: 'Alice' },
      desktop_agent_hook_status: { installed: true, command: 'alicerealm agent-event' },
      get_desktop_pet_preferences: { pet_id: 'alice', size: 'medium', motion: 'full', speed: 1, agent_link_enabled: true, agent_idle_timeout_seconds: 90, completion_alerts: true, do_not_disturb: false },
    };
    window.__TAURI_E2E_CALLS__ = calls;
    window.__TAURI_INTERNALS__ = {
      transformCallback(callback, once = false) {
        const id = ++callbackId;
        callbacks.set(id, { callback, once });
        return id;
      },
      unregisterCallback(id) { callbacks.delete(id); },
      convertFileSrc(path) { return path; },
      async invoke(command, args = {}) {
        calls.push({ command, args });
        if (command === 'plugin:event|listen') return calls.length;
        if (command === 'plugin:event|unlisten') return null;
        if (command === 'decide_desktop_approval') {
          fixture.approvals[0].status = args.decision === 'approved' ? 'approved' : 'denied';
          return null;
        }
        return structuredClone(responses[command] ?? null);
      },
    };
  }, { fixture });
}

test.beforeEach(async ({ page }) => {
  await installTauriMock(page);
  await page.goto('/main.html');
});

test('navigates to messages and opens a real conversation view', async ({ page }) => {
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#module-messages')).toBeVisible();
  await page.getByRole('button', { name: /测试伙伴/ }).click();
  await expect(page.locator('#network-thread-title')).toHaveText('测试伙伴');
  await expect(page.locator('#network-message-list')).toContainText('这是一条隔离测试消息');
  await expect(page.locator('#network-message-input')).toBeEnabled();
});

test('loads Commission service data without publishing or paying', async ({ page }) => {
  await page.getByRole('button', { name: '服务' }).click();
  await expect(page.locator('#module-services')).toBeVisible();
  await expect(page.locator('#owned-service-list')).toContainText('隔离验收服务');
  await expect(page.locator('#service-sync-state')).toHaveClass(/connected/);
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls.some((call) => call.command === 'desktop_service_overview')).toBeTruthy();
  expect(calls.some((call) => /publish|pay|withdraw/i.test(call.command))).toBeFalsy();
});

test('bridges embedded settings and handles an explicit permission denial', async ({ page }) => {
  await page.getByRole('button', { name: '设置' }).click();
  const settings = page.frameLocator('#embedded-settings-frame');
  await expect(settings.getByRole('heading', { name: 'Agent 安装与权限' })).toBeVisible();
  await expect(settings.locator('#approval-count')).toHaveText('1 项待确认');
  await settings.getByRole('button', { name: '拒绝' }).click();
  await expect(settings.locator('#approval-list')).toContainText('已拒绝');
  await expect(settings.locator('#version-badge')).toContainText('0.2.5');
});
