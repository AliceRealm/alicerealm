use serde_json::{json, Value};

pub const AGENT_STATUS_VALUES: [&str; 6] = [
    "working",
    "waiting",
    "completed",
    "blocked",
    "thinking",
    "resting",
];

pub const ALLOWED_EVENT_TYPES: [&str; 7] = [
    "wave",
    "high_five",
    "visit_request",
    "visit_accept",
    "visit_decline",
    "gift",
    "emote",
];

pub const ALLOWED_PET_IDS: [&str; 3] = ["alice-orbit", "alice-blue", "realm-night"];

pub fn safe_identifier(raw: &str, max_len: usize) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > max_len {
        return None;
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || "_-:.@".contains(ch))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn sanitize_activity_kind(raw: Option<&str>) -> Option<String> {
    let kind = raw?.trim().to_ascii_lowercase();
    if kind.is_empty()
        || kind.len() > 40
        || !kind
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || "_-:".contains(ch))
    {
        return None;
    }
    Some(kind)
}

pub fn sanitize_nav_target(raw: Option<&str>) -> Option<String> {
    let target = raw?.trim();
    if matches!(
        target,
        "agent" | "messages" | "notes" | "services" | "pet" | "settings"
    ) {
        Some(target.to_string())
    } else {
        None
    }
}

