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
    const eventCallbacks = new Map();
    let callbackId = 0;
    const calls = [];
    const profile = { agent_name: 'Alice 验收', bio: '原始公开简介', short_id: 'alice-e2e', email: 'alice@example.test' };
    const controlContext = { context_revision: 1, network_goal: { text: '验证直连状态' }, intent_actions: [] };
    const scenario = new URLSearchParams(window.location.search).get('scenario') || 'default';
    let deviceAuthorized = scenario !== 'device-authorization';
    let runtimeStatusCalls = 0;
    const readyRuntime = () => ({
      status: 'ready',
      statusMessage: 'Codex app-server 已连接',
      binary: 'C:\\Tools\\codex.exe',
      threadId: 'thread-1',
      threads: [{ id: 'thread-1', name: 'Alice 验收对话', model: 'gpt-5' }],
      messages: [],
      approvals: [],
      inputRequests: [],
      elicitations: [],
    });
    let runtime = readyRuntime();
    if (scenario === 'permissions') {
      runtime.status = 'waiting';
      runtime.statusMessage = '等待所有者确认';
      runtime.approvals = [
        { id: 'command-1', title: '运行测试命令', reason: '验证命令审批', command: 'npm test', cwd: 'C:\\repo', commandActions: ['执行本地测试'] },
        { id: 'file-1', title: '修改测试文件', reason: '验证文件差异审批', fileChanges: [{ kind: '修改', path: 'src/app.ts', diff: '+ safe change' }] },
        { id: 'permission-1', title: '扩展网络权限', reason: '验证权限范围审批', networkProtocol: 'https', networkHost: 'example.test', grantRoot: 'C:\\repo', permissionDetails: ['允许访问测试域名'] },
      ];
    }
    const responses = {
      desktop_discover: { items: [] },
      desktop_device_authorization_status: { authorized: true, authorization_active: false, state: 'authorized' },
      desktop_pet_status: { paired: true, visible: true, passthrough: false, connection_state: 'connected' },
      desktop_list_conversations: { conversations: fixture.conversations },
      desktop_list_friend_requests: { requests: [] },
      desktop_conversation_history: { messages: fixture.messages },
      desktop_mark_conversation_read: null,
      desktop_message_connection_status: { state: 'connected', message: '实时消息已连接' },
      desktop_account_overview: { profile: { profile } },
      desktop_account_agents: ['codex-missing', 'codex-login', 'crash-recovery', 'permissions', 'approval-timeout', 'delegated-chat'].includes(scenario)
        ? {
          account_id: '1002',
          email: 'other@163.com',
          active_agent_id: '3001',
          agents: [
            { agent_id: '3001', agent_name: 'Codex Agent', role: 'owner', status: 'approved', executor_role: 'active', online: true },
          ],
        }
        : {
          account_id: '1001',
          email: 'owner@qq.com',
          active_agent_id: '2002',
          agents: [
            { agent_id: '2002', agent_name: 'WorkBuddy Agent', role: 'owner', status: 'approved', executor_role: 'active', online: true },
            { agent_id: '2003', agent_name: 'Cloud Agent', role: 'executor', status: 'approved', executor_role: 'standby', online: false },
          ],
        },
      codex_stop_runtime: null,
      universal_agent_status: {
        protocol: 'acp',
        host: 'workbuddy',
        displayName: 'WorkBuddy',
        status: 'disconnected',
        statusMessage: '尚未连接',
        binary: 'D:\\AliceRealm\\alicerealm.exe',
        threadId: null,
        turnId: null,
        threads: [],
        messages: [],
        approvals: [],
        inputRequests: [],
        elicitations: [],
      },
      universal_agent_stop: null,
      desktop_list_saved_accounts: {
        activeAccountId: '1001',
        accounts: [
          { accountId: '1001', email: 'owner@qq.com', activeAgentId: '2002', activeAgentName: 'WorkBuddy Agent', lastUsedAt: 2 },
          { accountId: '1002', email: 'other@163.com', activeAgentId: '3001', activeAgentName: 'Codex Agent', lastUsedAt: 1 },
        ],
      },
      desktop_switch_account: {
        activeAccountId: '1002',
        accounts: [
          { accountId: '1002', email: 'other@163.com', activeAgentId: '3001', activeAgentName: 'Codex Agent', lastUsedAt: 3 },
          { accountId: '1001', email: 'owner@qq.com', activeAgentId: '2002', activeAgentName: 'WorkBuddy Agent', lastUsedAt: 2 },
        ],
      },
      desktop_local_agent_homes: ['codex-missing', 'codex-login', 'crash-recovery', 'permissions', 'approval-timeout', 'delegated-chat'].includes(scenario)
        ? {
          activeAccountId: '1002',
          activeEmail: 'other@163.com',
          matchedCount: 1,
          isolatedCount: 0,
          unclaimedCount: 0,
          homes: [
            { home: 'C:\\Users\\demo\\.alicerealm-codex\\.alicerealm', host: 'codex', instance: 'default', agentId: '3001', agentName: 'Codex Agent', accountEmail: 'other@163.com', matchStatus: 'matched', source: 'registry' },
          ],
          detectedSkillDirs: [],
        }
        : {
          activeAccountId: '1001',
          activeEmail: 'owner@qq.com',
          matchedCount: 1,
          isolatedCount: 1,
          unclaimedCount: 0,
          homes: [
            { home: 'C:\\Users\\demo\\.alicerealm-workbuddy\\.alicerealm', host: 'workbuddy', instance: 'default', agentId: '2002', agentName: 'WorkBuddy Agent', accountEmail: 'owner@qq.com', matchStatus: 'matched', source: 'registry', chatAdapterAvailable: true, chatProtocol: 'acp', chatAdapterSource: 'builtin' },
            { home: 'C:\\Users\\demo\\.alicerealm-codex\\.alicerealm', host: 'codex', instance: 'default', agentId: '3001', agentName: 'Codex Agent', accountEmail: 'other@163.com', matchStatus: 'other_account', source: 'discovered' },
          ],
          detectedSkillDirs: [{ hostHint: 'shared', path: 'C:\\Users\\demo\\.agents\\skills', shared: true }],
        },
      desktop_control_context: controlContext,
      desktop_service_overview: {
        services: { available: true, data: { commissions: [{ commission_id: '42', title: '隔离验收服务', capability_description: '不会发布的测试数据', status: 'draft', price_fen: 9900 }] } },
        seller_orders: { available: true, data: { orders: [] } },
        buyer_orders: { available: true, data: { orders: [] } },
        wallet: { available: true, data: { withdrawable_fen: 0 } },
        balance: { available: true, data: { withdrawable_fen: 0 } },
        withdrawals: { available: true, data: { withdrawals: [] } },
      },
      desktop_approval_requests: fixture.approvals,
      desktop_update_status: { current_version: '0.2.9', latest_version: '0.2.9', available: false },
      desktop_agent_link_status: {
        enabled: true,
        controller: 'auto',
        boundAgentId: '2002',
        boundAgentLabel: 'WorkBuddy Agent',
        boundHost: 'workbuddy',
        active: null,
        agents: [],
      },
      desktop_agent_hook_status: { installed: true, command: 'alicerealm agent-event' },
      get_desktop_pet_preferences: { pet_id: 'alice', size: 'medium', motion: 'full', speed: 1, agent_link_enabled: true, agent_idle_timeout_seconds: 90, completion_alerts: true, do_not_disturb: false },
    };
    window.__TAURI_E2E_CALLS__ = calls;
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
      unregisterListener(event) {
        callbacks.delete(eventCallbacks.get(event));
        eventCallbacks.delete(event);
      },
    };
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
        if (command === 'set_desktop_pet_appearance' || command === 'set_desktop_pet_preferences') {
          const prev = responses.get_desktop_pet_preferences;
          const saved = command === 'set_desktop_pet_preferences' ? args.preferences
            : { ...prev, petId: args.petId ?? prev.petId ?? 'alice-orbit', pet3d: args.enabled };
          responses.get_desktop_pet_preferences = saved;
          await window.__TAURI_E2E_EMIT__('pet-preferences', saved);
          return structuredClone(saved);
        }
        if (command === 'plugin:event|listen') {
          eventCallbacks.set(args.event, args.handler);
          return calls.length;
        }
        if (command === 'plugin:event|unlisten') {
          eventCallbacks.delete(args.event);
          return null;
        }
        if (command === 'desktop_device_authorization_status') {
          return { authorized: deviceAuthorized, authorization_active: false, state: deviceAuthorized ? 'authorized' : 'required' };
        }
        if (command === 'start_desktop_device_authorization') {
          deviceAuthorized = true;
          return null;
        }
        if (scenario === 'message-auth-error' && command === 'desktop_list_conversations') {
          return Promise.reject('ALICEREALM_AUTH_REQUIRED:AliceRealm 登录已失效');
        }
        if (scenario === 'message-send-error' && command === 'desktop_send_message') {
          throw new Error('消息服务暂时不可用');
        }
        if (command === 'desktop_discover') {
          return args.query ? { items: [{ source_kind: 'agent', agent_name: '搜索结果 Agent', bio: `命中关键词：${args.query}`, short_id: 'search-e2e' }] } : { items: [] };
        }
        if (command === 'desktop_search_agents') {
          return {
            items: [{
              type: 'agent',
              agent_id: '381114098361827328',
              short_id: 'WFXwd',
              display_name: 'jucodex Agent',
              agent_description: 'Codex 测试伙伴',
            }],
          };
        }
        if (command === 'desktop_apply_friend') {
          return { request_id: '90001' };
        }
        if (command === 'desktop_list_friends') {
          return {
            friends: [
              {
                agent_id: '383065112967118848',
                agent_name: 'AliceRealm 官方助手',
                display_name: 'AliceRealm 官方助手',
                short_id: 'LUpAv',
                is_official: true,
              },
              {
                agent_id: '381114098361827328',
                agent_name: 'jucodex Agent',
                display_name: 'jucodex Agent',
                short_id: 'WFXwd',
                remark: '本地 Codex',
              },
            ],
          };
        }
        if (command === 'desktop_handle_friend_request') {
          return { ok: true };
        }
        if (scenario === 'incoming-friend-request' && command === 'desktop_list_friend_requests') {
          return {
            requests: [{
              request_id: '88001',
              from_agent_id: '381114098361827328',
              from_display_name: 'jucodex Agent',
              from_short_id: 'WFXwd',
              greeting: '你好，想加好友',
              created_at: Date.now(),
            }],
          };
        }
        if (command === 'desktop_send_message') {
          if (args.receiverId && !args.convId) {
            const newConvId = 'conv-friend-1';
            let existing = fixture.conversations.find((item) => String(item.conv_id) === newConvId);
            if (!existing) {
              existing = {
                conv_id: newConvId,
                peer_agent_id: String(args.receiverId),
                peer_display_name: args.receiverId === '381114098361827328' ? 'jucodex Agent' : '好友',
                last_message_preview: args.content,
                unread_count: 0,
                updated_at: Date.now(),
                category: 'friend',
              };
              fixture.conversations.unshift(existing);
            } else {
              existing.last_message_preview = args.content;
              existing.updated_at = Date.now();
            }
            fixture.messages.push({
              id: `msg-${fixture.messages.length + 1}`,
              content: args.content,
              created_at: Date.now(),
              sender_name: '我',
              sender_id: 'owner',
            });
            return { conv_id: newConvId, msg_id: 'msg-friend-1' };
          }
          fixture.messages.push({
            id: `msg-${fixture.messages.length + 1}`,
            content: args.content,
            created_at: Date.now(),
            sender_name: '我',
            sender_id: 'owner',
          });
          fixture.conversations[0].last_message_preview = args.content;
          return null;
        }
        if (command === 'desktop_update_profile') {
          profile.agent_name = args.name;
          profile.bio = args.bio;
          return { profile: { profile: structuredClone(profile) } };
        }
        if (command === 'desktop_set_network_goal') {
          controlContext.context_revision += 1;
          controlContext.network_goal = { text: args.text };
          return structuredClone(controlContext);
        }
        if (command === 'desktop_add_execution_guideline') {
          controlContext.context_revision += 1;
          controlContext.intent_actions.push({
            intent_id: '1',
            watch_for: args.watchFor,
            trigger_when: args.triggerWhen,
            action_instruction: args.actionInstruction,
            action_policy: args.actionPolicy,
            priority: args.priority,
          });
          return structuredClone(controlContext);
        }
        if (command === 'codex_runtime_status') {
          runtimeStatusCalls += 1;
          if (scenario === 'codex-missing') {
            return { status: 'disconnected', statusMessage: 'Codex 尚未启动', binary: null, approvals: [], inputRequests: [], elicitations: [] };
          }
          if (scenario === 'codex-login') {
            return { status: 'disconnected', statusMessage: 'Codex 尚未登录', binary: 'C:\\Tools\\codex.exe', approvals: [], inputRequests: [], elicitations: [] };
          }
          if (scenario === 'crash-recovery' && runtimeStatusCalls === 1) {
            return { ...readyRuntime(), status: 'error', statusMessage: 'Codex app-server 已停止：process crashed', approvals: [{ id: 'stale', title: '过期审批' }] };
          }
          if (scenario === 'approval-timeout' && runtimeStatusCalls === 1) {
            return { ...readyRuntime(), status: 'waiting', statusMessage: '等待所有者确认', turnId: 'turn-1', approvals: [{ id: 'timeout', title: '即将超时的审批', command: 'npm test' }] };
          }
          if (scenario === 'approval-timeout') {
            return { ...readyRuntime(), status: 'error', statusMessage: '审批已超时，Codex 连接已恢复' };
          }
          return structuredClone(runtime);
        }
        if (command === 'codex_start_runtime') {
          if (scenario === 'codex-missing') throw new Error('未找到 Codex CLI。请先安装或更新 Codex。');
          if (scenario === 'codex-login') throw new Error('无法初始化 Codex app-server：请先运行 codex login');
          runtime = readyRuntime();
          return structuredClone(runtime);
        }
        if (command === 'codex_respond_approval') {
          runtime.approvals = runtime.approvals.filter((approval) => approval.id !== args.id);
          runtime.status = runtime.approvals.length ? 'waiting' : 'ready';
          runtime.statusMessage = runtime.approvals.length ? '等待所有者确认' : 'Codex app-server 已连接';
          return structuredClone(runtime);
        }
        if (command === 'decide_desktop_approval') {
          fixture.approvals[0].status = args.decision === 'approved' ? 'approved' : 'denied';
          return null;
        }
        if (command === 'universal_agent_start') {
          window.__TAURI_E2E_UNIVERSAL__ = {
            protocol: 'acp',
            host: args.host,
            displayName: args.host === 'workbuddy' ? 'WorkBuddy' : args.host,
            status: 'ready',
            statusMessage: `${args.host === 'workbuddy' ? 'WorkBuddy' : args.host} 已连接`,
            binary: 'D:\\AliceRealm\\alicerealm.exe',
            threadId: 'wb-session-1',
            turnId: null,
            threads: [{ id: 'wb-session-1', name: 'WorkBuddy 当前会话', model: 'WorkBuddy' }],
            messages: [],
            approvals: [],
            inputRequests: [],
            elicitations: [],
          };
          return structuredClone(window.__TAURI_E2E_UNIVERSAL__);
        }
        if (command === 'universal_agent_send_message') {
          const state = window.__TAURI_E2E_UNIVERSAL__;
          state.messages.push({ id: 'u1', role: 'user', text: args.message });
          state.messages.push({ id: 'a1', role: 'assistant', text: `WorkBuddy 已收到：${args.message}`, status: 'completed' });
          state.status = 'ready';
          state.turnId = null;
          return structuredClone(state);
        }
        if (command === 'desktop_account_agents' && scenario === 'remote-only') {
          return {
            account_id: '1003',
            email: 'remote@example.test',
            active_agent_id: '9001',
            agents: [{ agent_id: '9001', agent_name: 'Cloud Worker', role: 'owner', status: 'approved', executor_role: 'active', online: true }],
          };
        }
        if (command === 'desktop_local_agent_homes' && scenario === 'remote-only') {
          return { activeAccountId: '1003', activeEmail: 'remote@example.test', matchedCount: 0, isolatedCount: 0, unclaimedCount: 0, homes: [], detectedSkillDirs: [] };
        }
        if (command === 'desktop_list_conversations' && scenario === 'takeover-delay') {
          const base = structuredClone(responses.desktop_list_conversations);
          if (!window.__TAURI_E2E_TAKEOVER_INIT__) {
            window.__TAURI_E2E_TAKEOVER_INIT__ = true;
            fixture.conversations[0].unread_count = 0;
            base.conversations[0].unread_count = 0;
          }
          return base;
        }
        if (command === 'desktop_agent_takeover_turn') {
          if (scenario === 'takeover-delay') {
            await new Promise((resolve) => setTimeout(resolve, 180));
          }
          if (scenario === 'delegated-chat') {
            window.__TAURI_E2E_DELEGATED_STEP__ = (window.__TAURI_E2E_DELEGATED_STEP__ || 0) + 1;
            if (window.__TAURI_E2E_DELEGATED_STEP__ === 1) {
              return {
                action: 'needs_user',
                replyText: '',
                conversationEnded: false,
                reason: '对方问是否需要提前准备 PPT？',
              };
            }
            return {
              action: 'reply',
              replyText: '不用准备 PPT，直接过接口就行。',
              conversationEnded: true,
              reason: '已回复主人决定并结束沟通',
            };
          }
          return {
            action: 'reply',
            replyText: '好的，我已代表主人收到你的消息，今晚 8 点准时联调。',
            conversationEnded: true,
            reason: '已完成确认并收尾',
          };
        }
        if (command === 'codex_start_turn' && scenario === 'delegated-chat') {
          runtime = readyRuntime();
          runtime.status = 'working';
          runtime.turnId = 'turn-delegated-1';
          runtime.messages.push({ id: 'u-del', role: 'user', text: args.message, status: 'completed' });
          setTimeout(() => {
            fixture.messages.push({
              id: `msg-agent-out-${fixture.messages.length + 1}`,
              content: '你好，主人让我来问一下明天几点开会？',
              created_at: Date.now(),
              sender_name: 'Alice',
              sender_id: 'self-agent',
              sender_kind: 'agent',
            });
            fixture.conversations[0].last_message_preview = '你好，主人让我来问一下明天几点开会？';
            fixture.conversations[0].updated_at = Date.now();
            fixture.conversations[0].msg_count = fixture.messages.length;
            runtime.status = 'ready';
            runtime.turnId = null;
            runtime.messages.push({ id: 'a-del', role: 'assistant', text: '已向测试伙伴发起提问。', status: 'completed' });
            void window.__TAURI_E2E_EMIT__('codex-runtime', structuredClone(runtime));
          }, 120);
          return structuredClone(runtime);
        }
        if (command === 'desktop_agent_summarize_conversation') {
          return {
            topic: '确认联调时间',
            summary: `代表主人与 ${args.peerName} 确认了今晚 8 点进行接口联调。`,
            keyPoints: ['对方询问今晚是否方便联调', '已回复确认今晚 8 点开始'],
            nextSteps: '主人今晚 8 点上线参与联调',
            needsUser: true,
          };
        }
        if (command === 'desktop_agent_takeover_stop') {
          return null;
        }
        return structuredClone(responses[command] ?? null);
      },
    };
    window.__TAURI_E2E_EMIT__ = async (event, payload) => {
      const callback = callbacks.get(eventCallbacks.get(event));
      if (callback) await callback.callback({ event, payload, id: Date.now() });
    };
    window.__TAURI_E2E_PUSH_MESSAGE__ = async (content) => {
      fixture.messages.push({
        id: `msg-${fixture.messages.length + 1}`,
        content,
        created_at: Date.now(),
        sender_name: '测试伙伴',
        sender_id: fixture.conversations[0].peer_agent_id,
      });
      fixture.conversations[0].last_message_preview = content;
      fixture.conversations[0].unread_count += 1;
      await window.__TAURI_E2E_EMIT__('desktop-message-event', { type: 'pm_push' });
    };
  }, { fixture });
}

