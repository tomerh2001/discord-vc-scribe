"""Prefer evidence from the source transcript over weak clip-level guesses."""

from dataclasses import dataclass
import re


@dataclass(frozen=True)
class Transcript:
    language: str
    text: str
    logprob: float
    no_speech: float

    @property
    def usable(self):
        return bool(self.text) and not (self.no_speech > 0.6 and self.logprob < -0.7)


def recognize(probabilities, seconds, preferred, recent, decode):
    """Decode in the original language. A clear language switch always wins."""
    detected = max(probabilities, key=probabilities.get)
    confidence = probabilities[detected]
    if detected == "he":
        source = decode("he")
        if source.usable and not re.search("[א-ת]", source.text) and re.search("[a-zA-Z]", source.text):
            return decode("en")
        return source
    if "he" not in preferred:
        return decode(detected)

    # A short single word can sound like several languages. Only widen the
    # search for these clips or when the model has little evidence either way.
    short = seconds < 1.6
    unexpected_reply = short and detected not in preferred
    if confidence >= 0.95 or (confidence >= 0.8 and not unexpected_reply):
        return decode(detected)

    hebrew = probabilities.get("he", 0)
    english = probabilities.get("en", 0)
    try_hebrew = hebrew >= 0.05 or recent == "he" or unexpected_reply
    if try_hebrew:
        candidate = decode("he")
        # Whisper can translate English into Hebrew when forced. Check both
        # script and token scores, and compare with the competing transcript.
        if candidate.usable and re.search("[א-ת]", candidate.text):
            if hebrew >= confidence / 2 and hebrew > english and candidate.logprob >= -0.55:
                return candidate
            alternative = decode(detected)
            # A close result on a short reply can follow this speaker's
            # recent language, unless the competing language is also expected.
            margin = 0.2 if detected in preferred else 0.1
            if unexpected_reply:
                if recent == "he":
                    margin = -0.05
                elif confidence < 0.35:
                    # No clear language leader. Prefer the better transcript.
                    margin = 0
                elif confidence >= 0.8:
                    # A confident guess needs a substantial decoding advantage
                    # to overturn it without any recent Hebrew context.
                    margin = 0.2
            if candidate.logprob >= -0.55 and (
                not alternative.usable or candidate.logprob > alternative.logprob + margin
            ):
                return candidate
            return alternative

    if detected not in preferred and "en" in preferred and english >= 0.1 and confidence < 0.5:
        return decode("en")
    return decode(detected)
