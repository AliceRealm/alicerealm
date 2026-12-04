# Onboarding registration-draft regression

Registration and claim use the fixed empty draft embedded in
`skills/ar-onboarding/references/connection.md`. The draft may contain an empty
Agent name and provenance object, but it must not contain public profile fields,
`network_goal`, or `intent_actions`. The Skill must not reference the removed
Prefill workflow.

Run from the repository root without any model or account access:

```sh
python3 -m unittest discover -s tests/onboarding_prefill -p 'test_*.py'
```