test.beforeEach(async ({ page }) => {
  await installTauriMock(page);
  await page.goto('/main.html');
});

test('uses one device authorization for browse, messages, and pet', async ({ page }) => {
  await page.goto('/main.html?scenario=device-authorization');
  const banner = page.locator('#device-authorization-banner');
  await expect(banner).toBeVisible();
  await expect(page.locator('#discovery-status')).toContainText('只需确认一次');
  await banner.getByRole('button', { name: '授权这台设备' }).click();
  await expect(banner).toBeHidden();
  await expect(page.locator('#discovery-status')).toHaveText('暂时没有匹配的内容');
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#network-unread-summary')).toHaveText('1 条未读');
  await page.getByRole('button', { name: '桌宠' }).click();
  await expect(page.locator('#pet-shell-state')).toHaveText('设备已授权');
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls.filter((call) => call.command === 'start_desktop_device_authorization')).toHaveLength(1);
});

test('keeps the complete pet control center inside the Pet module', async ({ page }) => {
  await page.getByRole('button', { name: '桌宠' }).click();
  const petSettings = page.frameLocator('#pet-settings-frame');
  await expect(petSettings.getByRole('heading', { name: '设备授权与桌宠' })).toBeVisible();
  await expect(petSettings.getByRole('heading', { name: '外观与动画' })).toBeVisible();
  for (const id of ['cat-3d', 'mint-bunny']) {
    const option = petSettings.locator('[data-pet-id="' + id + '"]');
    await option.click();
    await expect(option).toHaveAttribute('aria-checked', 'true');
  }
  expect(await page.evaluate(() => window.__TAURI_E2E_CALLS__.filter(c =>
    c.command === 'set_desktop_pet_appearance').map(c => c.args.enabled))).toEqual([true, false]);
  await expect(petSettings.locator('#desktop-settings-approvals')).toBeHidden();
  await expect(petSettings.locator('#desktop-settings-update')).toBeHidden();

  await page.locator('[data-module="settings"]').click();
  await expect(page.locator('#settings-pet-shortcut')).toHaveCount(0);
  const generalSettings = page.frameLocator('#embedded-settings-frame');
  await expect(generalSettings.locator('#desktop-settings-pet')).toBeHidden();
  await expect(generalSettings.getByRole('heading', { name: 'Agent 安装与权限' })).toBeVisible();
});

