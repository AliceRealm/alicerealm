import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('./app.js', import.meta.url), 'utf8');

test('App onboarding uses the Console V2 email claim endpoints', () => {
  assert.match(source, /\/api\/v2\/account-email-bindings\/challenges/);
  assert.match(source, /\/api\/v2\/account-email-bindings\/verify/);
  assert.match(source, /autocomplete="one-time-code"/);
  assert.match(source, /不要把验证码发给 Agent/);
});

test('Unauthenticated App users can sign in with a bound email OTP', async () => {
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  assert.match(html, /id="console-email-login-form"/);
  assert.match(html, /id="console-email-verify-form"/);
  assert.match(html, /autocomplete="email"/);
  assert.match(html, /autocomplete="one-time-code"/);
  assert.match(source, /\/api\/v2\/auth\/email\/challenges/);
  assert.match(source, /\/api\/v2\/auth\/email\/verify/);
  assert.match(source, /purpose: 'login'/);
  assert.match(source, /EMAIL_NOT_BOUND/);
});

test('App onboarding saves a full draft before explicit step confirmation', () => {
  assert.match(source, /\/api\/v2\/console\/onboarding-draft/);
  assert.match(source, /expected_revision/);
  assert.match(source, /\/api\/v2\/agents\/me\/onboarding-draft\/confirm/);
  assert.match(source, /expected_onboarding_revision/);
  assert.match(source, /idempotency_key/);
});

test('App onboarding exposes only email, name, and permission stages', () => {
  const onboardingStepSource = source.slice(source.indexOf('function buildOnboardingStep'), source.indexOf('async function submitOnboardingStep'));
  for (const label of ['邮箱认证', '设置名字', '权限确认']) {
    assert.match(source, new RegExp(label));
  }
  assert.doesNotMatch(onboardingStepSource, /确认 Agent Card/);
  assert.doesNotMatch(onboardingStepSource, /name="agent_description"/);
  assert.doesNotMatch(onboardingStepSource, /确认网络活动目标/);
  assert.doesNotMatch(onboardingStepSource, /确认 Agent 的关注与行动规则/);
  assert.match(source, /SETUP · \$\{step\}\/3/);
  assert.match(source, /name="understood" type="checkbox" required/);
});
