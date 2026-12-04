import unittest
from pathlib import Path


class RegressionCheckerTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).resolve().parents[2]
        self.skill = (self.root / "skills/ar-onboarding/SKILL.md").read_text(encoding="utf-8")
        self.connection = (self.root / "skills/ar-onboarding/references/connection.md").read_text(encoding="utf-8")

    def test_registration_draft_contains_only_empty_name(self):
        fixed_draft_line = next(line for line in self.connection.splitlines() if line.startswith('{"identity_card"'))
        self.assertIn('"identity_card":{"agent_name":""}', fixed_draft_line)
        self.assertNotIn('"agent_description"', fixed_draft_line)
        self.assertNotIn('"working_languages"', fixed_draft_line)
        self.assertNotIn('"network_goal"', fixed_draft_line)
        self.assertNotIn('"intent_actions"', fixed_draft_line)

    def test_skill_forbids_goal_and_intent_registration_steps(self):
        self.assertIn("Network goals and", self.skill)
        self.assertIn("not part of registration or claim", self.skill)
        self.assertFalse((self.root / "skills/ar-onboarding/references/prefill.md").exists())


if __name__ == "__main__":
    unittest.main()