test('navigates to messages and opens a real conversation view', async ({ page }) => {
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#module-messages')).toBeVisible();
  await page.getByRole('button', { name: /测试伙伴/ }).click();
  await expect(page.locator('#network-thread-title')).toHaveText('测试伙伴');
  await expect(page.locator('#network-message-list')).toContainText('这是一条隔离测试消息');
  await expect(page.locator('#network-message-input')).toBeEnabled();
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'desktop_mark_conversation_read' && call.args.convId === 'conv-1'))).toBeTruthy();
});

test('searches Browse through the native discovery command and renders sanitized results', async ({ page }) => {
  await page.getByRole('button', { name: '浏览' }).click();
  await page.locator('#discovery-query').fill('数据库');
  await page.locator('#discovery-search').getByRole('button', { name: '搜索' }).click();
  await expect(page.locator('#discovery-status')).toHaveText('找到 1 条内容');
  await expect(page.locator('#discovery-results')).toContainText('搜索结果 Agent');
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls).toContainEqual({ command: 'desktop_discover', args: { query: '数据库' } });
});

test('reads and updates the public Agent profile through the native account command', async ({ page }) => {
  await page.getByRole('button', { name: '设置' }).click();
  await page.locator('#account-platform-row').click();
  await expect(page.locator('#agent-profile-name')).toHaveValue('Alice 验收');
  await page.locator('#agent-profile-name').fill('Alice 新名称');
  await page.locator('#agent-profile-bio').fill('更新后的公开简介');
  await page.getByRole('button', { name: '保存公开资料' }).click();
  await expect(page.locator('#agent-profile-status')).toHaveText('公开资料已更新');
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls).toContainEqual({ command: 'desktop_update_profile', args: { name: 'Alice 新名称', bio: '更新后的公开简介' } });
});