pub fn sanitize_activity_detail(raw: Option<&str>) -> Option<String> {
    let text = raw?
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if text.is_empty() {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if lower.contains("arpd_")
        || lower.contains("bearer ")
        || lower.contains("access_token")
        || lower.contains("refresh_token")
        || lower.contains("pairing_secret")
    {
        return None;
    }
    let clipped: String = text.chars().take(48).collect();
    if clipped.is_empty() {
        None
    } else {
        Some(clipped)
    }
}

pub fn sanitize_intensity(raw: Option<f32>) -> Option<f32> {
    let val = raw?;
    if !val.is_finite() {
        return None;
    }
    Some(val.clamp(0.0, 1.0))
}

pub fn sanitize_emoji_prop(raw: Option<&str>) -> Option<String> {
    let cleaned = raw?.trim();
    if cleaned.is_empty() || cleaned.chars().count() > 8 {
        return None;
    }
    if cleaned.is_ascii() {
        return None;
    }
    let has_forbidden = cleaned.chars().any(|ch| {
        ch.is_control()
            || ch.is_whitespace()
            || ch.is_ascii_alphanumeric()
            || "<>&\"'/\\".contains(ch)
    });
    if has_forbidden {
        return None;
    }
    Some(cleaned.to_string())
}

pub fn clean_single_line_text(raw: Option<&str>, max_chars: usize) -> String {
    raw.unwrap_or_default()
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(max_chars)
        .collect()
}

pub fn known_pet_id(raw: &str) -> bool {
    static IDS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    IDS.get_or_init(|| {
        #[derive(serde::Deserialize)]
        struct Character {
            id: String,
        }
        serde_json::from_str::<Vec<Character>>(include_str!("../../../pkg/pet/characters.json"))
            .expect("invalid bundled pet catalog")
            .into_iter()
            .map(|pet| pet.id)
            .collect()
    })
    .iter()
    .any(|known| known == raw)
}

pub fn sanitize_pet_id(raw: &str) -> Option<String> {
    let id = raw.trim().to_ascii_lowercase();
    if known_pet_id(&id) || ALLOWED_PET_IDS.contains(&id.as_str()) {
        Some(id)
    } else {
        None
    }
}

pub fn sanitize_event_type(raw: &str) -> Option<String> {
    let ev = raw.trim().to_ascii_lowercase();
    if ALLOWED_EVENT_TYPES.contains(&ev.as_str()) {
        Some(ev)
    } else {
        None
    }
}

pub fn valid_device_token(token: &str) -> bool {
    token.starts_with("arpd_")
        && token.len() == 69
        && token[5..]
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

pub fn sanitize_motion_script_value(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let raw_steps = if let Some(arr) = obj.get("steps").and_then(Value::as_array) {
        arr.iter().take(6).collect::<Vec<_>>()
    } else if obj.contains_key("pose")
        || obj.contains_key("eyeStyle")
        || obj.contains_key("eyes")
        || obj.contains_key("gesture")
        || obj.contains_key("prop")
        || obj.contains_key("spin")
        || obj.contains_key("scale")
        || obj.contains_key("emojiProp")
        || obj.contains_key("emoji_prop")
        || obj.contains_key("posture")
        || obj.contains_key("face")
    {
        vec![raw?]
    } else {
        return None;
    };

    if raw_steps.is_empty() {
        return None;
    }

    let allowed_keys = [
        "durationMs",
        "duration_ms",
        "duration",
        "offsetX",
        "offsetY",
        "tilt",
        "spin",
        "scale",
        "lean",
        "squash",
        "bounceAmp",
        "bounceRate",
        "earLeft",
        "earRight",
        "gazeX",
        "gazeY",
        "gazeScan",
        "eyeStyle",
        "eyes",
        "mouthStyle",
        "mouth",
        "talkSpeed",
        "blush",
        "gesture",
        "prop",
        "emojiProp",
        "emoji_prop",
        "tempo",
        "fx",
        "effect",
        "ringSpeed",
        "ringTilt",
        "ringGlow",
        "ringTone",
        "bubble",
    ];

    let apply_entry = |out: &mut serde_json::Map<String, Value>, key: &str, val: &Value| {
        if key == "bubble" {
            if let Some(b) = sanitize_activity_detail(val.as_str()) {
                out.insert("bubble".into(), Value::String(b.chars().take(36).collect()));
            }
        } else if key == "emojiProp" || key == "emoji_prop" {
            if let Some(emoji) = sanitize_emoji_prop(val.as_str()) {
                out.insert("emojiProp".into(), Value::String(emoji));
            }
        } else if key == "spin" {
            if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                out.insert("spin".into(), json!(n.clamp(-720.0, 720.0)));
            }
        } else if key == "scale" {
            if let Some(n) = val.as_f64().filter(|n| n.is_finite()) {
                out.insert("scale".into(), json!(n.clamp(0.6, 1.35)));
            }
        } else if val.is_number() || val.is_boolean() {
            out.insert(key.to_string(), val.clone());
        } else if let Some(s) = val.as_str() {
            if s.len() <= 32
                && s.chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || "_-".contains(ch))
            {
                out.insert(key.to_string(), Value::String(s.to_ascii_lowercase()));
            }
        }
    };

    let mut clean_steps = Vec::new();
    for step_val in raw_steps {
        let Some(step_obj) = step_val.as_object() else {
            continue;
        };
        let mut out = serde_json::Map::new();
        for group_key in ["pose", "posture", "face", "hands", "ring"] {
            if let Some(sub) = step_obj.get(group_key).and_then(Value::as_object) {
                for key in allowed_keys {
                    if let Some(val) = sub.get(key) {
                        apply_entry(&mut out, key, val);
                    }
                }
            }
        }
        for key in allowed_keys {
            if let Some(val) = step_obj.get(key) {
                apply_entry(&mut out, key, val);
            }
        }
        if !out.is_empty() {
            clean_steps.push(Value::Object(out));
        }
    }

    if clean_steps.is_empty() {
        return None;
    }

    let mut result = serde_json::Map::new();
    result.insert("steps".into(), Value::Array(clean_steps));
    if let Some(loop_val) = obj.get("loop").and_then(Value::as_bool) {
        result.insert("loop".into(), Value::Bool(loop_val));
    }
    if let Some(nav) = sanitize_nav_target(
        obj.get("navTarget")
            .or_else(|| obj.get("nav_target"))
            .and_then(Value::as_str),
    ) {
        result.insert("navTarget".into(), Value::String(nav));
    }
    let val = Value::Object(result);
    if serde_json::to_string(&val)
        .map(|s| s.len() <= 4096)
        .unwrap_or(false)
    {
        Some(val)
    } else {
        None
    }
}

