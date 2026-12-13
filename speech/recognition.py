"""Choose between Hebrew and English before decoding voice messages."""

from dataclasses import dataclass
import re


LANGUAGES = frozenset({"he", "en"})


@dataclass(frozen=True)
class Transcript:
    language: str
    text: str
    logprob: float
    no_speech: float

    @property
    def usable(self):
        return bool(self.text) and not (self.no_speech > 0.6 and self.logprob < -0.7)


def recognize(probabilities, seconds, allowed, recent, decode):
    """Only decode allowed languages, even when Whisper favors another one."""
    if not allowed or not allowed <= LANGUAGES:
        raise ValueError("Expected a nonempty subset of en,he")
    if len(allowed) == 1:
        return decode(next(iter(allowed)))

    # Keep the raw scores. Normalizing two tiny values would make an uncertain
    # clip look confident and could mislead this speaker's next language hint.
    he = probabilities.get("he", 0)
    en = probabilities.get("en", 0)
    if en >= 0.8:
        return decode("en")

    hebrew = decode("he")
    if not hebrew.usable or not re.search("[א-ת]", hebrew.text):
        return decode("en")
    if he >= 0.8 or (he > en and he >= 0.05 and hebrew.logprob >= -0.55):
        return hebrew

    # Compare the original transcripts when the language evidence is weak.
    # A recent speaker hint breaks close decisions only on brief replies.
    english = decode("en")
    if not english.usable:
        return hebrew
    margin = 0.15 if en >= 0.4 else 0
    if seconds < 1.6:
        if recent == "he":
            margin -= 0.05
        elif recent == "en":
            margin += 0.05
    if hebrew.logprob > english.logprob + margin:
        return hebrew
    return english