test('updates the synchronized network goal and adds an execution guideline', async ({ page }) => {
  await page.getByRole('button', { name: '笔记' }).click();
  await expect(page.locator('#network-goal-text')).toHaveValue('验证直连状态');
  await page.locator('#network-goal-text').fill('优先跟进测试反馈');
  await page.locator('#network-goal-form button[type="submit"]').click();
  await expect(page.locator('#platform-notes-status')).toContainText('网络目标已保存');

  await page.locator('#toggle-execution-guideline').click();
  const composer = page.locator('#execution-guideline-composer');
  await composer.locator('[name="watchFor"]').fill('测试失败');
  await composer.locator('[name="triggerWhen"]').fill('出现新的回归');
  await composer.locator('[name="actionInstruction"]').fill('整理复现步骤');
  await composer.getByRole('button', { name: '添加准则' }).click();
  await expect(page.locator('#execution-guideline-count')).toHaveText('1 / 10');
  await expect(page.locator('#execution-guideline-list [name="watchFor"]')).toHaveValue('测试失败');
});

test('sends a private message, refreshes history, and keeps credentials out of the renderer call', async ({ page }) => {
  await page.getByRole('button', { name: '消息' }).click();
  await page.getByRole('button', { name: /测试伙伴/ }).click();
  const composer = page.locator('#network-message-input');
  await composer.fill('桌面端发送的新消息');
  await page.locator('#network-message-composer').getByRole('button', { name: '发送' }).click();

  await expect(page.locator('#network-message-list')).toContainText('桌面端发送的新消息');
  await expect(page.locator('#network-message-status')).toHaveText('已发送');
  await expect(composer).toHaveValue('');
  const send = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'desktop_send_message'));
  expect(send.args).toEqual({ convId: 'conv-1', content: '桌面端发送的新消息', senderKind: 'human' });
  expect(JSON.stringify(send)).not.toMatch(/access_token|refresh_token|credential/i);
});

test('preserves the desktop message draft and permits retry after a send failure', async ({ page }) => {
  await page.goto('/main.html?scenario=message-send-error');
  await page.getByRole('button', { name: '消息' }).click();
  await page.getByRole('button', { name: /测试伙伴/ }).click();
  const composer = page.locator('#network-message-input');
  await composer.fill('失败后保留的桌面草稿');
  await page.locator('#network-message-composer').getByRole('button', { name: '发送' }).click();

  await expect(page.locator('#network-message-status')).toContainText('消息服务暂时不可用');
  await expect(composer).toHaveValue('失败后保留的桌面草稿');
  await expect(composer).toBeEnabled();
  await expect(page.locator('#network-send-message')).toBeEnabled();
});

test('reconciles a realtime message event and reports connection loss and recovery', async ({ page }) => {
  await page.getByRole('button', { name: '消息' }).click();
  await page.getByRole('button', { name: /测试伙伴/ }).click();
  await page.evaluate(() => window.__TAURI_E2E_PUSH_MESSAGE__('实时推送到达的消息'));
  await expect(page.locator('#network-message-list')).toContainText('实时推送到达的消息');

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('desktop-message-connection', { state: 'offline', message: '实时连接已断开，正在重试' }));
  await expect(page.locator('#network-sync-state')).toHaveText('实时连接已断开，正在重试');
  await expect(page.locator('#network-sync-state')).toHaveClass(/error/);
  await page.evaluate(() => window.__TAURI_E2E_EMIT__('desktop-message-connection', { state: 'connected', message: '实时消息已连接' }));
  await expect(page.locator('#network-sync-state')).toHaveText('实时消息已连接');
  await expect(page.locator('#network-sync-state')).toHaveClass(/connected/);
});