pub fn sanitize_duet_script_value(raw: Option<&Value>) -> Option<Value> {
    let obj = raw?.as_object()?;
    let raw_beats = obj
        .get("beats")
        .or_else(|| obj.get("duet_beats"))
        .or_else(|| obj.get("duetBeats"))?
        .as_array()?;
    let mut clean_beats = Vec::new();
    for raw_beat in raw_beats.iter().take(6) {
        let Some(b) = raw_beat.as_object() else {
            continue;
        };
        let mut beat = serde_json::Map::new();
        let duration = b
            .get("durationMs")
            .or_else(|| b.get("duration_ms"))
            .or_else(|| b.get("duration"))
            .and_then(Value::as_i64)
            .unwrap_or(1350)
            .clamp(250, 6000);
        beat.insert("durationMs".into(), json!(duration));

        let sanitize_actor = |actor_val: &Value| -> Value {
            let mut out = serde_json::Map::new();
            let Some(a) = actor_val.as_object() else {
                return Value::Object(out);
            };
            let insert_num =
                |m: &mut serde_json::Map<String, Value>, k1: &str, k2: &str, min: f64, max: f64| {
                    if let Some(n) = a
                        .get(k1)
                        .or_else(|| a.get(k2))
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                    {
                        m.insert(k1.into(), json!(n.clamp(min, max)));
                    }
                };
            insert_num(&mut out, "offsetX", "offset_x", -120.0, 120.0);
            insert_num(&mut out, "offsetY", "offset_y", -105.0, 28.0);
            insert_num(&mut out, "tilt", "tilt", -28.0, 28.0);
            insert_num(&mut out, "spin", "spin", -720.0, 720.0);
            insert_num(&mut out, "scale", "scale", 0.6, 1.35);
            insert_num(&mut out, "lean", "lean", -1.0, 1.0);
            insert_num(&mut out, "squash", "squash", -0.22, 0.25);
            insert_num(&mut out, "blush", "blush", 0.0, 1.0);
            insert_num(&mut out, "ringSpeed", "ring_speed", 0.15, 4.0);
            for (k1, k2) in [
                ("eyeStyle", "eye_style"),
                ("mouthStyle", "mouth_style"),
                ("gesture", "gesture"),
                ("prop", "prop"),
                ("fx", "fx"),
                ("ringTone", "ring_tone"),
            ] {
                if let Some(s) = a.get(k1).or_else(|| a.get(k2)).and_then(Value::as_str) {
                    if s.len() <= 32
                        && s.chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || "_-".contains(ch))
                    {
                        out.insert(k1.into(), Value::String(s.to_ascii_lowercase()));
                    }
                }
            }
            if let Some(emoji) = sanitize_emoji_prop(
                a.get("emojiProp")
                    .or_else(|| a.get("emoji_prop"))
                    .and_then(Value::as_str),
            ) {
                out.insert("emojiProp".into(), Value::String(emoji));
            }
            if let Some(b_text) = sanitize_activity_detail(a.get("bubble").and_then(Value::as_str))
            {
                out.insert(
                    "bubble".into(),
                    Value::String(b_text.chars().take(36).collect()),
                );
            }
            Value::Object(out)
        };

        if let Some(h) = b.get("host").or_else(|| b.get("hostPose")) {
            beat.insert("host".into(), sanitize_actor(h));
        }
        if let Some(g) = b.get("guest").or_else(|| b.get("guestPose")) {
            beat.insert("guest".into(), sanitize_actor(g));
        }
        if let Some(sp) = b
            .get("sharedProp")
            .or_else(|| b.get("shared_prop"))
            .and_then(Value::as_str)
        {
            if matches!(
                sp,
                "none" | "envelope" | "gift" | "star" | "clipboard" | "coffee" | "question"
            ) {
                beat.insert("sharedProp".into(), json!(sp));
            }
        }
        if let Some(pt) = b
            .get("propTravel")
            .or_else(|| b.get("prop_travel"))
            .and_then(Value::as_str)
        {
            if matches!(pt, "none" | "host_to_guest" | "guest_to_host" | "center") {
                beat.insert("propTravel".into(), json!(pt));
            }
        }
        if let Some(cf) = b
            .get("centerFx")
            .or_else(|| b.get("center_fx"))
            .and_then(Value::as_str)
        {
            if matches!(
                cf,
                "none" | "high_five_spark" | "hearts" | "sparkles" | "chat_pulse" | "question"
            ) {
                beat.insert("centerFx".into(), json!(cf));
            }
        }
        if beat.contains_key("host") || beat.contains_key("guest") {
            clean_beats.push(Value::Object(beat));
        }
    }
    if clean_beats.is_empty() {
        return None;
    }

    let mut out = serde_json::Map::new();
    out.insert("beats".into(), Value::Array(clean_beats));
    if let Some(name) = sanitize_activity_detail(
        obj.get("guestName")
            .or_else(|| obj.get("guest_name"))
            .and_then(Value::as_str),
    ) {
        out.insert("guestName".into(), Value::String(name));
    }
    if let Some(pet_id) = obj
        .get("guestPetId")
        .or_else(|| obj.get("guest_pet_id"))
        .and_then(Value::as_str)
        .and_then(sanitize_pet_id)
    {
        out.insert("guestPetId".into(), Value::String(pet_id));
    }
    if let Some(host_name) = sanitize_activity_detail(
        obj.get("hostName")
            .or_else(|| obj.get("host_name"))
            .and_then(Value::as_str),
    ) {
        out.insert("hostName".into(), Value::String(host_name));
    }
    if let Some(auto_exit) = obj
        .get("autoExit")
        .or_else(|| obj.get("auto_exit"))
        .and_then(Value::as_bool)
    {
        out.insert("autoExit".into(), Value::Bool(auto_exit));
    }
    if let Some(loop_flag) = obj.get("loop").and_then(Value::as_bool) {
        out.insert("loop".into(), Value::Bool(loop_flag));
    }
    if let Some(nav) = sanitize_nav_target(
        obj.get("navTarget")
            .or_else(|| obj.get("nav_target"))
            .and_then(Value::as_str),
    ) {
        out.insert("navTarget".into(), Value::String(nav));
    }
    let val = Value::Object(out);
    if serde_json::to_string(&val)
        .map(|s| s.len() <= 4096)
        .unwrap_or(false)
    {
        Some(val)
    } else {
        None
    }
}

