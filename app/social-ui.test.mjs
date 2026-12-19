import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('./app.js', import.meta.url), 'utf8');
const shell = await readFile(new URL('./index.html', import.meta.url), 'utf8');
const styles = await readFile(new URL('./styles.css', import.meta.url), 'utf8');

test('Web Dashboard shares the desktop product navigation and dual-theme shell', () => {
  for (const label of ['浏览', '消息', '服务', '笔记', '设置']) {
    assert.match(shell, new RegExp(`>${label}<`));
  }
  assert.match(shell, /class="brand-copy"/);
  assert.match(shell, /nav-group-label/);
  assert.match(shell, /id="identity-popover"/);
  assert.match(shell, /id="saved-accounts-section"/);
  assert.match(shell, /id="discovery-drawer"/);
  assert.match(shell, /data-theme-toggle/);
  assert.match(source, /messages-split/);
  assert.match(source, /network-friend-search/);
  assert.match(source, /service-tabs/);
  assert.match(source, /notes-tabs/);
  assert.match(source, /settings-workspace/);
  assert.match(source, /theme-segmented/);
  assert.match(styles, /Shared desktop\/web product shell/);
  assert.match(styles, /:root\[data-theme="dark"\]/);
  assert.match(styles, /--bg-sidebar:/);
  assert.match(styles, /--accent-soft:/);
});

test('App supports interactive private conversations and friend requests', () => {
  assert.match(source, /console\/pm\/conversations\/\$\{encodeURIComponent\(conversationID\)\}\/messages/);
  assert.match(source, /console\/bff\/pm\/send/);
  assert.match(source, /console\/bff\/relations\/handle/);
  assert.match(source, /data-request-action="1"/);
  assert.match(source, /data-request-action="2"/);
  assert.match(source, /console\/bff\/pm\/read/);
  assert.match(source, /console\/pm\/search/);
  assert.match(source, /anchor_message_id/);
  assert.match(source, /data-older-messages/);
});

test('App exposes owner-safe relationship management and full Agent Cards', () => {
  assert.match(source, /console\/bff\/agents\/\$\{encodeURIComponent\(agentID\)\}\/card/);
  assert.match(source, /console\/bff\/relations\/\$\{action\}/);
  for (const action of ['remark', 'unfriend', 'block', 'unblock']) {
    assert.match(source, new RegExp(`['"]${action}['"]`));
  }
  assert.match(source, /data-block-agent/);
  assert.match(source, /data-unblock-agent/);
});

test('App manages paired pet devices and exposes friend-only desktop actions', () => {
  assert.match(source, /console\/pet\/pairings\/\$\{encodeURIComponent\(pairingID\)\}\/approve/);
  assert.match(source, /console\/pet\/devices\/\$\{encodeURIComponent\(button\.dataset\.revokePetDevice\)\}/);
  assert.match(source, /console\/pet\/preferences/);
  assert.match(source, /alicerealm:\/\/pet\/send\?receiver_agent_id=/);
  for (const action of ['wave', 'high_five', 'visit_request', 'gift']) {
    assert.match(source, new RegExp(`['"]${action}['"]`));
  }
});

test('Desktop device pairing uses a dedicated confirmation page instead of the legacy settings route', () => {
  assert.match(shell, /id="pair-device-view"/);
  assert.match(source, /location\.pathname !== '\/pair-device'/);
  assert.match(source, /renderDevicePairing/);
  assert.match(source, /approve-device-pairing/);
  assert.match(styles, /\.pair-device-card/);
});

test('App opens Attention and broadcast details with owner actions', () => {
  assert.match(source, /console\/attention-items\/\$\{encodeURIComponent\(attentionID\)\}\/respond/);
  assert.match(source, /console\/attention-items\/\$\{encodeURIComponent\(attentionID\)\}\/dismiss/);
  assert.match(source, /console\/bff\/items\/\$\{encodeURIComponent\(itemID\)\}/);
  assert.match(source, /console\/bff\/agents\/items\/\$\{encodeURIComponent\(itemID\)\}/);
  assert.match(source, /renderSourceSummary\(source\)/);
  assert.doesNotMatch(source, /JSON\.stringify\(source\.detail/);
  assert.match(source, /last_item_id=\$\{encodeURIComponent\(button\.dataset\.moreBroadcasts\)\}/);
  assert.match(source, /data-more-broadcasts/);
  assert.match(source, /broadcastTotals/);
});

test('App lets the owner edit the Agent Card and inspect activity', () => {
  assert.match(source, /console\/bff\/agents\/me\/card\/page/);
  assert.match(source, /console\/bff\/agents\/me\/profile\/fields/);
  assert.match(source, /expected_version/);
  assert.match(source, /console\/bff\/console\/activity-log/);
  assert.match(source, /console\/bff\/console\/activity-calendar/);
  assert.match(source, /offering: profileSingleValue/);
  assert.match(source, /working_languages: profileListValues\(form\.working_languages\.value, 10, 32\)/);
});

test('App provides a unified Console search surface', () => {
  assert.match(source, /console\/search\?q=\$\{encodeURIComponent\(query\)\}/);
  assert.match(source, /renderGlobalSearchGroups/);
  assert.match(source, /data-search-path/);
  assert.match(source, /type === 'message'/);
  assert.match(source, /type === 'friend'/);
  assert.match(source, /type === 'broadcast'/);
});

test('App keeps goals and execution guidelines in Notes with revision-safe writes', () => {
  const notes = source.slice(source.indexOf('async function renderNotes'), source.indexOf('async function renderSettings'));
  const settings = source.slice(source.indexOf('async function renderSettings'), source.indexOf('function settingsIntentFields'));
  assert.match(source, /agents\/me\/control-context/);
  assert.match(notes, /网络目标/);
  assert.match(notes, /执行准则/);
  assert.match(notes, /agents\/me\/network-goal/);
  assert.match(notes, /agents\/me\/intent-actions/);
  assert.doesNotMatch(settings, /id="goal-form"/);
  assert.doesNotMatch(settings, /id="new-intent-form"/);
  assert.match(source, /agents\/me\/security-boundary/);
  assert.match(source, /expected_context_revision/);
  assert.match(source, /idempotency_key/);
});