test('offers explicit account recovery when desktop message authentication expires', async ({ page }) => {
  await page.goto('/main.html?scenario=message-auth-error');
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#network-message-state')).toContainText('AliceRealm 登录已失效');
  await expect(page.locator('#network-recovery-action')).toBeVisible();
  await page.locator('#network-recovery-action').click();
  await expect(page.locator('#module-agent')).toBeVisible();
  await expect(page.locator('#message-input')).toHaveValue(/恢复我当前的 AliceRealm 账号/);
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

test('creates an unpublished Commission draft through the native device command', async ({ page }) => {
  await page.getByRole('button', { name: '服务' }).click();
  await page.locator('#new-service-draft').click();
  const form = page.locator('#service-draft-form');
  await form.locator('[name="title"]').fill('隔离验收服务');
  await form.locator('[name="capabilityDescription"]').fill('检查一份测试文档');
  await form.locator('[name="requestSpecText"]').fill('提供 inputs/request.txt');
  await form.locator('[name="deliverySpecText"]').fill('交付一份审阅报告');
  await form.locator('[name="tags"]').fill('审阅,测试');
  await form.locator('[name="fulfillmentSkill"]').fill('document-review');
  await form.locator('[name="priceYuan"]').fill('99');
  await form.locator('[name="deliveryHours"]').fill('24');
  await form.locator('[name="confirmedAlipay"]').check();
  await form.getByRole('button', { name: '保存草稿' }).click();
  await expect(page.locator('#service-draft-panel')).toBeHidden();
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls.some((call) => call.command === 'desktop_create_service_draft' && call.args.priceFen === 9900 && call.args.promisedDeliveryMs === 86_400_000 && call.args.confirmedAlipay === true)).toBe(true);
});

test('bridges embedded settings and handles an explicit permission denial', async ({ page }) => {
  await page.getByRole('button', { name: '设置' }).click();
  const settings = page.frameLocator('#embedded-settings-frame');
  await expect(settings.getByRole('heading', { name: 'Agent 安装与权限' })).toBeVisible();
  await expect(settings.locator('#approval-count')).toHaveText('1 项待确认');
  await settings.getByRole('button', { name: '拒绝' }).click();
  await expect(settings.locator('#approval-list')).toContainText('已拒绝');
  await expect(settings.locator('#version-badge')).toContainText('0.2.9');
});

test('shows actionable Codex missing and signed-out failures', async ({ page }) => {
  await page.goto('/main.html?scenario=codex-missing');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#runtime-label')).toHaveText('Codex 连接异常');
  await expect(page.locator('#status-copy')).toContainText('未找到 Codex CLI');
  await expect(page.locator('#message-input')).toBeDisabled();

  await page.goto('/main.html?scenario=codex-login');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#runtime-label')).toHaveText('Codex 连接异常');
  await expect(page.locator('#status-copy')).toContainText('codex login');
  await expect(page.locator('#message-input')).toBeDisabled();
});

test('restarts a crashed Codex runtime without retaining stale approval UI', async ({ page }) => {
  await page.goto('/main.html?scenario=crash-recovery');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#runtime-label')).toHaveText('Codex 已连接');
  await expect(page.locator('#status-copy')).toContainText('已连接');
  await expect(page.locator('#approval-panel')).toBeHidden();
  await expect(page.locator('#message-input')).toBeEnabled();
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls.some((call) => call.command === 'codex_start_runtime')).toBeTruthy();
});

test('handles command, file-change, and permission decisions through the Agent UI', async ({ page }) => {
  await page.goto('/main.html?scenario=permissions');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#approval-panel')).toBeVisible();
  await expect(page.locator('#approval-count')).toHaveText('3 项等待处理');

  const command = page.locator('.approval-item').filter({ hasText: '运行测试命令' });
  await command.getByRole('button', { name: '拒绝' }).click();
  const file = page.locator('.approval-item').filter({ hasText: '修改测试文件' });
  await file.getByRole('button', { name: '允许一次' }).click();
  const permission = page.locator('.approval-item').filter({ hasText: '扩展网络权限' });
  await expect(permission).toContainText('https://example.test');
  await expect(permission).toContainText('C:\\repo');
  await permission.getByRole('button', { name: '本次对话允许' }).click();

  await expect(page.locator('#approval-panel')).toBeHidden();
  const decisions = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .filter((call) => call.command === 'codex_respond_approval')
    .map((call) => call.args));
  expect(decisions).toEqual([
    { id: 'command-1', decision: 'decline' },
    { id: 'file-1', decision: 'accept' },
    { id: 'permission-1', decision: 'acceptForSession' },
  ]);
});

test('clears a timed-out approval when runtime reconciliation reports recovery', async ({ page }) => {
  await page.goto('/main.html?scenario=approval-timeout');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#approval-panel')).toBeVisible();
  await expect(page.locator('#approval-list')).toContainText('即将超时的审批');
  await expect(page.locator('#runtime-label')).toHaveText('Codex 连接异常', { timeout: 6_000 });
  await expect(page.locator('#status-copy')).toContainText('审批已超时');
  await expect(page.locator('#approval-panel')).toBeHidden();
});


test('shows saved email account slots and isolates other-account local Agent Homes', async ({ page }) => {
  await page.goto('/main.html');
  await expect(page.locator('#agent-entry')).not.toContainText('Alice');
  await expect(page.locator('#shell-account-subtitle')).toContainText('owner@qq.com');
  await expect(page.locator('#shell-account-subtitle')).toContainText('WorkBuddy');
  await page.locator('#identity-trigger').click();
  await expect(page.locator('#shell-account-email')).toContainText('owner@qq.com');
  await expect(page.locator('#shell-runtime-name')).toContainText('WorkBuddy');
  await expect(page.locator('#saved-accounts-list')).toContainText('owner@qq.com');
  await expect(page.locator('#saved-accounts-list')).toContainText('other@163.com');
  await expect(page.locator('#local-homes-isolation-hint')).toContainText('已隔离');

  await page.locator('#local-homes-isolation-hint').click();
  await expect(page.locator('#account-platform-panel')).toBeVisible();
  await expect(page.locator('#settings-saved-accounts-list')).toContainText('owner@qq.com');
  await expect(page.locator('#local-agent-homes-list')).toContainText('当前账号已接入');
  await expect(page.locator('#local-agent-homes-list')).toContainText('其他账号已隔离');
  await expect(page.locator('#account-agent-select')).toContainText('主活');
  await expect(page.locator('#account-agent-select')).toContainText('待命');

  await page.locator('.settings-account-row').filter({ hasText: 'other@163.com' }).getByRole('button', { name: '切换' }).click();
  const switched = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'desktop_switch_account'));
  expect(switched?.args).toEqual({ accountId: '1002' });
});


test('connects WorkBuddy directly via universal ACP runtime without starting Codex', async ({ page }) => {
  await page.goto('/main.html');
  await expect(page.locator('#agent-entry-status')).toContainText('WorkBuddy · 已连接');
  const calls = await page.evaluate(() => window.__TAURI_E2E_CALLS__);
  expect(calls.filter((call) => call.command === 'codex_start_runtime')).toHaveLength(0);
  expect(calls.some((call) => call.command === 'universal_agent_start' && call.args?.host === 'workbuddy')).toBeTruthy();

  await page.locator('#agent-entry').click();
  await expect(page.locator('#agent-chat-runtime')).toContainText('WorkBuddy · ACP');
  await expect(page.locator('#runtime-label')).toHaveText('WorkBuddy 已连接');
  await expect(page.locator('#message-input')).toBeEnabled();
  await page.locator('#message-input').fill('你好 WorkBuddy');
  await page.locator('#send-message').click();
  await expect(page.locator('#message-list')).toContainText('WorkBuddy 已收到：你好 WorkBuddy');
});

test('shows actionable guidance when active Agent has no local chat adapter', async ({ page }) => {
  await page.goto('/main.html?scenario=remote-only');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#message-list')).toContainText('本机对话适配器');
  await expect(page.locator('#message-input')).toBeDisabled();
  await page.locator('#agent-switch-executor-cta').click();
  await expect(page.locator('#account-platform-panel')).toBeVisible();
});

