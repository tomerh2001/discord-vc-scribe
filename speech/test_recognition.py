import unittest

from recognition import LANGUAGES, Transcript, recognize


class LanguageTests(unittest.TestCase):
    def choose(self, probabilities, *, recent="", seconds=1, he_text="מה קורה?", he_score=-0.3,
               en_text="What's up?", en_score=-0.5, allowed=LANGUAGES):
        self.calls = []

        def decode(language):
            self.assertIn(language, {"en", "he"})
            self.assertIn(language, allowed)
            self.calls.append(language)
            if language == "he":
                return Transcript("he", he_text, he_score, 0.05)
            return Transcript("en", en_text, en_score, 0.05)

        return recognize(probabilities, seconds, allowed, recent, decode).language

    def test_clear_language_switch_overrides_history(self):
        self.assertEqual(self.choose({"en": 0.98, "he": 0.01}, recent="he"), "en")
        self.assertEqual(self.calls, ["en"])
        self.assertEqual(self.choose({"he": 0.96, "en": 0.01}, recent="en"), "he")
        self.assertEqual(self.calls, ["he"])

    def test_third_language_cannot_win_even_at_full_confidence(self):
        for seconds in (0.55, 2, 35):
            for code in ("ru", "pt", "ar", "fr", "nn"):
                self.assertEqual(self.choose({code: 1.0}, recent=code, seconds=seconds), "he")
                self.assertEqual(self.calls, ["he", "en"])
                self.assertEqual(self.choose({code: 1.0}, en_score=-0.1, seconds=seconds), "en")

    def test_raw_scores_can_be_weak_for_both_languages(self):
        scores = {"pt": 0.89, "he": 0.004, "en": 0.03}
        self.assertEqual(self.choose(scores, he_score=-0.24, en_score=-0.64), "he")
        self.assertEqual(self.choose(scores, he_score=-0.5, en_score=-0.24), "en")

    def test_a_hebrew_label_requires_a_hebrew_transcript(self):
        self.assertEqual(self.choose({"he": 0.9}, he_text="Hello"), "en")
        self.assertEqual(self.choose({"he": 0.8}, he_text=""), "en")

    def test_short_replies_can_use_the_speakers_recent_language(self):
        scores = {"en": 0.05, "he": 0.01}
        self.assertEqual(self.choose(scores, recent="he", he_score=-0.4, en_score=-0.38), "he")
        self.assertEqual(self.choose(scores, recent="en", he_score=-0.4, en_score=-0.38), "en")
        self.assertEqual(self.choose(scores, recent="he", seconds=4, he_score=-0.4, en_score=-0.38), "en")

    def test_single_language_never_decodes_the_other_language(self):
        for code in LANGUAGES:
            self.assertEqual(self.choose({"fr": 1.0}, allowed={code}), code)
            self.assertEqual(self.calls, [code])

    def test_invalid_allowlist_cannot_widen_the_search(self):
        for codes in (set(), {"it"}, {"he", "en", "ru"}):
            with self.assertRaises(ValueError):
                self.choose({"ru": 0.99}, allowed=codes)
            self.assertEqual(self.calls, [])

    def test_empty_and_uncertain_noise_are_not_speech(self):
        self.assertFalse(Transcript("he", "", -0.1, 0).usable)
        self.assertFalse(Transcript("he", "תודה", -0.9, 0.8).usable)
