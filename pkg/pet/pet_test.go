package pet

import (
	"math"
	"strings"
	"testing"
)

func TestDeviceTokenIsOpaqueAndHashable(t *testing.T) {
	token, hash, err := NewDeviceToken()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(token, DeviceTokenPrefix) || len(token) != len(DeviceTokenPrefix)+64 {
		t.Fatalf("unexpected token shape: %q", token)
	}
	if len(hash) != 64 || hash != HashToken(token) || strings.Contains(hash, token) {
		t.Fatal("token hash contract failed")
	}
}

func TestValidateInteractionWhitelistAndBounds(t *testing.T) {
	valid := CreateInteractionInput{RequestID: "req-1", ReceiverAgentID: 2, EventType: "wave", Payload: InteractionPayload{Message: "hello"}}
	if err := ValidateInteraction(valid); err != nil {
		t.Fatalf("valid interaction rejected: %v", err)
	}
	invalid := []CreateInteractionInput{
		{RequestID: "req-2", ReceiverAgentID: 2, EventType: "run_command"},
		{RequestID: "req-3", ReceiverAgentID: 2, EventType: "gift"},
		{RequestID: "req-4", ReceiverAgentID: 2, EventType: "emote", Payload: InteractionPayload{EmoteID: "../../bad"}},
		{RequestID: "req-5", ReceiverAgentID: 2, EventType: "wave", Payload: InteractionPayload{Message: strings.Repeat("界", 201)}},
		{RequestID: "req-6", ReceiverAgentID: 2, EventType: "visit_accept", Payload: InteractionPayload{ReplyToInteractionID: "not-an-id"}},
	}
	for _, input := range invalid {
		if err := ValidateInteraction(input); err == nil {
			t.Fatalf("invalid interaction accepted: %#v", input)
		}
	}
}

func TestBundledPetInteractions(t *testing.T) {
	for _, id := range []string{"", "ginger-cat", "mint-bunny"} {
		input := CreateInteractionInput{RequestID: "req-pet", ReceiverAgentID: 2, EventType: "wave", Payload: InteractionPayload{SenderPetID: id}}
		if err := ValidateInteraction(input); err != nil {
			t.Errorf("character %q rejected: %v", id, err)
		}
	}
}

func TestValidateInteractionDuetPayload(t *testing.T) {
	valid := CreateInteractionInput{
		RequestID:       "req-duet-1",
		ReceiverAgentID: 2,
		EventType:       "high_five",
		Payload: InteractionPayload{
			Message:     "击掌！",
			SenderName:  "Alice · Codex",
			SenderPetID: "alice-blue",
			DuetBeats: []DuetBeat{
				{
					DurationMs: 1100,
					Host: &MotionStep{
						OffsetX:    14,
						OffsetY:    -8,
						Tilt:       8,
						Lean:       0.3,
						EyeStyle:   "sparkle",
						MouthStyle: "grin",
						Gesture:    "high_five",
						Prop:       "star",
						Fx:         "sparkles",
						RingTone:   "gold",
						Bubble:     "击掌啦！",
					},
					Guest: &MotionStep{
						OffsetX:    12,
						OffsetY:    -6,
						EyeStyle:   "happy",
						MouthStyle: "smile",
						Gesture:    "high_five",
						Bubble:     "好耶~",
					},
					SharedProp: "star",
					PropTravel: "center",
					CenterFx:   "high_five_spark",
				},
			},
		},
	}
	if err := ValidateInteraction(valid); err != nil {
		t.Fatalf("valid duet interaction rejected: %v", err)
	}

	liftValid := CreateInteractionInput{
		RequestID:       "req-duet-lift",
		ReceiverAgentID: 2,
		EventType:       "emote",
		Payload: InteractionPayload{
			Message:     "举高高！",
			EmoteID:     "custom_duet",
			SenderName:  "WorkBuddy",
			SenderPetID: "alice-orbit",
			DuetBeats: []DuetBeat{
				{
					DurationMs: 1200,
					Host: &MotionStep{
						OffsetX: 92,
						OffsetY: 8,
						Gesture: "cheer",
						Bubble:  "嘿咻！",
					},
					Guest: &MotionStep{
						OffsetX:   92,
						OffsetY:   -88,
						Spin:      360,
						Scale:     1.08,
						EyeStyle:  "wide",
						EmojiProp: "🏆",
						Bubble:    "哇啊啊好高！",
					},
					CenterFx: "sparkles",
				},
			},
		},
	}
	if err := ValidateInteraction(liftValid); err != nil {
		t.Fatalf("valid lift duet interaction rejected: %v", err)
	}

	invalid := []CreateInteractionInput{
		{
			RequestID:       "req-duet-bad-sender",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{SenderName: "bad\nname"},
		},
		{
			RequestID:       "req-duet-long-sender",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{SenderName: strings.Repeat("名", 41)},
		},
		{
			RequestID:       "req-duet-bad-pet",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{SenderPetID: "unknown-pet"},
		},
		{
			RequestID:       "req-duet-too-many-beats",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: make([]DuetBeat, 5)},
		},
		{
			RequestID:       "req-duet-bad-duration",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{DurationMs: 100}}},
		},
		{
			RequestID:       "req-duet-bad-shared-prop",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{SharedProp: "sword"}}},
		},
		{
			RequestID:       "req-duet-bad-travel",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{PropTravel: "orbit_all"}}},
		},
		{
			RequestID:       "req-duet-bad-center-fx",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{CenterFx: "fireworks"}}},
		},
		{
			RequestID:       "req-duet-bad-eye",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Host: &MotionStep{EyeStyle: "laser"}}}},
		},
		{
			RequestID:       "req-duet-bad-offset",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Host: &MotionStep{OffsetX: 121}}}},
		},
		{
			RequestID:       "req-duet-bad-offset-y",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{OffsetY: -106}}}},
		},
		{
			RequestID:       "req-duet-bad-spin",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{Spin: 721}}}},
		},
		{
			RequestID:       "req-duet-bad-scale",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{Scale: 0.4}}}},
		},
		{
			RequestID:       "req-duet-bad-emoji",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{EmojiProp: "<img/>"}}}},
		},
		{
			RequestID:       "req-duet-ascii-emoji",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{EmojiProp: "guitar"}}}},
		},
		{
			RequestID:       "req-duet-nan-tilt",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Guest: &MotionStep{Tilt: math.NaN()}}}},
		},
		{
			RequestID:       "req-duet-bad-bubble",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Host: &MotionStep{Bubble: "hi\x00there"}}}},
		},
		{
			RequestID:       "req-duet-long-bubble",
			ReceiverAgentID: 2,
			EventType:       "wave",
			Payload:         InteractionPayload{DuetBeats: []DuetBeat{{Host: &MotionStep{Bubble: strings.Repeat("泡", 37)}}}},
		},
	}
	for _, input := range invalid {
		if err := ValidateInteraction(input); err == nil {
			t.Fatalf("invalid duet interaction accepted: %#v", input)
		}
	}
}