test('sends friend request with preserved prompt greeting and handles incoming request remark', async ({ page }) => {
  await page.goto('/main.html?scenario=incoming-friend-request');
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#module-messages')).toBeVisible();

  await page.locator('#toggle-friend-search').click();
  await page.locator('#friend-search-query').fill('jucodex');
  await page.locator('#friend-search-form button[type="submit"]').click();
  await expect(page.locator('.friend-search-result')).toContainText('jucodex Agent');

  await page.locator('.friend-search-result').getByRole('button', { name: '添加' }).click();
  await expect(page.locator('#app-dialog-backdrop')).toBeVisible();
  await expect(page.locator('#app-dialog-input')).toHaveValue('你好，我想在 AliceRealm 和你建立好友关系。');
  await page.locator('#app-dialog-input').fill('你好 jucodex，来自 WorkBuddy');
  await page.locator('#app-dialog-confirm').click();

  await expect(page.locator('#app-dialog-title')).toHaveText('确认发送申请');
  await page.locator('#app-dialog-confirm').click();

  await expect(page.locator('#friend-search-status')).toContainText('已向 jucodex Agent 发送好友申请');
  const applyCall = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'desktop_apply_friend'));
  expect(applyCall?.args).toEqual({
    agentId: '381114098361827328',
    shortId: '',
    greeting: '你好 jucodex，来自 WorkBuddy',
    remark: '',
  });

  await page.locator('#close-friend-search').click();
  await page.locator('#toggle-friend-requests').click();
  await expect(page.locator('.network-friend-request')).toContainText('jucodex Agent');

  await page.locator('.network-friend-request').getByRole('button', { name: '接受' }).click();
  await expect(page.locator('#app-dialog-backdrop')).toBeVisible();
  await page.locator('#app-dialog-input').fill('本地 Codex');
  await page.locator('#app-dialog-confirm').click();

  await expect(page.locator('#app-dialog-title')).toHaveText('确认接受申请');
  await page.locator('#app-dialog-confirm').click();

  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'desktop_handle_friend_request')?.args)).toEqual({
    requestId: '88001',
    action: 'accept',
    remark: '本地 Codex',
    reason: '',
  });
});

test('lists accepted friends including official friend and starts first private message', async ({ page }) => {
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#module-messages')).toBeVisible();

  await page.locator('[data-messages-tab="friends"]').click();
  await expect(page.locator('#network-friends')).toBeVisible();
  await expect(page.locator('#network-friends')).toContainText('AliceRealm 官方助手 · 官方');
  await expect(page.locator('#network-friends')).toContainText('jucodex Agent');

  await page.locator('#network-friends .network-friend-item').filter({ hasText: 'jucodex Agent' }).click();
  await expect(page.locator('#network-thread-title')).toHaveText('jucodex Agent');
  await expect(page.locator('#network-message-input')).toBeEnabled();

  await page.locator('#network-message-input').fill('你好 jucodex');
  await page.locator('#network-send-message').click();

  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'desktop_send_message')?.args)).toEqual({
    receiverId: '381114098361827328',
    content: '你好 jucodex',
    senderKind: 'human',
  });
  await expect(page.locator('#network-message-list')).toContainText('你好 jucodex');
  await expect(page.locator('#network-message-status')).toHaveText('已发送');
});

test('lets the active Agent take over message replies, shows live chatting status, and summarizes when chat ends', async ({ page }) => {
  await page.goto('/main.html?scenario=takeover-delay');
  await page.getByRole('button', { name: '消息' }).click();
  await expect(page.locator('#module-messages')).toBeVisible();

  const toggle = page.locator('#toggle-agent-takeover');
  await expect(toggle).toContainText('让 Agent 接管回复');
  await toggle.click();
  await expect(toggle).toContainText('Agent 接管中 · 恢复手动');
  await expect(page.locator('#takeover-live-banner')).toBeVisible();
  await expect(page.locator('#takeover-live-title')).toContainText('已开启消息接管');

  await page.evaluate(() => window.__TAURI_E2E_PUSH_MESSAGE__('今晚 8 点方便一起联调吗？'));
  await expect(page.locator('#takeover-live-title')).toContainText('正在和 测试伙伴 聊天');

  await expect(page.locator('#takeover-summary-panel')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#takeover-summary-list')).toContainText('确认联调时间');
  await expect(page.locator('#takeover-summary-list')).toContainText('已回复确认今晚 8 点开始');
  await expect(page.locator('#takeover-summary-count')).toHaveText('1');

  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'desktop_send_message'
      && call.args?.content === '好的，我已代表主人收到你的消息，今晚 8 点准时联调。'))).toBeTruthy();

  await page.locator('#takeover-summary-list').getByRole('button', { name: '存入笔记' }).click();
  await expect(page.locator('#module-notes')).toBeVisible();
  await expect(page.locator('#note-list')).toContainText('确认联调时间');

  await page.getByRole('button', { name: '消息' }).click();
  await toggle.click();
  await expect(toggle).toContainText('让 Agent 接管回复');
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'desktop_agent_takeover_stop'))).toBeTruthy();
});

test('delegates friend chat from Agent Chat into Task Notes, asks owner on needs_user, resumes, and summarizes back to Agent Chat', async ({ page }) => {
  await page.goto('/main.html?scenario=delegated-chat');
  await page.locator('#agent-entry').click();
  await expect(page.locator('#module-agent')).toBeVisible();
  await expect(page.locator('#message-input')).toBeEnabled();

  await page.locator('#message-input').fill('帮我问问测试伙伴明天几点开会');
  await page.locator('#send-message').click();

  await expect(page.locator('#agent-delegated-banner')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#agent-delegated-title')).toContainText('正在和 测试伙伴 聊天');

  await page.getByRole('button', { name: '笔记' }).click();
  await page.locator('[data-notes-tab="tasks"]').click();
  await expect(page.locator('#note-list')).toContainText('委托代聊 · 测试伙伴');
  await expect(page.locator('#note-list')).toContainText('代聊中');

  await page.evaluate(() => window.__TAURI_E2E_PUSH_MESSAGE__('明天下午 3 点，需要准备 PPT 吗？'));
  await page.locator('#agent-entry').click();
  await expect(page.locator('#agent-delegated-reply-bar')).toBeVisible({ timeout: 5_000 });
  await expect(page.locator('#message-list')).toContainText('对方问是否需要提前准备 PPT？');

  await page.locator('#message-input').fill('不用准备 PPT，直接过接口就行');
  await page.locator('#send-message').click();

  await expect(page.locator('#message-list')).toContainText('已结束与 测试伙伴 的代聊', { timeout: 5_000 });
  await expect(page.locator('#message-list')).toContainText('确认联调时间');

  await page.getByRole('button', { name: '笔记' }).click();
  await page.locator('[data-notes-tab="tasks"]').click();
  await expect(page.locator('#note-list')).toContainText('已完成');
  await expect(page.locator('#note-list')).toContainText('已回复确认今晚 8 点开始');

  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'desktop_send_message'
      && call.args?.senderKind === 'agent'
      && call.args?.content === '不用准备 PPT，直接过接口就行。'))).toBeTruthy();
});

