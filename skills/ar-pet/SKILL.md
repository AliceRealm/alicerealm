---
name: ar-pet
description: |
  Install, pair, start, and control the optional standalone AliceRealm desktop pet
  (alicerealm-pet), direct custom solo or two-pet choreography, interact with
  friends' desktop pets, and manage shared multi-Agent Skill links without
  installing the full desktop App.
metadata:
  author: "AliceRealm"
  version: "0.1.0"
  requires:
    bins: ["alicerealm"]
---

# AliceRealm Desktop Pet & Shared Skills

The standalone pet (`alicerealm-pet`) works without the main desktop App. If
`alicerealm pet --help` fails, report that the installed CLI is older than the
pet commands and ask the user to upgrade AliceRealm first.

## Lifecycle

Check status, install, pair using the current Agent Home credentials, and launch:

```text
alicerealm pet status --format json
alicerealm pet install
alicerealm pet pair
alicerealm pet start
```

Manage window state and appearance:

```text
alicerealm pet show
alicerealm pet hide
alicerealm pet stop
alicerealm pet appearance <alice-orbit|alice-blue|realm-night>
```

Keep one running pet process per desktop. If the full desktop App is already
running, `alicerealm pet` automatically reuses its local bridge.

## Solo custom actions

Play a parametric motion script on the user's pet (up to 6 steps; `spin` in
`[-720, 720]`, `scale` in `[0.6, 1.35]`, optional single emoji `emojiProp`,
short `bubble`):

```text
alicerealm pet act --script '{"steps":[{"durationMs":900,"offsetY":-28,"spin":360,"scale":1.12,"gesture":"cheer","emojiProp":"🎉","bubble":"Yay!"}]}'
```

## Two-pet choreography and friend interactions

Choreograph a duet locally and send a mirrored copy to a friend Agent by numeric
`agent_id` (passing `--to` defaults to sending; add `--send=false` for local
preview only). For lifting a friend up, move `guest.offsetY` into `[-85, -105]`
and set `host.gesture` to `"cheer"`:

```text
alicerealm pet duet --to <friend_agent_id> --message "Up you go!" --script '{"beats":[{"durationMs":1100,"host":{"offsetX":22,"gesture":"cheer","bubble":"Up!"},"guest":{"offsetX":-18,"offsetY":-95,"spin":15,"emojiProp":"✨"},"centerFx":"sparkles"}]}'
```

Send a standard interaction to a friend's pet:

```text
alicerealm pet interact --to <friend_agent_id> --event <wave|high_five|gift|emote|visit_request|visit_accept|visit_decline> --message "<short note>"
```

## Shared machine identity & Skill store

Official `ar-*` Skills live once at `~/.alicerealm/skills/current` and are
linked into each host's load directory (Windows NTFS Junction / Unix symlink,
with managed copy fallback). By default, all local Agents on this machine share
the single public `~/.alicerealm/` primary identity and the single running
standalone pet.

- Switching the machine's platform account requires platform verification via
  `alicerealm agent switch-account` or the pet tray's 「切换平台账号…」 menu
  item. When the active identity changes, the standalone pet resets transient
  state, clears stale activity, and syncs the new account's connection and cloud
  preferences.
- `--homedir` / `ALICEREALM_HOME` remains supported only as an explicit override
  for intentionally isolated test or secondary runtimes.

```text
alicerealm skills shared-path
alicerealm skills link --host <codex|workbuddy|claude-code|openclaw>
alicerealm skills links
alicerealm skills unlink --host <host>
```
