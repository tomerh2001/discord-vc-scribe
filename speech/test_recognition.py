import unittest

from recognition import Transcript, recognize


class LanguageTests(unittest.TestCase):
    def choose(self, probabilities, *, recent="", seconds=1, he_text="מה קורה?", he_score=-0.3,
               other_score=-0.5, preferences=("he", "en")):
        self.calls = []

        def decode(language):
            self.calls.append(language)
            if language == "he":
                return Transcript("he", he_text, he_score, 0.05)
            return Transcript(language, "Other speech", other_score, 0.05)

        return recognize(probabilities, seconds, preferences, recent, decode).language

    def test_clear_switch_overrides_history(self):
        for code in ["en", "ru", "ar"]:
            self.assertEqual(self.choose({code: 0.98, "he": 0.01}, recent="he"), code)
            self.assertEqual(self.calls, [code])
        self.assertEqual(self.choose({"he": 0.96, "en": 0.01}, recent="en"), "he")

    def test_hebrew_greeting_mistaken_for_french(self):
        self.assertEqual(self.choose({"fr": 0.62, "he": 0.11, "en": 0.02}), "he")
        self.assertEqual(self.calls, ["he", "fr"])

    def test_hebrew_label_alone_does_not_make_an_english_transcript_hebrew(self):
        self.assertEqual(self.choose({"he": 0.7, "en": 0.19}, he_text="Hello"), "en")

    def test_stronger_russian_transcript_is_preserved(self):
        self.assertEqual(self.choose({"ru": 0.78, "he": 0.055, "en": 0.01},
                                     he_score=-0.5, other_score=-0.2), "ru")

    def test_short_reply_can_use_the_speakers_recent_language(self):
        scores = {"ar": 0.90, "he": 0.003}
        self.assertEqual(self.choose(scores, recent="he", he_score=-0.4, other_score=-0.38), "he")
        self.assertEqual(self.choose(scores, recent="en"), "ar")
        self.assertEqual(self.choose(scores, recent="he", seconds=4), "ar")

    def test_short_reply_with_no_history_compares_both_transcripts(self):
        scores = {"pt": 0.89, "he": 0.004, "en": 0.03}
        self.assertEqual(self.choose(scores, he_score=-0.24, other_score=-0.64), "he")
        self.assertEqual(self.choose(scores, he_score=-0.3, other_score=-0.34), "pt")
        self.assertEqual(self.choose(scores, seconds=2, he_score=-0.24, other_score=-0.64), "pt")
        scores = {"pt": 0.2, "he": 0.01, "en": 0.12}
        self.assertEqual(self.choose(scores, he_score=-0.53, other_score=-0.57), "he")
        self.assertEqual(self.choose(scores, he_score=-0.53, other_score=-0.44), "pt")

    def test_dont_force_hebrew_without_source_evidence(self):
        scores = {"ru": 0.53, "he": 0.06}
        self.assertEqual(self.choose(scores, he_score=-0.8), "ru")
        self.assertEqual(self.choose(scores, he_text="Good morning"), "ru")
        self.assertEqual(self.choose(scores, preferences=("en", "ru")), "ru")
        self.assertEqual(self.calls, ["ru"])

    def test_unexpected_weak_guess_can_be_english(self):
        self.assertEqual(self.choose({"el": 0.2, "en": 0.18}, seconds=5), "en")

    def test_empty_and_uncertain_noise_are_not_speech(self):
        self.assertFalse(Transcript("he", "", -0.1, 0).usable)
        self.assertFalse(Transcript("he", "תודה", -0.9, 0.8).usable)
