# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = [
#   "ctranslate2==4.5.0",
#   "numpy==1.26.4",
#   "sacremoses==0.1.1",
#   "safetensors==0.8.0",
#   "sentencepiece==0.2.1",
#   "torch==2.6.0+cpu",
#   "transformers==4.49.0",
# ]
#
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
#
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
"""Prepare the University of Helsinki OPUS-MT Hebrew to English model for CPU use.

Run once on Linux with a new output directory outside the repository.
    uv run speech/prepare_model.py ~/.cache/vc-scribe/he-en

Model and attribution: https://huggingface.co/Helsinki-NLP/opus-mt-tc-big-he-en
"""

import argparse
import hashlib
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

from ctranslate2.converters import TransformersConverter

REVISION = "134c5a850dcaa763eec85bd1f4eb25112fecedbb"
BASE_URL = f"https://huggingface.co/Helsinki-NLP/opus-mt-tc-big-he-en/resolve/{REVISION}"
FILES = {
    "config.json": "1683ad5411d493dd6a912b64a23b05a66685b8b0857968783ded5d69a5caefc9",
    "generation_config.json": "178cc4339ea8866ac2ff9e1f20fb609786db7af6bee92824e9cdb26f6648bfb5",
    "model.safetensors": "a87ec3a7225963cbc97874f7f39c6faaaa9de869dd5e84485617c6612ceac823",
    "source.spm": "13dabf370542066abcfd660e72887d0ce1296a04e15913d2ec47793656434257",
    "special_tokens_map.json": "09059cedc26bc46bc09a52f05b92d4922e11917e87f3b92059bb1a63a59ab2c4",
    "target.spm": "da28ecbe4e59653b716708410b78edbd9fd639978f01002e2a8bc9319b1ee933",
    "tokenizer_config.json": "a762d3bfc6544225c4dd9940cd2d4e33330be65caf3bb339229e2b3564ce6cd5",
    "vocab.json": "abe93c914993f4dd8c10a7ff9cd97e813fcd1dd28dafb539504b509d8ad6183f",
}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    output = parser.parse_args().output
    if output.exists():
        parser.error(f"Output directory already exists: {output}")

    with TemporaryDirectory() as source:
        for name, checksum in FILES.items():
            path = Path(source) / name
            with urlopen(f"{BASE_URL}/{name}", timeout=90) as response, path.open("wb") as file:
                shutil.copyfileobj(response, file)
            with path.open("rb") as file:
                if hashlib.file_digest(file, "sha256").hexdigest() != checksum:
                    raise ValueError(f"Checksum mismatch for {name}")

        converter = TransformersConverter(source, copy_files=["source.spm", "target.spm"], trust_remote_code=False)
        converter.convert(str(output), quantization="int8")


if __name__ == "__main__":
    main()