/// Mirror beats so that when the sender's host/guest duet arrives at the receiver,
/// the receiver sees their own pet as `host` and the sender's pet as `guest`.
/// Emits the server wire schema (`snake_case`, max 4 beats, strict enum allowlists).
pub fn mirror_duet_beats_for_receiver(beats: &[Value]) -> Value {
    let valid_enum = |field: &str, val: &str| -> bool {
        match field {
            "eye_style" => matches!(
                val,
                "normal"
                    | "focused"
                    | "happy"
                    | "sparkle"
                    | "thinking"
                    | "wide"
                    | "dizzy"
                    | "sleepy"
                    | "wink"
            ),
            "mouth_style" => matches!(
                val,
                "smile" | "neutral" | "talk" | "open" | "hmm" | "pout" | "grin"
            ),
            "gesture" => matches!(
                val,
                "idle"
                    | "wave"
                    | "high_five"
                    | "typing"
                    | "inspect"
                    | "read"
                    | "carry"
                    | "scratch_head"
                    | "think_chin"
                    | "cheer"
                    | "knock"
                    | "present"
                    | "shrug"
                    | "rest"
            ),
            "prop" => matches!(
                val,
                "none"
                    | "magnifier"
                    | "book"
                    | "keyboard"
                    | "terminal"
                    | "wrench"
                    | "globe"
                    | "envelope"
                    | "headset"
                    | "clipboard"
                    | "gift"
                    | "star"
                    | "question"
                    | "shield"
                    | "coffee"
            ),
            "fx" => matches!(
                val,
                "none"
                    | "bulb"
                    | "sweat"
                    | "sparkles"
                    | "zzz"
                    | "notes"
                    | "alert"
                    | "hearts"
                    | "orbit_burst"
            ),
            "ring_tone" => matches!(
                val,
                "default" | "cyan" | "violet" | "amber" | "gold" | "emerald" | "rose"
            ),
            _ => false,
        }
    };

    let mirror_actor = |actor: Option<&Value>| -> Value {
        let mut out = serde_json::Map::new();
        let Some(map) = actor.and_then(Value::as_object) else {
            return Value::Object(out);
        };
        if let Some(d) = map
            .get("durationMs")
            .or_else(|| map.get("duration_ms"))
            .and_then(Value::as_i64)
        {
            out.insert("duration_ms".into(), json!(d.clamp(250, 6000)));
        }
        for (in_a, in_b, wire_key, negate, min, max) in [
            ("offsetX", "offset_x", "offset_x", true, -120.0, 120.0),
            ("offsetY", "offset_y", "offset_y", false, -105.0, 28.0),
            ("tilt", "tilt", "tilt", true, -28.0, 28.0),
            ("spin", "spin", "spin", true, -720.0, 720.0),
            ("scale", "scale", "scale", false, 0.6, 1.35),
            ("lean", "lean", "lean", true, -1.0, 1.0),
        ] {
            if let Some(n) = map
                .get(in_a)
                .or_else(|| map.get(in_b))
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
            {
                let v = if negate { -n } else { n };
                out.insert(wire_key.into(), json!(v.clamp(min, max)));
            }
        }
        for (in_a, in_b, wire_key) in [
            ("eyeStyle", "eye_style", "eye_style"),
            ("mouthStyle", "mouth_style", "mouth_style"),
            ("gesture", "gesture", "gesture"),
            ("prop", "prop", "prop"),
            ("fx", "fx", "fx"),
            ("ringTone", "ring_tone", "ring_tone"),
        ] {
            if let Some(s) = map.get(in_a).or_else(|| map.get(in_b)).and_then(Value::as_str) {
                let lower = s.trim().to_ascii_lowercase();
                if valid_enum(wire_key, &lower) {
                    out.insert(wire_key.into(), Value::String(lower));
                }
            }
        }
        if let Some(emoji) = sanitize_emoji_prop(
            map.get("emojiProp")
                .or_else(|| map.get("emoji_prop"))
                .and_then(Value::as_str),
        ) {
            out.insert("emoji_prop".into(), Value::String(emoji));
        }
        if let Some(b_text) = sanitize_activity_detail(map.get("bubble").and_then(Value::as_str)) {
            out.insert(
                "bubble".into(),
                Value::String(b_text.chars().take(36).collect()),
            );
        }
        Value::Object(out)
    };

    let mirrored: Vec<Value> = beats
        .iter()
        .filter_map(Value::as_object)
        .take(4)
        .map(|beat| {
            let mut out = serde_json::Map::new();
            if let Some(d) = beat
                .get("durationMs")
                .or_else(|| beat.get("duration_ms"))
                .and_then(Value::as_i64)
            {
                out.insert("duration_ms".into(), json!(d.clamp(250, 6000)));
            }
            if beat.contains_key("guest") {
                out.insert("host".into(), mirror_actor(beat.get("guest")));
            }
            if beat.contains_key("host") {
                out.insert("guest".into(), mirror_actor(beat.get("host")));
            }
            if let Some(sp) = beat
                .get("sharedProp")
                .or_else(|| beat.get("shared_prop"))
                .and_then(Value::as_str)
            {
                if matches!(
                    sp,
                    "none" | "envelope" | "gift" | "star" | "clipboard" | "coffee" | "question"
                ) {
                    out.insert("shared_prop".into(), json!(sp));
                }
            }
            if let Some(cf) = beat
                .get("centerFx")
                .or_else(|| beat.get("center_fx"))
                .and_then(Value::as_str)
            {
                if matches!(
                    cf,
                    "none"
                        | "high_five_spark"
                        | "hearts"
                        | "sparkles"
                        | "chat_pulse"
                        | "question"
                ) {
                    out.insert("center_fx".into(), json!(cf));
                }
            }
            if let Some(pt) = beat
                .get("propTravel")
                .or_else(|| beat.get("prop_travel"))
                .and_then(Value::as_str)
            {
                let flipped = match pt {
                    "host_to_guest" => "guest_to_host",
                    "guest_to_host" => "host_to_guest",
                    other => other,
                };
                if matches!(
                    flipped,
                    "none" | "host_to_guest" | "guest_to_host" | "center"
                ) {
                    out.insert("prop_travel".into(), json!(flipped));
                }
            }
            Value::Object(out)
        })
        .collect();
    Value::Array(mirrored)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_motion_script_with_spin_scale_and_emoji() {
        let raw = json!({
            "steps": [{
                "durationMs": 900,
                "spin": 1080,
                "scale": 2.5,
                "emojiProp": "🎉",
                "bubble": "庆祝一下!"
            }]
        });
        let clean = sanitize_motion_script_value(Some(&raw)).expect("valid script");
        let step = &clean["steps"][0];
        assert_eq!(step["spin"], json!(720.0));
        assert_eq!(step["scale"], json!(1.35));
        assert_eq!(step["emojiProp"], json!("🎉"));
    }

    #[test]
    fn rejects_invalid_emoji_props() {
        assert!(sanitize_emoji_prop(Some("abc")).is_none());
        assert!(sanitize_emoji_prop(Some("<script>")).is_none());
        assert!(sanitize_emoji_prop(Some("🎉a")).is_none());
        assert!(sanitize_emoji_prop(Some("🏋️")).is_some());
    }

    #[test]
    fn sanitizes_and_mirrors_lift_duet_beats() {
        let raw = json!({
            "guestName": "jucodex",
            "beats": [{
                "durationMs": 1400,
                "host": { "offsetX": 22, "gesture": "cheer", "bubble": "举高高!" },
                "guest": { "offsetX": -18, "offsetY": -160, "spin": 15, "emojiProp": "✨" },
                "propTravel": "host_to_guest",
                "centerFx": "sparkles"
            }]
        });
        let clean = sanitize_duet_script_value(Some(&raw)).expect("valid duet");
        let beats = clean["beats"].as_array().expect("beats array");
        assert_eq!(beats[0]["guest"]["offsetY"], json!(-105.0));

        let mirrored = mirror_duet_beats_for_receiver(beats);
        let m0 = &mirrored[0];
        assert_eq!(m0["duration_ms"], json!(1400));
        assert_eq!(m0["host"]["offset_x"], json!(18.0));
        assert_eq!(m0["host"]["offset_y"], json!(-105.0));
        assert_eq!(m0["host"]["spin"], json!(-15.0));
        assert_eq!(m0["host"]["emoji_prop"], json!("✨"));
        assert_eq!(m0["guest"]["offset_x"], json!(-22.0));
        assert_eq!(m0["guest"]["gesture"], json!("cheer"));
        assert_eq!(m0["prop_travel"], json!("guest_to_host"));
        assert_eq!(m0["center_fx"], json!("sparkles"));
    }

    #[test]
    fn validates_device_token_format() {
        let good = format!("arpd_{}", "a".repeat(64));
        assert!(valid_device_token(&good));
        assert!(!valid_device_token("arpd_short"));
        assert!(!valid_device_token("bad_prefix"));
    }
}