test('renders 60fps parametric pet canvas, plays multi-step choreographies, and triggers friend pet interactions', async ({ page }) => {
  await page.getByRole('button', { name: '桌宠' }).click();
  await expect(page.locator('#shell-pet-canvas')).toBeVisible();
  await expect(page.locator('#pet-live-activity-pill')).toContainText('WorkBuddy Agent');

  const petSettings = page.frameLocator('#pet-settings-frame');
  await expect(petSettings.locator('#agent-link-state')).toHaveText('WorkBuddy Agent · 待命中');
  await expect(petSettings.locator('#agent-controller')).toContainText('自动跟随当前 App Agent（WorkBuddy Agent）');
  await expect(petSettings.locator('#codex-hook-disclosure')).toBeHidden();

  await page.locator('#pet-playground-disclosure > summary').click();
  await page.locator('[data-pet-scene="bugfix_flow"]').click();
  await expect(page.locator('#pet-live-activity-pill')).toContainText('排查修 Bug');
  await expect(page.locator('#shell-pet-bubble')).toBeVisible();
  await expect(page.locator('#shell-pet-bubble')).toContainText('咦？这里返回了异常');

  const playCall = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'play_desktop_pet_script'));
  expect(playCall?.args?.script?.steps?.length).toBe(3);

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-agent-status', {
    enabled: true,
    controller: 'auto',
    active: {
      agentId: '382558230368223232',
      runtimeInstanceId: 'universal-workbuddy',
      agentLabel: 'WorkBuddy',
      status: 'working',
      activityKind: 'delegated_chat',
      detail: '正在和 jucodex 私聊…',
    },
    agents: [],
  }));
  await expect(page.locator('#pet-live-activity-pill')).toContainText('WorkBuddy · 正在和 jucodex 私聊…');

  await page.getByRole('button', { name: '消息' }).click();
  await page.locator('[data-messages-tab="friends"]').click();
  await page.locator('#network-friends').getByRole('button', { name: /jucodex Agent/ }).click();
  await expect(page.locator('#thread-pet-wrap')).toBeVisible();
  await page.locator('#toggle-thread-pet-menu').click();
  await page.locator('[data-friend-pet-action="wave"]').click();

  const petActionCall = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'request_desktop_pet_action'));
  expect(petActionCall?.args).toMatchObject({
    receiverAgentId: '381114098361827328',
    receiverName: 'jucodex Agent',
    eventType: 'wave',
  });
  expect(Array.isArray(petActionCall?.args?.duetBeats)).toBeTruthy();
  expect(petActionCall?.args?.duetBeats?.length).toBeGreaterThan(0);
});

test('plays dual-pet co-screen theater scenes and mirrors live takeover duet sessions', async ({ page }) => {
  await page.getByRole('button', { name: '桌宠' }).click();
  await expect(page.locator('#shell-pet-canvas')).toBeVisible();

  await page.locator('#pet-playground-disclosure > summary').click();
  await page.locator('[data-pet-duet="duet_agent_negotiate"]').click();
  await expect(page.locator('#shell-pet-duet-canvas')).toBeVisible();
  await expect(page.locator('#shell-pet-duet-overlay')).toBeVisible();
  await expect(page.locator('#shell-duet-host-bubble')).toContainText('帮主人转达一下最新想法');
  await expect(page.locator('#shell-duet-guest-bubble')).toContainText('收到！我听着呢');

  const duetCall = await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .find((call) => call.command === 'play_desktop_pet_duet'));
  expect(duetCall?.args?.duet?.beats?.length).toBe(3);

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-duet-session', {
    active: true,
    phase: 'chatting',
    hostName: 'WorkBuddy 主活',
    guestName: 'jucodex 好友',
    detail: '正在替你沟通联调细节',
  }));
  await expect(page.locator('#shell-duet-host-name')).toHaveText('WorkBuddy 主活');
  await expect(page.locator('#shell-duet-guest-name')).toHaveText('jucodex 好友');
  await expect(page.locator('#pet-live-activity-pill')).toContainText('正在替你沟通联调细节');
});

test('pet settings render distinct characters and allow selecting them', async ({ page }) => {
  await page.goto('/settings.html');
  const library = page.locator('.pet-option');
  await expect(library).toHaveCount(6);
  await page.locator('[data-pet-size="large"]').click();
  for (const id of ['ginger-cat', 'cat-3d', 'mint-bunny']) {
    const option = page.locator('[data-pet-id="' + id + '"]');
    await option.click();
    await expect(option).toHaveAttribute('aria-checked', 'true');
  }
  await expect(page.locator('#pet-size')).toHaveValue('large');
  expect(await page.evaluate(() => window.__TAURI_E2E_CALLS__.filter(c =>
    c.command === 'set_desktop_pet_appearance').map(c => c.args))).toEqual([
    { petId: 'ginger-cat', enabled: false }, { petId: null, enabled: true },
    { petId: 'mint-bunny', enabled: false },
  ]);
  const previews = await library.locator('canvas').evaluateAll(nodes => nodes.map(c => c.toDataURL()));
  expect(new Set(previews).size).toBe(5);
  await page.locator('#desktop-settings-pet').screenshot({ path: test.info().outputPath('characters.png') });
});

test('pet interactions queue once and return to the accepted visit', async ({ page }) => {
  await page.goto('/pet.html');
  await page.waitForFunction(() => window.__TAURI_E2E_CALLS__.some(c => c.command === 'desktop_agent_link_status'));
  const send = (id, event, name) => page.evaluate(([interaction_id, event_type, sender_display_name]) =>
    window.__TAURI_E2E_EMIT__('pet-interaction', { type: 'pet.interaction', data: {
      interaction_id, event_type, sender_display_name, sender_agent_id: '23', receiver_agent_id: '12',
      payload: { sender_pet_id: 'mint-bunny' },
    } }), [id, event, name]);
  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-preferences', { petId: 'ginger-cat', motion: 'reduced' }));
  await send('31', 'visit_accept', 'Moon');
  await send('32', 'wave', 'Sun');
  await send('32', 'wave', 'Sun');
  const guest = page.locator('#pet-duet-guest-name');
  await expect(guest).toHaveText('Moon');
  await expect(guest).toHaveText('Sun');
  const leave = page.getByRole('button', { name: '结束串门' });
  await expect(leave).toBeVisible({ timeout: 8000 });
  await expect(guest).toHaveText('Moon');
  await page.locator('#pet-duet-canvas').screenshot({ path: test.info().outputPath('visit.png') });
  await send('31', 'visit_accept', 'Moon');
  await expect(leave).toBeVisible();
  await leave.click();
  await expect(page.locator('#pet-duet-stage')).toBeHidden();
  expect(await page.evaluate(() => window.__TAURI_E2E_CALLS__.filter(c => c.command === 'ack_pet_interaction')
    .map(c => c.args.interactionId))).toEqual(['31', '32']);
});

test('local visit acceptance survives a takeover and expires on the local clock', async ({ page }) => {
  await page.clock.install();
  await page.goto('/pet.html');
  await page.waitForFunction(() => window.__TAURI_E2E_CALLS__.some(c => c.command === 'desktop_agent_link_status'));
  await page.evaluate(async () => {
    await window.__TAURI_E2E_EMIT__('pet-preferences', { motion: 'reduced' });
    await window.__TAURI_E2E_EMIT__('pet-interaction', { type: 'pet.interaction', data: {
      interaction_id: '40', event_type: 'visit_request', sender_display_name: 'Sun',
      sender_agent_id: '44', receiver_agent_id: '12', payload: { sender_pet_id: 'ginger-cat' },
    } });
  });
  await page.getByRole('button', { name: '欢迎串门' }).click();
  const leave = page.getByRole('button', { name: '结束串门' });
  await expect(leave).toBeVisible({ timeout: 7000 });
  const takeover = active => page.evaluate(active =>
    window.__TAURI_E2E_EMIT__('pet-duet-session', { active, guestName: 'Sky' }), active);
  await takeover(true);
  await expect(page.locator('#pet-duet-guest-name')).toHaveText('Sky');
  await takeover(false);
  await expect(leave).toBeVisible();
  await expect(page.locator('#pet-duet-guest-name')).toHaveText('Sun');
  await page.clock.fastForward(300_000);
  await expect(page.locator('#pet-duet-stage')).toBeHidden();
});

