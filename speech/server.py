"""Voice translation for VC Scribe, using the local Speaches model manager."""

import logging
import os
from pathlib import Path
from typing import Annotated

import ctranslate2
from fastapi import FastAPI, Form, HTTPException
from faster_whisper.vad import get_speech_timestamps
import numpy as np
from sentencepiece import SentencePieceProcessor
from speaches.dependencies import (
    ApiKeyDependency, AudioFileDependency, WhisperModelManagerDependency, get_config,
)
from speaches.main import create_app as speaches_app
from speaches.model_aliases import ModelId

from recognition import LANGUAGES, Transcript, recognize

log = logging.getLogger("uvicorn.error")
RATE = 16_000
EMPTY = {"text": "", "language": "unknown", "segments": []}


class HebrewTranslator:
    def __init__(self, path):
        self.source = SentencePieceProcessor(model_file=str(path / "source.spm"))
        self.target = SentencePieceProcessor(model_file=str(path / "target.spm"))
        self.translator = ctranslate2.Translator(
            str(path), device="cpu", compute_type="int8", intra_threads=4
        )

    def translate(self, text):
        tokens = self.source.encode(text, out_type=str) + ["</s>"]
        result = self.translator.translate_batch([tokens], beam_size=4)[0]
        return self.target.decode(result.hypotheses[0]).strip()


def speech_audio(audio):
    spans = get_speech_timestamps(audio, min_speech_duration_ms=100)
    if not spans:
        return None
    return np.concatenate([audio[s["start"]:s["end"]] for s in spans])


def process(whisper, translator, audio, allowed, recent):
    _, _, scores = whisper.detect_language(audio)
    probabilities = {code: score for code, score in scores if code in allowed}
    # Discord's speech gate can put a consonant right at the edge of the WAV.
    padded = np.pad(audio, (RATE // 4, RATE * 2 // 5))

    def decode(language):
        segments, _ = whisper.transcribe(
            padded, task="transcribe", language=language, temperature=0.0,
            condition_on_previous_text=False,
        )
        segments = list(segments)
        return Transcript(
            language, "".join(s.text for s in segments).strip(),
            sum(s.avg_logprob for s in segments) / len(segments) if segments else -1,
            min((s.no_speech_prob for s in segments), default=1),
        )

    source = recognize(probabilities, len(audio) / RATE, allowed, recent, decode)
    if not source.usable:
        return EMPTY
    language = source.language
    result = {}
    if language == "he":
        result["original_text"] = source.text
        try:
            text = translator.translate(source.text)
        except (RuntimeError, ValueError):
            log.warning("Hebrew translation failed, returning the source only")
            text = ""
    else:
        text = source.text

    probability = probabilities.get(language, 0)
    log.info("selected=%s probability=%.2f", language, probability)
    return {
        **result, "text": text, "language": language,
        "language_probability": probability,
        "segments": [{"avg_logprob": source.logprob, "no_speech_prob": source.no_speech}],
    }


def create_app():
    base = speaches_app()
    dependencies = [ApiKeyDependency] if get_config().api_key is not None else []
    app = FastAPI(dependencies=dependencies)
    translator = HebrewTranslator(Path(os.environ.get("HE_EN_MODEL", "/cache/he-en")))

    @app.post("/v1/audio/translations")
    def translate(
        audio: AudioFileDependency, model: Annotated[ModelId, Form()],
        manager: WhisperModelManagerDependency,
        allowed_languages: Annotated[str, Form()] = "en,he",
        recent_language: Annotated[str, Form()] = "",
        vad_filter: Annotated[bool, Form()] = False,
    ):
        allowed = {code.strip().lower() for code in allowed_languages.split(",")}
        if not allowed <= LANGUAGES:
            raise HTTPException(422, "This worker supports en and he only")
        if vad_filter:
            audio = speech_audio(audio)
        if audio is None or not len(audio):
            return EMPTY
        with manager.load_model(model) as whisper:
            return process(whisper, translator, audio, allowed, recent_language)

    app.mount("/", base)
    return app