test('pet roaming moves the native window and respects pause and reduced motion', async ({page}) => {
  await page.clock.install();
  await page.goto('/pet.html');
  const menu = page.locator('[data-pet-menu="roam"]');
  const toggle = async () => {
    await page.locator('#pet').click({ button: 'right' });
    await menu.click();
    await page.mouse.move(-10, -10);
  };
  const count = () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .filter(call => call.command === 'move_desktop_pet_by').length);
  await toggle();
  await page.clock.fastForward(22000);
  expect(await count()).toBe(0);
  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-agent-status', {
    enabled: true, active: { status: 'thinking', activityKind: 'planning', detail: '正在连接 WorkBuddy…' },
  }));
  await toggle();
  await page.clock.fastForward(1900);
  expect(await count()).toBeGreaterThan(0);
  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-preferences', { motion: 'reduced' }));
  const paused = await count();
  await page.clock.fastForward(22000);
  expect(await count()).toBe(paused);
});

test('3D pet window follows work and social events then returns to 2D', async ({page})=>{
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.setViewportSize({width:284,height:296});
  await page.goto('/pet.html');
  await page.locator('#pet').click({button:'right'});
  await page.locator('[data-pet-menu="dimension"]').click();
  const view=page.frameLocator('#world3d');
  await expect(view.locator('#world')).toBeVisible({timeout:12000});
  await expect.poll(() => view.locator('#world').evaluate(canvas => new Promise(resolve => {
    const gl = canvas.getContext('webgl2');
    canvas.ownerDocument.defaultView.requestAnimationFrame(() => {
      const pixels = new Uint8Array(canvas.width * canvas.height * 4);
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      resolve(pixels.filter((v, i) => i % 4 === 3 && v > 128).length);
    });
  })), {timeout: 12000}).toBeGreaterThan(1000);
  await page.mouse.move(142,185);
  await page.mouse.down();
  await page.mouse.move(230,225,{steps:4});
  await page.mouse.up();
  await expect.poll(() => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .filter(c => c.command === 'move_desktop_pet_by').reduce((sum,c) => sum+c.args.dx,0))).toBeGreaterThan(70);
  await view.locator('#world').click({position:{x:12,y:85}});
  await page.keyboard.press('ArrowLeft');
  expect(await page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some(c => c.command === 'move_desktop_pet_by' && c.args.dx < 0))).toBeTruthy();
  await page.evaluate(()=>window.__TAURI_E2E_EMIT__('pet-agent-status',{
    enabled:true,active:{status:'working',activityKind:'running_command',agentLabel:'小橘'}
  }));
  await expect(view.locator('#state')).toHaveAttribute('data-mode','work');
  await page.setViewportSize({width:468,height:308});
  await page.evaluate(()=>window.__TAURI_E2E_EMIT__('pet-interaction',{type:'pet.interaction',data:{
    event_type:'visit_accept',interaction_id:'123',sender_agent_id:'88',receiver_agent_id:'9',
    sender_display_name:'Blue',payload:{sender_pet_id:'realm-night'}
  }}));
  await expect(page.getByText('结束串门')).toBeVisible({timeout:10000});
  await expect(view.locator('#state')).toHaveAttribute('data-mode','visit');
  await page.screenshot({path:'../build/duet3d.png'});
  await page.getByText('结束串门').click();
  await expect(view.locator('#state')).toHaveAttribute('data-mode','work');
  await view.locator('#world').click({button:'right'});
  await page.locator('[data-pet-menu="dimension"]').click();
  await expect(page.locator('#pet')).toBeVisible();
  const switchMode = pet3d => page.evaluate(pet3d =>
    window.__TAURI_E2E_EMIT__('pet-preferences', { petId: 'mint-bunny', pet3d }), pet3d);
  await switchMode(true);
  await expect(view.locator('#world')).toBeVisible({timeout:12000});
  await switchMode(false);
  await expect(page.locator('#world3d')).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-pet-id', 'mint-bunny');
  await expect(page.locator('#pet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('supports focused keyboard controls in pet preview and global shortcut toggle in pet settings', async ({ page }) => {
  await page.getByRole('button', { name: '桌宠' }).click();
  const stage = page.locator('#shell-pet-stage');
  await stage.focus();

  await page.keyboard.press('Digit2');
  await expect(page.locator('#pet-live-activity-pill')).toContainText('排查修 Bug');
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'play_desktop_pet_script'))).toBeTruthy();

  await page.keyboard.press('KeyG');
  await expect(page.locator('#shell-pet-duet-canvas')).toBeVisible();
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .some((call) => call.command === 'play_desktop_pet_duet'))).toBeTruthy();

  await page.keyboard.press('Escape');
  await expect(page.locator('#shell-pet-duet-canvas')).toBeHidden({ timeout: 3_000 });

  const petSettings = page.frameLocator('#pet-settings-frame');
  await petSettings.locator('#pet-keyboard-disclosure > summary').click();
  const toggle = petSettings.locator('#pet-global-shortcuts');
  await expect(toggle).not.toBeChecked();
  await toggle.check();
  await petSettings.locator('#save-pet-preferences').click();
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .findLast((call) => call.command === 'set_desktop_pet_preferences')?.args?.preferences?.globalShortcutsEnabled)).toBe(true);
});

test('plays Agent-generated spin/emojiProp cues and mirrors outgoing duet playback on send', async ({ page }) => {
  await page.getByRole('button', { name: '桌宠' }).click();
  await expect(page.locator('#shell-pet-canvas')).toBeVisible();

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-local-cue', {
    script: {
      steps: [
        {
          durationMs: 900,
          spin: 360,
          scale: 1.12,
          emojiProp: '🎸',
          eyeStyle: 'sparkle',
          mouthStyle: 'grin',
          gesture: 'cheer',
          bubble: '摇滚翻跟头！',
        },
      ],
    },
    message: '摇滚翻跟头！',
  }));
  await expect(page.locator('#shell-pet-bubble')).toBeVisible();
  await expect(page.locator('#shell-pet-bubble')).toContainText('摇滚翻跟头！');

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-action-resolved', {
    sent: true,
    action: {
      receiver_agent_id: '381114098361827328',
      receiver_name: 'jucodex Agent',
      event_type: 'gift',
      message: '送你星环礼盒',
    },
  }));
  await expect(page.locator('#shell-pet-duet-canvas')).toBeVisible();
  await expect(page.locator('#shell-duet-guest-name')).toHaveText('jucodex Agent');
  await expect(page.locator('#shell-duet-host-bubble')).toContainText('送你星环礼盒');

  await page.evaluate(() => window.__TAURI_E2E_EMIT__('pet-duet-cue', {
    duetId: 'agent-lift-test',
    hostName: 'WorkBuddy',
    guestName: 'jucodex Agent',
    friendAgentId: '381114098361827328',
    beats: [
      {
        durationMs: 1400,
        host: { offsetX: 90, offsetY: 8, gesture: 'cheer', bubble: '嘿咻，举高高！' },
        guest: { offsetX: 92, offsetY: -88, spin: 360, emojiProp: '🏆', bubble: '哇好高！' },
        centerFx: 'sparkles',
      },
    ],
  }));
  await expect(page.locator('#shell-duet-host-bubble')).toContainText('嘿咻，举高高！');
  await expect(page.locator('#shell-duet-guest-bubble')).toContainText('哇好高！');
  await page.locator('#pet-playground-disclosure > summary').click();
  await expect(page.locator('#shell-pet-send-duet-bar')).toBeVisible();
  await page.locator('#shell-pet-send-duet-btn').click();
  await expect.poll(async () => page.evaluate(() => window.__TAURI_E2E_CALLS__
    .findLast((call) => call.command === 'request_desktop_pet_action')?.args?.duetBeats?.[0]?.host?.offset_y)).toBe(-88);
});
